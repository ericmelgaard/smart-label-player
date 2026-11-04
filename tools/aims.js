// Pulls templates and real label images from AIMS for testing the player. Dev use only.
//
// Setup (the token never goes in code or chat):
//   .aims.json at the project root (git-ignored):
//     { "base": "https://<your-aims-host>/common", "company": "<COMPANY>", "store": "001", "token": "<access_token>" }
//
//   node tools/aims.js templates                            list templates (name, size, color)
//   node tools/aims.js download <templateName> [version]    save samples/templates/<name>.json (raw AIMS response)
//   node tools/aims.js label <labelCode> [store]            save the label's AIMS images, products and template
//
// tools/serve.js also uses this module to pull labels on demand for player/compare.html.
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const cfgPath = path.join(root, '.aims.json');

// Read on every call so a fresh token in .aims.json is picked up without a restart.
function config() {
  if (!fs.existsSync(cfgPath)) throw new Error('Missing .aims.json at the project root. See the header of tools/aims.js.');
  // Strip a UTF-8 BOM: Windows PowerShell 5.1 writes one, and JSON.parse rejects it.
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^﻿/, ''));
  return { ...cfg, base: cfg.base.replace(/\/+$/, '') };
}

async function call(route, params = {}, headers = {}) {
  const cfg = config();
  const url = new URL(cfg.base + route);
  Object.entries({ company: cfg.company, ...params }).forEach(([k, v]) => v != null && url.searchParams.set(k, v));
  const res = await fetch(url, { headers: { Authorization: 'Bearer ' + cfg.token, Accept: 'application/json', ...headers } });
  if (res.status === 401) throw new Error('AIMS rejected the token (401). Put a fresh token in .aims.json.');
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} from ${url.pathname}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

function save(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  console.log('Saved', path.relative(root, file));
}

const safe = (s) => String(s).replace(/[^\w.-]+/g, '_');

const commands = {
  async templates() {
    const r = await call('/api/v2/common/templates');
    const list = r.templateList || r.templates || r.responseMessage || r;
    if (!Array.isArray(list)) return console.log(JSON.stringify(r, null, 2).slice(0, 3000));
    list.forEach((t) => console.log([t.templateName, `${t.width}x${t.height}`, t.color, t.labelType, t.version].join('  |  ')));
  },

  async download(name, version) {
    if (!name) throw new Error('Usage: node tools/aims.js download <templateName> [version]');
    if (!version) {
      // AIMS requires a version; default to the one the template list reports.
      const r = await call('/api/v2/common/templates', { name });
      const list = r.templateList || r.templates || [];
      const match = list.find((t) => t.templateName === name);
      if (!match) throw new Error(`Template ${name} not found.`);
      version = match.version;
    }
    const r = await call('/api/v2/common/templates/download', { fileType: 'XSL', version }, { templateName: name });
    save(path.join(root, 'samples', 'templates', safe(name) + '.json'), JSON.stringify(r));
  },

  // Saves samples/labels/<code>/: detail.json, label.json (template + products) and page<N>.png.
  async label(code, store = config().store || '001') {
    if (!code) throw new Error('Usage: node tools/aims.js label <labelCode> [store]');
    code = code.trim().toUpperCase();

    const labels = await call('/api/v2/common/labels', { store, label: code });
    const entry = (labels.labelList || []).find((l) => l.labelCode === code);
    if (!entry) throw new Error(`Label ${code} was not found in store ${store}.`);
    const detail = await call('/api/v2/common/labels/detail', { label: code, store });

    const dir = path.join(root, 'samples', 'labels', safe(code));
    if (fs.existsSync(dir)) fs.readdirSync(dir).filter((f) => /^page\d+\.png$/.test(f)).forEach((f) => fs.unlinkSync(path.join(dir, f)));
    // Image URLs carry an Azure SAS token (?sv=...&sig=...) that grants access to the storage account.
    // Drop the query string from the saved copy so it never ends up in git; the fetch below uses the original.
    save(path.join(dir, 'detail.json'), JSON.stringify(detail, (k, v) => (typeof v === 'string' && /^https?:\/\/[^?]+\?.*\bsig=/.test(v) ? v.split('?')[0] : v), 2));

    // The label's products, so the player can render the same thing.
    const articles = [];
    for (const a of entry.articleList || []) {
      const info = await call('/api/v2/common/config/article/info', { store, articleId: a.articleId });
      const article = (info.articleList || [])[0];
      if (article) articles.push({ ...a, articleName: article.articleName, nfcUrl: article.nfcUrl, data: article.data });
    }
    save(path.join(dir, 'label.json'), JSON.stringify({ ...entry, store, articleList: articles }, null, 2));

    // Always fetch the template: it may have been edited since the last pull.
    const template = [].concat(entry.templateName || [])[0];
    if (template) await commands.download(template);

    // Image links are signed and expire within minutes, so download them now.
    for (const [i, img] of (detail.currentImage || []).entries()) {
      const page = img.index != null ? img.index : i + 1;
      const res = await fetch(img.content);
      if (!res.ok) { console.log(`Page ${page}: ${res.status} fetching image`); continue; }
      save(path.join(dir, `page${page}.png`), Buffer.from(await res.arrayBuffer()));
    }
    return { code, store, template, pages: (detail.currentImage || []).length };
  }
};

module.exports = commands;

if (require.main === module) {
  const [cmd, ...args] = process.argv.slice(2);
  (commands[cmd] || (() => { throw new Error('Commands: templates | download <templateName> [version] | label <labelCode> [store]'); }))(...args)
    .catch((e) => { console.error(e.message); process.exit(1); });
}
