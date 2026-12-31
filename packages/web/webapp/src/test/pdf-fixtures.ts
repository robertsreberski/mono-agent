/**
 * Real PDFs for the browser suite, written here rather than committed: a
 * twelve-page report, a long one, one with a landscape page, a locked one, a
 * damaged one and a scan. The fonts are the standard Helvetica pair, which a
 * PDF names without embedding, so pdf.js fetches its standard font data. The
 * scan is a JPEG 2000 image (`pdf/scan.j2k`, made with OpenJPEG from a
 * synthetic picture), which pdf.js decodes with its JavaScript decoder.
 * All text is invented.
 */

interface FixtureImage {
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
}

export interface FixturePage {
  /** In points; A4 portrait is 595 by 842. */
  readonly width: number;
  readonly height: number;
  /** The page's content stream. Fonts `/F1` (Helvetica) and `/F2` (Helvetica-Bold); a scan is `/Scan`. */
  readonly content: string;
  readonly scan?: FixtureImage;
  /** A page tree entry whose one page is an object the file does not have, so this page cannot be read. */
  readonly broken?: boolean;
  /** `/Rotate`, in degrees. */
  readonly rotate?: 90 | 180 | 270;
}

const encoder = new TextEncoder();

/** A PDF string literal. */
const text = (value: string): string => `(${value.replace(/[\\()]/gu, (match) => `\\${match}`)})`;

/** `BT … ET` for one line of text at `x`, `y`. */
export const line = (x: number, y: number, size: number, value: string, bold = false): string =>
  `BT /${bold ? "F2" : "F1"} ${size} Tf ${x} ${y} Td ${text(value)} Tj ET`;

const hex = (bytes: readonly number[]): string => bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("");

/**
 * Writes `pages` as a PDF. `locked` adds the standard security handler with a
 * user password, so pdf.js asks for one and opens nothing.
 */
export function pdfFile(pages: readonly FixturePage[], { locked = false }: { readonly locked?: boolean } = {}): Uint8Array {
  const objects: (string | Uint8Array)[][] = [];
  const add = (...parts: (string | Uint8Array)[]): number => objects.push(parts);
  const stream = (dictionary: string, body: Uint8Array): (string | Uint8Array)[] =>
    [`<< ${dictionary} /Length ${body.byteLength} >>\nstream\n`, body, "\nendstream"];
  const catalog = add("");
  const tree = add("");
  const regular = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const bold = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
  const kids: number[] = [];
  for (const page of pages) {
    if (page.broken === true) {
      kids.push(add("<< /Type /Pages /Kids [9998 0 R] /Count 1 >>"));
      continue;
    }
    const image = page.scan === undefined ? undefined : add(...stream(
      `/Type /XObject /Subtype /Image /Width ${page.scan.width} /Height ${page.scan.height} /Filter /JPXDecode`,
      page.scan.bytes,
    ));
    const content = add(...stream("", encoder.encode(page.content)));
    const resources = `/Font << /F1 ${regular} 0 R /F2 ${bold} 0 R >>${image === undefined ? "" : ` /XObject << /Scan ${image} 0 R >>`}`;
    kids.push(add(`<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 ${page.width} ${page.height}]${page.rotate === undefined ? "" : ` /Rotate ${page.rotate}`} /Resources << ${resources} >> /Contents ${content} 0 R >>`));
  }
  objects[catalog - 1] = [`<< /Type /Catalog /Pages ${tree} 0 R >>`];
  objects[tree - 1] = [`<< /Type /Pages /Kids [${kids.map((kid) => `${kid} 0 R`).join(" ")}] /Count ${kids.length} >>`];
  // Owner and user keys that match no password: the empty one included.
  const encrypt = locked
    ? add(`<< /Filter /Standard /V 1 /R 2 /O <${hex(Array.from({ length: 32 }, (_, index) => (index * 37 + 11) % 256))}> /U <${hex(Array.from({ length: 32 }, (_, index) => (index * 53 + 7) % 256))}> /P -44 >>`)
    : undefined;

  const chunks: Uint8Array[] = [];
  let offset = 0;
  const write = (part: string | Uint8Array) => {
    const bytes = typeof part === "string" ? encoder.encode(part) : part;
    chunks.push(bytes);
    offset += bytes.byteLength;
  };
  write("%PDF-1.7\n%\u00e2\u00e3\n");
  const offsets: number[] = [];
  objects.forEach((parts, index) => {
    offsets.push(offset);
    write(`${index + 1} 0 obj\n`);
    for (const part of parts) write(part);
    write("\nendobj\n");
  });
  const xref = offset;
  write(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`);
  for (const at of offsets) write(`${String(at).padStart(10, "0")} 00000 n \n`);
  const id = `<${hex(Array.from({ length: 16 }, (_, index) => index * 17))}>`;
  write(`trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R${encrypt === undefined ? "" : ` /Encrypt ${encrypt} 0 R /ID [${id} ${id}]`} >>\nstartxref\n${xref}\n%%EOF\n`);
  const file = new Uint8Array(offset);
  let at = 0;
  for (const chunk of chunks) {
    file.set(chunk, at);
    at += chunk.byteLength;
  }
  return file;
}

const A4 = { width: 595, height: 842 } as const;

/** Page 1 of the report: a coloured header, a summary, a bar chart and next steps. */
function reportCover(): string {
  const bars = [118, 120, 122, 121, 124, 126, 228];
  return [
    "0.141 0.455 0.384 rg 0 742 595 100 re f",
    "1 1 1 rg",
    line(48, 792, 26, "Search performance", true),
    line(48, 766, 12, "Quarterly report - Northwind Example"),
    "0.1 0.1 0.1 rg",
    line(48, 700, 15, "Summary", true),
    line(48, 678, 11, "Release 0.44 doubled search latency. The new ranking step runs before the cache lookup,"),
    line(48, 662, 11, "so every query pays for it. Rolling it back takes one day. Caching rank scores takes four"),
    line(48, 646, 11, "days and keeps the better results."),
    ...bars.map((height, index) => `${index === bars.length - 1 ? "0.643 0.251 0.231" : "0.141 0.455 0.384"} rg ${60 + index * 70} 360 44 ${height} re f`),
    "0.35 0.35 0.35 rg",
    ...bars.map((_, index) => line(70 + index * 70, 344, 9, `0.${38 + index}`)),
    "0.1 0.1 0.1 rg",
    line(48, 290, 15, "Next steps", true),
    line(60, 268, 11, "- Move ranking behind the cache"),
    line(60, 252, 11, "- Measure again on Friday"),
    line(60, 236, 11, "- Decide on the rollback"),
  ].join("\n");
}

function reportPage(number: number): string {
  return [
    "0.1 0.1 0.1 rg",
    line(48, 780, 18, `Section ${number}`, true),
    ...Array.from({ length: 30 }, (_, index) => line(48, 748 - index * 22, 11,
      index === 0 ? `Findings for page ${number}: latency by region and release.`
        : `Line ${index + 1} of section ${number}. Median and tail latency stayed within the target band.`)),
    "0.45 0.45 0.45 rg",
    line(280, 36, 9, `${number}`),
  ].join("\n");
}

/** A report of `count` pages whose first page is the cover above. */
export function reportPdf(count = 12): Uint8Array {
  return pdfFile(Array.from({ length: count }, (_, index) => ({ ...A4, content: index === 0 ? reportCover() : reportPage(index + 1) })));
}

/** Portrait, landscape, portrait. */
export function landscapePdf(): Uint8Array {
  return pdfFile([
    { ...A4, content: reportPage(1) },
    { width: 842, height: 595, content: ["0.141 0.455 0.384 rg 48 120 746 360 re f", "1 1 1 rg", line(80, 420, 28, "A wide page", true)].join("\n") },
    { ...A4, content: reportPage(3) },
  ]);
}

/** A four-page report whose page 3 cannot be read. */
export function brokenPagePdf(): Uint8Array {
  return pdfFile([1, 2, 3, 4].map((number) => ({ ...A4, content: reportPage(number), broken: number === 3 })));
}

/** A report whose first page is turned a quarter, as a scanner may leave it. */
export function rotatedPdf(): Uint8Array {
  return pdfFile([{ ...A4, content: reportPage(1), rotate: 90 }, { ...A4, content: reportPage(2) }]);
}

/** A till receipt: one page 100 points wide and 20000 long. */
export function receiptPdf(): Uint8Array {
  const lines = Array.from({ length: 40 }, (_, index) => line(8, 19980 - index * 14, 8, index === 0 ? "Example Market" : `Item ${index}  ${(index * 1.25).toFixed(2)}`, index === 0));
  return pdfFile([{ width: 100, height: 20000, content: ["0.1 0.1 0.1 rg", ...lines].join("\n") }]);
}

/** A report nobody can open without its password. */
export function lockedPdf(): Uint8Array {
  return pdfFile([{ ...A4, content: reportPage(1) }], { locked: true });
}

/** A PDF header and then nothing a reader can use. */
export function damagedPdf(): Uint8Array {
  return encoder.encode("%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R\nthis file stops here");
}

/** One page holding a scanned JPEG 2000 picture, 360 by 240 pixels. */
export function scanPdf(scan: Uint8Array): Uint8Array {
  return pdfFile([{
    width: 432,
    height: 288,
    content: "q 432 0 0 288 0 0 cm /Scan Do Q",
    scan: { bytes: scan, width: 360, height: 240 },
  }]);
}
