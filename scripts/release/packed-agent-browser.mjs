import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { PINNED_PLATFORM_DEPENDENCIES } from "./dependency-policy.mjs";

/**
 * Release checks for the agent-browser CLI installed with the packed app, read
 * as files only: nothing here runs, imports or attests the app or the CLI.
 * The packed consumer's smoke then exercises the app's own selection against
 * the same install.
 */

const APP = "@mono-agent/app";
const SCOPE = "@agent-browser";
const WRAPPER = "agent-browser";
const NOTICES = "THIRD_PARTY_NOTICES.md";

/** glibc exactly as npm decides it when filtering `libc` packages. */
function runningGlibc() {
  if (process.platform !== "linux") return false;
  const report = process.report;
  const excluded = report.excludeNetwork;
  report.excludeNetwork = true;
  try {
    return typeof report.getReport().header?.glibcVersionRuntime === "string";
  } finally {
    report.excludeNetwork = excluded;
  }
}

const runningHost = () => ({ platform: process.platform, arch: process.arch, glibc: runningGlibc });

/** The one pinned platform package npm installs on this host, or undefined. */
export function hostPlatformPackage(host = runningHost(), pinned = PINNED_PLATFORM_DEPENDENCIES) {
  const matches = Object.entries(pinned.packages).filter(([, pin]) => pin.os === host.platform && pin.cpu === host.arch
    && (pin.libc === undefined || (pin.libc === "glibc" && host.glibc())));
  if (matches.length > 1) throw new Error(`More than one pinned agent-browser package matches ${host.platform}-${host.arch}.`);
  return matches[0]?.[0];
}

function lstatOrUndefined(target) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

/** Every `@agent-browser/*` entry where Node would find the app's dependency: inside the app, then beside it. */
function installedPlatformEntries(consumerDir, appDir) {
  const found = [];
  for (const modules of [path.join(appDir, "node_modules"), path.join(consumerDir, "node_modules")]) {
    const scope = path.join(modules, SCOPE);
    const details = lstatOrUndefined(scope);
    if (details === undefined) continue;
    if (!details.isDirectory() || details.isSymbolicLink()) throw new Error(`Packed ${scope} must be a real directory.`);
    for (const name of fs.readdirSync(scope).sort()) found.push({ name: `${SCOPE}/${name}`, dir: path.join(scope, name) });
  }
  return found;
}

/**
 * The packed app's agent-browser install, as npm left it:
 * - `expect: "installed"`: exactly this host's pinned package (none on a host
 *   without one), a real npm package directory carrying no script, bin or
 *   dependency, whose `bin/agent-browser` is a single-link, owner-owned,
 *   executable file that is not group- or world-writable, with the pinned size
 *   and SHA-256;
 * - `expect: "omitted"` (`--omit=optional`): no platform package at all.
 * Either way: no `agent-browser` wrapper or `.bin` shim, and the app ships its
 * third-party notices naming every pinned package.
 */
export function assertPackedAgentBrowserInstall(consumerDir, options) {
  const { expect } = options;
  if (expect !== "installed" && expect !== "omitted") throw new Error(`Unknown agent-browser expectation ${expect}.`);
  const pinned = options.pinned ?? PINNED_PLATFORM_DEPENDENCIES;
  const uid = options.uid ?? process.getuid?.();
  const appDir = path.join(consumerDir, "node_modules", ...APP.split("/"));
  const app = lstatOrUndefined(appDir);
  if (app === undefined || !app.isDirectory() || app.isSymbolicLink()) throw new Error(`Packed ${APP} is not installed as a real directory.`);

  const noticesPath = path.join(appDir, NOTICES);
  const notices = lstatOrUndefined(noticesPath);
  if (notices === undefined || !notices.isFile()) throw new Error(`Packed ${APP} is missing ${NOTICES}.`);
  const noticesText = fs.readFileSync(noticesPath, "utf8");
  for (const text of [...Object.entries(pinned.packages).map(([name, { version }]) => `${name}@${version}`),
    "Apache-2.0", "MPL-2.0", "GPL-3.0-only"]) {
    if (!noticesText.includes(text)) throw new Error(`Packed ${APP} ${NOTICES} must name ${text}.`);
  }

  for (const modules of [path.join(appDir, "node_modules"), path.join(consumerDir, "node_modules")]) {
    for (const entry of [path.join(modules, WRAPPER), path.join(modules, ".bin", WRAPPER)]) {
      if (lstatOrUndefined(entry) !== undefined) throw new Error(`Packed consumer must not install ${entry}.`);
    }
  }

  const installed = installedPlatformEntries(consumerDir, appDir);
  for (const { name } of installed) {
    if (!Object.hasOwn(pinned.packages, name)) throw new Error(`Packed consumer installed unpinned ${name}.`);
  }
  const host = options.host === undefined ? hostPlatformPackage(undefined, pinned) : hostPlatformPackage(options.host, pinned);
  const expected = expect === "installed" && host !== undefined ? [host] : [];
  const names = installed.map(({ name }) => name);
  if (JSON.stringify(names) !== JSON.stringify(expected)) {
    throw new Error(`Packed consumer agent-browser packages must be ${JSON.stringify(expected)} (${expect}); found ${JSON.stringify(names)}.`);
  }
  if (installed.length === 0) return { packageName: undefined, executable: undefined };

  const [{ name, dir }] = installed;
  const pin = pinned.packages[name];
  const directory = fs.lstatSync(dir);
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error(`Packed ${name} must be a real npm package directory.`);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  const same = (value, expectedValue) => JSON.stringify(value) === JSON.stringify(expectedValue);
  if (manifest.name !== name || manifest.version !== pin.version || !same(manifest.os, [pin.os]) || !same(manifest.cpu, [pin.cpu])
    || !same(manifest.libc, pin.libc === undefined ? undefined : [pin.libc])) {
    throw new Error(`Packed ${name} manifest does not match its pin.`);
  }
  for (const field of ["scripts", "bin", "dependencies", "optionalDependencies", "bundleDependencies", "bundledDependencies"]) {
    if (manifest[field] !== undefined) throw new Error(`Packed ${name} must not declare ${field}.`);
  }
  const executable = path.join(dir, "bin", "agent-browser");
  const details = fs.lstatSync(executable);
  if (!details.isFile() || details.nlink !== 1 || (details.mode & 0o111) === 0 || (details.mode & 0o6022) !== 0
    || uid === undefined || details.uid !== uid) {
    throw new Error(`Packed ${name} bin/agent-browser must be a single-link executable owned by this user and writable only by it.`);
  }
  const bytes = fs.readFileSync(executable);
  if (bytes.length !== pin.executable.size || createHash("sha256").update(bytes).digest("hex") !== pin.executable.sha256) {
    throw new Error(`Packed ${name} bin/agent-browser does not match its pinned size and SHA-256.`);
  }
  return { packageName: name, executable };
}

/**
 * Where packed consumers are installed. The app trusts its own location only
 * when every directory down to it is owned by this user or root and writable
 * by no one else (Linux's sticky /tmp is not), and its copy of agent-browser
 * is refused otherwise. So, without weakening that trust: the temporary
 * directory when its whole chain qualifies, else the account home, as the
 * app's own validation staging does.
 */
export function packedConsumerParent(options = {}) {
  const lstat = options.lstat ?? fs.lstatSync;
  const realpath = options.realpath ?? fs.realpathSync;
  const uid = options.uid ?? process.getuid?.();
  const ownerPrivate = (target) => {
    for (let current = target; ; current = path.dirname(current)) {
      const details = lstat(current);
      if (!details.isDirectory() || details.isSymbolicLink() || (details.uid !== uid && details.uid !== 0)
        || (details.mode & 0o022) !== 0) return false;
      if (path.dirname(current) === current) return true;
    }
  };
  for (const candidate of [options.tmpdir ?? os.tmpdir(), options.homedir ?? os.homedir()]) {
    const canonical = realpath(candidate);
    if (uid !== undefined && ownerPrivate(canonical)) return canonical;
  }
  throw new Error("Packed consumer needs a temporary or home directory whose every component is owned by this user or root"
    + " and not writable by group or others.");
}
