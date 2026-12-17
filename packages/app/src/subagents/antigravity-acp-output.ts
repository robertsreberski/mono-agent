import { AntigravityRefusal } from "./antigravity-policy.js";

const MIB = 1024 * 1024;
const FRAME_BYTES = 16 * MIB;
const DISCOVERY_BYTES = 64 * 1024;

export class AcpOverflow extends AntigravityRefusal {}

/** Resources and advice are host literals. Never include a key, ID, diagnostic or frame excerpt. */
export function checkAcpLimit(resource: string, count: number, limit: number, unit: string, advice: string): void {
  if (count > limit) throw new AcpOverflow(`ACP ${resource} exceeded its limit (${count} ${unit} observed, maximum ${limit} ${unit}). ${advice}`);
}

// A large diff is usually a few big strings. Bound structural work *before*
// JSON.parse materializes a tree. Unlike the settings duplicate-path reporter,
// never construct a path per node or keep walking after the first duplicate.
// This pass only identifies delimiters outside strings and compares decoded
// keys per object; JSON.parse remains authoritative for the entire grammar.
function checkStructure(text: string): void {
  const stack: (Set<string> | undefined)[] = [];
  let delimiters = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      const start = i;
      while (++i < text.length && text[i] !== '"') {
        if (text[i] === "\\") i++;
      }
      let next = i + 1;
      while (next < text.length && /[ \r\n\t]/u.test(text[next]!)) next++;
      if (text[next] === ":") {
        const keys = stack.at(-1);
        if (!keys) throw new SyntaxError("Unexpected object key");
        const key = JSON.parse(text.slice(start, i + 1)) as string;
        if (keys.has(key)) throw new SyntaxError("Duplicate object key");
        keys.add(key);
      }
      continue;
    }
    if (c === "{" || c === "[") {
      stack.push(c === "{" ? new Set() : undefined);
      checkAcpLimit("JSON nesting per frame", stack.length, 64, "levels", "Request simpler tool results");
    } else if (c === "}" || c === "]") stack.pop();
    else if (c !== "," && c !== ":") continue;
    checkAcpLimit("JSON structure per frame", ++delimiters, 131_072, "delimiters", "Request smaller structured tool results");
  }
}

/** Counts all wire bytes including LF. Only one incomplete line is retained. */
export class AcpOutput {
  readonly #decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  #buffer: Buffer | undefined;
  #used = 0;
  #frames = 0;
  #bytes = 0;
  #diagnostics = 0;

  constructor(private readonly discovery: boolean) {}

  get incomplete() { return this.#used > 0; }
  get diagnostics() { return this.#diagnostics > 0; }

  discard(): void {
    this.#buffer = undefined;
    this.#used = 0;
  }

  stderr(bytes: number): void {
    this.#diagnostics += bytes;
    checkAcpLimit(this.discovery ? "discovery stderr" : "task stderr", this.#diagnostics,
      this.discovery ? 256 * 1024 : 4 * MIB, "bytes", "Check CLI diagnostics locally");
  }

  push(chunk: Buffer, receive: (frame: unknown) => void): void {
    const maximum = this.discovery ? DISCOVERY_BYTES : 128 * MIB;
    // Deliver complete prefix frames (including usage) regardless of how the
    // pipe coalesces them with an over-budget suffix.
    const data = chunk.subarray(0, maximum - this.#bytes);
    this.#bytes += chunk.length;
    for (let start = 0; start < data.length;) {
      const eol = data.indexOf(10, start);
      const end = eol < 0 ? data.length : eol;
      const size = this.#used + end - start;
      checkAcpLimit("frame", size, FRAME_BYTES, "bytes", "Request smaller edits or tool results");
      let line: Buffer;
      if (eol >= 0 && !this.#used) line = data.subarray(start, end);
      else {
        // Scan only new bytes. Geometric growth bounds total copying even
        // for single-byte fragments; never pin an incoming backing buffer.
        if (!this.#buffer || this.#buffer.length < size) {
          const grown = Buffer.allocUnsafe(Math.min(FRAME_BYTES, Math.max(size, (this.#buffer?.length ?? 2048) * 2)));
          this.#buffer?.copy(grown, 0, 0, this.#used);
          this.#buffer = grown;
        }
        data.copy(this.#buffer, this.#used, start, end);
        this.#used = size;
        if (eol < 0) break;
        line = this.#buffer.subarray(0, size);
        this.discard();
      }
      checkAcpLimit("frame count", ++this.#frames, this.discovery ? 16_384 : 131_072, "frames", "Split the task");
      const text = this.#decoder.decode(line);
      checkStructure(text);
      receive(JSON.parse(text));
      start = end + 1;
    }
    checkAcpLimit(this.discovery ? "discovery stdout" : "task stdout", this.#bytes, maximum, "bytes",
      this.discovery ? "Check the CLI model listing" : "Split the task or request shorter tool results");
  }
}
