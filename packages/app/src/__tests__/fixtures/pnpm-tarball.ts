import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

/**
 * Fictional npm package tarballs for the pnpm provisioning tests: a minimal
 * ustar writer (plus pax for long names) so archives with safe and unsafe
 * members can be built without any registry. Nothing here is real pnpm.
 */
export interface TarMember {
  readonly path: string;
  readonly data?: string | Buffer;
  /** ustar type flag: "0" file (default), "5" directory, "1" hard link, "2" symlink, "3"/"4" devices, "6" FIFO. */
  readonly type?: string;
  readonly mode?: number;
  readonly linkname?: string;
}

function octal(value: number, width: number): string {
  return `${value.toString(8).padStart(width - 1, "0")}\0`;
}

function header(name: string, size: number, type: string, mode: number, linkname = ""): Buffer {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100, "utf8");
  block.write(octal(mode, 8), 100, "latin1");
  block.write(octal(0, 8), 108, "latin1");
  block.write(octal(0, 8), 116, "latin1");
  block.write(octal(size, 12), 124, "latin1");
  block.write(octal(0, 12), 136, "latin1");
  block.write("        ", 148, "latin1");
  block.write(type, 156, "latin1");
  block.write(linkname, 157, 100, "utf8");
  block.write("ustar\0", 257, "latin1");
  block.write("00", 263, "latin1");
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return block;
}

function padded(data: Buffer): Buffer {
  const rest = data.length % 512;
  return rest === 0 ? data : Buffer.concat([data, Buffer.alloc(512 - rest)]);
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let length = body.length + 1;
  while (`${String(length)}${body}`.length !== length) length += 1;
  return `${String(length)}${body}`;
}

/** A gzipped tarball of exactly these members, in order. */
export function packTarball(members: readonly TarMember[]): Buffer {
  const blocks: Buffer[] = [];
  for (const member of members) {
    const data = typeof member.data === "string" ? Buffer.from(member.data) : member.data ?? Buffer.alloc(0);
    const type = member.type ?? "0";
    if (Buffer.byteLength(member.path) > 100) {
      const pax = Buffer.from(paxRecord("path", member.path));
      blocks.push(header("PaxHeader", pax.length, "x", 0o644), padded(pax));
    }
    blocks.push(header(member.path.slice(0, 100), type === "0" ? data.length : 0, type, member.mode ?? (type === "5" ? 0o755 : 0o644), member.linkname));
    if (type === "0") blocks.push(padded(data));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

export function sha512Hex(data: Buffer): string {
  return createHash("sha512").update(data).digest("hex");
}

/**
 * A fictional "pnpm" package whose entrypoint prints its version, and for
 * `run build` (also `-r --sort run build`) also runs `pnpm --version`
 * through a shell PATH lookup and prints it as `nested:<version>` — what a
 * nested pnpm call of a real build would run.
 */
export function fakePnpmMembers(version: string, options: { readonly entry?: string; readonly name?: string; readonly extra?: readonly TarMember[] } = {}): TarMember[] {
  const entry = options.entry ?? "bin/pnpm.mjs";
  const script = [
    "import { spawnSync } from \"node:child_process\";",
    `const version = ${JSON.stringify(version)};`,
    "const args = process.argv.slice(2);",
    "if (args[0] === \"--version\") { process.stdout.write(`${version}\\n`); process.exit(0); }",
    "process.stdout.write(`top:${version}\\n`);",
    "if (args.at(-2) === \"run\" && args.at(-1) === \"build\") {",
    "  // Like a package script's bare `pnpm`: a shell PATH lookup.",
    "  const nested = spawnSync(\"/bin/sh\", [\"-c\", \"pnpm --version\"], { encoding: \"utf8\" });",
    "  process.stdout.write(`nested:${(nested.stdout ?? \"\").trim()}\\n`);",
    "  process.exit(nested.status ?? 1);",
    "}",
    "",
  ].join("\n");
  return [
    { path: "package/package.json", data: `${JSON.stringify({ name: options.name ?? "pnpm", version, bin: { pnpm: entry, pnpx: "bin/pnpx.mjs" }, type: "module" })}\n` },
    { path: `package/${entry}`, data: script, mode: 0o755 },
    { path: "package/bin/pnpx.mjs", data: "process.exit(0);\n", mode: 0o755 },
    { path: "package/dist/pnpm.mjs", data: "export {};\n" },
    ...(options.extra ?? []),
  ];
}
