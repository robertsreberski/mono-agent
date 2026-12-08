# Console icon monograms

`monogram-alpha-v1.bin` is the anti-aliased alpha atlas for A–Z and 0–9.
It is generated from `../pdf-fonts/NotoSans-Bold.ttf`, licensed under the SIL
Open Font License 1.1 in [`../pdf-fonts/LICENSE`](../pdf-fonts/LICENSE).

With the webapp’s pinned Playwright Chromium installed, regenerate from the
repository root:

```bash
node packages/web/webapp/scripts/generate-console-icon-glyphs.mjs
```

The zlib stream contains one crop width byte per glyph followed by each
row-major 8-bit alpha mask. All masks share a height and baseline. The shipped
server reads only this atlas; it does not load Chromium or rasterize fonts.
