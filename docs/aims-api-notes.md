# AIMS SaaS API — notes for the Smart Label Player

Source: AIMS SaaS OpenAPI 3.0.3 spec (v2.x), pasted 2026-10-28. Only the parts that affect the player are kept here.
Base server: `/common`. All calls need `Authorization: Bearer <token>`. Some also need an `x-csrf-token` header.

## Getting templates

| Call | Use for the player |
|---|---|
| `GET /api/v2/common/templates?company=&name=&width=&height=&color=` | Lists templates with `templateName`, `labelType`, `width`, `height`, `color` (BW, BWR, BWY, BWRY…), `dithering`, `version`. This gives the label canvas size and palette. |
| `GET /api/v2/common/templates/download?company=&version=&fileType=XSL\|JSON` (header `templateName`) | Returns `{ "template": "<base64>" }`. The spec says the response is `templateResponseHistory`, but the real response (see 5e33bfef…jpg) is a single `template` field. **XSL** = XSLT 1.0 → XSL-FO. **JSON** = the Layout Designer JSON. Builder exports embed the full builder settings in it (`sltbSettings`). |
| `GET /api/v2/common/templates/labelCode?labelCode=` | Lists the templates that fit a given physical label. |
| `GET /api/v2/common/templates/download/all` | Zip URL of every template. Useful for bulk caching. |
| `POST/PUT /api/v2/common/templates` | Upload body: `data` = base64 XSL, `jsonData` = base64 JSON, plus `width`, `height`, `color` and `dithering`. |

## Article data (the player's input)

The shape is the same everywhere (`getArticlesArray`, `labelImagePush.articleList`, `previewTempaltePOST.previewArticles`):

```json
{ "index": 1, "articleId": "B100001", "articleName": "…", "nfcUrl": "…",
  "data": { "ITEM_NAME": "…", "LIST_PRICE": "4.99", "CALORIES": "310", … } }
```

- **Article fields:** `GET /api/v2/common/articles/data` (data keys) and `GET /api/v2/common/articles/upload/format`. Example keys include `ITEM_NAME`, `LIST_PRICE`, `UNIT_PRICE`, `SALE_PRICE`, `CATEGORY1-5`, `ETC_0-9` and `NFC_URL`.
- **Article details:** `GET /api/v2/common/config/article/info?articleIdsList=` (max 50), which takes `filter`.
- **Article order on a label:** `GET /api/v2/common/labels/link?labelCode=` returns `assignList[].articleIndex` (0, 1, 2…). This is the `n` in `articles/article[@index=n]/data/FIELD` that the XSL reads.
- **Assigning a template:** `POST /api/v2/common/labels/link` sets `articleIdList` + `templateName` per `labelCode`. It also carries `addInfo1-5` and `arrow`, which the template may read.

## Label hardware / pages

- `GET /api/v2/common/labels/type/info?labelCode=` returns `displayWidth`, `displayHeight`, `totalPage` (up to 10), `colorType` and `color` (e.g. BWR).
- Each label holds up to 10 pages. `POST /labels/page` switches the displayed page; `/labels/schedule` sets the `displayPage` timetable. Dayparts in the builder map onto these pages.
- `GET /api/v2/common/labels/detail?label=` returns `currentImage[]` (one per page index) with `content` = **URL of the actual rendered PNG**. This is the ground truth to diff the player against.

## Server-side rendering hints

- Schemas `previewTempaltePOST` / `previewTempalteApiResponse` exist: POST `{ template, previewArticles[] }` → `previewResponse[].content` = base64 PNG per page. **No path is listed in this spec for it**, so it may live on another service or be dashboard-only. Ask SoluM.
- `PUT /labels/image/dither/preview` returns AIMS's dither of an image (optAlgType 1 STANDARD, 2 SHARP, 3 SMOOTH).
- `POST /api/v2/common/labels/image` / `/api/v1/labels/contents/image` push a finished base64 image to a page (Image Push). The player could produce that image.

## Things AIMS does that the player may need to copy

- **Fonts:** the `uploadLdFontsCss` / `getFonts` schemas show Layout Designer fonts are served as a CSS file. Load the same file so text metrics match.
- **Currency formatting:** `customerCurrencyInformation`, which sets currency sign position, decimal size ratios and offsets.
- **JS code snippets:** the `jsCodeSnippets` feature (`functionDefination` base64) changes product data before rendering, for example `convertToLowerCase`.
- **Template mapping:** conditions (`targetField` / `checkMethod` / `expectedValue`) pick the template group per article.

## Auth

- `POST /api/v2/token` (username/password, Azure AD B2C) returns `access_token` (1 h) + `refresh_token`. `POST /api/v3/{company}/auth/token/refresh` renews it.
- **Never put these tokens in an embedded browser player.** Any live AIMS calls must go through our backend or a proxy.
