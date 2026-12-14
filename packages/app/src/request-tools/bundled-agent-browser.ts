import { closeSync, constants, openSync, readSync } from "node:fs";
import type { lstat } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BUNDLED_AGENT_BROWSER_PINS, inspectAgentBrowserPlacement,
  type BundledAgentBrowserLayout, type BundledAgentBrowserPin, type BundledAgentBrowserRefusal,
} from "../service/managed-runtime/agent-browser-placement.js";
import { settingsPathTrust, type SettingsPathIdentity } from "../setup/settings-path-trust.js";

/**
 * The agent-browser CLI copy that Mono Agent's own package installs, located
 * and attested without running it.
 *
 * Only the executing `@mono-agent/app` package is consulted. Its own manifest,
 * read through path trust, must declare the exact pinned optional dependency
 * for this host: the published app always does, so a missing or different
 * declaration is refused, never taken as absence. Then
 * exactly two placements are considered, in Node's resolution order: the app's
 * own `node_modules`, and the `node_modules` directory that directly contains
 * the app. Their path components are real directories; a missing one is
 * absence, anything else in the way is a refusal. No other ancestor,
 * `NODE_PATH`, home or global folder, working directory or `PATH` is ever
 * read. Each accepted layout must also prove its installation boundary:
 *
 * - npm, nested: a real package directory inside the app.
 * - npm, beside the app: a real package directory. When that `node_modules`
 *   has npm's hidden lockfile, it alone decides and must resolve the app's
 *   optional dependency to exactly this copy. Otherwise the package or
 *   project owning that `node_modules` must declare `@mono-agent/app` but
 *   not the platform package itself.
 * - managed runtime: the app's relative link into its own `.mono-agent-store`,
 *   recorded by the runtime's private `package-lock.json`.
 * - pnpm: a link to the exact `.pnpm` slot of the pinned version, either from a
 *   workspace package inside the store's project or from the app's own slot.
 *
 * The package manifest must name the pinned package, version and target, and
 * its `bin/agent-browser` must be a single-link executable with the pinned
 * size and SHA-256. Hard-linked stores (pnpm on most Linux file systems) are
 * refused, never excepted.
 *
 * The pins and placement rules live in `agent-browser-placement.ts`, shared
 * with managed staging so a runtime only ever copies the app's own copy.
 */

export type HostLibc = "glibc" | "other";

export interface BundledAgentBrowserHost {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  /** Consulted only on Linux: the C library of the running Node. */
  readonly libc?: () => HostLibc;
}

/** Reads `length` bytes at `offset` (fewer at end of file). */
export type ElfReader = (offset: number, length: number) => Buffer;

const ELF_HEADER_BYTES = 64;
const ELF64_PHENTSIZE = 56;
const MAX_ELF_PROGRAM_HEADERS = 64;
const MAX_ELF_TABLE_OFFSET = 1024 * 1024;
const MAX_ELF_INTERP_BYTES = 256;
const PT_INTERP = 3;
const GLIBC_LOADER = /^ld-linux-(?:x86-64|aarch64)\.so\.[0-9]+$/u;

/**
 * glibc only when this little-endian 64-bit ELF executable names exactly one
 * glibc program interpreter (`ld-linux-x86-64.so.*` or `ld-linux-aarch64.so.*`).
 * A musl, static, malformed or unreadable executable is "other". Reads at most
 * the header, 64 program headers and a 256-byte interpreter path.
 */
export function libcFromElf(read: ElfReader): HostLibc {
  try {
    const header = read(0, ELF_HEADER_BYTES);
    if (header.length < ELF_HEADER_BYTES || header.readUInt32BE(0) !== 0x7f454c46 || header[4] !== 2 || header[5] !== 1) return "other";
    const tableOffset = header.readBigUInt64LE(32);
    const entrySize = header.readUInt16LE(54);
    const entries = header.readUInt16LE(56);
    if (entrySize !== ELF64_PHENTSIZE || entries === 0 || entries > MAX_ELF_PROGRAM_HEADERS || tableOffset > BigInt(MAX_ELF_TABLE_OFFSET)) return "other";
    const table = read(Number(tableOffset), entries * entrySize);
    if (table.length !== entries * entrySize) return "other";
    const interpreters = Array.from({ length: entries }, (_, index) => table.subarray(index * entrySize, (index + 1) * entrySize))
      .filter((entry) => entry.readUInt32LE(0) === PT_INTERP);
    if (interpreters.length !== 1) return "other";
    const [interpreter] = interpreters as [Buffer];
    const offset = interpreter.readBigUInt64LE(8);
    const size = interpreter.readBigUInt64LE(32);
    if (size < 2n || size > BigInt(MAX_ELF_INTERP_BYTES) || offset > BigInt(MAX_ELF_TABLE_OFFSET)) return "other";
    const path = read(Number(offset), Number(size));
    if (path.length !== Number(size) || path.at(-1) !== 0 || path.subarray(0, -1).includes(0)) return "other";
    const text = path.subarray(0, -1).toString("latin1");
    return text.startsWith("/") && GLIBC_LOADER.test(basename(text)) ? "glibc" : "other";
  } catch { return "other"; }
}

let runningLibc: HostLibc | undefined;
/** The running Node's own program interpreter: no process report and no global setting is touched. */
function runningLinuxLibc(): HostLibc {
  if (runningLibc !== undefined) return runningLibc;
  let fd: number | undefined;
  try {
    fd = openSync(process.execPath, constants.O_RDONLY);
    const descriptor = fd;
    runningLibc = libcFromElf((offset, length) => {
      const bytes = Buffer.alloc(length);
      return bytes.subarray(0, readSync(descriptor, bytes, 0, length, offset));
    });
  } catch {
    runningLibc = "other";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return runningLibc;
}

const runningHost = (): BundledAgentBrowserHost => ({ platform: process.platform, arch: process.arch });

/** This host's pin, or undefined: other platforms, architectures and non-glibc Linux (even a forced install). */
export function bundledAgentBrowserPin(
  host: BundledAgentBrowserHost = runningHost(),
  pins: readonly BundledAgentBrowserPin[] = BUNDLED_AGENT_BROWSER_PINS,
): BundledAgentBrowserPin | undefined {
  const pin = pins.find((entry) => entry.platform === host.platform && entry.arch === host.arch);
  if (pin === undefined || (pin.platform === "linux") !== (pin.libc === "glibc")) return undefined;
  if (pin.libc === "glibc" && (host.libc ?? runningLinuxLibc)() !== "glibc") return undefined;
  return pin;
}

export type BundledAgentBrowser =
  | {
    readonly kind: "valid";
    /** Canonical executable path; spawn this exact path. */
    readonly path: string;
    /** Compare with a fresh location before every launch. */
    readonly evidence: string;
    readonly layout: BundledAgentBrowserLayout;
    readonly pin: BundledAgentBrowserPin;
  }
  /** No pin for this host, or a copy beside the app that is not provably its own. */
  | { readonly kind: "unsupported"; readonly reason: "platform" | "layout" }
  /** Declared but not installed (for example an omitted optional dependency). */
  | { readonly kind: "absent" }
  | { readonly kind: "invalid"; readonly reason: BundledAgentBrowserRefusal };

/**
 * The one rule every consumer applies to a located copy. `valid`: use exactly
 * this executable. `missing`: declared but not installed, or no copy for this
 * platform. `refused`: an app that does not declare exactly the pinned copy,
 * or a present copy that failed verification or is not provably this app's
 * own; fail closed, never look elsewhere.
 */
export function bundledAgentBrowserOutcome(result: BundledAgentBrowser): "valid" | "missing" | "refused" {
  if (result.kind === "valid") return "valid";
  return result.kind === "invalid" || (result.kind === "unsupported" && result.reason === "layout") ? "refused" : "missing";
}

export interface BundledAgentBrowserOptions {
  /** The executing `@mono-agent/app` package directory. Defaults to this module's package. */
  readonly appRoot?: string;
  readonly host?: BundledAgentBrowserHost;
  readonly pins?: readonly BundledAgentBrowserPin[];
  /** Path-trust seams, as for `settingsPathTrust` (fixtures only). */
  readonly account?: SettingsPathIdentity;
  readonly stat?: typeof lstat;
  readonly signal?: AbortSignal;
}

/** The package directory of this module: `dist/request-tools/..` and `src/request-tools/..` alike. */
export function defaultBundledAgentBrowserAppRoot(): string {
  return fileURLToPath(new URL("../../", import.meta.url));
}

/**
 * Locate and attest this host's pinned agent-browser copy installed with the
 * executing app. Never executes, writes, or consults anything outside the two
 * placements described above.
 */
export async function locateBundledAgentBrowser(options: BundledAgentBrowserOptions = {}): Promise<BundledAgentBrowser> {
  const pin = bundledAgentBrowserPin(options.host ?? runningHost(), options.pins);
  if (pin === undefined) return { kind: "unsupported", reason: "platform" };
  const trust = settingsPathTrust(options.account ?? {}, options.stat);
  const uid = options.account?.uid ?? process.getuid?.();
  const placement = await inspectAgentBrowserPlacement(
    options.appRoot ?? defaultBundledAgentBrowserAppRoot(), pin, "launch", trust, uid, options.signal,
  );
  if (placement.kind !== "placed") return placement;
  const { entry, canonical, layout, unchanged } = placement;
  options.signal?.throwIfAborted();
  const binary = await trust.attestPinnedExecutable(join(entry, "bin", "agent-browser"), pin).catch(() => undefined);
  options.signal?.throwIfAborted();
  if (binary === undefined) return { kind: "invalid", reason: "executable" };
  if (binary.canonical !== join(canonical, "bin", "agent-browser")) return { kind: "invalid", reason: "layout" };
  if (!await unchanged().catch(() => false)) return { kind: "invalid", reason: "changed" };
  const evidence = JSON.stringify(["mono-agent.bundled-agent-browser.v1", pin.target, layout, entry, ...placement.evidence, binary.evidence]);
  return { kind: "valid", path: binary.canonical, evidence, layout, pin };
}
