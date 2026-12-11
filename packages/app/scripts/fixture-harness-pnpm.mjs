// pnpm helpers for fixture-update-apply-harness.mjs (never run by test suites).
//
// The harness proves which pnpm the updater's builds run, top-level and
// nested: candidate commits carry a small recorder in their build scripts.
// To exercise the private-pnpm path without any registry, it also makes a
// fixture-local pnpm tarball from the host's own (JavaScript) pnpm package,
// re-versioned above every host pnpm so no host pnpm is compatible with the
// fixture pin. The updater verifies it exactly as it would a download.

import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";

/** Appended by the recorder under the build children's HOME (the fixture home); outside every checkout. */
export const PNPM_RECORD_FILE = ".fixture-pnpm-executed.jsonl";
/** Fixture-only file the candidate commits add; never part of this repository. */
export const PNPM_RECORDER_PATH = "scripts/fixture-record-pnpm.mjs";

/** The recorder: which pnpm runs this build script, and which `pnpm` a PATH lookup from here reaches. */
export function pnpmRecorderSource() {
  return [
    "// Fixture harness only: records which pnpm runs this build script.",
    "import { spawnSync } from \"node:child_process\";",
    "import { appendFileSync } from \"node:fs\";",
    "import { join } from \"node:path\";",
    "const lookup = spawnSync(\"pnpm\", [\"--version\"], { encoding: \"utf8\" });",
    "const record = {",
    "  at: process.argv[2],",
    "  userAgent: process.env.npm_config_user_agent ?? null,",
    "  execPath: process.env.npm_execpath ?? null,",
    "  pathPnpm: lookup.status === 0 ? lookup.stdout.trim() : null,",
    "};",
    `appendFileSync(join(process.env.HOME, ${JSON.stringify(PNPM_RECORD_FILE)}), \`\${JSON.stringify(record)}\\n\`);`,
    "",
  ].join("\n");
}

/** Root package.json with the recorder in front of the build (and, optionally, another pnpm pin). */
export function instrumentRootManifest(text, packageManager) {
  const manifest = JSON.parse(text);
  const prefix = `node ${PNPM_RECORDER_PATH} top && `;
  if (!manifest.scripts.build.startsWith(prefix)) manifest.scripts.build = `${prefix}${manifest.scripts.build}`;
  if (packageManager !== undefined) manifest.packageManager = packageManager;
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** packages/web/package.json: its build runs under the root build's nested `pnpm -r`. */
export function instrumentWebManifest(text) {
  const manifest = JSON.parse(text);
  const prefix = `node ../../${PNPM_RECORDER_PATH} nested && `;
  if (!manifest.scripts.build.startsWith(prefix)) manifest.scripts.build = `${prefix}${manifest.scripts.build}`;
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export function readPnpmRecords(home) {
  try {
    return readFileSync(join(home, PNPM_RECORD_FILE), "utf8").split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

/** A version of the pin's major strictly above every given host pnpm of that major. */
export function fixturePnpmVersion(pinned, hostVersions, compareSemver) {
  const major = pinned.split(".")[0];
  const same = [pinned, ...hostVersions].filter((version) => version.split(".")[0] === major).sort(compareSemver);
  const [, minor, patch] = same.at(-1).split(".").map(Number);
  return `${major}.${String(minor)}.${String(patch + 1)}`;
}

/**
 * The host's pnpm package directory from its argv ([node, <pkg>/bin/pnpm.(c|m)js]),
 * or a reason it cannot serve as the fixture tarball's source.
 */
export function hostPnpmPackage(argv) {
  if (argv.length !== 2) return { reason: "the host pnpm is a standalone executable, not a JavaScript pnpm package" };
  const directory = dirname(dirname(argv[1]));
  try {
    const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    if (manifest.name !== "pnpm" || typeof manifest.version !== "string") return { reason: `${directory} is not a pnpm package` };
    return { directory, version: manifest.version };
  } catch {
    return { reason: `${directory}/package.json could not be read` };
  }
}

/**
 * Pack `<directory>` as an npm package tarball (`package/…`) whose
 * package.json and embedded CLI version say `toVersion`, so the private copy
 * reports exactly the fixture pin. Regular files and directories only.
 */
export function packFixturePnpm(directory, fromVersion, toVersion) {
  const files = [];
  const walk = (relative) => {
    for (const name of readdirSync(join(directory, relative)).sort()) {
      const path = relative.length === 0 ? name : `${relative}/${name}`;
      const details = lstatSync(join(directory, path));
      if (details.isDirectory()) walk(path);
      else if (details.isFile()) files.push({ path, mode: details.mode & 0o777 });
      else throw new Error(`the host pnpm package contains a non-regular entry (${path})`);
    }
  };
  walk("");
  const blocks = [];
  let patched = 0;
  for (const file of files) {
    let data = readFileSync(join(directory, file.path));
    if (file.path === "package.json") {
      const manifest = JSON.parse(data.toString("utf8"));
      manifest.version = toVersion;
      data = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    } else if (file.path === "dist/pnpm.mjs") {
      const marker = `version: true ? "${fromVersion}" : "0.0.0"`;
      const text = data.toString("utf8");
      if (text.split(marker).length !== 2) throw new Error(`cannot re-version this pnpm build (no single \`${marker}\` in dist/pnpm.mjs)`);
      data = Buffer.from(text.replace(marker, `version: true ? "${toVersion}" : "0.0.0"`));
      patched += 1;
    }
    blocks.push(...tarMember(`package/${file.path}`, data, file.mode));
  }
  if (patched !== 1) throw new Error("the host pnpm package has no dist/pnpm.mjs to re-version");
  blocks.push(Buffer.alloc(1024));
  const tarball = gzipSync(Buffer.concat(blocks));
  return { tarball, sha512: createHash("sha512").update(tarball).digest("hex") };
}

function tarMember(path, data, mode) {
  const blocks = [];
  if (Buffer.byteLength(path) > 100) {
    const body = ` path=${path}\n`;
    let length = body.length + 1;
    while (`${String(length)}${body}`.length !== length) length += 1;
    const pax = Buffer.from(`${String(length)}${body}`);
    blocks.push(tarHeader("PaxHeader", pax.length, "x", 0o644), padded(pax));
  }
  blocks.push(tarHeader(path.slice(0, 100), data.length, "0", mode), padded(data));
  return blocks;
}

function tarHeader(name, size, type, mode) {
  const block = Buffer.alloc(512);
  const octal = (value, width) => `${value.toString(8).padStart(width - 1, "0")}\0`;
  block.write(name, 0, 100, "utf8");
  block.write(octal(mode, 8), 100, "latin1");
  block.write(octal(0, 8), 108, "latin1");
  block.write(octal(0, 8), 116, "latin1");
  block.write(octal(size, 12), 124, "latin1");
  block.write(octal(0, 12), 136, "latin1");
  block.write("        ", 148, "latin1");
  block.write(type, 156, "latin1");
  block.write("ustar\0", 257, "latin1");
  block.write("00", 263, "latin1");
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return block;
}

function padded(data) {
  const rest = data.length % 512;
  return rest === 0 ? data : Buffer.concat([data, Buffer.alloc(512 - rest)]);
}
