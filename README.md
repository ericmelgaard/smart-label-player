# Smart Label Player

A preview-only player for Wand Digital smart-label (SoluM ESL) templates. Your app supplies the AIMS template and the products for each daypart, and the player draws the label as SVG in the browser. Because of that, it can preview any past or future daypart, which AIMS can't do. It makes no AIMS calls.

## Run the demo

```bash
node tools/serve.js
```

Open http://localhost:8765/player/. It loads `samples/template.xsl` and `samples/sample_input.json`. Use **Template** to load another template: an AIMS download response (`{"template":"<base64>"}`), plain base64, or an `.xsl` file.

## Embed

```html
<div id="label"></div>
<script src="smart-label-player.js"></script>
<script>
  const player = SmartLabelPlayer.create(document.getElementById('label'));
  const { pages } = await player.load(templateResponseOrBase64OrXsl);   // pages: [{ page, slots: [{ slot, fields }] }]
  const result = await player.render({
    page: 2,                                                       // the daypart's page
    products: [{ articleId: 'B100002', data: { ITEM_NAME: 'Three Bean Vegan Chili', ITEM_DESCRIPTION: '…' } }],
    device: { width: 400, height: 300, color: 'BWR', dpi: 120 }    // optional
  });
  // result.svg (the element that was drawn), result.warnings, result.mapping (product → slot)
</script>
```

You can also put `player/index.html` in an iframe and drive it with `postMessage`:

- Load a template: `{ type: 'smartlabel:load', template }`
- Send the input, and optionally pick a page: `{ type: 'smartlabel:input', input: { device, dayparts }, page }`

## Input

- **Dayparts.** Each daypart is one template page with its own product list: `{ page, name, products: [...] }`.
- **Products.** Use the AIMS article shape, `{ articleId, articleName, data: { FIELD: value } }`, or a flat `{ FIELD: value }`.
- **Slots.** Products fill the slots the page draws, in order. The demo shows each page's slots and fields under the label. To force a product into a particular slot, give it a `slot`.
- **Device (optional).**
  - `width` and `height` trigger a warning if they don't match the template.
  - `color` (`BW`, `BWR`, `BWY`, `BWRY`, `BWYRBG`, `4_COLOR`) snaps colors to the label's palette.
  - `dpi` shows the label's physical size.

## The template engine

Templates are XSLT, and browsers are removing their own XSLT engine. The player brings one: the WebAssembly build of libxslt from [xslt-polyfill](https://github.com/mfreed7/xslt_polyfill) (`player/vendor/`, BSD-3-Clause). It runs in a worker (`engine-worker.js`), so the page stays responsive while a label is drawn. In Chrome the page's Content-Security-Policy doesn't need to allow WebAssembly, unless the server sends that policy with the worker file too.

Host these together: `smart-label-player.js`, `engine-worker.js`, `vendor/` and `fonts/`.

## Two kinds of template

- **Layout Designer** templates put one finished SVG on the page. The player draws it as it is.
- **Template Builder** templates lay text out with XSL-FO boxes. The player draws those as HTML inside the SVG.

## Fonts and accuracy

On AIMS, the template measures text with a Java call that the browser doesn't have. Instead, `load()` does three things:

1. Loads the template's fonts. `fonts/fonts.css` has Montserrat and Open Sans, plus Questrial standing in for Century Gothic where that isn't installed. Add that stylesheet to your page. Layout Designer names such as `Montserrat-Regular` are mapped to the family `Montserrat`.
2. Measures each character's width in this browser.
3. Gives the template a function that uses those widths for its line-wrap checks.

If a font can't be loaded, the player falls back to a built-in Arial table. Kerning is ignored, so a line that only just fits can still break one word differently from the real label. To load other fonts from Google Fonts by name, pass `{ googleFonts: true }` to `create`.

Everything else is the template's own logic: layout, wrapping rules, fit-to-box and currency formatting. See `docs/template-format.md`.

## Try it on a tablet

`node tools/serve.js --lan` prints an address to open on the tablet. It shows the demo page.

## Check against real labels

`player/compare.html` shows AIMS's own image of each page beside the player's rendering of the same template and products. To pull a label from AIMS:

1. Copy `.aims.example.json` to `.aims.json` (git-ignored). Fill in the base URL, the company code and a token from your AIMS login (or from `tools/aims-login.ps1`).
2. Start the server with `node tools/serve.js`.
3. Open `http://localhost:8765/player/compare.html?label=<labelCode>`. The store defaults to `001`; add `&store=<store>` for another. The page pulls the label fresh from AIMS: its images, its products and its template. You can also type a code into the page.

`node tools/aims.js label <labelCode> [store]` does the same pull from the command line.

To see the other commands, run `node tools/aims.js templates`.
