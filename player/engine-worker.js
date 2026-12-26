/*
 * Runs AIMS templates (XSLT) away from the page, so drawing never blocks taps or scrolling.
 *
 * Browsers are removing their own XSLT engine, so this uses the WebAssembly build of libxslt
 * from xslt-polyfill (vendor/xslt-wasm.js). Being a worker, it also has its own security policy:
 * the page doesn't have to allow WebAssembly.
 *
 * In:  { id, load: key, xsl }   keep a template
 *      { id, drop: key }        forget it
 *      { id, run: key, xml }    run it
 * Out: { id, xml } or { id, error }
 */
'use strict';
importScripts('vendor/xslt-wasm.js');

var encoder = new TextEncoder(), decoder = new TextDecoder();
var templates = {};
var engine = createXSLTTransformModule({ decodeXmlBytes: function (b) { return decoder.decode(b); }, preprocessedStylesheets: new Map() });

function transform(m, xsl, xml) {
  var pointers = [];
  function put(bytes) {
    var at = m._malloc(bytes.length + 1);
    if (!at) throw new Error('The template engine ran out of memory.');
    pointers.push(at);
    var heap = new Uint8Array(m.wasmMemory.buffer);
    heap.set(bytes, at);
    heap[at + bytes.length] = 0;
    return at;
  }
  try {
    var input = encoder.encode(xml);
    var inputAt = put(input), xslAt = put(xsl), baseAt = put(encoder.encode('about:blank')), mimeAt = put(new Uint8Array(32));
    var out = m._transform(inputAt, input.length, xslAt, xsl.length, 0, baseAt, mimeAt, 0);
    if (!out) throw new Error('The template could not be run.');
    pointers.push(out);
    var heap = new Uint8Array(m.wasmMemory.buffer), end = out;
    while (heap[end] !== 0) end++;
    return decoder.decode(heap.subarray(out, end));
  } finally {
    pointers.forEach(function (p) { m._free(p); });
  }
}

self.onmessage = function (event) {
  var msg = event.data;
  engine.then(function (m) {
    if (msg.load !== undefined) { templates[msg.load] = encoder.encode(msg.xsl); return {}; }
    if (msg.drop !== undefined) { delete templates[msg.drop]; return {}; }
    if (!templates[msg.run]) throw new Error('The template is not loaded.');
    return { xml: transform(m, templates[msg.run], msg.xml) };
  }).then(
    function (result) { result.id = msg.id; self.postMessage(result); },
    function (e) { self.postMessage({ id: msg.id, error: String((e && e.message) || e) }); }
  );
};
