/*
 * Smart Label Player: preview an AIMS Layout Designer template in the browser.
 *
 * Preview only. The host app supplies the template, the products for each daypart
 * (page) and, optionally, the device. Nothing here calls AIMS.
 *
 *   const player = SmartLabelPlayer.create(document.getElementById('label'));
 *   await player.load(templateBase64OrXsl);
 *   await player.render({ page: 2, products: [{ data: { ITEM_NAME: 'Oatmeal' } }], device: { color: 'BWR' } });
 *
 * The template is XSLT run by Xalan on AIMS. Here engine-worker.js runs it, away from the page
 * (browsers are removing their own XSLT engine), after two rewrites:
 *   1. Java float literals (select="1.0f", test="$fontWeight = 2.0f") become plain numbers.
 *   2. dgext:getTextWidth(...), a Java call that measures text, becomes a function that adds
 *      up per-character widths measured from the template's fonts in this browser (kerning is
 *      ignored). Fonts that can't be loaded use a built-in Arial table.
 *
 * Templates come in two kinds. The Layout Designer's put one finished SVG on the page. The
 * Template Builder's lay text out with XSL-FO boxes, which are drawn as HTML inside the SVG.
 */
(function (global) {
  'use strict';

  var XSL_NS = 'http://www.w3.org/1999/XSL/Transform';
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var FO_NS = 'http://www.w3.org/1999/XSL/Format';
  var FUNC_NS = 'http://exslt.org/functions';
  var PLAYER_NS = 'urn:smart-label-player';
  var XHTML_NS = 'http://www.w3.org/1999/xhtml';
  var MEASURE_CALL = 'dgext:getTextWidth(';
  var SCRIPT_URL = typeof document !== 'undefined' && document.currentScript ? document.currentScript.src : '';

  // Width tables give character advance widths in em: a base width plus groups of characters
  // that differ from it. This built-in Arial table is the fallback when a font can't be measured.
  var ARIAL = {
    base: 0.556,
    groups: [
      ['ijl', -0.334],
      [' !,.:;Ift|/[]', -0.278],
      ['r-()', -0.223],
      ['cksvxyzJ', -0.056],
      ['FTZ', 0.055],
      ['ABEKPSVXY&', 0.111],
      ['CDHNRUw', 0.166],
      ['GOQ', 0.222],
      ['mM%', 0.277],
      ['W', 0.388]
    ]
  };
  var ARIAL_BOLD_FACTOR = 1.05;
  // Measured tables group characters whose widths are within this many em of each other.
  var WIDTH_STEP = 0.02;
  var FONT_TIMEOUT_MS = 4000;

  // Fonts every browser has; anything else is loaded from Google Fonts by name.
  var SYSTEM_FONTS = /^(arial|helvetica|times( new roman)?|courier( new)?|verdana|georgia|tahoma|sans-serif|serif|monospace)$/i;
  var FONT_SUFFIX = {
    thin: [100, 'normal'], extralight: [200, 'normal'], light: [300, 'normal'], regular: [400, 'normal'],
    italic: [400, 'italic'], medium: [500, 'normal'], semibold: [600, 'normal'], bold: [700, 'normal'],
    bolditalic: [700, 'italic'], extrabold: [800, 'normal'], black: [900, 'normal']
  };

  var PALETTES = {
    BW: [[0, 0, 0], [255, 255, 255]],
    BWR: [[0, 0, 0], [255, 255, 255], [255, 0, 0]],
    BWY: [[0, 0, 0], [255, 255, 255], [255, 255, 0]],
    BWRY: [[0, 0, 0], [255, 255, 255], [255, 0, 0], [255, 255, 0]],
    BWYRBG: [[0, 0, 0], [255, 255, 255], [255, 255, 0], [255, 0, 0], [0, 0, 255], [0, 128, 0]]
  };

  // ---- template loading ----

  function decodeTemplate(input) {
    if (input && typeof input === 'object') input = input.template;
    if (typeof input !== 'string') throw new Error('Template must be a string or an AIMS download response.');
    var text = input.trim();
    if (text.charAt(0) === '<') return text;
    if (text.charAt(0) === '{') return decodeTemplate(JSON.parse(text));
    var binary = atob(text.replace(/\s+/g, ''));
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder('utf-8').decode(bytes);
  }

  function parseXml(text, what) {
    var doc = new DOMParser().parseFromString(text, 'application/xml');
    var err = doc.getElementsByTagName('parsererror')[0];
    if (err) throw new Error(what + ' is not valid XML: ' + err.textContent.trim().split('\n')[0]);
    return doc;
  }

  function scaleTable(table, factor) {
    return { base: table.base * factor, groups: table.groups.map(function (g) { return [g[0], g[1] * factor]; }) };
  }

  // Measures every printable ASCII character in a loaded font. The double quote is skipped
  // because the table is written into quoted XPath text; it gets the base width.
  function measureTable(cssFamily, weight) {
    var ctx = document.createElement('canvas').getContext('2d');
    ctx.font = weight + ' 200px ' + cssFamily;
    var widths = {}, counts = {};
    for (var c = 32; c < 127; c++) {
      var ch = String.fromCharCode(c);
      if (ch === '"') continue;
      widths[ch] = ctx.measureText(ch).width / 200;
      var key = Math.round(widths[ch] / WIDTH_STEP);
      counts[key] = (counts[key] || 0) + 1;
    }
    var baseKey = Object.keys(counts).reduce(function (a, b) { return counts[a] >= counts[b] ? a : b; });
    var base = baseKey * WIDTH_STEP, groups = {};
    Object.keys(widths).forEach(function (ch) {
      var key = Math.round((widths[ch] - base) / WIDTH_STEP);
      if (!key) return;
      var g = groups[key] = groups[key] || { chars: '', total: 0 };
      g.chars += ch;
      g.total += widths[ch] - base;
    });
    return {
      base: base,
      groups: Object.keys(groups).map(function (k) { return [groups[k].chars, groups[k].total / groups[k].chars.length]; })
    };
  }

  function tableXPath(table) {
    var units = table.base.toFixed(4) + '*$n';
    table.groups.forEach(function (g) {
      var literal = g[0].indexOf("'") === -1 ? "'" + g[0] + "'" : '"' + g[0] + '"';
      units += (g[1] < 0 ? ' - ' : ' + ') + Math.abs(g[1]).toFixed(4) +
        '*($n - string-length(translate($t, ' + literal + ", '')))";
    });
    return units;
  }

  // Adds a function to the template that stands in for getTextWidth(letterSpacing, text,
  // fontFamily, fontWeight, fontStyle, fontSize). Only the width table that applies is worked out.
  // metrics.fonts: [{ name, regular, bold }] measured in the browser; metrics.fallback for the rest.
  function addMeasureFunction(doc, metrics) {
    var root = doc.documentElement;
    root.setAttributeNS('http://www.w3.org/2000/xmlns/', 'xmlns:func', FUNC_NS);
    root.setAttributeNS('http://www.w3.org/2000/xmlns/', 'xmlns:slp', PLAYER_NS);
    var prefixes = root.getAttribute('extension-element-prefixes');
    root.setAttribute('extension-element-prefixes', (prefixes ? prefixes + ' ' : '') + 'func');

    function add(parent, ns, name, attrs) {
      var el = doc.createElementNS(ns, name);
      Object.keys(attrs || {}).forEach(function (k) { el.setAttribute(k, attrs[k]); });
      parent.appendChild(el);
      return el;
    }
    var xsl = root.prefix ? root.prefix + ':' : '';
    var fn = add(root, FUNC_NS, 'func:function', { name: 'slp:width' });
    ['spacing', 'text', 'family', 'weight', 'style', 'size'].forEach(function (p) { add(fn, XSL_NS, xsl + 'param', { name: p }); });
    add(fn, XSL_NS, xsl + 'variable', { name: 't', select: 'string($text)' });
    add(fn, XSL_NS, xsl + 'variable', { name: 'n', select: 'string-length($t)' });
    // AIMS weights follow java.awt.font.TextAttribute: 1.0 regular, 2.0 bold. Some fonts carry
    // the weight in the name instead (Montserrat-Bold).
    add(fn, XSL_NS, xsl + 'variable', {
      name: 'b', select: "number(translate(string($weight), 'fF', '')) >= 1.5 or contains($family, 'Bold')"
    });
    var units = add(fn, XSL_NS, xsl + 'variable', { name: 'u' });
    var choose = add(units, XSL_NS, xsl + 'choose');
    metrics.fonts.concat([{ name: '', regular: metrics.fallback.regular, bold: metrics.fallback.bold }]).forEach(function (font) {
      var match = font.name ? "contains($family, '" + font.name + "')" : 'true()';
      [['bold', ' and $b'], ['regular', '']].forEach(function (w) {
        add(add(choose, XSL_NS, xsl + 'when', { test: match + w[1] }), XSL_NS, xsl + 'value-of', { select: tableXPath(font[w[0]]) });
      });
    });
    add(fn, FUNC_NS, 'func:result', {
      select: "number($u) * number($size) + number(concat('0', translate(string($spacing), 'fFem', ''))) * number($size) * $n"
    });
  }

  var STATIC_METRICS = { fonts: [], fallback: { regular: ARIAL, bold: scaleTable(ARIAL, ARIAL_BOLD_FACTOR) } };

  // Drops the Java float suffix from number literals (1.0f, 0.20f) outside string literals.
  function stripFloatLiterals(expr, stats) {
    return expr.replace(/('[^']*'|"[^"]*")|(^|[^\w$.\-])(\d+(?:\.\d+)?|\.\d+)[fF](?![\w.])/g, function (m, str, before, num) {
      if (str) return str;
      stats.floatLiterals++;
      return before + num;
    });
  }

  var XPATH_ATTRS = { select: true, test: true };

  // The Layout Designer can declare the same global variable more than once (one copy per page
  // that uses it). Xalan accepts that; browsers reject the whole stylesheet. Keep the last copy,
  // which is the one Xalan uses.
  function removeDuplicateGlobals(doc, stats) {
    var seen = {};
    var tops = Array.prototype.slice.call(doc.documentElement.children).reverse();
    tops.forEach(function (el) {
      if (el.namespaceURI !== XSL_NS || (el.localName !== 'variable' && el.localName !== 'param')) return;
      var name = el.getAttribute('name');
      if (seen[name]) { el.parentNode.removeChild(el); stats.duplicateGlobals++; }
      seen[name] = true;
    });
  }

  function normalizeStylesheet(doc, metrics) {
    var stats = { measureCalls: 0, floatLiterals: 0, duplicateGlobals: 0 };
    removeDuplicateGlobals(doc, stats);
    var all = doc.getElementsByTagName('*');
    for (var i = 0; i < all.length; i++) {
      var attrs = all[i].attributes;
      for (var j = 0; j < attrs.length; j++) {
        if (all[i].namespaceURI === XSL_NS && XPATH_ATTRS[attrs[j].name]) {
          attrs[j].value = stripFloatLiterals(attrs[j].value, stats);
        }
        var value = attrs[j].value;
        if (value.indexOf(MEASURE_CALL) !== -1) {
          stats.measureCalls += value.split(MEASURE_CALL).length - 1;
          attrs[j].value = value.split(MEASURE_CALL).join('slp:width(');
        }
      }
    }
    if (stats.measureCalls) addMeasureFunction(doc, metrics);
    return stats;
  }

  // Which article slots (and fields) each page draws. Data comes in through top-level
  // variables such as item_name_3_3 = articles/article[@index=3]/data/ITEM_NAME; a page
  // draws a slot when its template references one of those variables. The Layout Designer
  // can leave variables for slots a page no longer draws, so the names alone are not enough.
  function readPages(doc) {
    var dataVars = {};
    var vars = doc.documentElement.children;
    for (var k = 0; k < vars.length; k++) {
      if (vars[k].namespaceURI !== XSL_NS || vars[k].localName !== 'variable') continue;
      var sel = /articles\/article\[@index=(\d+)\]\/data\/(\w+)/.exec(vars[k].getAttribute('select') || '');
      if (sel) dataVars[vars[k].getAttribute('name')] = { slot: Number(sel[1]), field: sel[2] };
    }
    var pages = [];
    var templates = doc.getElementsByTagNameNS(XSL_NS, 'template');
    for (var i = 0; i < templates.length; i++) {
      var m = /articles\[@page=(\d+)\]/.exec(templates[i].getAttribute('match') || '');
      if (!m) continue;
      var slots = {};
      var els = [templates[i]].concat(Array.prototype.slice.call(templates[i].getElementsByTagName('*')));
      els.forEach(function (el) {
        Array.prototype.forEach.call(el.attributes, function (a) {
          (a.value.match(/\$[\w.\-]+/g) || []).forEach(function (ref) {
            var v = dataVars[ref.slice(1)];
            if (!v) return;
            var fields = slots[v.slot] = slots[v.slot] || [];
            if (fields.indexOf(v.field) === -1) fields.push(v.field);
          });
        });
      });
      pages.push({
        page: Number(m[1]),
        slots: Object.keys(slots).map(Number).sort(function (a, b) { return a - b; })
          .map(function (s) { return { slot: s, fields: slots[s] }; })
      });
    }
    return pages.sort(function (a, b) { return a.page - b.page; });
  }

  // ---- fonts ----

  // Layout Designer names fonts after their files, e.g. Montserrat-Regular or Montserrat-BoldItalic.
  function cssFont(name) {
    var clean = String(name).split(',')[0].replace(/['"]/g, '').trim();
    var m = /^(.*?)[-_ ]?(Thin|ExtraLight|Light|Regular|Italic|Medium|SemiBold|Bold|BoldItalic|ExtraBold|Black)$/i.exec(clean);
    var suffix = m && FONT_SUFFIX[m[2].toLowerCase()];
    return suffix && m[1] ? { family: m[1], weight: suffix[0], style: suffix[1] } : { family: clean, weight: null, style: null };
  }

  function templateFonts(doc) {
    var names = {};
    var all = doc.getElementsByTagName('*');
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      var v = el.getAttribute('font-family');
      if (!v && el.localName === 'with-param' && el.getAttribute('name') === 'fontFamily') v = el.getAttribute('select');
      if (v) names[cssFont(v).family] = true;
    }
    // Skip variables and expressions such as $fontFamily or {$font}.
    return Object.keys(names).filter(function (f) { return /^[\w ]+$/.test(f) && !SYSTEM_FONTS.test(f); });
  }

  // Resolves once each family's stylesheet has loaded (or failed), so its @font-face rules exist.
  var requestedFonts = {};
  function loadGoogleFonts(families) {
    if (typeof document === 'undefined') return Promise.resolve();
    // One request per family: Google rejects the whole request if any family is unknown.
    return Promise.all(families.map(function (f) {
      if (!requestedFonts[f]) {
        requestedFonts[f] = new Promise(function (resolve) {
          var link = document.createElement('link');
          link.rel = 'stylesheet';
          link.href = 'https://fonts.googleapis.com/css2?family=' + encodeURIComponent(f).replace(/%20/g, '+') +
            ':ital,wght@0,400;0,700;1,400;1,700&display=swap';
          link.onload = link.onerror = function () { resolve(); };
          document.head.appendChild(link);
        });
      }
      return requestedFonts[f];
    }));
  }

  // Points the rendered text at the CSS family, weight and style its Layout Designer font name implies.
  function applyFonts(svg) {
    var els = svg.querySelectorAll('[font-family]');
    for (var i = 0; i < els.length; i++) {
      var font = cssFont(els[i].getAttribute('font-family'));
      els[i].setAttribute('font-family', "'" + font.family + "', Arial, sans-serif");
      if (font.weight && !els[i].getAttribute('font-weight')) els[i].setAttribute('font-weight', String(font.weight));
      if (font.style && !els[i].getAttribute('font-style')) els[i].setAttribute('font-style', font.style);
    }
  }

  // Resolves with the families that are ready to draw and measure. A family that fails to
  // load within the timeout falls back to the built-in Arial table.
  function waitForFonts(families, stylesheets) {
    if (!families.length || typeof document === 'undefined' || !document.fonts) return Promise.resolve([]);
    var checks = families.map(function (f) {
      return stylesheets.then(function () {
        return Promise.all([400, 700].map(function (w) { return document.fonts.load(w + " 20px '" + f + "'"); }))
          .then(function (faces) { return faces[0].length ? f : null; }, function () { return null; });
      });
    });
    var timeout = new Promise(function (resolve) { setTimeout(resolve, FONT_TIMEOUT_MS, null); });
    return Promise.race([Promise.all(checks), timeout]).then(function (ready) {
      return (ready || []).filter(Boolean);
    });
  }

  // ---- engine ----

  // One worker for every player on the page.
  var worker = null, waiting = {}, lastId = 0, lastKey = 0;

  function ask(message, options) {
    if (!worker) {
      var url = (options && options.workerUrl) || new URL('engine-worker.js', SCRIPT_URL).href;
      worker = new Worker(url);
      worker.onmessage = function (e) {
        var w = waiting[e.data.id];
        delete waiting[e.data.id];
        if (!w) return;
        if (e.data.error) w.reject(new Error(e.data.error)); else w.resolve(e.data.xml);
      };
      worker.onerror = function () {
        var all = waiting;
        waiting = {};
        worker = null;
        Object.keys(all).forEach(function (id) { all[id].reject(new Error('The template engine could not start.')); });
      };
    }
    return new Promise(function (resolve, reject) {
      message.id = ++lastId;
      waiting[message.id] = { resolve: resolve, reject: reject };
      worker.postMessage(message);
    });
  }

  // Returns a promise: fonts have to load before text can be measured.
  function load(template, options) {
    var doc = parseXml(decodeTemplate(template), 'Template');
    var fonts = templateFonts(doc);
    var stylesheets = options && options.googleFonts ? loadGoogleFonts(fonts) : Promise.resolve();
    return waitForFonts(fonts, stylesheets).then(function (ready) {
      var metrics = {
        fonts: ready.map(function (f) {
          return { name: f, regular: measureTable("'" + f + "'", 400), bold: measureTable("'" + f + "'", 700) };
        }),
        fallback: STATIC_METRICS.fallback
      };
      var stats = normalizeStylesheet(doc, metrics);
      stats.measuredFonts = ready;
      var key = ++lastKey;
      return ask({ load: key, xsl: new XMLSerializer().serializeToString(doc) }, options).then(function () {
        return { key: key, pages: readPages(doc), stats: stats, fonts: fonts };
      });
    });
  }

  // ---- input data ----

  var ARTICLE_KEYS = ['index', 'slot', 'articleId', 'articleName', 'nfcUrl', 'data', 'stationCode'];

  function productFields(product) {
    if (product.data) return product.data;
    var fields = {};
    Object.keys(product).forEach(function (k) { if (ARTICLE_KEYS.indexOf(k) === -1) fields[k] = product[k]; });
    return fields;
  }

  // A daypart's products fill the slots its page reads, in order. A product with an
  // explicit `slot` goes to that slot instead.
  function buildArticles(pageInfo, page, products) {
    var doc = document.implementation.createDocument(null, 'articles', null);
    var root = doc.documentElement;
    root.setAttribute('page', String(page));
    var slots = pageInfo ? pageInfo.slots.map(function (s) { return s.slot; }) : [];
    var used = {};
    (products || []).forEach(function (p) { if (p.slot != null) used[p.slot] = true; });
    var free = slots.filter(function (s) { return !used[s]; });
    // Products beyond the page's slots get slot numbers the page never reads.
    var spare = Math.max.apply(null, slots.concat(Object.keys(used).map(Number), [0]));
    var next = 0, mapping = [];
    (products || []).forEach(function (product, i) {
      var slot = product.slot != null ? product.slot : (next < free.length ? free[next++] : ++spare);
      mapping.push({ product: i, slot: slot });
      var article = doc.createElement('article');
      article.setAttribute('index', String(slot));
      var data = doc.createElement('data');
      var fields = productFields(product);
      Object.keys(fields).forEach(function (name) {
        var el = doc.createElement(name);
        el.textContent = fields[name] == null ? '' : String(fields[name]);
        data.appendChild(el);
      });
      article.appendChild(data);
      root.appendChild(article);
    });
    return { doc: doc, mapping: mapping };
  }

  // ---- device ----

  function paletteFor(device) {
    var color = String(device.color || device.colorType || '').toUpperCase();
    if (!color) return null;
    if (PALETTES[color]) return PALETTES[color];
    if (/4_?COLOR/.test(color)) return PALETTES.BWRY;
    var hasR = color.indexOf('R') !== -1, hasY = color.indexOf('Y') !== -1;
    return hasR && hasY ? PALETTES.BWRY : hasR ? PALETTES.BWR : hasY ? PALETTES.BWY : PALETTES.BW;
  }

  function nearest(palette, r, g, b) {
    var best = palette[0], bestD = Infinity;
    palette.forEach(function (c) {
      var d = (c[0] - r) * (c[0] - r) * 0.3 + (c[1] - g) * (c[1] - g) * 0.59 + (c[2] - b) * (c[2] - b) * 0.11;
      if (d < bestD) { bestD = d; best = c; }
    });
    return 'rgb(' + best.join(',') + ')';
  }

  function snapColors(text, palette) {
    return text
      .replace(/rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/g, function (_, r, g, b) { return nearest(palette, +r, +g, +b); })
      .replace(/#([0-9a-f]{6}|[0-9a-f]{3})\b/gi, function (_, hex) {
        if (hex.length === 3) hex = hex.replace(/./g, '$&$&');
        return nearest(palette, parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16));
      });
  }

  function applyDevice(svg, device, warnings) {
    var width = Number(svg.getAttribute('width')), height = Number(svg.getAttribute('height'));
    var dw = Number(device.width || device.displayWidth), dh = Number(device.height || device.displayHeight);
    if (dw && dh && !(dw === width && dh === height) && !(dw === height && dh === width)) {
      warnings.push('Template is ' + width + '×' + height + ' but the device is ' + dw + '×' + dh + '.');
    }
    var palette = paletteFor(device);
    if (!palette) return;
    var all = [svg].concat(Array.prototype.slice.call(svg.getElementsByTagName('*')));
    all.forEach(function (el) {
      ['fill', 'stroke', 'style', 'stop-color', 'color'].forEach(function (name) {
        var v = el.getAttribute(name);
        if (v) el.setAttribute(name, snapColors(v, palette));
      });
    });
    if (svg.getElementsByTagNameNS(SVG_NS, 'image').length) {
      warnings.push('Images are shown in full color; the label would reduce them to its palette.');
    }
  }

  // ---- XSL-FO boxes (Template Builder templates) ----

  // Attributes that mean the same in CSS.
  var SAME_IN_CSS = ['color', 'background-color', 'background-image', 'background-repeat', 'font-weight', 'font-style',
    'text-decoration', 'text-align', 'letter-spacing', 'line-height', 'overflow', 'overflow-wrap', 'vertical-align',
    'padding', 'padding-top', 'padding-bottom', 'padding-left', 'padding-right', 'margin-top', 'margin-bottom',
    'border', 'border-top', 'border-bottom', 'border-left', 'border-right', 'border-style', 'border-width', 'border-color',
    'border-top-style', 'border-top-width', 'border-top-color', 'border-bottom-style', 'border-bottom-width', 'border-bottom-color',
    'border-left-style', 'border-left-width', 'border-left-color', 'border-right-style', 'border-right-width', 'border-right-color'];
  var RENAMED_IN_CSS = {
    'padding-start': 'padding-left', 'padding-end': 'padding-right', 'padding-before': 'padding-top', 'padding-after': 'padding-bottom',
    'space-before': 'margin-top', 'space-after': 'margin-bottom'
  };
  var DISPLAY_ALIGN = { center: ['center', 'middle'], after: ['flex-end', 'bottom'] };

  // The Layout Designer writes some lengths without a unit; they are pixels.
  function px(v) { return /^-?[\d.]+$/.test(v) ? v + 'px' : v; }
  function length(v) { return parseFloat(v) || 0; }

  function foStyle(el, out) {
    SAME_IN_CSS.forEach(function (name) {
      var v = el.getAttribute(name);
      if (v) out.style.setProperty(name, name === 'line-height' || name === 'font-weight' ? v : px(v));
    });
    Object.keys(RENAMED_IN_CSS).forEach(function (name) {
      var v = el.getAttribute(name);
      if (v) out.style.setProperty(RENAMED_IN_CSS[name], px(v));
    });
    var size = el.getAttribute('font-size');
    if (size) out.style.fontSize = px(size);
    var family = el.getAttribute('font-family');
    if (family) {
      var font = cssFont(family);
      out.style.fontFamily = "'" + font.family + "', Arial, sans-serif";
      if (font.weight && !el.getAttribute('font-weight')) out.style.fontWeight = font.weight;
      if (font.style && !el.getAttribute('font-style')) out.style.fontStyle = font.style;
    }
    if (el.getAttribute('wrap-option') === 'no-wrap') out.style.whiteSpace = 'nowrap';
    else if (el.getAttribute('white-space-collapse') === 'false') out.style.whiteSpace = 'pre-wrap';
    else if (el.getAttribute('linefeed-treatment') === 'preserve') out.style.whiteSpace = 'pre-line';
  }

  // Indents are measured from the enclosing box, not from the parent block, and are inherited.
  // `at` holds the inherited indents and how far in the parent's content already starts.
  function foIndent(el, out, at) {
    var next = {};
    [['start', 'left'], ['end', 'right']].forEach(function (side) {
      var indent = el.getAttribute(side[0] + '-indent'), margin = el.getAttribute('margin-' + side[1]);
      var want = indent ? length(indent) : margin ? at[side[0]].from + length(margin) : at[side[0]].indent;
      var move = want - at[side[0]].from;
      if (move) out.style.setProperty('margin-' + side[1], move + 'px');
      next[side[0]] = { indent: want, from: want + length(out.style.getPropertyValue('padding-' + side[1])) };
    });
    return next;
  }

  function newArea(at) {
    return { start: { indent: at.start.indent, from: 0 }, end: { indent: at.end.indent, from: 0 } };
  }
  var NO_INDENT = { start: { indent: 0, from: 0 }, end: { indent: 0, from: 0 } };

  function foChildren(el, out, at) {
    Array.prototype.forEach.call(el.childNodes, function (child) {
      if (child.nodeType === 3 || child.nodeType === 4) out.appendChild(document.createTextNode(child.nodeValue));
      else if (child.nodeType === 1) { var made = foNode(child, at); if (made) out.appendChild(made); }
    });
    return out;
  }

  function html(name) { return document.createElementNS(XHTML_NS, name); }

  function foBox(el, at) {
    var out = html('div');
    foStyle(el, out);
    var fixed = el.getAttribute('position') === 'absolute';
    var next = fixed ? newArea(at) : newArea(foIndent(el, out, at));
    out.style.position = fixed ? 'absolute' : 'relative';
    (fixed ? ['left', 'top', 'right', 'bottom', 'width', 'height'] : ['width', 'height']).forEach(function (name) {
      var v = el.getAttribute(name);
      if (v && v !== 'auto') out.style.setProperty(name, px(v));
    });
    var align = DISPLAY_ALIGN[el.getAttribute('display-align')];
    if (align) { out.style.display = 'flex'; out.style.flexDirection = 'column'; out.style.justifyContent = align[0]; }
    var turn = ((Number(el.getAttribute('reference-orientation')) || 0) % 360 + 360) % 360;
    if (turn === 180) out.style.transform = 'rotate(180deg)';
    else if (turn) {
      // A quarter turn swaps the box's sides for what is inside it.
      var w = length(out.style.width), h = length(out.style.height);
      var inner = html('div');
      inner.style.cssText = 'position:absolute;width:' + h + 'px;height:' + w + 'px;left:' + (w - h) / 2 + 'px;top:' + (h - w) / 2 +
        'px;transform:rotate(' + -turn + 'deg)';
      out.appendChild(foChildren(el, inner, next));
      return out;
    }
    return foChildren(el, out, next);
  }

  function foGraphic(el) {
    var out = html('img');
    var src = /^\s*url\(\s*['"]?(.*?)['"]?\s*\)\s*$/.exec(el.getAttribute('src') || '');
    src = src ? src[1] : el.getAttribute('src') || '';
    // Pictures are built into the template; never fetch one from somewhere else.
    if (src.indexOf('data:image/') !== 0) return null;
    out.src = src;
    out.alt = '';
    [['width', 'content-width'], ['height', 'content-height']].forEach(function (names) {
      var v = [el.getAttribute(names[0]), el.getAttribute(names[1])].filter(function (x) { return /\d/.test(x || ''); })[0];
      if (v) out.style.setProperty(names[0], px(v));
    });
    out.style.objectFit = el.getAttribute('scaling') === 'non-uniform' ? 'fill' : 'contain';
    out.style.verticalAlign = 'bottom';
    return out;
  }

  function foTable(el) {
    var out = html('table');
    foStyle(el, out);
    out.style.borderCollapse = 'collapse';
    out.style.tableLayout = 'fixed';
    out.style.width = px(el.getAttribute('width') || '100%');
    var columns = Array.prototype.filter.call(el.children, function (c) { return c.localName === 'table-column'; });
    var shares = columns.map(function (c) { var m = /proportional-column-width\(([\d.]+)\)/.exec(c.getAttribute('column-width') || ''); return m ? Number(m[1]) : 0; });
    var total = shares.reduce(function (a, b) { return a + b; }, 0);
    // Proportional columns share what the fixed ones leave.
    var fixed = columns.filter(function (c, i) { return !shares[i] && /px$/.test(c.getAttribute('column-width') || ''); })
      .map(function (c) { return c.getAttribute('column-width'); }).join(' - ');
    var group = html('colgroup');
    columns.forEach(function (c, i) {
      var col = html('col');
      col.style.width = shares[i] ? (fixed ? 'calc((100% - ' + fixed + ') * ' + shares[i] / total + ')' : 100 * shares[i] / total + '%') : px(c.getAttribute('column-width') || 'auto');
      group.appendChild(col);
    });
    out.appendChild(group);
    return foChildren(el, out, NO_INDENT);
  }

  function foNode(el, at) {
    var out;
    if (el.namespaceURI === SVG_NS) return document.importNode(el, true);
    switch (el.localName) {
      case 'block-container': return foBox(el, at);
      case 'block':
        out = html('div');
        foStyle(el, out);
        out.style.position = 'relative';
        return foChildren(el, out, foIndent(el, out, at));
      case 'inline': case 'wrapper': case 'basic-link':
        out = html('span');
        foStyle(el, out);
        return foChildren(el, out, at);
      case 'external-graphic': return foGraphic(el);
      case 'instream-foreign-object':
        out = html('span');
        return foChildren(el, out, at);
      case 'table': return foTable(el);
      case 'table-column': return null;
      case 'table-body': case 'table-header': case 'table-footer': return foChildren(el, html('tbody'), at);
      case 'table-row':
        out = html('tr');
        foStyle(el, out);
        if (el.getAttribute('height')) out.style.height = px(el.getAttribute('height'));
        return foChildren(el, out, at);
      case 'table-cell':
        out = html('td');
        out.style.padding = '0';
        foStyle(el, out);
        out.style.verticalAlign = (DISPLAY_ALIGN[el.getAttribute('display-align')] || ['', 'top'])[1];
        if (el.getAttribute('height')) out.style.height = px(el.getAttribute('height'));
        if (Number(el.getAttribute('number-columns-spanned')) > 1) out.colSpan = Number(el.getAttribute('number-columns-spanned'));
        return foChildren(el, out, NO_INDENT);
      default: return null;
    }
  }

  function foPage(boxes) {
    var page = html('div');
    page.style.cssText = 'position:relative;width:100%;height:100%;overflow:hidden;line-height:1.2;color:#000;font-family:Arial,sans-serif';
    boxes.forEach(function (box) { var made = foNode(box, NO_INDENT); if (made) page.appendChild(made); });
    return page;
  }

  // ---- render ----

  // Returns a promise for { svg, mapping, warnings, input }.
  function render(loaded, options) {
    var page = Number(options.page);
    var pageInfo = loaded.pages.filter(function (p) { return p.page === page; })[0];
    var warnings = [];
    if (!pageInfo) {
      throw new Error('The template has no page ' + page + ' (it has ' + loaded.pages.map(function (p) { return p.page; }).join(', ') + ').');
    }
    var input = buildArticles(pageInfo, page, options.products);
    if (pageInfo && (options.products || []).length > pageInfo.slots.length) {
      warnings.push('Page ' + page + ' shows ' + pageInfo.slots.length + ' product(s); the extra ones are not drawn.');
    }
    return ask({ run: loaded.key, xml: new XMLSerializer().serializeToString(input.doc) }).then(function (text) {
      return draw(parseXml(text, 'The template output'), page, options, warnings, input);
    });
  }

  function draw(out, page, options, warnings, input) {
    var svg = out.getElementsByTagNameNS(SVG_NS, 'svg')[0];
    if (!svg) throw new Error('The template output for page ' + page + ' has no SVG.');
    svg = document.importNode(svg, true);
    // More than one box on the page means the text is outside the SVG, laid out with XSL-FO.
    var flow = out.getElementsByTagNameNS(FO_NS, 'flow')[0];
    var boxes = flow ? Array.prototype.slice.call(flow.children) : [];
    if (boxes.length > 1) {
      var html = document.createElementNS(SVG_NS, 'foreignObject');
      html.setAttribute('width', svg.getAttribute('width'));
      html.setAttribute('height', svg.getAttribute('height'));
      html.appendChild(foPage(boxes.slice(1)));
      svg.appendChild(html);
    }

    // The label background is set on the FO container around the SVG.
    var container = out.getElementsByTagNameNS(FO_NS, 'block-container')[0];
    var background = container && container.getAttribute('background-color');
    if (background) {
      var rect = document.createElementNS(SVG_NS, 'rect');
      rect.setAttribute('width', '100%');
      rect.setAttribute('height', '100%');
      rect.setAttribute('fill', background);
      svg.insertBefore(rect, svg.firstChild);
    }
    applyFonts(svg);
    if (options.device) applyDevice(svg, options.device, warnings);
    return { svg: svg, mapping: input.mapping, warnings: warnings, input: input.doc };
  }

  // ---- embeddable player ----

  // The host page provides the template's fonts (player/fonts/fonts.css has the common ones).
  // options.googleFonts: true loads any others from Google Fonts by name.
  // options.workerUrl: where engine-worker.js is, if not beside this file.
  function create(container, options) {
    var loaded = null, latest = 0;
    function forget() { if (loaded) ask({ drop: loaded.key }).catch(function () {}); loaded = null; }
    return {
      // Returns a promise for { pages, stats, fonts }.
      load: function (template) {
        return load(template, options).then(function (result) {
          forget();
          loaded = result;
          return { pages: loaded.pages, stats: loaded.stats, fonts: loaded.fonts };
        });
      },
      get pages() { return loaded ? loaded.pages : []; },
      // Returns a promise for { svg, mapping, warnings, input }. If render is called again before
      // this one finishes, only the last one is put in the container.
      render: function (options) {
        if (!loaded) return Promise.reject(new Error('Call load(template) before render().'));
        var turn = ++latest;
        return Promise.resolve().then(function () { return render(loaded, options); }).then(function (result) {
          if (container && turn === latest) {
            container.textContent = '';
            container.appendChild(result.svg);
          }
          return result;
        });
      },
      // Frees the template when the host is done with this player.
      destroy: function () { latest++; forget(); }
    };
  }

  global.SmartLabelPlayer = {
    create: create,
    decodeTemplate: decodeTemplate
  };
})(typeof window !== 'undefined' ? window : this);
