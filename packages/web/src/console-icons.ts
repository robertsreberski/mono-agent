import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import type { WebConsoleAppearance, WebTheme } from "./contracts.js";

export const ICON_TYPES = {
  "icon.svg": "image/svg+xml",
  "icon-192.png": "image/png",
  "icon-512.png": "image/png",
  "apple-touch-icon.png": "image/png",
  "favicon.ico": "image/x-icon",
} as const;
export type ConsoleIcon = keyof typeof ICON_TYPES;

export function consoleIconVersion(appearance: WebConsoleAppearance): string {
  return createHash("sha256").update(JSON.stringify([appearance.theme, appearance.name, appearance.monogram]))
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

// 5x7 dot lettering, A–Z then 0–9. No system fonts, Unicode ambiguity or
// platform-specific glyphs. Each character has five columns and seven rows.
const GLYPHS = [
  "0E11111F111111", "1E11111E11111E", "0F10101010100F", "1E11111111111E", "1F10101E10101F", "1F10101E101010",
  "0F10101711110F", "1111111F111111", "0E04040404040E", "0702020212120C", "11121418141211", "1010101010101F",
  "111B1515111111", "11191915131311", "0E11111111110E", "1E11111E101010", "0E11111115120D", "1E11111E141211",
  "0F10100E01011E", "1F040404040404", "1111111111110E", "11111111110A04", "11111115151B11", "11110A040A1111",
  "11110A04040404", "1F01020408101F", "0E11131519110E", "040C040404040E", "0E11010204081F", "1E01010601011E",
  "02060A121F0202", "1F10101E01011E", "0E10101E11110E", "1F010204080808", "0E11110E11110E", "0E11110F01010E",
];
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const PANEL = { x: 182, y: 350, width: 148, height: 86, r: 23 };
const UNIT = 8;
const INK: RGB = [255, 255, 255];
const PLATE: RGB = [14, 16, 15];

type Dot = readonly [number, number];
function dots(monogram: string): Dot[] {
  const width = (monogram.length * 6 - 1) * UNIT;
  return [...monogram].flatMap((character, i) => {
    const glyph = GLYPHS[ALPHABET.indexOf(character)]!;
    const result: Dot[] = [];
    for (let y = 0; y < 7; y++) {
      const row = Number.parseInt(glyph.slice(2 * y, 2 * y + 2), 16);
      for (let x = 0; x < 5; x++) {
        if ((row & (16 >> x)) !== 0) result.push([256 - width / 2 + (i * 6 + x) * UNIT, 365 + y * UNIT]);
      }
    }
    return result;
  });
}

function hex(color: RGB): string {
  return `#${Buffer.from(color).toString("hex")}`;
}

function renderSvg(svg: string, theme: WebTheme, monogram?: string): string {
  const themed = svg.replace(/#([\da-f]{6})\b/giu, (_color, digits: string) => {
    const value = Number.parseInt(digits, 16);
    return hex(tint(theme, [value >> 16, value >> 8 & 255, value & 255]));
  });
  if (monogram === undefined) return themed;
  // Entire panel is inside the maskable circle (radius 0.4 × 512).
  const { x, y, width, height, r } = PANEL;
  const path = dots(monogram).map(([dx, dy]) => `M${dx} ${dy}h${UNIT}v${UNIT}h-${UNIT}z`).join("");
  return themed.replace("</svg>", `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${r}" fill="${hex(PLATE)}"/><path fill="${hex(INK)}" d="${path}"/></svg>`);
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

function renderBadge(pixels: Buffer, size: number, monogram: string): void {
  const scale = size / 512;
  const { x, y, width, height, r } = PANEL;
  const blend = (i: number, rgb: RGB, alpha: number) => {
    for (let c = 0; c < 3; c++) pixels[i + c] = Math.round(pixels[i + c]! * (1 - alpha) + rgb[c]! * alpha);
  };
  for (let py = Math.floor(y * scale); py < Math.ceil((y + height) * scale); py++) {
    for (let px = Math.floor(x * scale); px < Math.ceil((x + width) * scale); px++) {
      const sx = (px + 0.5) / scale;
      const sy = (py + 0.5) / scale;
      const dx = Math.max(x + r - sx, sx - (x + width - r), 0);
      const dy = Math.max(y + r - sy, sy - (y + height - r), 0);
      blend((py * size + px) * 3, PLATE, Math.min(1, Math.max(0, 0.5 + (r - Math.hypot(dx, dy)) * scale)));
    }
  }
  for (const [dx, dy] of dots(monogram)) {
    // Round shared boundaries once to keep neighboring bitmap dots joined.
    for (let py = Math.round(dy * scale); py < Math.round((dy + UNIT) * scale); py++) {
      for (let px = Math.round(dx * scale); px < Math.round((dx + UNIT) * scale); px++) {
        pixels.set(INK, (py * size + px) * 3);
      }
    }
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

function renderPng(source: Buffer, size: number, theme: WebTheme, monogram?: string): Buffer {
  if (theme === "evergreen" && monogram === undefined) return source;
  const pixels = decodePng(source, size);
  if (theme !== "evergreen") recolor(pixels, theme);
  if (monogram !== undefined) renderBadge(pixels, size, monogram);
  return encodePng(pixels, size);
}

export function createConsoleIcons(staticDir: string) {
  // Only current appearance renders populate this cache; preview typing cannot
  // fill it with arbitrary variants. In-flight reads belong to their own map.
  let currentKey = "";
  let cache = new Map<ConsoleIcon, Promise<Buffer | string>>();
  const svg = (theme: WebTheme, monogram?: string) => readFile(join(staticDir, "icon.svg"), "utf8")
    .then((source) => renderSvg(source, theme, monogram));
  return {
    preview: async (theme: WebTheme, monogram?: string) =>
      renderPng(await readFile(join(staticDir, "icon-192.png")), 192, theme, monogram),
    get(icon: ConsoleIcon, { theme, monogram }: WebConsoleAppearance): Promise<Buffer | string> {
      const key = `${theme}:${monogram ?? ""}`;
      if (key !== currentKey) { currentKey = key; cache = new Map(); }
      const cached = cache.get(icon);
      if (cached !== undefined) return cached;
      const pending = icon === "icon.svg" ? svg(theme, monogram) : readFile(join(staticDir, icon)).then((source) => {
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
