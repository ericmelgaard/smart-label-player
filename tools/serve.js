// Minimal static server for the demo: node tools/serve.js [port], then open /player/
//
// Dev-only API for player/compare.html (uses the AIMS settings in .aims.json):
//   GET /api/labels                          label codes already saved under samples/labels
//   GET /api/label/<labelCode>?store=001     pull that label from AIMS now (images, products, template)
const http = require('http');
const fs = require('fs');
const path = require('path');
const aims = require('./aims');

const root = path.resolve(__dirname, '..');
const port = Number(process.argv[2]) || 8765;
const types = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.xsl': 'application/xml', '.xml': 'application/xml', '.svg': 'image/svg+xml', '.css': 'text/css', '.png': 'image/png' };

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function api(req, res, url) {
  if (url.pathname === '/api/labels') {
    const dir = path.join(root, 'samples', 'labels');
    const codes = fs.existsSync(dir) ? fs.readdirSync(dir).filter((d) => fs.existsSync(path.join(dir, d, 'label.json'))) : [];
    return sendJson(res, 200, codes);
  }
  const m = /^\/api\/label\/([\w-]+)$/.exec(url.pathname);
  if (m) {
    try {
      return sendJson(res, 200, await aims.label(m[1], url.searchParams.get('store') || undefined));
    } catch (e) {
      return sendJson(res, 502, { error: e.message });
    }
  }
  sendJson(res, 404, { error: 'Unknown API route' });
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname.startsWith('/api/')) return api(req, res, url);
  let file = path.join(root, decodeURIComponent(url.pathname));
  if (!file.startsWith(root)) { res.writeHead(403); return res.end(); }
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  fs.readFile(file, (err, body) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    // Pulled labels change on disk, so don't let the browser cache them.
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(body);
  });
}).listen(port, () => console.log(`Serving ${root} at http://localhost:${port}/player/`));
