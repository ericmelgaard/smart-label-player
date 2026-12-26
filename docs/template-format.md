# AIMS template format (from template_data_response.json)

The response is `{ "template": "<base64>", "responseCode", "responseMessage" }`. Decoded, the template is a Layout Designer XSL (~590 KB, 4 pages, 400×300 px).

## Structure
- XSLT `version="1.1"`, run by Xalan-J on AIMS. Namespaces: `ext` (EXSLT common, `node-set()`), `svg`, and `dgext` = `xalan://com.diatoz.graphics.GraphicsUtils`.
- One template per page: `match="articles[@page=N]"`. **Input:** `<articles page="N"><article index="i"><data><FIELD>…`.
- Output is XSL-FO in name only. It is one absolutely positioned `fo:block-container` holding **one inline SVG** of the whole label. Rendering = pull out the `<svg>` and draw it. **Template Builder templates differ:** a second `fo:block-container` holds the text, laid out with XSL-FO, which the player draws as HTML.
- Data fields are top-level variables, e.g. `item_name_1_1 = articles/article[@index=1]/data/ITEM_NAME`.
- **Don't trust the variable names for page or slot.** In the sample, page 3 declares `item_name_3_1` but never draws it, and page 4 draws slot 1 through `item_name_3_1`. The player finds a page's slots by looking at which data variables its template actually references.
- Text fields call the named template `wordwrap`. It takes the box size, font, alignment, currency formatting and fit-to-box options. Its helper templates are `charwrap`, `fit_text`, `addCurrencySign`, `divFormat`, and others.

## Things a non-Xalan engine must handle
1. **`dgext:getTextWidth(letterSpacing, text, fontFamily, fontWeight, fontStyle, fontSize)`.** This Java extension appears 692 times and drives word-wrap and fit-to-box. A replacement must measure text with the same font metrics, or line breaks will differ.
2. **Java float literals**, both whole values like `select="1.0f"` and inside expressions like `test="$fontWeight = 2.0f"`. Xalan accepts them; standard XPath does not. Strip the `f` before compiling. A browser fails silently on these: `transformToDocument` just returns null.
3. `ext:node-set()` (EXSLT). Browsers and .NET support it.
4. **Duplicate global variables.** The Layout Designer can declare the same top-level variable several times. For example, CHARTWELLS_NFC_TEST_4_2 declares `nfc_data_2_1` four times, once for each page that shows the NFC code. Xalan accepts this and uses the last copy. A browser rejects the whole template, and every page then renders nothing. The player keeps only the last copy.

## Proven so far
- `tools/run_xsl.ps1` runs the template in .NET XslCompiledTransform. It replaces `getTextWidth` with a System.Drawing stand-in and strips the float literals. Page 1 renders correctly with sample data: `samples/out_page1.svg`.
- `player/smart-label-player.js` runs the template with libxslt in a worker. It turns each `getTextWidth` call into an EXSLT function (`func:function`) that adds up per-character widths, measured with canvas from the template's fonts. Kerning is ignored.
- **Checked against real AIMS images (2026-10-28, `player/compare.html`).**
  - Labels: 0BC53FA5759A (4.2", Montserrat), 0C4526AE789B (7.5", Montserrat, 6 products) and 0BC70E82759F (4.2", Open Sans).
  - Layout, positions, icons and line breaks match on every page. The one difference is that AIMS images are dithered to the label's palette.
  - With the earlier Arial-only estimate, "OCTOBER 24TH TEST" wrapped in the player but not on AIMS, because the estimate was about 4% too wide for Montserrat bold caps. Measuring the real fonts fixed it.
- **Checked again (2026-12-25) after the engine change:** 16 labels, both kinds of template. By eye, the pages looked at have the same layout and line breaks as the AIMS images.
- **AIMS keeps old page images.** `labels/detail` can return images for more pages than the current template has, left over from a template assigned earlier (e.g. OVERNIGHT: 3 pages, 5 images).
- **Font names.** Layout Designer uses font-file names such as `Montserrat-Regular` in `font-family`. The weight can be in the name, the `fontWeight` parameter (1.0 regular, 2.0 bold), or both.
