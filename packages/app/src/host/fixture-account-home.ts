import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

/**
 * Internal fixture account home: the ONE isolation seam that lets an opt-in
 * real-launchd harness run managed lifecycle code without ever addressing the
 * owner's real LaunchAgents, labels, state or ports.
 *
 * This is not a product configuration surface. It is honoured only for a
 * directory that is provably a disposable fixture: absolute and canonical,
 * strictly inside the canonical system temporary directory and outside the
 * real account home, a real directory owned by the current user with mode
 * 0700, `HOME` pointing at it, and holding an owner-only marker file with a
 * versioned schema and a random fixture id. When the variable is set and ANY
 * check fails the process refuses (throws); it never falls back to the real
 * account home. When the variable is unset nothing changes.
 */
export const FIXTURE_ACCOUNT_HOME_ENV = "MONO_AGENT_INTERNAL_FIXTURE_ACCOUNT_HOME";
export const FIXTURE_ACCOUNT_HOME_MARKER_FILE = ".mono-agent-fixture-account-home.json";
export const FIXTURE_ACCOUNT_HOME_MARKER_SCHEMA = "mono-agent-fixture-account-home/v1";

const FIXTURE_ID_PATTERN = /^[0-9a-f]{32}$/u;
const MAX_MARKER_BYTES = 1024;

export interface FixtureAccountScope {
  /** Canonical fixture directory used in place of the OS account home. */
  readonly home: string;
  /** Random 128-bit lowercase hex id from the marker file. */
  readonly fixtureId: string;
  /** Label suffix appended to fixed service labels; never empty. */
  readonly labelSuffix: string;
}

export interface FixtureAccountHomeProbe {
  readonly realpath: (path: string) => string;
  readonly lstat: (path: string) => { isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean; readonly uid: number; readonly mode: number; readonly nlink: number; readonly size: number };
  readonly readMarker: (path: string) => string;
  readonly tmpdir: () => string;
  readonly realAccountHome: () => string;
  readonly getuid: () => number;
}

export function defaultFixtureAccountHomeProbe(): FixtureAccountHomeProbe {
  return {
    realpath: (path) => realpathSync.native(path),
    lstat: (path) => lstatSync(path),
    readMarker: readOwnerOnlyMarker,
    tmpdir,
    realAccountHome: () => userInfo().homedir,
    getuid: () => {
      if (typeof process.getuid !== "function") throw new Error("the fixture account home requires a POSIX user id");
      return process.getuid();
    },
  };
}

function refuse(detail: string): never {
  throw new Error(`Refusing to run: ${FIXTURE_ACCOUNT_HOME_ENV} is set but ${detail}.`);
}

function isStrictlyInside(child: string, parent: string): boolean {
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`;
  return child !== parent && child.startsWith(prefix);
}

/**
 * Validate a candidate fixture home. Returns `undefined` only when the value is
 * `undefined` (seam off); any other value either validates fully or throws.
 */
export function resolveFixtureAccountScope(
  value: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  probe: FixtureAccountHomeProbe = defaultFixtureAccountHomeProbe(),
): FixtureAccountScope | undefined {
  if (value === undefined) return undefined;
  if (value.length === 0 || !isAbsolute(value) || resolve(value) !== value || /[\u0000-\u001f\u007f]/u.test(value)) {
    refuse("its value is not an absolute normalized path");
  }
  let canonical: string;
  try { canonical = probe.realpath(value); } catch { refuse("the directory does not exist"); }
  if (canonical !== value) refuse("the path is not canonical (it contains a symlink or alias)");
  let tempRoot: string;
  try { tempRoot = probe.realpath(probe.tmpdir()); } catch { refuse("the system temporary directory cannot be resolved"); }
  if (!isStrictlyInside(value, tempRoot)) refuse("the directory is not strictly inside the system temporary directory");
  let realHome: string | undefined;
  try { realHome = probe.realpath(probe.realAccountHome()); } catch { realHome = undefined; }
  if (realHome === undefined || realHome.length === 0) refuse("the real account home cannot be resolved for comparison");
  if (value === realHome || isStrictlyInside(value, realHome) || isStrictlyInside(realHome, value)) {
    refuse("the directory overlaps the real account home");
  }
  const uid = probe.getuid();
  const details = probe.lstat(value);
  if (details.isSymbolicLink() || !details.isDirectory()) refuse("the path is not a real directory");
  if (details.uid !== uid) refuse("the directory is not owned by the current user");
  if ((details.mode & 0o7777) !== 0o700) refuse("the directory mode is not 0700");
  if (env.HOME !== value) refuse("HOME does not name the same fixture directory");
  const markerPath = join(value, FIXTURE_ACCOUNT_HOME_MARKER_FILE);
  let marker: ReturnType<FixtureAccountHomeProbe["lstat"]>;
  try { marker = probe.lstat(markerPath); } catch { refuse("the fixture marker file is missing"); }
  if (marker.isSymbolicLink() || !marker.isFile()) refuse("the fixture marker is not a regular file");
  if (marker.uid !== uid || (marker.mode & 0o7777) !== 0o600 || marker.nlink !== 1) {
    refuse("the fixture marker is not an owner-only (0600, single-link) file");
  }
  if (marker.size > MAX_MARKER_BYTES) refuse("the fixture marker is too large");
  let parsed: unknown;
  try { parsed = JSON.parse(probe.readMarker(markerPath)); } catch { refuse("the fixture marker is not valid JSON"); }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) refuse("the fixture marker is not an object");
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== 2 || keys[0] !== "fixtureId" || keys[1] !== "schema") refuse("the fixture marker has unexpected fields");
  if (record.schema !== FIXTURE_ACCOUNT_HOME_MARKER_SCHEMA) refuse("the fixture marker schema is unsupported");
  const fixtureId = record.fixtureId;
  if (typeof fixtureId !== "string" || !FIXTURE_ID_PATTERN.test(fixtureId)) refuse("the fixture id is not 32 lowercase hex characters");
  return { home: value, fixtureId, labelSuffix: `.fixture-${fixtureId.slice(0, 16)}` };
}

function readOwnerOnlyMarker(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const details = fstatSync(fd);
    if (!details.isFile() || details.size > MAX_MARKER_BYTES) throw new Error("unsafe marker");
    const buffer = Buffer.alloc(MAX_MARKER_BYTES + 1);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    if (length > MAX_MARKER_BYTES) throw new Error("unsafe marker");
    return buffer.subarray(0, length).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * Lifecycle markers of the processes launchd starts from managed plists (agent
 * worker, agent recovery helper, console worker, console helper). Pinned to
 * their producers' constants by test.
 */
export const MANAGED_LAUNCHD_CHILD_MARKERS = [
  "MONO_AGENT_MANAGED_WORKER",
  "MONO_AGENT_MANAGED_LOG_MAINTENANCE",
  "MONO_AGENT_MANAGED_WEB_WORKER",
  "MONO_AGENT_MANAGED_WEB_LOG_MAINTENANCE",
] as const;

/**
 * The fixture a launchd-started managed child belongs to, derived from its own
 * environment instead of a dedicated variable: the signed macOS launcher (and
 * the definition readers that mirror it) admit only a fixed set of names, and
 * the agent plists persist only operational names. The derivation applies only
 * to a process carrying one of the managed lifecycle markers set to "1" whose
 * OWN RUNTIME (this module's canonical location) lies inside that same fixture
 * directory: its HOME, not the real account home, holding the fixture marker
 * file. That HOME then goes through exactly the same validation as the variable
 * (temp root, ownership, 0700, marker schema).
 *
 * HOME alone never opts in. A production controller preserves its caller's
 * HOME in the plists it writes; if that HOME happened to be a fixture
 * directory, its child still runs the production runtime (outside any fixture)
 * and stays production-scoped, consistent with the controller that wrote it.
 * The inverse mismatch is refused: a managed child running a fixture's runtime
 * whose HOME is not exactly that fixture.
 */
export function derivedManagedChildFixtureHome(
  env: Readonly<Record<string, string | undefined>>,
  probe: Pick<FixtureAccountHomeProbe, "lstat" | "realAccountHome"> & Partial<Pick<FixtureAccountHomeProbe, "realpath" | "tmpdir">> & {
    /** Canonical path of the running code (default: this module). */
    readonly modulePath?: () => string;
  } = defaultFixtureAccountHomeProbe(),
): string | undefined {
  if (env[FIXTURE_ACCOUNT_HOME_ENV] !== undefined) return undefined;
  if (!MANAGED_LAUNCHD_CHILD_MARKERS.some((name) => env[name] === "1")) return undefined;
  const runtimeFixture = fixtureContainingRuntime(probe);
  const home = env.HOME;
  const homeIsFixture = (): boolean => {
    if (home === undefined || !isAbsolute(home)) return false;
    let realHome: string | undefined;
    try { realHome = probe.realAccountHome(); } catch { realHome = undefined; }
    if (realHome !== undefined && resolve(realHome) === resolve(home)) return false;
    try {
      probe.lstat(join(home, FIXTURE_ACCOUNT_HOME_MARKER_FILE));
    } catch (error) {
      if ((error as { code?: unknown }).code === "ENOENT" || (error as { code?: unknown }).code === "ENOTDIR") return false;
      // Anything else (unreadable, permission) is not proof of absence: validate and refuse.
    }
    return true;
  };
  if (runtimeFixture === undefined) return undefined;
  if (home === undefined || !homeIsFixture() || resolve(home) !== runtimeFixture) {
    refuse(`a managed child runs the fixture runtime under ${runtimeFixture} with a HOME that is not that fixture`);
  }
  return home;
}

/**
 * The fixture directory (inside the canonical system temporary directory,
 * holding the marker file) that contains the running code, if any. Production
 * runtimes live under the real account home, so this costs one realpath.
 */
function fixtureContainingRuntime(
  probe: Pick<FixtureAccountHomeProbe, "lstat"> & Partial<Pick<FixtureAccountHomeProbe, "realpath" | "tmpdir">> & { readonly modulePath?: () => string },
): string | undefined {
  const realpath = probe.realpath ?? ((path: string) => realpathSync.native(path));
  let modulePath: string;
  let tempRoot: string;
  try {
    modulePath = probe.modulePath?.() ?? realpath(fileURLToPath(import.meta.url));
    tempRoot = realpath((probe.tmpdir ?? tmpdir)());
  } catch {
    return undefined;
  }
  if (!isStrictlyInside(modulePath, tempRoot)) return undefined;
  for (let directory = dirname(modulePath), depth = 0; isStrictlyInside(directory, tempRoot) && depth < 64; directory = dirname(directory), depth += 1) {
    try {
      if (probe.lstat(join(directory, FIXTURE_ACCOUNT_HOME_MARKER_FILE)).isFile()) return directory;
    } catch {
      // Not this level.
    }
  }
  return undefined;
}

// Captured once at module evaluation, before any CLI entrypoint sanitises
// process.env: a later scrub cannot silently turn the seam off mid-process.
let derivedHome: string | undefined;
let derivationError: unknown;
try {
  derivedHome = derivedManagedChildFixtureHome(process.env);
} catch (error) {
  // Refused when the scope is first asked for (every account-home, label and path read), never silently production.
  derivationError = error;
}
const capturedValue = process.env[FIXTURE_ACCOUNT_HOME_ENV] ?? derivedHome;
const capturedHome = process.env.HOME;
// Descendants of a derived fixture child inherit the scope explicitly.
if (derivedHome !== undefined) process.env[FIXTURE_ACCOUNT_HOME_ENV] = derivedHome;
let memo: { readonly scope?: FixtureAccountScope; readonly error?: unknown } | undefined;

/** The active fixture scope of this process, `undefined` in production. Throws when misconfigured. */
export function activeFixtureAccountScope(): FixtureAccountScope | undefined {
  if (derivationError !== undefined) throw derivationError;
  const current = process.env[FIXTURE_ACCOUNT_HOME_ENV];
  if (current !== undefined && current !== capturedValue) {
    refuse("its value changed after process start");
  }
  if (memo === undefined) {
    try {
      const scope = resolveFixtureAccountScope(capturedValue, { HOME: capturedHome });
      memo = scope === undefined ? {} : { scope };
    } catch (error) {
      memo = { error };
    }
  }
  if (memo.error !== undefined) throw memo.error;
  return memo.scope;
}

/** Fixed service label as seen by this process: unchanged in production, suffixed under a fixture. */
export function scopedFixedServiceLabel(productionLabel: string, scope: FixtureAccountScope | undefined): string {
  return scope === undefined ? productionLabel : `${productionLabel}${scope.labelSuffix}`;
}

/**
 * Environment entries a generated plist must carry so launchd-started children
 * inherit the same fixture scope. Empty in production.
 */
export function fixtureScopeEnvironment(
  scope: FixtureAccountScope | undefined = activeFixtureAccountScope(),
): Readonly<Record<string, string>> {
  return scope === undefined ? {} : { [FIXTURE_ACCOUNT_HOME_ENV]: scope.home, HOME: scope.home };
}

/**
 * Environment entries a managed worker or recovery-helper plist must carry
 * under a fixture: only HOME (an operational name every definition reader and
 * the signed launcher admit). The child derives the scope from it
 * (`derivedManagedChildFixtureHome`). Empty in production.
 */
export function fixtureManagedChildEnvironment(
  scope: FixtureAccountScope | undefined = activeFixtureAccountScope(),
): Readonly<Record<string, string>> {
  return scope === undefined ? {} : { HOME: scope.home };
}

/** Under a fixture, temp-root overrides are never persisted: every hop validates against the system temp directory. */
export function withoutFixtureTempOverrides(
  env: Readonly<Record<string, string>>,
  scope: FixtureAccountScope | undefined = activeFixtureAccountScope(),
): Readonly<Record<string, string>> {
  if (scope === undefined) return env;
  return Object.fromEntries(Object.entries(env).filter(([name]) => name !== "TMPDIR" && name !== "TMP" && name !== "TEMP"));
}

const READ_ONLY_LAUNCHCTL = new Set(["print", "list", "print-disabled", "blame"]);
const MAX_PLIST_BYTES = 256 * 1024;

/**
 * Production identities of the only fixed-label services a fixture may run
 * (web main, web maintenance, updater). Pinned to the exported production
 * constants by test; duplicated here to keep this module dependency-free.
 */
export const FIXTURE_SCOPED_PRODUCTION_LABELS = [
  "com.mono-agent-web",
  "com.mono-agent-web-maintenance",
  "com.mono-agent-update",
] as const;

function scopedLabels(scope: FixtureAccountScope): readonly string[] {
  return FIXTURE_SCOPED_PRODUCTION_LABELS.map((label) => scopedFixedServiceLabel(label, scope));
}

/**
 * The agent label folder segment under a fixture: `fx<first 16 hex of the
 * fixture id>`. Every fixture agent label is `com.mono-agent.fx<id16>-<hash8>`
 * (helper: `com.mono-agent-maintenance.fx<id16>-<hash8>`), inside the agent
 * label grammar, and can never equal a real agent's label, whose segment is
 * its folder name and whose hash is of a config outside the fixture.
 */
export function fixtureAgentLabelSegment(scope: FixtureAccountScope): string {
  return `fx${scope.fixtureId.slice(0, 16)}`;
}

/** A fixed fixture label (web, web maintenance, updater) or a fixture agent / agent-helper label. */
export function isFixtureScopedServiceLabel(label: string, scope: FixtureAccountScope): boolean {
  if (scopedLabels(scope).includes(label)) return true;
  const segment = fixtureAgentLabelSegment(scope);
  return new RegExp(`^com\\.mono-agent(?:-maintenance)?\\.${segment}-[0-9a-f]{8}$`, "u").test(label);
}

/** `gui/<this user's uid>/<scoped label>`: never another account's domain. */
function fixtureServiceTarget(target: string | undefined, scope: FixtureAccountScope, uid: number): boolean {
  const match = target === undefined ? null : /^gui\/(\d+)\/([A-Za-z0-9.-]+)$/u.exec(target);
  return match?.[1] === String(uid) && match[2] !== undefined && isFixtureScopedServiceLabel(match[2], scope);
}

export interface FixturePlistProbe {
  readonly lstat: (path: string) => { isFile(): boolean; isSymbolicLink(): boolean; readonly uid: number; readonly mode: number; readonly nlink: number; readonly size: number };
  readonly realpath: (path: string) => string;
  readonly read: (path: string) => string;
  readonly getuid: () => number;
}

function defaultFixturePlistProbe(): FixturePlistProbe {
  const base = defaultFixtureAccountHomeProbe();
  return {
    lstat: (path) => lstatSync(path),
    realpath: base.realpath,
    read: (path) => {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const buffer = Buffer.alloc(MAX_PLIST_BYTES + 1);
        const length = readSync(fd, buffer, 0, buffer.length, 0);
        if (length > MAX_PLIST_BYTES) throw new Error("plist too large");
        return buffer.subarray(0, length).toString("utf8");
      } finally {
        closeSync(fd);
      }
    },
    getuid: base.getuid,
  };
}

/**
 * A bootstrap plist is admissible only when it is a canonical (no symlink hop),
 * regular, single-link, owner-only file strictly inside the fixture whose one
 * `Label` is exactly one of the three scoped fixed labels or a fixture agent /
 * agent-helper label.
 */
function admissibleFixturePlist(path: string | undefined, scope: FixtureAccountScope, probe: FixturePlistProbe): boolean {
  if (path === undefined || !isAbsolute(path) || resolve(path) !== path || !isStrictlyInside(path, scope.home)) return false;
  try {
    if (probe.realpath(path) !== path) return false;
    const details = probe.lstat(path);
    if (details.isSymbolicLink() || !details.isFile() || details.nlink !== 1 || details.uid !== probe.getuid()
      || (details.mode & 0o077) !== 0 || details.size > MAX_PLIST_BYTES) return false;
    const labels = [...probe.read(path).matchAll(/<key>Label<\/key>\s*<string>([^<]*)<\/string>/gu)].map((match) => match[1]);
    return labels.length === 1 && isFixtureScopedServiceLabel(labels[0]!, scope);
  } catch {
    return false;
  }
}

/**
 * Last line of defence inside every launchctl invocation of a fixture process:
 * read-only subcommands pass; `bootstrap` needs an admissible fixture plist
 * naming a scoped label; `bootout/kickstart/kill/enable/disable` must address
 * exactly one of the three scoped labels by service target (path-form bootout
 * is unused and refused). Production (no scope) is untouched.
 */
export function assertFixtureLaunchctlArguments(
  args: readonly string[],
  scope: FixtureAccountScope | undefined = activeFixtureAccountScope(),
  probe: FixturePlistProbe = defaultFixturePlistProbe(),
): void {
  if (scope === undefined) return;
  const [command, ...rest] = args;
  if (command !== undefined && READ_ONLY_LAUNCHCTL.has(command)) return;
  // Only this user's GUI domain.
  const uid = probe.getuid();
  const domain = `gui/${String(uid)}`;
  const allowed = (() => {
    switch (command) {
      case "bootstrap":
        return rest.length === 2 && rest[0] === domain && admissibleFixturePlist(rest[1], scope, probe);
      case "bootout":
        return rest.length === 1 && fixtureServiceTarget(rest[0], scope, uid);
      case "kickstart": {
        const target = rest.filter((argument) => argument !== "-k" && argument !== "-p");
        return target.length === 1 && rest.length <= 3 && fixtureServiceTarget(target[0], scope, uid);
      }
      case "kill":
        return rest.length === 2 && fixtureServiceTarget(rest[1], scope, uid);
      case "enable":
      case "disable":
        return rest.length === 1 && fixtureServiceTarget(rest[0], scope, uid);
      default:
        return false;
    }
  })();
  if (!allowed) {
    throw new Error(`Refusing launchctl ${command ?? "(none)"} outside the internal fixture account home allowlist.`);
  }
}
