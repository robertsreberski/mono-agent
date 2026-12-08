import { readFile, writeFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";
import { chromium } from "playwright";
import { CONSOLE_GLYPHS, GLYPH_HEIGHT, GLYPH_MAX_WIDTH } from "../../src/console-icon-glyphs.ts";

const font = await readFile(new URL("../../assets/pdf-fonts/NotoSans-Bold.ttf", import.meta.url));
const output = new URL("../../assets/console-icons/monogram-alpha-v1.bin", import.meta.url);
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const glyphs = await page.evaluate(async ({ glyphs, fontBase64, height, maxWidth }) => {
    const font = new FontFace("Atlas Bold", `url(data:font/ttf;base64,${fontBase64})`, { weight: "700" });
    document.fonts.add(await font.load());
    const canvas = new OffscreenCanvas(maxWidth, height);
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.font = "700 96px 'Atlas Bold'";
    context.textBaseline = "alphabetic";
    return [...glyphs].map((glyph) => {
      context.clearRect(0, 0, maxWidth, height);
      context.fillText(glyph, 5 + Math.ceil(context.measureText(glyph).actualBoundingBoxLeft), 83);
      const { data } = context.getImageData(0, 0, maxWidth, height);
      let left = maxWidth, right = -1;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < maxWidth; x++) {
          if (data[(y * maxWidth + x) * 4 + 3] !== 0) {
            if (y === 0 || y === height - 1) throw new Error(`Vertically clipped glyph ${glyph}`);
            left = Math.min(left, x);
            right = Math.max(right, x);
          }
        }
      }
      if (right < left || left === 0 || right === maxWidth - 1) throw new Error(`Empty or clipped glyph ${glyph}`);
      const alpha = [];
      for (let y = 0; y < height; y++) {
        for (let x = left; x <= right; x++) alpha.push(data[(y * maxWidth + x) * 4 + 3]);
      }
      return { width: right - left + 1, alpha };
    });
  }, { glyphs: CONSOLE_GLYPHS, fontBase64: font.toString("base64"), height: GLYPH_HEIGHT, maxWidth: GLYPH_MAX_WIDTH });
  const widths = Buffer.from(glyphs.map(({ width }) => width));
  const raw = Buffer.concat([widths, ...glyphs.map(({ alpha }) => Buffer.from(alpha))]);
  await writeFile(output, deflateSync(raw, { level: 9 }));
  console.log(`Generated ${glyphs.length} alpha glyphs from Noto Sans Bold (${raw.length} bytes before compression).`);
} finally {
  await browser.close();
}
