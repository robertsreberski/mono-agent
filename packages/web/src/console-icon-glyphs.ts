import { readFile } from "node:fs/promises";
import { inflateSync } from "node:zlib";

export const CONSOLE_GLYPHS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
export const GLYPH_HEIGHT = 120;
export const GLYPH_MAX_WIDTH = 104;
const ATLAS_URL = new URL("../assets/console-icons/monogram-alpha-v1.bin", import.meta.url);

export interface ConsoleIconGlyph {
  readonly width: number;
  readonly top: number;
  readonly end: number;
  readonly alpha: Buffer;
}

let atlas: Promise<ReadonlyMap<string, ConsoleIconGlyph>> | undefined;

/** Read the packaged atlas once. No user-supplied image or font is decoded. */
export function loadConsoleIconGlyphs(): Promise<ReadonlyMap<string, ConsoleIconGlyph>> {
  return atlas ??= readFile(ATLAS_URL).then((source) => {
    // One byte of horizontal crop width per glyph, then contiguous alpha masks
    // in the same order. Their shared height preserves the font baseline.
    const count = CONSOLE_GLYPHS.length;
    const data = inflateSync(source, { maxOutputLength: count * (1 + GLYPH_MAX_WIDTH * GLYPH_HEIGHT) });
    let offset = count;
    const glyphs = new Map<string, ConsoleIconGlyph>();
    for (let i = 0; i < count; i++) {
      const width = data[i];
      if (width === undefined || width < 1 || width > GLYPH_MAX_WIDTH) throw new Error("Invalid console glyph width.");
      const end = offset + width * GLYPH_HEIGHT;
      if (end > data.length) throw new Error("Incomplete console glyph atlas.");
      const alpha = data.subarray(offset, end);
      const firstInk = alpha.findIndex((value) => value !== 0);
      if (firstInk < 0) throw new Error("Empty console glyph.");
      let lastInk = alpha.length - 1;
      while (alpha[lastInk] === 0) lastInk--;
      glyphs.set(CONSOLE_GLYPHS[i]!, { width, top: Math.floor(firstInk / width), end: Math.floor(lastInk / width) + 1, alpha });
      offset = end;
    }
    if (offset !== data.length) throw new Error("Invalid console glyph atlas length.");
    return glyphs;
  });
}
