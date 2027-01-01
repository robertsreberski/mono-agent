import { crc32, deflateSync } from "node:zlib";
import { OPS } from "pdfjs-dist/legacy/build/pdf.mjs";

// Current PDF.js uses paintImageXObject for both PNG and JPEG. Recognize the
// separate legacy JPEG operator too, when exposed by the installed version.
const jpegOperator = (OPS as Readonly<Record<string, number | undefined>>).paintJpegXObject;
export const isPdfImageOperator = (operator: number): boolean =>
  operator === OPS.paintImageXObject || (jpegOperator !== undefined && operator === jpegOperator);

/** Normalize PDF.js CSS-hex or byte RGB operands to one explicit representation. */
export function pdfRgbColor(operands: readonly unknown[]): number[] {
  const first = operands[0];
  if (typeof first === "string" && /^#[\da-f]{6}$/iu.test(first)) {
    return [1, 3, 5].map((offset) => Number.parseInt(first.slice(offset, offset + 2), 16));
  }
  const values = Array.isArray(first) || first instanceof Uint8Array || first instanceof Uint8ClampedArray
    ? Array.from(first as ArrayLike<unknown>) : [...operands];
  if (values.length === 3 && values.every((value) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 255)) return values as number[];
  throw new Error("Unexpected PDF.js RGB operands");
}

/** An RGB PNG whose every row has one colour, except the rows `busy` marks, which alternate. */
export function stripedPng(width: number, height: number, busy: (row: number) => boolean, filter = 0): Buffer {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const start = y * (width * 3 + 1);
    raw[start] = filter;
    for (let x = 0; x < width; x++) {
      const value = busy(y) && x % 2 === 1 ? 30 : 245;
      // Filter 1 (Sub) stores differences from the pixel on the left.
      const left = x > 0 ? (busy(y) && (x - 1) % 2 === 1 ? 30 : 245) : 0;
      for (let c = 0; c < 3; c++) raw[start + 1 + x * 3 + c] = filter === 1 ? (value - left) & 0xff : value;
    }
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
