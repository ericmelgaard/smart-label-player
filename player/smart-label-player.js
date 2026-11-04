/*
 * Smart Label Player: preview an AIMS Layout Designer template in the browser.
 *
 * Preview only. The host app supplies the template, the products for each daypart
 * (page) and, optionally, the device. Nothing here calls AIMS.
 *
 *   const player = SmartLabelPlayer.create(document.getElementById('label'));
 *   await player.load(templateBase64OrXsl);
 *   player.render({ page: 2, products: [{ data: { ITEM_NAME: 'Oatmeal' } }], device: { color: 'BWR' } });
 *
 * The template is XSLT run by Xalan on AIMS. The browser's native XSLTProcessor runs it
 * here, after two rewrites:
 *   1. Java float literals (select="1.0f", test="$fontWeight = 2.0f") become plain numbers.
 *   2. dgext:getTextWidth(...), a Java call that measures text, becomes pure XPath that adds
 *      up per-character widths measured from the template's fonts in this browser (kerning is
 *      ignored). Fonts that can't be loaded use a built-in Arial table.
 */
(function (global) {
  'use strict';

  var XSL_NS = 'http://www.w3.org/1999/XSL/Transform';
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var FO_NS = 'http://www.w3.org/1999/XSL/Format';
  var MEASURE_CALL = 'dgext:getTextWidth(';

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
    BWRY: [[0, 0, 0], [255, 255, 255], [255, 0, 0], [255, 255, 0]]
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

  // Splits the argument list that starts right after an opening parenthesis.
  // Returns the arguments and the index just past the closing parenthesis.
  function splitArgs(expr, start) {
    var args = [], depth = 0, quote = null, from = start;
    for (var i = start; i < expr.length; i++) {
      var c = expr.charAt(i);
      if (quote) { if (c === quote) quote = null; continue; }
      if (c === '"' || c === "'") quote = c;
      else if (c === '(') depth++;
      else if (c === ')') {
        if (depth === 0) { args.push(expr.slice(from, i).trim()); return { args: args, end: i + 1 }; }
        depth--;
      } else if (c === ',' && depth === 0) { args.push(expr.slice(from, i).trim()); from = i + 1; }
    }
    throw new Error('Unbalanced parentheses in: ' + expr.slice(0, 120));
  }

  function scaleTable(table, factor) {
    return { base: table.base * factor, groups: table.groups.map(function (g) { return [g[0], g[1] * factor]; }) };
  }

  // Measures every printable ASCII character in a loaded font. The double quote is skipped
  // because the table is written into XPath double-quoted literals; it gets the base width.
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

  function tableXPath(table, text, length) {
    var units = '(' + table.base.toFixed(4) + '*' + length;
    table.groups.forEach(function (g) {
      var literal = g[0].indexOf('"') === -1 ? '"' + g[0] + '"' : "'" + g[0] + "'";
      units += (g[1] < 0 ? '-' : '+') + Math.abs(g[1]).toFixed(4) +
        '*(' + length + '-string-length(translate(' + text + ',' + literal + ",'')))";
    });
    return units + ')';
  }

  // XPath stand-in for getTextWidth(letterSpacing, text, fontFamily, fontWeight, fontStyle, fontSize).
  // metrics.fonts: [{ name, regular, bold }] measured in the browser; metrics.fallback for the rest.
  function estimateWidthXPath(args, metrics) {
    var text = 'string(' + args[1] + ')';
    var length = 'string-length(' + text + ')';
    var family = 'string(' + args[2] + ')';
    // AIMS weights follow java.awt.font.TextAttribute: 1.0 regular, 2.0 bold. Some fonts carry
    // the weight in the name instead (Montserrat-Bold).
    var bold = "number(number(translate(string(" + args[3] + "),'fF',''))>=1.5 or contains(" + family + ",'Bold'))";
    function weighted(font) {
      return '(' + bold + '*' + tableXPath(font.bold, text, length) + '+(1-' + bold + ')*' + tableXPath(font.regular, text, length) + ')';
    }
    var units = '', others = '1';
    metrics.fonts.forEach(function (font) {
      var match = 'number(contains(' + family + ",'" + font.name + "'))";
      units += match + '*' + weighted(font) + '+';
      others += '-' + match;
    });
    units = '(' + units + '(' + others + ')*' + weighted(metrics.fallback) + ')';
    var size = 'number(' + args[5] + ')';
    var spacing = "number(concat('0',translate(string(" + args[0] + "),'fFem','')))";
    return '(' + units + '*' + size + '+' + spacing + '*' + size + '*' + length + ')';
  }

  var STATIC_METRICS = { fonts: [], fallback: { regular: ARIAL, bold: scaleTable(ARIAL, ARIAL_BOLD_FACTOR) } };

  function rewriteMeasureCalls(expr, metrics) {
    metrics = metrics || STATIC_METRICS;
    var at;
    while ((at = expr.indexOf(MEASURE_CALL)) !== -1) {
      var call = splitArgs(expr, at + MEASURE_CALL.length);
      var args = call.args.map(function (a) { return rewriteMeasureCalls(a, metrics); });
      expr = expr.slice(0, at) + estimateWidthXPath(args, metrics) + expr.slice(call.end);
    }
    return expr;
  }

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
          attrs[j].value = rewriteMeasureCalls(value, metrics);
        }
      }
    }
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

  // Returns a promise: fonts have to load before text can be measured.
  function load(template, options) {
    var doc = parseXml(decodeTemplate(template), 'Template');
    var fonts = templateFonts(doc);
    var stylesheets = !options || options.googleFonts !== false ? loadGoogleFonts(fonts) : Promise.resolve();
    return waitForFonts(fonts, stylesheets).then(function (ready) {
      var metrics = {
        fonts: ready.map(function (f) {
          return { name: f, regular: measureTable("'" + f + "'", 400), bold: measureTable("'" + f + "'", 700) };
        }),
        fallback: STATIC_METRICS.fallback
      };
      var stats = normalizeStylesheet(doc, metrics);
      stats.measuredFonts = ready;
      var processor = new XSLTProcessor();
      processor.importStylesheet(doc);
      return { processor: processor, pages: readPages(doc), stats: stats, fonts: fonts };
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

  // ---- render ----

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
    var out = loaded.processor.transformToDocument(input.doc);
    if (!out || !out.documentElement) throw new Error('The template produced no output for page ' + page + '.');
    var svg = out.getElementsByTagNameNS(SVG_NS, 'svg')[0];
    if (!svg) throw new Error('The template output for page ' + page + ' has no SVG.');
    svg = document.importNode(svg, true);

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

  // options.googleFonts: false stops the player loading template fonts from Google Fonts
  // (then the host page must provide them).
  function create(container, options) {
    var loaded = null;
    return {
      // Returns a promise for { pages, stats, fonts }.
      load: function (template) {
        return load(template, options).then(function (result) {
          loaded = result;
          return { pages: loaded.pages, stats: loaded.stats, fonts: loaded.fonts };
        });
      },
      get pages() { return loaded ? loaded.pages : []; },
      render: function (options) {
        if (!loaded) throw new Error('Call load(template) before render().');
        var result = render(loaded, options);
        if (container) {
          container.textContent = '';
          container.appendChild(result.svg);
        }
        return result;
      }
    };
  }

  global.SmartLabelPlayer = {
    create: create,
    decodeTemplate: decodeTemplate,
    rewriteMeasureCalls: rewriteMeasureCalls
  };
})(typeof window !== 'undefined' ? window : this);
