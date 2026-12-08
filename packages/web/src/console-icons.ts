import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import type { WebConsoleAppearance, WebTheme } from "./contracts.js";
import { GLYPH_HEIGHT, loadConsoleIconGlyphs, type ConsoleIconGlyph } from "./console-icon-glyphs.js";

export const ICON_TYPES = {
  "icon.svg": "image/svg+xml",
  "icon-192.png": "image/png",
  "icon-512.png": "image/png",
  "apple-touch-icon.png": "image/png",
  "favicon.ico": "image/x-icon",
} as const;
export type ConsoleIcon = keyof typeof ICON_TYPES;

export function consoleIconVersion(appearance: WebConsoleAppearance): string {
  return createHash("sha256").update(JSON.stringify(["woven-ink-v2", appearance.theme, appearance.name, appearance.monogram]))
    .digest("hex").slice(0, 16);
}

type RGB = readonly [number, number, number];

// A linear channel map preserves the original highlights, darks and edge
// coverage; the same map is applied to SVG paint and its shipped raster art.
function tint(theme: WebTheme, [r, g, b]: RGB): RGB {
  switch (theme) {
    case "evergreen": return [r, g, b];
    case "ocean": return [b, r, g];
    case "plum": return [r, b, g];
    case "terracotta": return [g, Math.round((r + b) / 2), b];
  }
}

function hex(color: RGB): string {
  return `#${Buffer.from(color).toString("hex")}`;
}

// Keep the scalable mark font-free. Only badge-capable raster sizes are
// advertised in the install manifest, so installers never choose an unbadged SVG.
function renderSvg(svg: string, theme: WebTheme): string {
  return svg.replace(/#([\da-f]{6})\b/giu, (_color, digits: string) => {
    const value = Number.parseInt(digits, 16);
    return hex(tint(theme, [value >> 16, value >> 8 & 255, value & 255]));
  });
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// Only the checked-in Woven Thread PNGs are inputs: opaque 8-bit RGB,
// noninterlaced, square and fixed dimensions. Never decode uploaded icons.
function decodePng(png: Buffer, size: number): Buffer {
  if (!png.subarray(0, 8).equals(PNG_SIGNATURE) || png.readUInt32BE(16) !== size || png.readUInt32BE(20) !== size
    || !png.subarray(24, 29).equals(Buffer.from([8, 2, 0, 0, 0]))) throw new Error("Unexpected console raster format.");
  const idat: Buffer[] = [];
  for (let i = 8; i + 12 <= png.length;) {
    const length = png.readUInt32BE(i);
    if (png.toString("ascii", i + 4, i + 8) === "IDAT") idat.push(png.subarray(i + 8, i + 8 + length));
    i += 12 + length;
  }
  const stride = size * 3;
  const bytes = inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * size });
  if (bytes.length !== (stride + 1) * size) throw new Error("Unexpected console raster length.");
  const pixels = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y++) {
    const start = y * (stride + 1);
    const filter = bytes[start]!;
    if (filter > 4) throw new Error("Unexpected console raster filter.");
    for (let x = 0; x < stride; x++) {
      const i = y * stride + x;
      const left = x < 3 ? 0 : pixels[i - 3]!;
      const above = y === 0 ? 0 : pixels[i - stride]!;
      const corner = x < 3 || y === 0 ? 0 : pixels[i - stride - 3]!;
      const adjustment = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? above
        : filter === 3 ? (left + above) >> 1 : paeth(left, above, corner);
      pixels[i] = bytes[start + 1 + x]! + adjustment;
    }
  }
  return pixels;
}

function paeth(left: number, above: number, corner: number): number {
  const p = left + above - corner;
  const a = Math.abs(p - left), b = Math.abs(p - above), c = Math.abs(p - corner);
  return a <= b && a <= c ? left : b <= c ? above : corner;
}

function pngChunk(type: string, body: Buffer): Buffer {
  const data = Buffer.alloc(12 + body.length);
  data.writeUInt32BE(body.length);
  data.write(type, 4, "ascii");
  body.copy(data, 8);
  data.writeUInt32BE(crc32(data.subarray(4, -4)), data.length - 4);
  return data;
}

function encodePng(pixels: Buffer, size: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2;
  const stride = size * 3;
  const rows = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    const start = y * (stride + 1);
    rows[start] = 1; // PNG Sub filter: preserve small differences between adjacent pixels.
    for (let x = 0; x < stride; x++) {
      const i = y * stride + x;
      rows[start + 1 + x] = pixels[i]! - (x < 3 ? 0 : pixels[i - 3]!);
    }
  }
  return Buffer.concat([PNG_SIGNATURE, pngChunk("IHDR", header), pngChunk("IDAT", deflateSync(rows)), pngChunk("IEND", Buffer.alloc(0))]);
}

function recolor(pixels: Buffer, theme: WebTheme): void {
  for (let i = 0; i < pixels.length; i += 3) pixels.set(tint(theme, [pixels[i]!, pixels[i + 1]!, pixels[i + 2]!]), i);
}

const INK: RGB = [248, 249, 246];
const THREAD: RGB = [197, 231, 72];
const GLYPH_SCALE = 0.91;
const GLYPH_GAP = 9;
const clampCoverage = (value: number): number => Math.min(1, Math.max(0, value));

// Integrate the source mask over the exact footprint of one destination
// pixel. The alpha coverage survives even when 3+ atlas pixels become one on
// the Apple touch icon. The stretched glyph is never thresholded to 1 bit.
function glyphCoverage(glyph: ConsoleIconGlyph, x: number, y: number, scale: number): number {
  const xEnd = x + 1 / scale;
  const yEnd = y + 1 / scale;
  let coverage = 0;
  for (let row = Math.max(0, Math.floor(y)); row < Math.min(GLYPH_HEIGHT, yEnd); row++) {
    const dy = Math.min(row + 1, yEnd) - Math.max(row, y);
    for (let column = Math.max(0, Math.floor(x)); column < Math.min(glyph.width, xEnd); column++) {
      const dx = Math.min(column + 1, xEnd) - Math.max(column, x);
      coverage += glyph.alpha[row * glyph.width + column]! * dx * dy;
    }
  }
  return clampCoverage(coverage * scale ** 2 / 255);
}

function renderBadge(pixels: Buffer, size: number, glyphs: readonly ConsoleIconGlyph[], theme: WebTheme): void {
  const scale = size / 512;
  const firstRow = Math.min(...glyphs.map((glyph) => glyph.top));
  const endRow = Math.max(...glyphs.map((glyph) => glyph.end));
  // Fit descending capitals like J and Q without cropping or shifting their baseline relative to the other letter.
  const glyphUnits = Math.min(GLYPH_SCALE, 74 / (endRow - firstRow));
  const textWidth = glyphs.reduce((sum, glyph) => sum + glyph.width * glyphUnits, (glyphs.length - 1) * GLYPH_GAP);
  const width = Math.max(94, textWidth + 26);
  const centerX = 256, centerY = 390, height = 88, radius = 23;
  // The widest two-letter plate remains inside the 204.8px maskable radius.
  // The bottom placement is below the weave crossings, across the pillar feet.
  const minX = Math.floor((centerX - width / 2 - 1) * scale);
  const maxX = Math.ceil((centerX + width / 2 + 1) * scale);
  const minY = Math.floor((centerY - height / 2 - 1) * scale);
  const maxY = Math.ceil((centerY + height / 2 + 1) * scale);
  const edge = tint(theme, THREAD);
  const blend = (i: number, rgb: RGB, alpha: number) => {
    for (let c = 0; c < 3; c++) pixels[i + c] = Math.round(pixels[i + c]! * (1 - alpha) + rgb[c]! * alpha);
  };
  for (let py = minY; py < maxY; py++) {
    const sy = (py + 0.5) / scale;
    const shade = Math.round(14 * clampCoverage((centerY + height / 2 - sy) / height));
    const plate = tint(theme, [13 + shade, 15 + shade, 12 + shade]);
    for (let px = minX; px < maxX; px++) {
      const sx = (px + 0.5) / scale;
      const dx = Math.abs(sx - centerX) - (width / 2 - radius);
      const dy = Math.abs(sy - centerY) - (height / 2 - radius);
      const dist = Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - radius;
      const outer = clampCoverage(0.5 - dist * scale);
      const inner = clampCoverage(0.5 - (dist + 3) * scale);
      const i = (py * size + px) * 3;
      blend(i, plate, outer * 0.96);
      blend(i, edge, (outer - inner) * 0.48);
    }
  }
  const glyphScale = scale * glyphUnits;
  const top = centerY * scale - (firstRow + endRow) * glyphScale / 2;
  let left = (centerX - textWidth / 2) * scale;
  for (const glyph of glyphs) {
    for (let py = Math.floor(top + glyph.top * glyphScale); py < Math.ceil(top + glyph.end * glyphScale); py++) {
      for (let px = Math.floor(left); px < Math.ceil(left + glyph.width * glyphScale); px++) {
        const alpha = glyphCoverage(glyph, (px - left) / glyphScale, (py - top) / glyphScale, glyphScale);
        if (alpha > 0) blend((py * size + px) * 3, INK, alpha);
      }
    }
    left += glyph.width * glyphScale + GLYPH_GAP * scale;
  }
}

// The checked-in favicon contains 32-bit Windows DIBs. Tint their BGR pixels
// in place, preserving each size, the original antialias coverage, and masks.
function tintFavicon(source: Buffer, theme: WebTheme): Buffer {
  const ico = Buffer.from(source);
  if (ico.readUInt32LE(0) !== 0x00010000) throw new Error("Unexpected console favicon format.");
  for (let n = 0; n < ico.readUInt16LE(4); n++) {
    const entry = 6 + 16 * n;
    const width = ico[entry]!;
    const height = ico[entry + 1]!;
    const header = ico.readUInt32LE(entry + 12);
    const pixels = header + 40;
    const end = pixels + width * height * 4;
    if (end > ico.length || ico.readUInt32LE(header) !== 40 || ico.readUInt16LE(header + 14) !== 32
      || ico.readUInt32LE(header + 16) !== 0) throw new Error("Unexpected console favicon bitmap.");
    for (let i = pixels; i < end; i += 4) {
      const [r, g, b] = tint(theme, [ico[i + 2]!, ico[i + 1]!, ico[i]!]);
      ico[i] = b; ico[i + 1] = g; ico[i + 2] = r;
    }
  }
  return ico;
}

async function renderPng(source: Buffer, size: number, theme: WebTheme, monogram?: string): Promise<Buffer> {
  if (theme === "evergreen" && monogram === undefined) return source;
  const pixels = decodePng(source, size);
  if (theme !== "evergreen") recolor(pixels, theme);
  if (monogram !== undefined) {
    const atlas = await loadConsoleIconGlyphs();
    renderBadge(pixels, size, [...monogram].map((glyph) => atlas.get(glyph)!), theme);
  }
  return encodePng(pixels, size);
}

export function createConsoleIcons(staticDir: string) {
  // Only current appearance renders populate this cache; preview typing cannot
  // fill it with arbitrary variants. In-flight reads belong to their own map.
  let currentKey = "";
  let cache = new Map<ConsoleIcon, Promise<Buffer | string>>();
  const svg = (theme: WebTheme) => readFile(join(staticDir, "icon.svg"), "utf8")
    .then((source) => renderSvg(source, theme));
  return {
    preview: async (theme: WebTheme, monogram?: string) =>
      renderPng(await readFile(join(staticDir, "icon-192.png")), 192, theme, monogram),
    get(icon: ConsoleIcon, { theme, monogram }: WebConsoleAppearance): Promise<Buffer | string> {
      const key = `${theme}:${monogram ?? ""}`;
      if (key !== currentKey) { currentKey = key; cache = new Map(); }
      const cached = cache.get(icon);
      if (cached !== undefined) return cached;
      const pending = icon === "icon.svg" ? svg(theme) : readFile(join(staticDir, icon)).then((source) => {
        if (icon === "favicon.ico") return theme === "evergreen" ? source : tintFavicon(source, theme);
        const size = icon === "icon-192.png" ? 192 : icon === "icon-512.png" ? 512 : 180;
        return renderPng(source, size, theme, monogram);
      });
      const local = cache;
      local.set(icon, pending);
      void pending.catch(() => local.delete(icon));
      return pending;
    },
  };
}
