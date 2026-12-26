// Minimal static server for the demo: node tools/serve.js [port] [--lan], then open /player/
//
// Only this computer can reach it. --lan lets other devices on the network in (to try the player
// on a tablet: open /player/); they get the player and samples only, never the AIMS API.
//
// Dev-only API for player/compare.html (uses the AIMS settings in .aims.json):
//   GET /api/labels                          label codes already saved under samples/labels
//   GET /api/label/<labelCode>?store=001     pull that label from AIMS now (images, products, template)
const http = require('http');
const fs = require('fs');
const path = require('path');
const aims = require('./aims');

const root = path.resolve(__dirname, '..');
const lan = process.argv.includes('--lan');
const port = Number(process.argv.slice(2).find((a) => /^\d+$/.test(a))) || 8765;
const types = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.xsl': 'application/xml', '.xml': 'application/xml', '.svg': 'image/svg+xml', '.css': 'text/css', '.png': 'image/png', '.woff2': 'font/woff2' };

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
  if (url.pathname.startsWith('/api/') && !lan) return api(req, res, url);
  let file;
  try { file = path.join(root, decodeURIComponent(url.pathname)); } catch { res.writeHead(400); return res.end(); }
  // Only these folders, and nothing hidden: .aims.json holds a sign-in token.
  const parts = path.relative(root, file).split(path.sep);
  if (!['player', 'samples'].includes(parts[0]) || parts.some((p) => p.startsWith('.'))) { res.writeHead(404); return res.end('Not found'); }
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  fs.readFile(file, (err, body) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    // Pulled labels change on disk, so don't let the browser cache them.
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(body);
  });
}).listen(port, lan ? undefined : 'localhost', () => {
  console.log(`Serving ${root} at http://localhost:${port}/player/`);
  if (!lan) return;
  const nets = Object.values(require('os').networkInterfaces()).flat().filter((n) => n.family === 'IPv4' && !n.internal);
  nets.forEach((n) => console.log(`On another device: http://${n.address}:${port}/player/`));
});
