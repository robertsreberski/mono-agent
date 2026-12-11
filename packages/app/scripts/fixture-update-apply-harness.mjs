#!/usr/bin/env node
// Opt-in real-launchd harness for `mono-agent update` (phase 5): inside a
// FIXTURE account home it builds a source checkout of this worktree's HEAD
// with a local bare upstream, starts a fixture console and a credential-free
// fixture agent from that checkout, makes the agent BUSY (an owner turn whose
// provider stream a harness-owned loopback server holds open), pushes a
// candidate commit and runs the real `mono-agent update`. It proves the busy
// agent is interrupted and restarted onto the candidate before the console,
// that a second update has nothing to do, and that `--agent` restarts only
// the agent. Real launchd, throwaway labels. Both candidates record which
// pnpm their builds ran, top-level and nested: update #1 must build with the
// compatible host pnpm; candidate #2 pins a fixture pnpm that no host pnpm is
// compatible with, so update #3 must install the updater's private copy from
// a fixture-local tarball (never a registry) and build with it.
//
// Never run by test suites. Modes:
//   --plan [--transcript <file>]   read-only: print the allowlist and every
//                                  command and file write the real run WOULD
//                                  perform; mutate nothing.
//   --execute --transcript <file> [--deadline-minutes <n>]
//                                  real run inside a fresh fixture account home
//                                  under /private/tmp (macOS only).
//   --scenario managed-clone       (with either mode) the checkout is a
//                                  hand-made managed clone at the fixed fixture
//                                  path ~/.mono-agent/updates/source/repo, started
//                                  DETACHED at a local release tag and enrolled by
//                                  its own CLI; update #1 must reattach it to
//                                  nightly main, update #3 is an ordinary in-place
//                                  nightly, and another CLI's lifecycle commands
//                                  on its services must be refused. Without the
//                                  flag the default scenario is unchanged.
//   --scenario npm-handoff         (with either mode) the services start from a
//                                  real fixture npm layout (`pnpm deploy` of the
//                                  release, offline from the fixture store) on
//                                  nightly, trusting the fixture upstream; the npm
//                                  CLI's `mono-agent update` moves them to the
//                                  managed clone it creates at the fixed fixture
//                                  path; a stopped agent stays on npm; the clone's
//                                  own CLI then updates in place.
//   --scenario npm-handoff-console the same, but the move is checked, confirmed
//                                  and followed through the console's HTTP API
//                                  (same-Origin requests, as the browser sends
//                                  them) across the console's own replacement.
//                                  Before Move is offered, the console must list
//                                  an orphaned controller and an occupied clone
//                                  location together (readiness); both are fixed
//                                  before the move is confirmed.
// Internal: --probe-child <json> (read-only probes, run under the fixture env).
//
// Safety: the fixture lives under the fixed, validated parent realpath("/tmp")
// (never the caller's TMPDIR) and no child receives TMPDIR, so every hop
// validates the scope against the same temp root. Every harness-owned mutation
// is asserted against an exact allowlist (five labels, seven in the
// npm-handoff scenarios; one filesystem root; loopback ports) before it
// happens. Child processes run with the internal fixture account home, whose
// seam refuses any launchctl mutation outside the fixture-scoped labels and
// admissible fixture plists, and lets a check or a move ask and fetch only a
// local upstream inside the fixture. The owner's pnpm store and this
// worktree's repository are only READ (APFS clone, git fetch).
// Before/after snapshots are LIMITED evidence (launchd label names, PIDs of
// long-running mono-agent jobs and shallow directory metadata), not proof
// that nothing changed.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  boundedTail, classifyOutages, compareEvidence, evaluateCloneLifecycleRefusal, evaluateConsoleBlockers, evaluateConsoleMove, evaluateFirstUpdate, evaluateHandoff, evaluateReassessment,
  evaluateManagedCloneBranch, evaluateManagedCloneEnrollment, evaluateMoveOffer, evaluateNothingToDo, evaluatePnpmExecution, evaluateSubsetUpdate, labelEvidence,
  parseConsoleUpdateView,
  outagesFromProbes, parseLaunchctlList, printExcerpt, scrubJson, summarizeEvidence,
} from "./fixture-harness-evidence.mjs";
import { startLoopbackProvider } from "./fixture-harness-loopback.mjs";
import {
  fixturePnpmVersion, hostPnpmPackage, instrumentRootManifest, instrumentWebManifest, packFixturePnpm, PNPM_RECORD_FILE, PNPM_RECORDER_PATH,
  pnpmRecorderSource, readPnpmRecords,
} from "./fixture-harness-pnpm.mjs";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(appRoot, "..", "..");
const dist = (path) => new URL(`../dist/${path}`, import.meta.url).href;
const worktreeCli = join(appRoot, "dist", "cli.js");

const {
  defaultFixtureAccountHomeProbe,
  FIXTURE_ACCOUNT_HOME_ENV,
  FIXTURE_ACCOUNT_HOME_MARKER_FILE,
  FIXTURE_ACCOUNT_HOME_MARKER_SCHEMA,
  FIXTURE_SCOPED_PRODUCTION_LABELS,
  resolveFixtureAccountScope,
  scopedFixedServiceLabel,
} = await import(dist("host/fixture-account-home.js"));
const { scrubRunnerLogMessage } = await import(dist("service/update/apply-runner-log.js"));
const { serviceId } = await import(dist("service/update/inventory.js"));
const NPM_SCENARIOS = ["npm-handoff", "npm-handoff-console"];
const SCENARIOS = ["default", "managed-clone", ...NPM_SCENARIOS];

const TEMP_PARENT_INPUT = "/tmp";
const READ_ONLY_LAUNCHCTL = new Set(["print", "list"]);
const DEFAULT_DEADLINE_MINUTES = 40;
/** Each helper's load pass waits a label-derived dispersion delay of at most 120 s, then runs. */
const HELPER_FIRST_PASS_WAIT_MS = 180_000;
const AGENT_FOLDER = "fixture-agent";
/** npm-handoff: an agent started by the npm CLI and then stopped (definitions kept), so the move must skip it. */
const STOPPED_AGENT_FOLDER = "fixture-agent-stopped";
/** launchd still lists a booted-out label while its worker exits. */
const STOPPED_AGENT_BOOTOUT_WAIT_MS = 30_000;
const PROVIDER_ID = "fixtureloop";
const PROVIDER_MODEL = "fixture-model";
const AGENT_MODEL_ID = "fixture-agent";
const KEY_ENV = "FIXTURE_LOOPBACK_KEY";
const CANDIDATE_FILE = "fixture-update-candidate.txt";
const GIT_IDENTITY = { name: "Fixture Harness", email: "fixture-harness@example.invalid" };
/**
 * Measured on the reference host with these exact commands outside launchd
 * (2026-12): fetch + clone 2.4 s, store clone 17 s (≈65k files), offline
 * install 4.6 s, build 37.6 s, no-op frozen install 0.2 s. The updater's
 * build runs under launchd and may be throttled.
 */
const EXPECTED_RUNTIME = [
  ["git: bare upstream fetch of HEAD's history + local clone", "~3 s"],
  ["APFS clone of the owner's pnpm store into the fixture (no data copied)", "~20 s"],
  ["pnpm install --frozen-lockfile --offline (fixture store)", "~5 s"],
  ["pnpm run build (initial)", "~40 s"],
  ["web start + agent start (runtime closures staged)", "~20–60 s"],
  ["wait for both recovery helpers' first pass (label-derived dispersion ≤ 120 s; must not restart anything)", "≤ ~2 min"],
  ["update #1 (fetch, build ~35 s under launchd, busy agent + console cutover)", "~1–2 min (up to ~5 min if launchd throttles the build)"],
  ["update #2 (nothing to do)", "~5–15 s"],
  ["update #3 --agent (second candidate: install the private fixture pnpm, build again + agent restart)", "~1–2 min"],
  ["cleanup (stop, bootouts, absence proof, remove ~1 GB apparent fixture tree)", "~10–30 s"],
];
/** npm-handoff scenarios: added rows (same reference host, estimated). */
const EXPECTED_RUNTIME_NPM = [
  ["npm-handoff: pnpm deploy of the release into the fixture npm layout (offline, fixture store)", "~5 s"],
  ["npm-handoff: the move in place of update #1 (ls-remote, fetch, install, build ~40 s under launchd, busy agent + console transfer, policy commit)", "~2–3 min (up to ~6 min if launchd throttles the build)"],
];

function fail(message) {
  process.stderr.write(`[harness] FAIL: ${message}\n`);
  process.exit(1);
}

function log(line) { process.stdout.write(`${line}\n`); }

function isInsideOrEqual(path, root) {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

// ---------------------------------------------------------------- temp parent and transcript

/** The fixed fixture parent: realpath("/tmp"), a real root-owned sticky directory disjoint from the real home. */
function validatedTempParent(realHome) {
  let parent;
  try { parent = realpathSync(TEMP_PARENT_INPUT); } catch { fail("/tmp cannot be resolved"); }
  const details = lstatSync(parent);
  if (!details.isDirectory() || details.isSymbolicLink()) fail(`${parent} is not a real directory`);
  if (details.uid !== 0) fail(`${parent} is not owned by root`);
  if ((details.mode & 0o1000) === 0) fail(`${parent} is not sticky`);
  const home = realpathSync(realHome);
  if (isInsideOrEqual(parent, home) || isInsideOrEqual(home, parent)) fail(`${parent} overlaps the real account home`);
  return parent;
}

/** A fresh transcript file outside the repository, the real ~/.mono-agent, the real LaunchAgents and the temp parent. */
function validatedTranscriptPath(raw, realHome, tempParent) {
  if (raw === undefined) return undefined;
  const path = resolve(raw);
  let parent;
  try { parent = realpathSync(dirname(path)); } catch { fail(`the transcript directory ${dirname(path)} does not exist`); }
  const canonical = join(parent, path.slice(dirname(path).length + 1));
  const home = realpathSync(realHome);
  const refused = [
    [realpathSync(repoRoot), "the repository"],
    [join(home, ".mono-agent"), "the real ~/.mono-agent"],
    [join(home, "Library", "LaunchAgents"), "the real ~/Library/LaunchAgents"],
    [tempParent, "the fixture temp parent"],
  ];
  for (const [root, name] of refused) {
    if (isInsideOrEqual(canonical, root)) fail(`refusing a transcript inside ${name}`);
  }
  if (existsSync(canonical)) fail(`refusing to overwrite the existing transcript ${canonical}`);
  return canonical;
}

// ---------------------------------------------------------------- allowlist

/**
 * Every name the run may create or address. The agent labels are computed
 * exactly as `deriveLaunchdLabel` does under the fixture seam
 * (`com.mono-agent.fx<fixture id 16>-<sha256(canonical config path)[0..8]>`)
 * and re-derived by the fixture's own code before the agent starts.
 */
function buildAllowlist({ fixtureId, fixtureHome, ports, scenario = "default" }) {
  const scope = { home: fixtureHome, fixtureId, labelSuffix: `.fixture-${fixtureId.slice(0, 16)}` };
  const fixed = FIXTURE_SCOPED_PRODUCTION_LABELS.map((label) => scopedFixedServiceLabel(label, scope));
  for (const label of fixed) {
    if (FIXTURE_SCOPED_PRODUCTION_LABELS.includes(label) || label.startsWith("com.mono-agent.")) fail(`unsafe fixture label ${label}`);
  }
  const agentAt = (folder) => {
    const config = join(fixtureHome, "agents", folder, "mono-agent.config.json");
    const suffix = `fx${fixtureId.slice(0, 16)}-${createHash("sha256").update(config).digest("hex").slice(0, 8)}`;
    return { folder: join(fixtureHome, "agents", folder), config, label: `com.mono-agent.${suffix}`, helperLabel: `com.mono-agent-maintenance.${suffix}` };
  };
  const { folder: agentFolder, config: agentConfig, label: agentLabel, helperLabel } = agentAt(AGENT_FOLDER);
  // The bundle directory and executable keep "Mono Agent" (the signed launcher
  // anchors its runtime to ".../launchers/Mono Agent.app/Contents/MacOS/Mono
  // Agent", here inside the fixture home); identifier, TCC ids and the name
  // macOS shows are fixture-scoped.
  const launcher = {
    id: `dev.mono-agent.launcher${scope.labelSuffix}`,
    bundle: "Mono Agent.app",
    displayName: `Mono Agent Fixture ${fixtureId.slice(0, 16)}`,
    tccPrefix: `dev.mono-agent.tcc${scope.labelSuffix}`,
  };
  if (launcher.id === "dev.mono-agent.launcher" || launcher.displayName === "Mono Agent" || launcher.tccPrefix === "dev.mono-agent.tcc") {
    fail("the fixture launcher identity would be a production identity");
  }
  // The managed clone lives at its fixed path inside the fixture home.
  const clonePath = join(fixtureHome, ".mono-agent", "updates", "source", "repo");
  const checkout = scenario === "managed-clone" ? clonePath : join(fixtureHome, "checkout");
  // npm-handoff: the services start from an npm-style global install (the
  // build checkout above only produces it and is removed); the move creates
  // the managed clone at its fixed path.
  const npm = NPM_SCENARIOS.includes(scenario);
  const npmPrefix = join(fixtureHome, "npm-global");
  const npmPackageRoot = join(npmPrefix, "lib", "node_modules", "@mono-agent", "app");
  const stoppedAgent = npm ? agentAt(STOPPED_AGENT_FOLDER) : undefined;
  return {
    scenario,
    labels: [...fixed, agentLabel, helperLabel, ...(stoppedAgent === undefined ? [] : [stoppedAgent.label, stoppedAgent.helperLabel])],
    webLabel: fixed[0], webMaintenanceLabel: fixed[1], updaterLabel: fixed[2], agentLabel, helperLabel,
    root: fixtureHome, ports, scope,
    consoleName: `fixture-${fixtureId.slice(0, 16)}`,
    launcher,
    upstream: join(fixtureHome, "upstream.git"),
    checkout,
    fixtureCli: npm ? join(npmPackageRoot, "dist", "cli.js") : join(checkout, "packages", "app", "dist", "cli.js"),
    agentFolder, agentConfig,
    ...(npm ? {
      npm: { prefix: npmPrefix, packageRoot: npmPackageRoot, cliPath: join(npmPackageRoot, "dist", "cli.js"), shim: join(npmPrefix, "bin", "mono-agent") },
      clone: { repo: clonePath, cliPath: join(clonePath, "packages", "app", "dist", "cli.js") },
      stoppedAgent,
    } : {}),
  };
}

/** Fail unless the fixture's only launcher bundle carries exactly the fixture-scoped identifier and display name. */
function assertFixtureLauncherIdentity(allow) {
  const launchers = join(allow.root, ".mono-agent", "launchers");
  const names = existsSync(launchers) ? readdirSync(launchers).filter((name) => name.endsWith(".app")) : [];
  if (names.length !== 1 || names[0] !== allow.launcher.bundle) throw new Error(`the fixture launchers are ${names.join(", ") || "none"}, not exactly ${allow.launcher.bundle}`);
  const info = readFileSync(join(launchers, allow.launcher.bundle, "Contents", "Info.plist"), "utf8");
  const values = (key) => [...info.matchAll(new RegExp(`<key>${key}</key><string>([^<]*)</string>`, "gu"))].map((match) => match[1]);
  const ids = values("CFBundleIdentifier");
  if (ids.length !== 1 || ids[0] !== allow.launcher.id) throw new Error(`the fixture launcher identifier is ${String(ids.join(","))}, not ${allow.launcher.id}`);
  for (const key of ["CFBundleName", "CFBundleDisplayName"]) {
    if (values(key).join(",") !== allow.launcher.displayName) throw new Error(`the fixture launcher ${key} is not ${allow.launcher.displayName}`);
  }
  return { id: ids[0], bundle: allow.launcher.bundle, displayName: allow.launcher.displayName };
}

/** Assert BEFORE every harness-owned mutation (and every child it spawns). */
function assertAllowed(allow, step) {
  for (const path of step.writes ?? []) {
    if (!isInsideOrEqual(resolve(path), allow.root)) fail(`${step.kind} would write ${path}, outside the allowlist`);
  }
  if (step.kind === "launchctl") {
    const [command, ...rest] = step.args;
    if (READ_ONLY_LAUNCHCTL.has(command)) return;
    if (command === "kill" && allow.scenario === "npm-handoff" && rest.length === 2 && rest[0] === "SIGKILL"
      && /^gui\/\d+\//u.test(rest[1]) && rest[1].split("/").at(-1) === allow.updaterLabel) return;
    const label = rest.length === 1 ? /^gui\/\d+\/(.+)$/u.exec(rest[0])?.[1] : undefined;
    if (!(command === "bootout" && label !== undefined && allow.labels.includes(label))) {
      fail(`launchctl ${step.args.join(" ")} is outside the allowlist`);
    }
    return;
  }
  if (step.kind === "mkdir" || step.kind === "write" || step.kind === "remove") {
    if (!isInsideOrEqual(resolve(step.path), allow.root)) fail(`${step.kind} ${step.path} is outside the allowlist`);
    return;
  }
  if (step.kind === "validate" || step.kind === "listen" || step.kind === "http") {
    if (step.port !== undefined && !Object.values(allow.ports).includes(step.port)) fail(`port ${String(step.port)} is outside the allowlist`);
    return;
  }
  if (step.kind === "signal") {
    if (typeof step.match !== "string" || step.match !== allow.root) fail("a signal step must target only processes of the fixture root");
    return;
  }
  if (step.kind === "spawn") {
    if (step.env?.[FIXTURE_ACCOUNT_HOME_ENV] !== allow.root || step.env?.HOME !== allow.root) {
      fail("a child would run outside the fixture account home");
    }
    for (const name of ["TMPDIR", "TMP", "TEMP"]) {
      if (step.env?.[name] !== undefined) fail(`a child would receive ${name}`);
    }
    if (step.cwd === undefined || !isInsideOrEqual(resolve(step.cwd), allow.root)) fail(`a child would run in ${String(step.cwd)}, outside the fixture root`);
    for (const port of step.ports ?? []) if (!Object.values(allow.ports).includes(port)) fail(`port ${String(port)} is outside the allowlist`);
    return;
  }
  fail(`unknown step kind ${String(step.kind)}`);
}

// ---------------------------------------------------------------- processes and read-only probes

const activeChildren = new Set();

function runCapture(executable, args, { env = process.env, cwd, timeoutMs = 60_000, maxBytes = 4 * 1024 * 1024 } = {}) {
  return new Promise((resolvePromise) => {
    const started = Date.now();
    // Own process group, so a deadline or signal ends the whole child tree.
    const child = spawn(executable, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"], detached: true });
    activeChildren.add(child);
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } }, timeoutMs);
    child.stdout.on("data", (chunk) => { if (stdout.length < maxBytes) stdout += chunk; });
    child.stderr.on("data", (chunk) => { if (stderr.length < maxBytes) stderr += chunk; });
    const done = (code) => {
      clearTimeout(timer);
      activeChildren.delete(child);
      resolvePromise({ code, stdout, stderr, pid: child.pid, exitedAt: new Date().toISOString(), ms: Date.now() - started });
    };
    child.on("error", (error) => { stderr += String(error); done(127); });
    child.on("close", (code, signal) => done(code ?? (signal === null ? 1 : 128)));
  });
}

function killActiveChildren() {
  for (const child of activeChildren) {
    try { process.kill(-child.pid, "SIGTERM"); } catch { /* gone */ }
  }
}

async function loadedLabels() {
  const listed = await runCapture("/bin/launchctl", ["list"]);
  if (listed.code !== 0) throw new Error(`launchctl list exited ${String(listed.code)}`);
  return parseLaunchctlList(listed.stdout);
}

function entryType(details) {
  if (details.isSymbolicLink()) return "symlink";
  if (details.isDirectory()) return "dir";
  if (details.isFile()) return "file";
  return "other";
}

/** names + types only (real ~/.mono-agent top level) or names + sizes + mtimes (real LaunchAgents). */
function directoryListing(path, detail) {
  if (!existsSync(path)) return [];
  return readdirSync(path).sort().map((name) => {
    const details = lstatSync(join(path, name));
    return detail === "metadata"
      ? `${name}\t${String(details.size)}\t${String(details.mtimeMs)}`
      : `${name}\t${entryType(details)}`;
  });
}

async function snapshot(allowLabels, real) {
  return {
    ...labelEvidence(await loadedLabels(), allowLabels),
    launchAgents: directoryListing(real.launchAgents, "metadata"),
    stateRoot: directoryListing(real.stateRoot, "types"),
  };
}

function describeSnapshot(name, snap) {
  const { strict, informational } = summarizeEvidence(snap);
  log(`  ${name} (limited evidence — label names, PIDs of main agent jobs and the console, shallow entry metadata only):`);
  log(`    strict: ${String(strict.monoAgentNamespaceLabels.count)} mono-agent namespace labels outside the allowlist, `
    + `PIDs compared for ${String(strict.monoAgentNamespaceLabels.pidCompared)} main agent/console labels (${String(strict.monoAgentNamespaceLabels.pidComparedRunning)} running; digest ${strict.monoAgentNamespaceLabels.digest}); `
    + `${String(strict.realLaunchAgentsNamesSizesMtimes.count)} real LaunchAgents entries by name/size/mtime (digest ${strict.realLaunchAgentsNamesSizesMtimes.digest}); `
    + `${String(strict.realMonoAgentTopLevelNamesTypes.count)} real ~/.mono-agent top-level entries by name/type (digest ${strict.realMonoAgentTopLevelNamesTypes.digest})`);
  log(`    informational (never fails the run): ${String(informational.monoAgentNamespaceRunningInclHelpers)} namespace labels running incl. calendar helpers; ${String(informational.otherLoadedGuiLabels.count)} other loaded gui labels (digest ${informational.otherLoadedGuiLabels.digest})`);
}

function ephemeralLoopbackPort(exclude = []) {
  return new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolvePromise(port));
    });
  }).then((port) => (exclude.includes(port) ? ephemeralLoopbackPort(exclude) : port));
}

/** Deliberately without TMPDIR/TMP/TEMP: every hop's os.tmpdir() is /tmp. */
function fixtureEnvironment(home) {
  return {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: home,
    [FIXTURE_ACCOUNT_HOME_ENV]: home,
    ...(process.env.USER === undefined ? {} : { USER: process.env.USER }),
    ...(process.env.LOGNAME === undefined ? {} : { LOGNAME: process.env.LOGNAME }),
    LANG: "C",
  };
}

/** Git children in the fixture: no system or global config, no hooks, fixed identity for the fixture's own commits. */
function gitEnvironment(home) {
  return {
    ...fixtureEnvironment(home),
    PATH: "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: GIT_IDENTITY.name,
    GIT_AUTHOR_EMAIL: GIT_IDENTITY.email,
    GIT_COMMITTER_NAME: GIT_IDENTITY.name,
    GIT_COMMITTER_EMAIL: GIT_IDENTITY.email,
  };
}

/** Read-only facts about this worktree: the committed HEAD the fixture builds, and whether the tree is dirty (informational). */
async function worktreeSource(git) {
  const env = { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0", LANG: "C", HOME: "/" };
  const head = (await runCapture(git, ["-C", repoRoot, "rev-parse", "--verify", "HEAD^{commit}"], { env })).stdout.trim();
  const ref = await runCapture(git, ["-C", repoRoot, "symbolic-ref", "--quiet", "HEAD"], { env });
  const status = await runCapture(git, ["-C", repoRoot, "status", "--porcelain=v1", "--untracked-files=no"], { env });
  if (!/^[0-9a-f]{40}$/u.test(head)) fail("this worktree's HEAD does not resolve");
  // A detached worktree is fetched by `HEAD`; either way the fetched main is
  // verified to be exactly this commit before anything is built.
  if (ref.code !== 0 && ref.code !== 1) fail("this worktree's HEAD could not be read");
  return { head, ref: ref.code === 0 ? ref.stdout.trim() : "HEAD", dirty: status.stdout.trim().length > 0 };
}

/** The last absolute path printed (pnpm may add notices around it). */
function lastPathLine(stdout) {
  return stdout.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("/")).at(-1) ?? "";
}

/** The owner's pnpm store: READ only (APFS-cloned into the fixture so offline installs work without touching it). */
async function ownerPnpmStore(pnpm, realHome) {
  // No update-notifier write into the owner's pnpm cache: the plan writes nothing.
  const printed = await runCapture(pnpm[0], [...pnpm.slice(1), "store", "path"], { cwd: repoRoot, env: { ...process.env, npm_config_update_notifier: "false" } });
  const store = lastPathLine(printed.stdout);
  if (printed.code !== 0 || !isAbsolute(store) || !existsSync(store) || !lstatSync(store).isDirectory()) fail("the owner's pnpm store could not be located");
  const canonical = realpathSync(store);
  if (isInsideOrEqual(canonical, join(realpathSync(realHome), ".mono-agent"))) fail("the pnpm store is inside the real ~/.mono-agent");
  return canonical;
}

// ---------------------------------------------------------------- the step list

function stepsFor(allow, uid, inputs) {
  const home = allow.root;
  const env = fixtureEnvironment(home);
  const gitEnv = gitEnvironment(home);
  const updates = join(home, ".mono-agent", "updates");
  const target = (label) => `gui/${String(uid)}/${label}`;
  const plist = (label) => join(home, "Library", "LaunchAgents", `${label}.plist`);
  const node = process.execPath;
  const cli = allow.fixtureCli;
  const git = inputs.git;
  const pnpm = inputs.pnpm;
  const fixtureStore = inputs.fixtureStore;
  const candidateIndex = join(home, ".candidate-index");
  const clone = allow.scenario === "managed-clone";
  const npm = allow.npm !== undefined;
  const viaConsole = allow.scenario === "npm-handoff-console";
  const releaseTag = `v${String(inputs.version)}`;
  // The checkout an in-place update builds: the managed clone after a move.
  const updated = npm ? allow.clone.repo : allow.checkout;
  const updateEffects = (selection) => [
    `preflight (read-only) + fetch ${allow.upstream} main into the checkout's private apply ref; write ${join(updates, ".apply.lock")}, ${join(updates, "apply-journal.json")}, ${join(updates, "apply-updater.plist")}`,
    `materialize the runner closure under ${join(home, ".mono-agent", "runtimes")}; launchctl bootstrap gui/${String(uid)} ${join(updates, "apply-updater.plist")} (${allow.updaterLabel})`,
    clone && selection === "all"
      ? `updater: hold ${join(updates, "apply-hold.json")}, drain ${allow.helperLabel}, publish ${allow.checkout} local main at the target (update-ref from the proven old main) and attach the detached release to it, pnpm install --frozen-lockfile (store ${fixtureStore}), pnpm run build, attest`
      : `updater: hold ${join(updates, "apply-hold.json")}, drain ${allow.helperLabel}, fast-forward ${updated} main, pnpm install --frozen-lockfile (store ${fixtureStore}), pnpm run build, attest`,
    selection === "all"
      ? `updater cutover: stage the candidate closure; launchctl bootout ${target(allow.helperLabel)} + ${target(allow.agentLabel)} (busy turn interrupted), rewrite + bootstrap both agent plists; then bootout ${target(allow.webMaintenanceLabel)} + ${target(allow.webLabel)}, rewrite + bootstrap both console plists; journal terminal, hold cleared`
      : `updater cutover: stage the candidate closure; launchctl bootout ${target(allow.helperLabel)} + ${target(allow.agentLabel)}, rewrite + bootstrap both agent plists (console NOT selected: untouched); journal terminal, hold cleared`,
  ];
  return {
    mkdirHome: { kind: "mkdir", path: home, detail: "fixture account home (exclusive mkdir under the validated temp parent, mode 0700)" },
    marker: { kind: "write", path: join(home, FIXTURE_ACCOUNT_HOME_MARKER_FILE), detail: "fixture marker (0600, schema + random id)" },
    seedState: { kind: "mkdir", path: join(home, ".mono-agent"), detail: "seed owner-private state parent (0700)" },
    seedLibrary: { kind: "mkdir", path: join(home, "Library"), detail: "seed owner-private Library parent (0700)" },
    validate: { kind: "validate", detail: "validate the fixture with the seam's own checks against temp root /tmp (read-only)" },
    upstreamInit: {
      kind: "spawn", env: gitEnv, cwd: home, writes: [allow.upstream],
      argv: [git, "init", "--bare", "--quiet", "--initial-branch=main", allow.upstream], detail: "fixture bare upstream",
    },
    upstreamFetch: {
      kind: "spawn", env: gitEnv, cwd: allow.upstream, writes: [allow.upstream],
      argv: [git, "fetch", "--quiet", "--no-tags", repoRoot, `+${inputs.sourceRef}:refs/heads/main`],
      detail: `READ this worktree's committed history (${inputs.sourceHead.slice(0, 12)}) into the fixture upstream's main; nothing is written to the source repository`,
    },
    ...(clone || npm ? {
      releaseTag: {
        kind: "spawn", env: gitEnv, cwd: allow.upstream, writes: [allow.upstream],
        argv: [git, "tag", "-a", "-m", `fixture release ${String(inputs.version)}`, releaseTag, "refs/heads/main"],
        detail: npm
          ? `annotated release tag ${releaseTag} at the fixture upstream's main (the version packages/app declares there): the npm install's release, the move's floor`
          : `annotated release tag ${releaseTag} at the fixture upstream's main (the version packages/app declares there), so the clone can start from a verified detached release`,
      },
    } : {}),
    ...(clone ? {
      reservation: {
        kind: "mkdir", path: join(updates, "source"),
        detail: `the managed clone's reservation as an owner prepares it by hand: ${updates} (0700) and ${join(updates, "source")} (0700)`,
      },
    } : {}),
    checkoutClone: {
      kind: "spawn", env: gitEnv, cwd: home, writes: [allow.checkout],
      argv: [git, "clone", "--quiet", "--no-hardlinks", allow.upstream, allow.checkout],
      detail: clone
        ? `hand-made managed clone at the FIXED fixture path ${allow.checkout}; origin = ${allow.upstream} (a local path upstream, trusted by the fixture policy below)`
        : npm ? `build checkout of the release on main (it only produces the npm layout below and is then removed); origin = ${allow.upstream}`
          : `fixture source checkout on main; origin = ${allow.upstream} (a local path upstream, trusted by the fixture policy below)`,
    },
    ...(clone ? {
      cloneDetach: {
        kind: "spawn", env: gitEnv, cwd: allow.checkout, writes: [allow.checkout],
        argv: [git, "checkout", "--quiet", "--detach", releaseTag],
        detail: `start the clone DETACHED at ${releaseTag} (the state a stable update leaves); local main stays at the same commit`,
      },
    } : {}),
    storePath: {
      kind: "spawn", env, cwd: allow.checkout, writes: [],
      argv: [...pnpm, "store", "path"], detail: `read-only: the store pnpm uses under HOME=<fixture> (must be ${fixtureStore})`,
    },
    storeClone: {
      kind: "spawn", env, cwd: home, writes: [fixtureStore],
      argv: ["/bin/cp", "-c", "-R", inputs.ownerStore, fixtureStore],
      detail: "APFS clone (clonefile, no data copied) of the owner's pnpm store into the fixture's own store; the owner's store is only read",
    },
    storeProjects: { kind: "remove", path: join(fixtureStore, "projects"), detail: "drop the cloned store's project registry (symlinks to the owner's checkouts)" },
    install: {
      kind: "spawn", env, cwd: allow.checkout, writes: [allow.checkout, fixtureStore],
      argv: [...pnpm, "install", "--frozen-lockfile", "--offline"], detail: "offline install from the fixture store (~4 s)",
    },
    build: {
      kind: "spawn", env, cwd: allow.checkout, writes: [allow.checkout],
      argv: [...pnpm, "run", "build"], detail: "initial root build of HEAD in the fixture checkout (~35 s); writes the attested build marker",
    },
    ...(npm ? {
      npmParents: { kind: "mkdir", path: dirname(allow.npm.packageRoot), detail: `the fixture npm prefix's ${dirname(allow.npm.packageRoot)} (0700), as \`npm install -g\` lays it out` },
      npmDeploy: {
        kind: "spawn", env, cwd: allow.checkout, writes: [allow.npm.prefix, allow.checkout, fixtureStore],
        argv: [...pnpm, "--config.inject-workspace-packages=true", "--filter", "@mono-agent/app", "deploy", "--prod", "--offline", allow.npm.packageRoot],
        detail: "the npm layout: the built @mono-agent/app with its production closure (workspace packages copied in, as packed; third-party packages from the fixture store by the lockfile, offline) — what npm would install, without a registry",
      },
      npmTrim: {
        kind: "remove", path: join(allow.npm.packageRoot, "pnpm-lock.yaml"), paths: [join(allow.npm.packageRoot, "pnpm-lock.yaml"), join(allow.npm.packageRoot, "pnpm-workspace.yaml")],
        detail: "drop the deploy's own lockfile and workspace file (not part of an npm package)",
      },
      npmShim: { kind: "write", path: allow.npm.shim, detail: `the \`mono-agent\` npm puts on PATH: symlink → ../lib/node_modules/@mono-agent/app/dist/cli.js` },
      npmVersion: {
        kind: "spawn", env, cwd: home, writes: [],
        argv: [node, allow.npm.cliPath, "--version"], detail: `read-only: the npm install's CLI runs on its own and reports ${String(inputs.version)}; its package root is recorded (names, package.json, dist/cli.js digests) with the shim's target`,
      },
    } : {}),
    ...(clone ? {
      originTrusted: {
        kind: "spawn", env: gitEnv, cwd: allow.checkout, writes: [allow.checkout],
        argv: [git, "remote", "set-url", "origin", inputs.trustedOrigin],
        detail: `point the clone's origin at the built-in trusted upstream for enrollment only (local config write; the enrollment verifies it locally with \`ls-remote --get-url\`, no network)`,
      },
    } : {}),
    enroll: {
      kind: "spawn", env, cwd: home, writes: [updates],
      argv: [node, cli, "update", "status", "--channel", "nightly"],
      detail: clone
        ? "the clone's OWN CLI enrolls it as the managed clone on nightly (no policy exists yet; origin verified against the built-in trusted set); the paced update check itself refuses under the fixture seam and fetches nothing"
        : npm ? "the npm install's CLI enrolls it on nightly (an npm-install policy); its paced check refuses under the fixture seam (the policy trusts no fixture-local upstream yet) and asks nothing"
          : "enroll the fixture checkout on nightly (writes the fixture policy); the paced update check itself refuses under the fixture seam and fetches nothing",
    },
    ...(clone ? {
      originFixture: {
        kind: "spawn", env: gitEnv, cwd: allow.checkout, writes: [allow.checkout],
        argv: [git, "remote", "set-url", "origin", allow.upstream],
        detail: "point the clone's origin back at the fixture upstream (every later fetch is local)",
      },
    } : {}),
    trustUpstream: {
      kind: "write", path: join(updates, "policy.json"),
      detail: `add trustedUpstreams: ["${allow.upstream}"] to the fixture policy (atomic replace, 0600); production trust rules decide it (a local path upstream is an ordinary owner-approved endpoint)`,
    },
    ...(npm ? {
      competingEnroll: {
        kind: "spawn", env, cwd: home, writes: [updates],
        argv: [node, join(allow.checkout, "packages", "app", "dist", "cli.js"), "update", "status", "--channel", "stable", "--json"],
        detail: "the build checkout's different CLI must refuse to replace the npm enrollment and leave policy.json byte-for-byte unchanged",
      },
      removeBuildCheckout: { kind: "remove", path: allow.checkout, detail: "remove the build checkout: nothing the services or the move use comes from it" },
    } : {}),
    provider: {
      kind: "listen", port: allow.ports.provider,
      detail: `harness-owned OpenAI-compatible provider on 127.0.0.1:${String(allow.ports.provider ?? "<ephemeral>")} (dummy bearer; unarmed it answers "ok", armed it holds the stream open with one chunk every 2 s)`,
    },
    agentFolder: { kind: "mkdir", path: allow.agentFolder, detail: "fixture agent folder (0700)" },
    agentFiles: {
      kind: "write", path: allow.agentConfig,
      detail: `IDENTITY.md, .env (0600: ${KEY_ENV}=<random dummy>), mono-agent.config.json: model ${PROVIDER_ID}:${PROVIDER_MODEL} (openai_compat at the loopback provider), openaiApi on 127.0.0.1:${String(allow.ports.agentApi)}, no tools`,
    },
    agentLabelCheck: {
      kind: "spawn", env, cwd: home, writes: [],
      argv: [node, fileURLToPath(import.meta.url), "--probe-child", "<{op:label}>"],
      detail: `read-only: the fixture's own deriveLaunchdLabel must name exactly ${allow.agentLabel}`,
    },
    webStart: {
      kind: "spawn", env, cwd: home, ports: [allow.ports.console], writes: [join(home, ".mono-agent"), join(home, "Library")],
      argv: [node, cli, "web", "start", "--host", "127.0.0.1", "--port", String(allow.ports.console), "--name", allow.consoleName],
      detail: npm ? "start the fixture managed web console with the fixture npm install's CLI" : "start the fixture managed web console from the FIXTURE checkout's build",
      childEffects: [
        `write ${join(home, ".mono-agent", "web")}/ (state, service.json, logs, SQLite, push identity, notify-ingress.json); materialize runtime under ${join(home, ".mono-agent", "runtimes")}`,
        `create and ad-hoc sign (codesign) the FIXTURE-SCOPED shared macOS launcher ${join(home, ".mono-agent", "launchers", allow.launcher.bundle)} (path fixed by the launcher ABI, inside the fixture; CFBundleIdentifier ${allow.launcher.id}; display name "${allow.launcher.displayName}"; TCC ids ${allow.launcher.tccPrefix}.*; never the production identifier)`,
        "worker definitions carry HOME=<fixture> and no fixture-only variable (the signed launcher admits none); the launchd-started worker and helpers derive the scope from HOME + the marker",
        `write ${plist(allow.webLabel)} and ${plist(allow.webMaintenanceLabel)}`,
        `launchctl bootstrap gui/${String(uid)} ${plist(allow.webMaintenanceLabel)}; launchctl bootstrap gui/${String(uid)} ${plist(allow.webLabel)}`,
        `console listens on 127.0.0.1:${String(allow.ports.console)} plus its notification ingress on 127.0.0.1:<ephemeral>`,
      ],
    },
    agentStart: {
      kind: "spawn", env, cwd: allow.agentFolder, ports: [allow.ports.agentApi], writes: [allow.agentFolder, join(home, ".mono-agent"), join(home, "Library")],
      argv: [node, cli, "start"], detail: npm ? "start the fixture agent as a managed launchd service with the fixture npm install's CLI" : "start the fixture agent as a managed launchd service from the FIXTURE checkout's build",
      childEffects: [
        `materialize the agent runtime closure under ${join(home, ".mono-agent", "runtimes")}; worker lease and state under ${join(home, ".mono-agent")}`,
        `write ${plist(allow.agentLabel)} and ${plist(allow.helperLabel)}`,
        `launchctl bootstrap gui/${String(uid)} ${plist(allow.agentLabel)}; launchctl bootstrap gui/${String(uid)} ${plist(allow.helperLabel)} (hourly recovery helper)`,
        `worker: OpenAI-compatible channel on 127.0.0.1:${String(allow.ports.agentApi)}; model calls only to the loopback provider`,
      ],
    },
    ...(npm ? {
      stoppedAgentFolder: { kind: "mkdir", path: allow.stoppedAgent.folder, detail: "a second fixture agent folder (0700): the agent the move must skip" },
      stoppedAgentFiles: {
        kind: "write", path: allow.stoppedAgent.config,
        detail: `IDENTITY.md, .env, mono-agent.config.json as above; openaiApi on 127.0.0.1:${String(allow.ports.stoppedAgentApi)}`,
      },
      stoppedAgentStart: {
        kind: "spawn", env, cwd: allow.stoppedAgent.folder, ports: [allow.ports.stoppedAgentApi], writes: [allow.stoppedAgent.folder, join(home, ".mono-agent"), join(home, "Library")],
        argv: [node, cli, "start"], detail: `start it with the npm CLI (writes and bootstraps ${plist(allow.stoppedAgent.label)} and ${plist(allow.stoppedAgent.helperLabel)})`,
      },
      stoppedAgentHelperBootout: { kind: "launchctl", args: ["bootout", target(allow.stoppedAgent.helperLabel)], detail: "stop it, keeping its definitions: boot out its helper" },
      stoppedAgentBootout: { kind: "launchctl", args: ["bootout", target(allow.stoppedAgent.label)], detail: "and the agent; both plists stay on disk (an installed, stopped agent the npm CLI owns)" },
    } : {}),
    helpersFirstPass: { kind: "launchctl", args: ["print", target(`${allow.webMaintenanceLabel} and ${allow.helperLabel}`)], detail: `read-only: record the modes of both services' log files (0600 expected), then wait (≤ ${String(HELPER_FIRST_PASS_WAIT_MS / 1_000)} s) until each recovery helper finished its load pass (not running, last exit recorded); fail if either exited non-zero or restarted its service (PID changed); record their status files` },
    ...(clone ? {
      guardAgentStop: {
        kind: "spawn", env, cwd: allow.agentFolder, writes: [join(home, ".mono-agent")],
        argv: [node, worktreeCli, "stop"],
        detail: "another CLI (this worktree's, outside the fixture; only its per-label lifecycle lock is written) runs `stop` for the clone-controlled agent: must exit non-zero with the fixed managed-clone refusal and leave the agent's PID unchanged",
      },
      guardWebStop: {
        kind: "spawn", env, cwd: home, writes: [join(home, ".mono-agent")],
        argv: [node, worktreeCli, "web", "stop"],
        detail: "the same CLI runs `web stop` for the clone-controlled console: must be refused the same way, console PID unchanged",
      },
    } : {}),
    record: { kind: "launchctl", args: ["print", target("<web and agent labels>")], detail: "record old PIDs (+ UTC ps lstart), the console's served build and appearance (GET /api/v1/bootstrap, redirect: error), the agent's manifest build (--probe-child agent)" },
    probes: { kind: "launchctl", args: ["print", target(allow.webLabel)], detail: `GET http://127.0.0.1:<console>/healthz every ~250 ms through updates #1–#3 (web PID after each success) and about once a second sample all ${npm ? "seven" : "five"} fixture labels + the console's log/maintenance files; every console outage is classified (replacement | web-maintenance-pass | unexplained → fail)` },
    candidate1: {
      kind: "spawn", env: { ...gitEnv, GIT_INDEX_FILE: candidateIndex }, cwd: allow.upstream, writes: [allow.upstream, candidateIndex],
      argv: [git, "read-tree | hash-object -w --stdin | update-index --add --cacheinfo 100644,<blob>," + CANDIDATE_FILE + " | write-tree | commit-tree -p main | update-ref refs/heads/main <new> <old>"],
      detail: `candidate commit #1 on the fixture upstream's main (adds ${CANDIDATE_FILE} and the fixture-only ${PNPM_RECORDER_PATH}, which the root build and packages/web's nested build run first; the pnpm pin is unchanged; plumbing only, inside the bare repository)`,
    },
    pnpmRecord: {
      kind: "write", path: join(home, PNPM_RECORD_FILE),
      detail: `the candidates' build scripts append which pnpm ran them (top-level and nested, plus a PATH \`pnpm --version\` lookup); the harness removes it before updates #1 and #3. Update #1 must show pnpm ${inputs.pnpmHost.version} (the compatible host pnpm ${inputs.pnpmHost.argv.join(" ")}), update #3 pnpm ${inputs.fixturePnpm.version} from the updater's private copy`,
    },
    fixturePnpmTarball: {
      kind: "write", path: inputs.fixturePnpm.tarball, paths: [join(updates, "tools"), dirname(inputs.fixturePnpm.tarball), inputs.fixturePnpm.tarball],
      detail: `before candidate #2: the fixture-local pnpm tarball (0600; ${join(updates, "tools")} and its fixture/ 0700): the host's pnpm package ${inputs.fixturePnpm.source} (pnpm ${inputs.fixturePnpm.from}) READ and re-packed as pnpm ${inputs.fixturePnpm.version} (package.json and the CLI's embedded version), above every host pnpm (${inputs.fixturePnpm.hostVersions.join(", ") || "none"}) so none is compatible; its sha512 becomes candidate #2's pin`,
    },
    ...(npm && !viaConsole ? {
      killMoveRunner: {
        kind: "launchctl", args: ["kill", "SIGKILL", target(allow.updaterLabel)],
        detail: "publish a fixture-only main whose build waits; prove the runner is pre-cutover, kill only this label, reconcile without harness bootout, prove the original PIDs/policy and the first discard, restore main",
      },
      reconcileMove: {
        kind: "spawn", env, cwd: home, writes: [updates],
        argv: [node, "--input-type=module", "-e", `
          import { reconcileEndedUpdater } from ${JSON.stringify(dist("service/update/apply-updater.js"))};
          import { makeLaunchctlRunner } from ${JSON.stringify(dist("service/launchd/launchd.js"))};
          import { updatePaths } from ${JSON.stringify(dist("service/update/policy.js"))};
          const outcome = await reconcileEndedUpdater({ paths: updatePaths(process.cwd()), runner: makeLaunchctlRunner(), uid: process.getuid(), now: () => new Date() });
          console.log(JSON.stringify(outcome));
          if (outcome.kind !== "ok") process.exitCode = 1;
        `],
        detail: "the updater's own locked reconciliation from a fixture-scoped process, before retrying with the npm CLI",
      },
      failMoveBuild: {
        kind: "validate", detail: "publish a fixture-only main with a build that exits 42; run update, prove the original PIDs/policy and that the runner retained only the newest discard, restore main and retry without removing anything",
      },
      moveOffer: {
        kind: "spawn", env, cwd: home, writes: [updates],
        argv: [node, cli, "update", "status", "--json"],
        detail: "the npm CLI's status checks (ls-remote of the fixture upstream only: main and the release tag; nothing is fetched) and must offer the first move to the candidate (apply.mode first-move)",
      },
    } : {}),
    busyTurn: {
      kind: "http", port: allow.ports.agentApi,
      detail: `arm the provider; POST http://127.0.0.1:${String(allow.ports.agentApi)}/v1/chat/completions (stream) as the owner's turn; wait until the provider holds its stream; then --probe-child activity must report busy (turns ≥ 1) for the agent's worker PID`,
    },
    ...(npm ? {
      ...(viaConsole ? {
        consoleBlockers: {
          kind: "write", path: plist(allow.stoppedAgent.helperLabel),
          paths: [plist(allow.stoppedAgent.helperLabel), join(updates, "source"), join(updates, "source", "leftover")],
          detail: `readiness before Move: two independent blockers. (1) An orphaned controller: rewrite the stopped agent's helper plist (0600) so the controller CLI it records is a removed checkout ${join(home, "removed-checkout", "packages", "app", "dist", "cli.js")} (never created); (2) occupy the managed clone's location: mkdir ${join(updates, "source")} and ${join(updates, "source", "leftover")} (0700). POST /api/v1/host/update/check must then report apply.available false with BOTH reasons (evaluateConsoleBlockers): inventory_incomplete naming the stopped agent's opaque service id as an orphaned controller with a next step, and move_location_occupied; no fixture path or launchd label anywhere in the status`,
        },
        consoleBlockersFixed: {
          kind: "remove", path: join(updates, "source", "leftover"), paths: [join(updates, "source", "leftover"), join(updates, "source"), plist(allow.stoppedAgent.helperLabel)],
          detail: "fix both: restore the helper plist's exact original bytes (0600), then remove source/leftover and source/ (non-recursive rmdir); check again as the blockers' next steps say: POST /api/v1/host/update/check (readiness is assessed again; a recently_checked reply only means nothing was refetched), then GET /api/v1/host/update every 2 s for at most 120 s until it offers the first move again. Proof of reassessment (evaluateReassessment): the check reply or that offer carries the candidate with no reasons and a readinessCheckedAt newer than the blocked status's",
        },
        consoleMove: {
          kind: "http", port: allow.ports.console,
          detail: `the move through the console's API, as the browser sends it (Origin and x-mono-agent-web-origin http://127.0.0.1:${String(allow.ports.console)}, redirects refused): after the readiness blockers above are fixed, GET /api/v1/host/update (the console's refreshed status for the same check) must offer the first move to the candidate; POST /api/v1/host/update/apply {confirmed, selection: {all}, expectedTarget: {nightly, candidate, checkedAt}} must answer 202; GET /api/v1/host/update/operation every ~500 ms until the same operation is terminal (transport errors during the console's replacement are recorded, not retried as a new apply); then GET /api/v1/host/update (its retryable 503 while the replacement console builds its first status is retried each second for at most 60 s) must report the managed clone`,
          childEffects: [],
        },
      } : {
        update1: {
          kind: "spawn", env, cwd: home, writes: [home],
          argv: [node, cli, "update"], detail: "the move, no options: the npm CLI's own preflight, then it submits the updater from its packaged runner and follows the journal to terminal",
        },
      }),
      moveEffects: {
        kind: "validate",
        detail: "what the move itself does (the updater job, launched once)",
        effects: [
          `preflight (read-only): the strict inventory with the npm CLI (cohort: the running agent and the console; the stopped agent planned not-running), ls-remote ${allow.upstream} for main and refs/tags/${releaseTag}; write ${join(updates, ".apply.lock")}, ${join(updates, "apply-journal.json")} (with the move record), ${join(updates, "apply-updater.plist")}`,
          `materialize the runner closure from the NPM install's packaged CLI under ${join(home, ".mono-agent", "runtimes")}; launchctl bootstrap gui/${String(uid)} ${join(updates, "apply-updater.plist")} (${allow.updaterLabel})`,
          `updater, before any stop: create ${join(updates, "source")} and ${allow.clone.repo} exclusively (0700); git init, fetch main and ${releaseTag} from ${allow.upstream} (re-verified against the pins), checkout main at the pin; pnpm install --frozen-lockfile (store ${fixtureStore}), pnpm run build, attest`,
          `on proved failure before cutover: move the partial checkout to ${join(updates, "discarded", "<operation>", "repo")}, remove the now-empty source, prune only older receipt-proven discards`,
          `updater transfer: stage the clone's closure; launchctl bootout ${target(allow.helperLabel)} + ${target(allow.agentLabel)} (busy turn interrupted), rewrite both agent plists with the clone's CLI as controller, bootstrap; then bootout ${target(allow.webMaintenanceLabel)} + ${target(allow.webLabel)}, rewrite + bootstrap both console plists (service record controller = the clone's CLI); ${allow.stoppedAgent.label} is not touched`,
          `updater commit: ${join(updates, "policy.json")} bound to the managed clone (keeps trustedUpstreams, allowConsoleApply, autoCheck); journal terminal`,
        ],
      },
    } : {
      update1: {
        kind: "spawn", env, cwd: allow.checkout, writes: [home],
        argv: [node, cli, "update"], detail: "update #1, no options: the real CLI preflights, submits the updater and follows the journal to terminal",
        childEffects: updateEffects("all"),
      },
    }),
    evidence1: { kind: "validate", detail: `${clone ? "evidence #1 (evaluateManagedCloneBranch): the plan pinned the managed clone and reattached it; the clone is on local main = candidate #1. " : ""}${npm ? `evidence #1 (evaluateHandoff${viaConsole ? " + evaluateConsoleMove" : ""}): the move pinned the npm install (incumbent, runner source), the fixed clone path, the fixture upstream, main = candidate #1 and the release tag as floor; cohort = the running agent + the console, the stopped agent planned and journaled not-running; journal phases running → handoff:reserved → handoff:published → handoff:built → cutover:preflight → web:restarting → handoff:commit-intent → handoff:committed → terminal (runner admitted before the clone existed; built before any stop); the moved agent's helper and the console record name the clone's CLI, the stopped agent's helper still names the npm CLI and it is not loaded; npm package root and shim unchanged; policy binds the clone keeping trustedUpstreams, allowConsoleApply, autoCheck; the clone is on local main = candidate #1. ${viaConsole ? "Console: 202 for the same operation, progress followed while active and again after the console's replacement, last progress a succeeded move, and the new console reports the managed clone. " : ""}` : ""}evidence #1 (evaluatePnpmExecution): top-level and nested builds ran the compatible host pnpm ${inputs.pnpmHost.version}, no private copy. evidence #1 (evaluateFirstUpdate): busy before; held stream closed by the agent side between the update's start and the agent's restart; old worker PID gone; new worker PID's manifest = candidate #1 version+commit+clean; journal agent new (wasRunning, previous/new PIDs) before console new (after the agent); console PID + incarnation = journal; served build = candidate #1 clean; appearance (displayName, theme) unchanged; hold absent; build marker attested at candidate #1; checkout HEAD = candidate #1` },
    ...(npm ? {
      helpersMovePass: { kind: "launchctl", args: ["print", target(`${allow.webMaintenanceLabel} and ${allow.helperLabel}`)], detail: `read-only: the move bootstrapped both recovery helpers anew; wait (≤ ${String(HELPER_FIRST_PASS_WAIT_MS / 1_000)} s) until each finished that load pass (it holds the agent's lifecycle lock while it works); fail if either exited non-zero or restarted its service` },
      npmGuardAgentStop: {
        kind: "spawn", env, cwd: allow.agentFolder, writes: [join(home, ".mono-agent")],
        argv: [node, cli, "stop"],
        detail: "the npm CLI (the `mono-agent` on PATH) runs `stop` for the moved agent: must exit 1 with the fixed managed-clone refusal and leave its PID unchanged",
      },
      npmGuardWebStop: {
        kind: "spawn", env, cwd: home, writes: [join(home, ".mono-agent")],
        argv: [node, cli, "web", "stop"],
        detail: "the npm CLI runs `web stop` for the moved console: refused the same way, console PID unchanged",
      },
    } : {}),
    update2: {
      kind: "spawn", env, cwd: npm ? home : allow.checkout, writes: [],
      argv: [node, npm ? allow.clone.cliPath : cli, "update"], detail: npm ? "update #2 with the managed clone's own CLI: must print \"Nothing to do\", start no operation and load no updater job" : "update #2: must print \"Nothing to do\", start no operation and load no updater job",
    },
    candidate2: {
      kind: "spawn", env: { ...gitEnv, GIT_INDEX_FILE: candidateIndex }, cwd: allow.upstream, writes: [allow.upstream, candidateIndex],
      argv: [git, "(same plumbing as candidate #1)"], detail: `candidate commit #2 on the fixture upstream's main; its root package.json pins packageManager pnpm@${inputs.fixturePnpm.version}+sha512.<the fixture tarball's sha512>`,
    },
    update3: {
      kind: "spawn", env, cwd: npm ? home : allow.checkout, writes: [home],
      argv: [node, npm ? allow.clone.cliPath : cli, "update", "--agent", allow.agentLabel],
      detail: npm ? "update #3 with the managed clone's own CLI: an ordinary in-place nightly of the clone, only the moved agent onto candidate #2 (the console is not selected)" : "update #3: only the fixture agent onto candidate #2 (both are off target; the console is not selected)",
      childEffects: [
        `preflight (read-only): no host pnpm is compatible with pnpm ${inputs.fixturePnpm.version}; the CLI reports that the updater will install it (nothing downloaded or written by the CLI)`,
        `updater, before the hold: verify the fixture tarball's sha512 against candidate #2's pin, extract it into ${join(updates, "tools")}/.staging-* and publish ${join(updates, "tools", `pnpm-${inputs.fixturePnpm.version}-<sha512>`)}; the build's PATH starts with ${join(updates, "tools", ".launcher-<operation>")} (removed after the build). No npm, no registry`,
        ...updateEffects("agent"),
      ],
    },
    evidence3: { kind: "validate", detail: `${clone || npm ? "evidence #3 (evaluateManagedCloneBranch): an ordinary in-place nightly on the clone (no reattach), still on local main = candidate #2. " : ""}evidence #3 (evaluateSubsetUpdate): new operation, target candidate #2, plan selects exactly the agent, agent new with a new PID whose manifest = candidate #2 clean, no console entry touched, console PID and served build unchanged. evidence #3 (evaluatePnpmExecution): the CLI said it will install pnpm ${inputs.fixturePnpm.version}; the plan names the private copy with the fixture sha512; top-level and nested builds ran pnpm ${inputs.fixturePnpm.version} from ${join(updates, "tools", `pnpm-${inputs.fixturePnpm.version}-<sha512>`)}; the launcher is gone` },
    copyEvidence: { kind: "validate", detail: `copy the scrubbed runner log ${join(updates, "apply-runner.log")}, the console's log tails and maintenance status into the transcript before cleanup` },
    closeProvider: { kind: "validate", detail: "close the loopback provider (any still-held stream is closed by the server) and abort the harness's own turn request" },
    cleanupUpdater: { kind: "launchctl", args: ["bootout", target(allow.updaterLabel)], detail: "cleanup: only if still loaded" },
    ...(npm ? {
      agentStopClone: {
        kind: "spawn", env, cwd: allow.agentFolder, writes: [home], cleanup: true,
        argv: [node, allow.clone.cliPath, "stop"], detail: "cleanup, tried first when the clone exists (the npm CLI is refused for moved services): stop the moved agent with the clone's CLI",
      },
      webStopClone: {
        kind: "spawn", env, cwd: home, writes: [home], cleanup: true,
        argv: [node, allow.clone.cliPath, "web", "stop"], detail: "cleanup, likewise: stop the moved console with the clone's CLI",
      },
      stoppedAgentStop: {
        kind: "spawn", env, cwd: allow.stoppedAgent.folder, writes: [home], cleanup: true,
        argv: [node, cli, "stop"], detail: "cleanup: remove the stopped agent's definitions with the npm CLI",
      },
    } : {}),
    agentStop: {
      kind: "spawn", env, cwd: allow.agentFolder, writes: [home], cleanup: true,
      argv: [node, cli, "stop"], detail: "cleanup: stop the fixture agent",
      childEffects: [`launchctl bootout ${target(allow.helperLabel)}`, `launchctl bootout ${target(allow.agentLabel)}`],
    },
    webStop: {
      kind: "spawn", env, cwd: home, writes: [home], cleanup: true,
      argv: [node, cli, "web", "stop"], detail: "cleanup: stop the fixture console",
      childEffects: [`launchctl bootout ${target(allow.webMaintenanceLabel)}`, `launchctl bootout ${target(allow.webLabel)}`],
    },
    ...Object.fromEntries(allow.labels.map((label, index) => [`cleanupLabel${String(index)}`,
      { kind: "launchctl", args: ["bootout", target(label)], detail: "cleanup: only if still loaded (fallback when a CLI stop failed)" }])),
    leftovers: { kind: "signal", match: home, detail: "cleanup: SIGTERM, then SIGKILL after 5 s, only to leftover processes whose argv or cwd is inside the fixture root (e.g. a build the booted-out updater left running)" },
    proveAbsent: { kind: "launchctl", args: ["print", target(`<each of the ${npm ? "seven" : "five"} fixture labels>`)], detail: "strict absence proof per label (exit 113 \"Could not find service\")" },
    remove: { kind: "remove", path: home, detail: `cleanup: remove the fixture root recursively — ONLY if all ${npm ? "seven" : "five"} labels are proven absent and no fixture process is left` },
  };
}

function printStep(step, index) {
  const n = String(index + 1).padStart(2, " ");
  if (step.kind === "launchctl") log(`  ${n}. launchctl ${step.args.join(" ")}  — ${step.detail}`);
  else if (step.kind === "validate" || step.kind === "listen" || step.kind === "http") log(`  ${n}. ${step.detail}`);
  else if (step.kind === "signal") log(`  ${n}. signal  — ${step.detail}`);
  else if (step.kind === "spawn") {
    log(`  ${n}. spawn ${step.argv.join(" ")}  — ${step.detail}`);
    log(`      cwd: ${step.cwd}; env: ${Object.keys(step.env).sort().map((key) => (key === "PATH" ? "PATH=…" : `${key}=${step.env[key]}`)).join(" ")}  (no TMPDIR/TMP/TEMP)`);
    for (const effect of step.childEffects ?? []) log(`      child (fixture-scoped, launchctl-guarded): ${effect}`);
  } else log(`  ${n}. ${step.kind} ${step.path}  — ${step.detail}`);
  for (const effect of step.effects ?? []) log(`      child (fixture-scoped, launchctl-guarded): ${effect}`);
}

// ---------------------------------------------------------------- probe child (read-only, under the fixture env)

async function probeChild(raw) {
  const home = process.env[FIXTURE_ACCOUNT_HOME_ENV];
  if (home === undefined) fail("--probe-child requires the fixture account home");
  const input = JSON.parse(raw);
  const { accountHomeDirectory } = await import(dist("host/account-home.js"));
  if (accountHomeDirectory() !== home) fail("the seam did not resolve the fixture account home");
  const launchd = await import(dist("service/launchd/launchd.js"));
  if (input.op === "label") {
    log(JSON.stringify({ label: launchd.deriveLaunchdLabel(input.configPath) }));
    return;
  }
  if (input.op === "agent") {
    const [{ agentRunningState }, { defaultHostUpdateEnvironment }, { readProcessIncarnation }] = await Promise.all([
      import(dist("service/update/apply-cutover-lifecycle.js")),
      import(dist("service/update/host-update.js")),
      import("@mono-agent/conversation/process-incarnation"),
    ]);
    const env = await defaultHostUpdateEnvironment();
    const state = await agentRunningState({
      runner: launchd.makeLaunchctlRunner(), uid: process.getuid(), homeDir: home,
      globalSources: async () => await env.inventory?.traceSources?.(),
    }, input.label, async (pid) => (await readProcessIncarnation(pid))?.processStartId);
    log(JSON.stringify(state));
    return;
  }
  if (input.op === "activity") {
    const { probeWorkerActivity } = await import(dist("durable-state/activity-snapshot.js"));
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    log(JSON.stringify({ pid: input.pid, ...await probeWorkerActivity(input.label, launchd.launchdPathsFor(input.label, home), input.pid, alive) }));
    return;
  }
  fail(`unknown probe ${String(input.op)}`);
}

// ---------------------------------------------------------------- main

function parseArguments(argv) {
  const [mode, ...rest] = argv;
  let transcript;
  let scenario = "default";
  let deadlineMinutes = DEFAULT_DEADLINE_MINUTES;
  if (mode === "--probe-child") return { mode, probe: rest[0] };
  for (let index = 0; index < rest.length; index += 1) {
    if (rest[index] === "--transcript" && rest[index + 1] !== undefined) { transcript = rest[index + 1]; index += 1; continue; }
    if (rest[index] === "--scenario" && SCENARIOS.includes(rest[index + 1])) { scenario = rest[index + 1]; index += 1; continue; }
    if (rest[index] === "--deadline-minutes" && /^\d+$/u.test(rest[index + 1] ?? "")) { deadlineMinutes = Number(rest[index + 1]); index += 1; continue; }
    fail(`unknown argument ${rest[index]}`);
  }
  if (deadlineMinutes < 5 || deadlineMinutes > 180) fail("--deadline-minutes must be 5–180");
  return { mode, transcript, deadlineMinutes, scenario };
}

async function main() {
  const { mode, transcript: transcriptArg, deadlineMinutes, probe, scenario } = parseArguments(process.argv.slice(2));
  if (mode === "--probe-child") return await probeChild(probe);
  if (mode !== "--plan" && mode !== "--execute") {
    process.stderr.write("Usage: node packages/app/scripts/fixture-update-apply-harness.mjs --plan [--transcript <file>] | --execute --transcript <file> [--deadline-minutes <n>] [--scenario managed-clone|npm-handoff|npm-handoff-console]\n");
    process.exit(2);
  }
  if (process.env[FIXTURE_ACCOUNT_HOME_ENV] !== undefined) fail("run the harness itself outside any fixture scope");
  if (process.platform !== "darwin") fail("the harness requires macOS launchd");
  if (!existsSync(worktreeCli)) fail("build this worktree first (pnpm run build)");
  const plan = mode === "--plan";
  if (!plan && transcriptArg === undefined) fail("--execute requires --transcript <file>");
  const uid = process.getuid();
  const realHome = userInfo().homedir;
  const real = { launchAgents: join(realHome, "Library", "LaunchAgents"), stateRoot: join(realHome, ".mono-agent") };
  // Validated BEFORE anything is created: fixed parent, never the caller's TMPDIR.
  const tempParent = validatedTempParent(realHome);
  const transcriptPath = validatedTranscriptPath(transcriptArg, realHome, tempParent);
  const fixtureId = randomBytes(16).toString("hex");
  const fixtureHome = join(tempParent, `mono-agent-fixture-${fixtureId.slice(0, 16)}`);
  if (existsSync(fixtureHome)) fail(`${fixtureHome} already exists`);
  // --plan opens no listener: the two runtime ports are chosen only by --execute
  // (each run chooses its own), and the plan prints placeholders for them.
  const consolePort = plan ? "<console port, chosen by --execute>" : await ephemeralLoopbackPort([5050]);
  const agentApiPort = plan ? "<agent API port, chosen by --execute>" : await ephemeralLoopbackPort([5050, consolePort]);
  const npm = NPM_SCENARIOS.includes(scenario);
  const stoppedAgentApiPort = !npm ? undefined
    : plan ? "<stopped agent API port, chosen by --execute>" : await ephemeralLoopbackPort([5050, consolePort, agentApiPort]);
  if (consolePort === 0 || agentApiPort === 0 || stoppedAgentApiPort === 0) fail("could not choose loopback ports");

  const { resolveGitExecutable } = await import(dist("service/update/git.js"));
  const { fixturePnpmTarball, hostPnpmCandidates, probeHostPnpm, selectHostPnpm } = await import(dist("service/update/pnpm-toolchain.js"));
  const { compareSemver } = await import(dist("service/update/semver.js"));
  const git = await resolveGitExecutable();
  if (git === undefined) fail("no trusted git executable");
  const source = await worktreeSource(git);
  const pinned = /^pnpm@(\d+\.\d+\.\d+)/u.exec(JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).packageManager ?? "")?.[1];
  if (pinned === undefined) fail("the root package.json pins no pnpm version");
  // The same fixed locations and compatibility rule the updater uses (read-only probes).
  const node = realpathSync(process.execPath);
  const hostPnpm = await selectHostPnpm(hostPnpmCandidates(node), pinned, node);
  if (!("argv" in hostPnpm)) {
    fail(`pnpm: no pnpm compatible with the pin ${pinned} next to this Node or in /opt/homebrew/bin or /usr/local/bin${hostPnpm.found.length > 0 ? ` (found ${hostPnpm.found.join(", ")})` : ""}; the fixture is built with the host's pnpm`);
  }
  const tools = { pnpm: hostPnpm.argv, pnpmVersion: hostPnpm.version };
  const hostVersions = [];
  // The updater's own shim-aware probe: a Corepack or version-manager shim is never run.
  for (const candidate of hostPnpmCandidates(node)) {
    const probed = await probeHostPnpm(candidate, node);
    if (typeof probed === "object" && !hostVersions.includes(probed.version)) hostVersions.push(probed.version);
  }
  const pnpmSource = hostPnpmPackage(hostPnpm.argv);
  if ("reason" in pnpmSource) fail(`the fixture pnpm tarball cannot be made: ${pnpmSource.reason}`);
  const fixturePnpmVersionPinned = fixturePnpmVersion(pinned, hostVersions, compareSemver);
  const ownerStore = await ownerPnpmStore(tools.pnpm, realHome);
  const fixtureStore = join(fixtureHome, "Library", "pnpm", "store", basename(ownerStore));
  const version = JSON.parse(readFileSync(join(appRoot, "package.json"), "utf8")).version;
  const allow = buildAllowlist({
    fixtureId, fixtureHome, scenario,
    ports: { console: consolePort, agentApi: agentApiPort, ...(npm ? { stoppedAgentApi: stoppedAgentApiPort } : {}) },
  });
  const { DEFAULT_TRUSTED_UPSTREAMS } = await import(dist("service/update/upstream.js"));
  const { updatePaths: fixtureUpdatePaths } = await import(dist("service/update/policy.js"));
  const inputs = {
    git, pnpm: tools.pnpm, ownerStore, fixtureStore, sourceHead: source.head, sourceRef: source.ref,
    pnpmHost: { argv: hostPnpm.argv, version: hostPnpm.version },
    fixturePnpm: {
      version: fixturePnpmVersionPinned, from: pnpmSource.version, source: pnpmSource.directory, hostVersions,
      tarball: fixturePnpmTarball(fixtureUpdatePaths(fixtureHome), fixturePnpmVersionPinned),
    },
    ...(scenario === "managed-clone" ? { version, trustedOrigin: DEFAULT_TRUSTED_UPSTREAMS[0] } : {}),
    ...(npm ? { version } : {}),
  };
  const before = await snapshot([], real);

  log(`[harness] mode: ${plan ? "plan (dry run — nothing is mutated)" : "execute"}`);
  if (scenario === "managed-clone") log(`[harness] scenario: ${scenario} (hand-made managed clone at ${allow.checkout}, started detached at v${String(version)}; enrolled by its own CLI)`);
  if (npm) {
    log(`[harness] scenario: ${scenario} (services start from the fixture npm install ${allow.npm.packageRoot} at v${String(version)} on nightly; ${scenario === "npm-handoff-console" ? "the console's HTTP API" : "the npm CLI's `mono-agent update`"} moves them to the managed clone it creates at ${allow.clone.repo}; a stopped agent stays on npm; the clone's CLI then updates in place)`);
  }
  log(`[harness] temp parent: ${tempParent} (realpath of /tmp; root-owned, sticky, disjoint from the real home; children get no TMPDIR)`);
  log(`[harness] source: this worktree's committed HEAD ${source.head} (${source.ref})${source.dirty ? " — WARNING: the worktree has uncommitted changes; the fixture builds only the commit" : ""}`);
  log("[harness] ALLOWLIST");
  for (const label of allow.labels) log(`  launchd label: gui/${String(uid)}/${label}`);
  log(`    (agent label = com.mono-agent.fx${fixtureId.slice(0, 16)}-sha256("${allow.agentConfig}")[0..8]; helper likewise; both re-derived by the fixture's own code before the agent starts)`);
  log(`  filesystem root: ${allow.root}  (created exclusively; everything below is written only there)`);
  log(`  ports: console 127.0.0.1:${String(consolePort)}; agent OpenAI-compatible channel 127.0.0.1:${String(agentApiPort)}; ${npm ? `stopped agent's channel 127.0.0.1:${String(stoppedAgentApiPort)} (closed once it is stopped); ` : ""}loopback provider 127.0.0.1:<ephemeral, bound by the harness itself>; plus the console's notification ingress 127.0.0.1:<ephemeral, port 0>`);
  log(`  console name: ${allow.consoleName} (the bootstrap probe accepts only this console)`);
  log(`  fixture id: ${fixtureId}`);
  log(`  macOS launcher identity: ${allow.launcher.id} (bundle ${allow.root}/.mono-agent/launchers/${allow.launcher.bundle}; display name "${allow.launcher.displayName}"; TCC ${allow.launcher.tccPrefix}.*) — asserted after web start; never dev.mono-agent.launcher`);
  log(`  read-only sources: ${repoRoot} (git fetch of ${source.ref}), the owner's pnpm store ${ownerStore} (APFS clone)`);
  log(`  tools: node ${process.execPath}; git ${git}; pnpm ${tools.pnpm.join(" ")} (${tools.pnpmVersion}, compatible with the pin ${pinned})`);
  log(`  pnpm paths: (a) update #1 must build with that host pnpm ${tools.pnpmVersion}; (b) candidate #2 pins the fixture pnpm ${fixturePnpmVersionPinned} (re-packed from ${pnpmSource.directory}; host pnpm versions seen: ${hostVersions.join(", ")}), so update #3 must install the updater's private copy from ${inputs.fixturePnpm.tarball} — top-level and nested calls are asserted for both`);
  log(`  expected build after each update: @mono-agent/app ${String(version)} at the candidate commit, sourceState clean`);
  log(`  transcript: ${transcriptPath ?? "(none)"}${plan && transcriptPath !== undefined ? " (validated; would be written by --execute)" : ""}`);
  log(`[harness] EXPECTED RUNTIME (overall deadline ${String(deadlineMinutes)} min; cleanup always runs)`);
  for (const [name, duration] of EXPECTED_RUNTIME) log(`  ${duration.padEnd(10, " ")} ${name}`);
  if (npm) for (const [name, duration] of EXPECTED_RUNTIME_NPM) log(`  ${duration.padEnd(10, " ")} ${name}`);
  log(`  disk: the fixture tree is ~1 GB apparent (clones share blocks); the update preflight needs ≥ 3.5 GiB free on the /private/tmp volume`);
  if (npm) log("  disk: the move needs ≥ 4 GiB free on the fixture home's volume (the managed clone, its install and build, and a runtime closure); the npm layout adds ~0.3 GB");
  log("[harness] SNAPSHOT (before)");
  describeSnapshot("before", before);
  const steps = stepsFor(allow, uid, inputs);
  for (const step of Object.values(steps)) if (step.kind !== "launchctl" || step.args[0] !== "print") assertAllowed(allow, step);
  log("[harness] SEQUENCE");
  Object.values(steps).forEach(printStep);
  if (plan) {
    const after = await snapshot([], real);
    const problems = compareEvidence(before, after).problems;
    log("[harness] SNAPSHOT (after plan)");
    describeSnapshot("after", after);
    if (problems.length > 0) fail(`state changed during a read-only plan: ${problems.join("; ")}`);
    log("[harness] plan complete: no launchctl mutation and no file write was performed.");
    return;
  }
  await execute({ allow, steps, uid, real, before, version, transcriptPath, tempParent, inputs, deadlineMs: deadlineMinutes * 60_000 });
}

// ---------------------------------------------------------------- execute

async function execute({ allow, steps, uid, real, before, version, transcriptPath, tempParent, inputs, deadlineMs }) {
  const home = allow.root;
  const env = fixtureEnvironment(home);
  const { readBuildAttestation } = await import(dist("service/update/install.js"));
  const { readApplyJournal } = await import(dist("service/update/apply-journal.js"));
  const { readUpdatePolicy, updatePaths } = await import(dist("service/update/policy.js"));
  const { MANAGED_CLONE_LIFECYCLE_REFUSAL } = await import(dist("service/update/managed-clone.js"));
  const clone = allow.scenario === "managed-clone";
  const npm = allow.npm !== undefined;
  const viaConsole = allow.scenario === "npm-handoff-console";
  const paths = updatePaths(home);
  const transcript = {
    schema: "mono-agent.fixture-update-apply-transcript.v2",
    startedAt: new Date().toISOString(),
    fixtureId: allow.scope.fixtureId,
    ...(clone || npm ? { scenario: allow.scenario } : {}),
    labels: allow.labels,
    ports: allow.ports,
    source: { head: inputs.sourceHead, ref: inputs.sourceRef },
    timings: [],
    runs: {},
    failures: [],
  };
  const timed = async (name, operation) => {
    const started = Date.now();
    try { return await operation(); } finally { transcript.timings.push({ name, ms: Date.now() - started }); }
  };
  const launchctl = async (args) => {
    assertAllowed(allow, { kind: "launchctl", args });
    return await runCapture("/bin/launchctl", args);
  };
  const printLabel = async (label) => {
    const printed = await launchctl(["print", `gui/${String(uid)}/${label}`]);
    const pid = /^\tpid = (\d+)$/mu.exec(printed.stdout)?.[1];
    return {
      state: printed.code === 0 ? "loaded"
        : printed.code === 113 && /could not find service/iu.test(`${printed.stdout}\n${printed.stderr}`) ? "absent" : "unknown",
      code: printed.code,
      pid: pid === undefined ? undefined : Number(pid),
      jobState: /^\tstate = (.+)$/mu.exec(printed.stdout)?.[1],
      lastExit: /^\tlast exit code = (.+)$/mu.exec(printed.stdout)?.[1],
      lastSignal: /^\tlast terminating signal = (.+)$/mu.exec(printed.stdout)?.[1],
    };
  };
  // Same form as the runner's process-incarnation start id (UTC `ps lstart`).
  const startIdentity = async (pid) => {
    if (pid === undefined) return undefined;
    const printed = await runCapture("/bin/ps", ["-p", String(pid), "-o", "lstart="], { env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" } });
    const normalized = printed.stdout.trim().replace(/\s+/gu, " ");
    return printed.code === 0 && normalized.length > 0 ? `posix-utc-lstart:${normalized}` : undefined;
  };
  // Once finishing starts (deadline, signal, end), only cleanup children may start.
  let stopping = false;
  const spawnStep = async (step, overrides = {}) => {
    const resolved = { ...step, ...overrides };
    if (stopping && resolved.cleanup !== true) throw new Error("the run is finishing; no further steps start");
    assertAllowed(allow, resolved);
    return await runCapture(resolved.argv[0], resolved.argv.slice(1), { env: resolved.env, cwd: resolved.cwd, timeoutMs: overrides.timeoutMs ?? 20 * 60_000 });
  };
  const must = (result, what) => {
    if (result.code !== 0) throw new Error(`${what} exited ${String(result.code)}: ${boundedTail(`${result.stdout}\n${result.stderr}`, scrubRunnerLogMessage, 12).join(" | ")}`);
    return result;
  };
  const tail = (result) => boundedTail(`${result.stdout}\n${result.stderr}`, scrubRunnerLogMessage, 60);
  const gitOut = async (cwd, args, extraEnv = {}, stdin) => {
    const step = { kind: "spawn", env: { ...gitEnvironment(home), ...extraEnv }, cwd, writes: [cwd], argv: [inputs.git, ...args] };
    if (stopping) throw new Error("the run is finishing; no further steps start");
    assertAllowed(allow, step);
    if (stdin === undefined) return must(await runCapture(step.argv[0], step.argv.slice(1), { env: step.env, cwd }), `git ${args[0]}`).stdout.trim();
    return await new Promise((resolvePromise, reject) => {
      const child = spawn(step.argv[0], step.argv.slice(1), { env: step.env, cwd, stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (chunk) => { out += chunk; });
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolvePromise(out.trim()) : reject(new Error(`git ${args[0]} exited ${String(code)}`))));
      child.stdin.end(stdin);
    });
  };
  const probe = async (input) => {
    const step = { ...steps.agentLabelCheck, argv: [process.execPath, fileURLToPath(import.meta.url), "--probe-child", JSON.stringify(input)] };
    const result = must(await spawnStep(step, { timeoutMs: 60_000 }), `probe ${input.op}`);
    return JSON.parse(result.stdout.trim().split("\n").at(-1));
  };
  const bootstrapConsole = async () => {
    const response = await fetch(`http://127.0.0.1:${String(allow.ports.console)}/api/v1/bootstrap`, { signal: AbortSignal.timeout(5_000), redirect: "error" });
    const body = response.ok ? await response.json() : undefined;
    const consoleInfo = body?.console;
    return {
      build: consoleInfo?.build ?? null,
      appearance: { displayName: consoleInfo?.displayName, theme: consoleInfo?.theme },
    };
  };
  const journalNow = async () => { const read = await readApplyJournal(paths); return read.kind === "valid" ? read.journal : undefined; };
  /** `git symbolic-ref --quiet HEAD` in a fixture checkout (read-only): the branch, or undefined when detached. */
  const symbolicRef = async (repo) => {
    const result = await spawnStep({ kind: "spawn", env: gitEnvironment(home), cwd: repo, writes: [], argv: [inputs.git, "symbolic-ref", "--quiet", "HEAD"] }, { timeoutMs: 60_000 });
    return result.code === 0 ? result.stdout.trim() : undefined;
  };
  /**
   * npm-handoff, limited evidence that the move did not rewrite the npm
   * install: its package root's names, package.json and dist/cli.js bytes,
   * and the names in its virtual store.
   */
  const npmFingerprint = () => {
    const root = allow.npm.packageRoot;
    try {
      const hash = createHash("sha256");
      hash.update(readdirSync(root).sort().join("\n"));
      hash.update(readFileSync(join(root, "package.json")));
      hash.update(readFileSync(join(root, "dist", "cli.js")));
      hash.update(readdirSync(join(root, "node_modules", ".pnpm")).sort().join("\n"));
      return hash.digest("hex").slice(0, 32);
    } catch { return undefined; }
  };
  const shimTarget = () => { try { return readlinkSync(allow.npm.shim); } catch { return undefined; } };
  /** The controller CLI an agent helper's plist names (`--controller-cli <path>`). */
  const helperController = (label) => {
    try {
      const text = readFileSync(join(home, "Library", "LaunchAgents", `${label}.plist`), "utf8");
      return /<string>--controller-cli<\/string>\s*<string>([^<]*)<\/string>/u.exec(text)?.[1];
    } catch { return undefined; }
  };
  /** The controller CLI the console's service record names. */
  const consoleController = () => {
    try { return JSON.parse(readFileSync(join(home, ".mono-agent", "web", "service.json"), "utf8")).controllerCli; } catch { return undefined; }
  };
  /**
   * npm-handoff-console: one same-Origin request to the fixture console, as
   * the browser sends it (POST: Origin; GET: x-mono-agent-web-origin). No
   * redirect is followed; a transport failure is returned, never retried.
   */
  const consoleOrigin = `http://127.0.0.1:${String(allow.ports.console)}`;
  const consoleCall = (method, path, body) => new Promise((resolvePromise) => {
    assertAllowed(allow, { kind: "http", port: allow.ports.console });
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers = method === "GET"
      ? { accept: "application/json", "x-mono-agent-web-origin": consoleOrigin }
      : { accept: "application/json", origin: consoleOrigin, "content-type": "application/json", "content-length": String(Buffer.byteLength(payload ?? "")) };
    const req = request({ host: "127.0.0.1", port: allow.ports.console, path, method, headers, timeout: 30_000 }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { if (text.length < 256 * 1024) text += chunk; });
      response.on("end", () => {
        let parsed;
        try { parsed = JSON.parse(text); } catch { parsed = undefined; }
        resolvePromise({ status: response.statusCode, body: parsed });
      });
      response.on("error", (error) => resolvePromise({ error: error.code ?? "error" }));
    });
    req.on("timeout", () => req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
    req.on("error", (error) => resolvePromise({ error: error.code ?? "error" }));
    req.end(payload);
  });
  /**
   * npm-handoff-console, readiness: an orphaned controller (the stopped
   * agent's helper records a removed CLI) plus an occupied clone location.
   * Returns how to undo both exactly.
   */
  const createConsoleBlockers = () => {
    assertAllowed(allow, steps.consoleBlockers);
    const helperPlist = steps.consoleBlockers.path;
    const original = readFileSync(helperPlist);
    const removedCli = join(home, "removed-checkout", "packages", "app", "dist", "cli.js");
    if (existsSync(removedCli)) throw new Error(`${removedCli} exists; the orphaned controller must name a removed checkout`);
    const rewritten = original.toString("utf8").replace(/(<string>--controller-cli<\/string>\s*<string>)[^<]*(<\/string>)/u, `$1${removedCli}$2`);
    if (rewritten === original.toString("utf8")) throw new Error("the stopped agent's helper plist records no --controller-cli to orphan");
    writeFileSync(helperPlist, rewritten, { mode: 0o600 });
    chmodSync(helperPlist, 0o600);
    const source = join(paths.directory, "source");
    if (existsSync(source)) throw new Error(`${source} already exists before the console move`);
    mkdirSync(source, { mode: 0o700 });
    mkdirSync(join(source, "leftover"), { mode: 0o700 });
    return () => {
      assertAllowed(allow, steps.consoleBlockersFixed);
      writeFileSync(helperPlist, original, { mode: 0o600 });
      chmodSync(helperPlist, 0o600);
      rmdirSync(join(source, "leftover"));
      rmdirSync(source);
    };
  };
  /** npm-handoff-console: blockers first, fixed, then check, confirm and follow the same operation through the console's replacement. */
  const consoleMove = async (candidate) => {
    assertAllowed(allow, steps.consoleMove);
    const result = { polls: [] };
    // Readiness: both blockers are listed (typed, path-free) and Move is not offered.
    const fix = createConsoleBlockers();
    let fixed = false;
    try {
      const blockedCheck = await consoleCall("POST", "/api/v1/host/update/check", {});
      const blockedView = parseConsoleUpdateView(blockedCheck);
      result.blocked = {
        status: blockedCheck.status, error: blockedCheck.error, view: { state: blockedView.state, reason: blockedView.reason, detail: blockedView.detail },
        apply: blockedView.status?.apply, checkError: blockedView.checkError ?? null,
      };
      result.blockerProblems = evaluateConsoleBlockers({
        view: blockedView, orphanServiceId: serviceId(allow.stoppedAgent.label), forbidden: [home, allow.stoppedAgent.label, allow.stoppedAgent.helperLabel, allow.root],
      });
      fix();
      fixed = true;
    } finally {
      if (!fixed) { try { fix(); } catch { /* reported by the blocked evidence */ } }
    }
    if (result.blockerProblems.length > 0) return result;
    // Fixed: check again (the blockers' next step). The console assesses readiness again on a
    // check; ordinary snapshots reuse its last assessment. Inside the minimum check interval the
    // reply is recently_checked (nothing refetched), which is expected here.
    const recheck = await consoleCall("POST", "/api/v1/host/update/check", {});
    const recheckView = parseConsoleUpdateView(recheck);
    result.recheck = { status: recheck.status, error: recheck.error, checkError: recheckView.checkError ?? null,
      available: recheckView.status?.apply?.available, codes: (recheckView.status?.apply?.reasons ?? []).map((reason) => reason?.code),
      readinessCheckedAt: recheckView.status?.apply?.readinessCheckedAt };
    if (recheck.status !== 200 || (recheckView.checkError !== null && recheckView.checkError !== undefined && recheckView.checkError.code !== "recently_checked")) {
      result.offerProblems = [`checking again after the fix failed (${String(recheck.status ?? recheck.error)}, ${String(recheckView.checkError?.code ?? "no check error")})`];
      return result;
    }
    let view;
    result.offerReads = [];
    const offerUntil = Date.now() + 120_000;
    for (;;) {
      const read = await consoleCall("GET", "/api/v1/host/update");
      view = parseConsoleUpdateView(read);
      result.offerReads.push({ at: new Date().toISOString(), ...(read.error === undefined ? { status: read.status } : { error: read.error }),
        available: view.status?.apply?.available, codes: (view.status?.apply?.reasons ?? []).map((reason) => reason?.code),
        readinessCheckedAt: view.status?.apply?.readinessCheckedAt });
      if (view.status?.apply?.available === true || Date.now() >= offerUntil || stopping) break;
      await new Promise((resolvePromise) => { setTimeout(resolvePromise, 2_000); });
    }
    const status = view.status;
    const offer = { view, checkError: view.state === "http" ? { code: view.detail } : view.checkError ?? null, status };
    result.check = {
      view: { state: view.state, reason: view.reason, detail: view.detail, checking: view.checking },
      checkError: offer.checkError, install: status?.install?.sourceKind, apply: status?.apply, target: status?.target, lastCheckedAt: status?.lastCheckedAt,
    };
    // The offer must come from a readiness assessment made after the fix, not the cached blocked one.
    result.offerProblems = [
      ...evaluateMoveOffer({ offer, candidate }),
      ...evaluateReassessment({ blocked: result.blocked.apply, recheck: recheckView.status, offer: status, candidate }),
    ];
    if (result.offerProblems.length > 0) return result;
    const apply = await consoleCall("POST", "/api/v1/host/update/apply", {
      confirmed: true, selection: { all: true }, expectedTarget: { channel: "nightly", commit: status.target.commit, checkedAt: status.lastCheckedAt },
    });
    result.apply = { status: apply.status, body: apply.body, error: apply.error };
    if (apply.status !== 202) return result;
    const operationId = apply.body?.operationId;
    const until = Date.now() + 30 * 60_000;
    let endedOnDiskAt;
    while (Date.now() < until && !stopping) {
      const at = new Date().toISOString();
      const read = await consoleCall("GET", "/api/v1/host/update/operation");
      const operation = read.body?.operation ?? undefined;
      if (result.polls.length < 6_000) {
        result.polls.push({
          at, ...(read.error === undefined ? { status: read.status } : { error: read.error }),
          ...(operation === undefined ? {} : { operationId: operation.operationId, kind: operation.kind ?? "update", stage: operation.stage, result: operation.result }),
        });
      }
      if (operation?.operationId === operationId && operation.result !== "active") break;
      // If the console never answers again, stop a minute after the journal itself ended.
      const disk = await journalNow();
      if (disk?.operationId === operationId && (disk.state === "terminal" || disk.state === "resumable")) endedOnDiskAt ??= Date.now();
      if (endedOnDiskAt !== undefined && Date.now() - endedOnDiskAt > 60_000) break;
      await new Promise((resolvePromise) => { setTimeout(resolvePromise, 500); });
    }
    // The replacement console may still be building its first status snapshot when the
    // move's end is read: its documented, retryable 503 (or a transport error) is retried
    // the way the browser does, for at most a minute; every read is recorded.
    result.afterReads = [];
    let afterView;
    const afterUntil = Date.now() + 60_000;
    for (;;) {
      const after = await consoleCall("GET", "/api/v1/host/update");
      afterView = parseConsoleUpdateView(after);
      result.afterReads.push({ at: new Date().toISOString(), ...(after.error === undefined ? { status: after.status } : { error: after.error }),
        ...(typeof after.body?.code === "string" ? { code: after.body.code } : {}) });
      if ((after.status !== 503 && after.error === undefined) || Date.now() >= afterUntil || stopping) break;
      await new Promise((resolvePromise) => { setTimeout(resolvePromise, 1_000); });
    }
    result.sourceKindAfter = afterView.status?.install?.sourceKind
      ?? `${afterView.state}${afterView.reason === undefined ? "" : ` (${afterView.reason})`}${afterView.detail === undefined ? "" : ` ${afterView.detail}`}`;
    return result;
  };

  // Read-only, fixture-only evidence about the console's logs and maintenance state.
  const webState = join(home, ".mono-agent", "web");
  const fixtureWebFiles = () => {
    const files = [];
    for (const directory of [webState, join(webState, "logs")]) {
      let names = [];
      try { names = readdirSync(directory); } catch { continue; }
      for (const name of names.sort().slice(0, 64)) {
        try {
          const details = lstatSync(join(directory, name));
          if (!details.isFile()) continue;
          files.push({ name: `${directory === webState ? "" : "logs/"}${name}`, mode: (details.mode & 0o777).toString(8), size: details.size });
        } catch { /* raced with a rename */ }
      }
    }
    return files;
  };
  const readSmallJson = (path) => {
    try {
      const details = lstatSync(path);
      if (!details.isFile() || details.size > 4_096) return undefined;
      return scrubJson(JSON.parse(readFileSync(path, "utf8")), scrubRunnerLogMessage);
    } catch { return undefined; }
  };
  /** Modes of the four launchd log files (owner-only 0600 expected from the first start, #1523). */
  const logModes = () => Object.fromEntries([
    ["console stdout", join(webState, "logs", "web.out.log")], ["console stderr", join(webState, "logs", "web.err.log")],
    ["agent stdout", join(home, ".mono-agent", "logs", `${allow.agentLabel}.out.log`)], ["agent stderr", join(home, ".mono-agent", "logs", `${allow.agentLabel}.err.log`)],
  ].map(([name, path]) => {
    try { return [name, (lstatSync(path).mode & 0o777).toString(8)]; } catch { return [name, "missing"]; }
  }));
  /**
   * The recovery helpers log to /dev/null; their evidence is their status
   * files (scrubbed, bounded): the console helper's log-maintenance status and
   * the agent helper's private maintenance-decision and log-monitor records,
   * plus the agent worker's own log tails.
   */
  const helperEvidence = () => {
    const key = createHash("sha256").update(allow.agentLabel).digest("hex").slice(0, 24);
    const logTail = (path) => {
      try {
        const details = lstatSync(path);
        if (!details.isFile()) return undefined;
        const bytes = Math.min(details.size, 64 * 1024);
        const buffer = Buffer.alloc(bytes);
        const fd = openSync(path, "r");
        try { readSync(fd, buffer, 0, bytes, details.size - bytes); } finally { closeSync(fd); }
        return boundedTail(buffer.toString("utf8"), scrubRunnerLogMessage);
      } catch { return undefined; }
    };
    return {
      consoleHelperStatus: readSmallJson(join(webState, "log-maintenance-status.json")) ?? null,
      agentHelperMaintenanceDecision: readSmallJson(join(home, ".mono-agent", "launchd-maintenance", `${key}.json`)) ?? null,
      agentLogMonitor: readSmallJson(join(home, ".mono-agent", "launchd-log-monitor", `${key}.json`)) ?? null,
      agentStdoutTail: logTail(join(home, ".mono-agent", "logs", `${allow.agentLabel}.out.log`)) ?? null,
      agentStderrTail: logTail(join(home, ".mono-agent", "logs", `${allow.agentLabel}.err.log`)) ?? null,
      logModes: logModes(),
    };
  };
  const consoleEvidence = () => {
    const logTail = (name) => {
      const path = join(webState, "logs", name);
      try {
        const details = lstatSync(path);
        if (!details.isFile()) return undefined;
        const bytes = Math.min(details.size, 64 * 1024);
        const buffer = Buffer.alloc(bytes);
        const fd = openSync(path, "r");
        try { readSync(fd, buffer, 0, bytes, details.size - bytes); } finally { closeSync(fd); }
        return boundedTail(buffer.toString("utf8"), scrubRunnerLogMessage);
      } catch { return undefined; }
    };
    return {
      files: fixtureWebFiles(),
      consoleStdoutTail: logTail("web.out.log"),
      consoleStderrTail: logTail("web.err.log"),
      maintenanceStatus: readSmallJson(join(webState, "log-maintenance-status.json")),
      monitorStatus: readSmallJson(join(webState, "log-monitor-status.json")),
    };
  };

  let provider;
  let turnRequest;
  /** Fixture processes left behind (argv or cwd inside the root): read-only listing. */
  const fixtureProcesses = async () => {
    const pids = new Set();
    const listed = await runCapture("/bin/ps", ["-axo", "pid=,command="], { env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } });
    for (const line of listed.stdout.split("\n")) {
      const match = /^\s*(\d+)\s+(.*)$/u.exec(line);
      if (match !== null && match[2].includes(home) && Number(match[1]) !== process.pid) pids.add(Number(match[1]));
    }
    const cwd = await runCapture("/usr/sbin/lsof", ["-a", "-d", "cwd", "-u", String(uid), "-Fpn"], { env: { PATH: "/usr/bin:/bin:/usr/sbin", LC_ALL: "C" }, timeoutMs: 30_000 });
    let current;
    for (const line of cwd.stdout.split("\n")) {
      if (line.startsWith("p")) current = Number(line.slice(1));
      else if (line.startsWith("n") && current !== undefined && current !== process.pid && isInsideOrEqual(line.slice(1), home)) pids.add(current);
    }
    return [...pids];
  };

  let cleanupPromise;
  const cleanup = () => (cleanupPromise ??= (async () => {
    const result = { labels: {}, rootRemoved: false };
    const started = Date.now();
    try {
      turnRequest?.destroy();
      if (provider !== undefined) { await provider.close(); transcript.provider = provider.records(); }
      if ((await printLabel(allow.updaterLabel)).state === "loaded") await launchctl(["bootout", `gui/${String(uid)}/${allow.updaterLabel}`]);
      if (npm && existsSync(allow.clone.cliPath) && existsSync(join(home, FIXTURE_ACCOUNT_HOME_MARKER_FILE))) {
        // Moved services refuse the npm CLI: stop them with the clone's CLI first.
        if (existsSync(allow.agentConfig)) result.agentStopCloneExit = (await spawnStep(steps.agentStopClone, { timeoutMs: 120_000 })).code;
        result.webStopCloneExit = (await spawnStep(steps.webStopClone, { timeoutMs: 120_000 })).code;
      }
      if (existsSync(allow.fixtureCli) && existsSync(join(home, FIXTURE_ACCOUNT_HOME_MARKER_FILE))) {
        if (existsSync(allow.agentConfig) && result.agentStopCloneExit !== 0) result.agentStopExit = (await spawnStep(steps.agentStop, { timeoutMs: 120_000 })).code;
        if (result.webStopCloneExit !== 0) result.webStopExit = (await spawnStep(steps.webStop, { timeoutMs: 120_000 })).code;
        if (npm && existsSync(allow.stoppedAgent.config)) result.stoppedAgentStopExit = (await spawnStep(steps.stoppedAgentStop, { timeoutMs: 120_000 })).code;
      }
      for (const label of allow.labels) {
        if ((await printLabel(label)).state === "loaded") await launchctl(["bootout", `gui/${String(uid)}/${label}`]);
      }
      assertAllowed(allow, steps.leftovers);
      let leftovers = await fixtureProcesses();
      result.leftoverProcesses = leftovers.length;
      for (const pid of leftovers) { try { process.kill(pid, "SIGTERM"); } catch { /* gone */ } }
      if (leftovers.length > 0) await new Promise((resolvePromise) => { setTimeout(resolvePromise, 5_000); });
      leftovers = await fixtureProcesses();
      for (const pid of leftovers) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
      if (leftovers.length > 0) await new Promise((resolvePromise) => { setTimeout(resolvePromise, 1_000); });
      result.processesLeft = (await fixtureProcesses()).length;
    } catch (error) {
      result.error = String(error);
    }
    for (const label of allow.labels) {
      const probed = await printLabel(label).catch(() => ({ state: "unknown", code: -1 }));
      result.labels[label] = { state: probed.state, printExit: probed.code };
    }
    const allAbsent = allow.labels.every((label) => result.labels[label].state === "absent");
    if (allAbsent && result.processesLeft === 0) {
      assertAllowed(allow, steps.remove);
      if (existsSync(join(home, FIXTURE_ACCOUNT_HOME_MARKER_FILE)) || (existsSync(home) && readdirSync(home).length === 0)) {
        rmSync(home, { recursive: true, force: true });
        result.rootRemoved = !existsSync(home);
      }
    } else {
      result.manualCleanup = allow.labels
        .filter((label) => result.labels[label].state !== "absent")
        .map((label) => `launchctl bootout gui/${String(uid)}/${label}`);
    }
    result.ms = Date.now() - started;
    return result;
  })());

  let stopProbe = async () => undefined;
  let finished = false;
  const finish = async (reason) => {
    if (finished) return;
    finished = true;
    stopping = true;
    if (reason !== undefined) transcript.failures.push(reason);
    killActiveChildren();
    await stopProbe().catch(() => undefined);
    // Path- and secret-free by construction (scrubbed at write; pinned by test).
    try {
      const runnerLog = join(home, ".mono-agent", "updates", "apply-runner.log");
      if (existsSync(runnerLog) && lstatSync(runnerLog).isFile() && lstatSync(runnerLog).size <= 256 * 1024) {
        transcript.runnerLog = readFileSync(runnerLog, "utf8").split("\n").filter((line) => line.length > 0);
      }
    } catch (error) { transcript.runnerLogError = String(error); }
    try { transcript.consoleEvidence = consoleEvidence(); } catch (error) { transcript.consoleEvidenceError = String(error); }
    try { transcript.helperEvidence = helperEvidence(); } catch (error) { transcript.helperEvidenceError = String(error); }
    transcript.cleanup = await cleanup();
    if (Object.values(transcript.cleanup.labels).some((entry) => entry.state !== "absent")) {
      transcript.failures.push("a fixture label could not be proven absent; the fixture root was kept");
    }
    if (transcript.cleanup.processesLeft !== 0) transcript.failures.push("fixture processes were left running; the fixture root was kept");
    let after;
    try { after = await snapshot(allow.labels, real); } catch (error) { transcript.failures.push(`after-snapshot failed: ${String(error)}`); }
    transcript.snapshots = { before: summarizeEvidence(before), ...(after === undefined ? {} : { after: summarizeEvidence(after) }) };
    if (after !== undefined) {
      const problems = compareEvidence(before, after).problems;
      if (problems.length > 0) transcript.failures.push(`limited snapshot evidence changed: ${problems.join("; ")}`);
    }
    transcript.finishedAt = new Date().toISOString();
    transcript.ok = transcript.failures.length === 0;
    log("[harness] TRANSCRIPT");
    log(JSON.stringify(transcript, undefined, 2));
    try { writeFileSync(transcriptPath, `${JSON.stringify(transcript, undefined, 2)}\n`, { mode: 0o600, flag: "wx" }); }
    catch (error) { process.stderr.write(`[harness] could not write the transcript: ${String(error)}\n`); transcript.ok = false; }
    for (const line of transcript.cleanup.manualCleanup ?? []) process.stderr.write(`[harness] manual cleanup required: ${line}\n`);
    if (!transcript.cleanup.rootRemoved) process.stderr.write(`[harness] fixture root kept: ${home} (remove it after the bootouts)\n`);
    process.stderr.write(transcript.ok ? "[harness] OK\n" : `[harness] FAIL: ${transcript.failures.join("; ")}\n`);
    process.exit(transcript.ok ? 0 : 1);
  };
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => { void finish(`interrupted by ${signal}`); });
  }
  const deadline = setTimeout(() => { void finish(`the overall deadline of ${String(deadlineMs / 60_000)} min passed`); }, deadlineMs);
  deadline.unref();

  try {
    // 1. Fixture home, marker, owner-private parents, seam validation.
    if (!isInsideOrEqual(home, tempParent) || home === tempParent) throw new Error("the fixture is not inside the temp parent");
    assertAllowed(allow, steps.mkdirHome);
    mkdirSync(home, { mode: 0o700 });
    chmodSync(home, 0o700);
    assertAllowed(allow, steps.marker);
    writeFileSync(steps.marker.path, JSON.stringify({ schema: FIXTURE_ACCOUNT_HOME_MARKER_SCHEMA, fixtureId: allow.scope.fixtureId }), { mode: 0o600, flag: "wx" });
    for (const step of [steps.seedState, steps.seedLibrary]) {
      assertAllowed(allow, step);
      mkdirSync(step.path, { mode: 0o700 });
      chmodSync(step.path, 0o700);
    }
    resolveFixtureAccountScope(home, { HOME: home }, { ...defaultFixtureAccountHomeProbe(), tmpdir: () => TEMP_PARENT_INPUT });

    // 2. Fixture upstream and checkout of this worktree's HEAD.
    await timed("git upstream + checkout", async () => {
      must(await spawnStep(steps.upstreamInit), "git init");
      must(await spawnStep(steps.upstreamFetch), "git fetch");
      if (await gitOut(allow.upstream, ["rev-parse", "refs/heads/main"]) !== inputs.sourceHead) throw new Error("the fixture upstream's main is not this worktree's HEAD");
      if (clone || npm) {
        must(await spawnStep(steps.releaseTag), "git tag (release)");
        if (await gitOut(allow.upstream, ["rev-parse", `v${String(inputs.version)}^{commit}`]) !== inputs.sourceHead) throw new Error("the fixture release tag is not this worktree's HEAD");
      }
      if (clone) {
        // The owner-only reservation, created exactly as an owner prepares it.
        assertAllowed(allow, steps.reservation);
        for (const directory of [dirname(steps.reservation.path), steps.reservation.path]) {
          mkdirSync(directory, { mode: 0o700 });
          chmodSync(directory, 0o700);
        }
      }
      must(await spawnStep(steps.checkoutClone), "git clone");
      if (await gitOut(allow.checkout, ["rev-parse", "HEAD"]) !== inputs.sourceHead) throw new Error("the fixture checkout is not at this worktree's HEAD");
      if (await gitOut(allow.checkout, ["symbolic-ref", "HEAD"]) !== "refs/heads/main") throw new Error("the fixture checkout is not on main");
      if (await gitOut(allow.checkout, ["config", "--get", "remote.origin.url"]) !== allow.upstream) throw new Error("the fixture checkout's origin is not the fixture upstream");
      if (clone) {
        must(await spawnStep(steps.cloneDetach), "git checkout --detach (release)");
        if (await gitOut(allow.checkout, ["rev-parse", "HEAD"]) !== inputs.sourceHead) throw new Error("the detached clone is not at the release");
        const attached = await spawnStep({ ...steps.cloneDetach, writes: [], argv: [inputs.git, "symbolic-ref", "--quiet", "HEAD"] }, { timeoutMs: 60_000 });
        if (attached.code !== 1) throw new Error("the clone is not detached at the release");
      }
    });

    // 3. The fixture's own pnpm store (APFS clone), offline install, build.
    await timed("pnpm store clone", async () => {
      const storePath = lastPathLine(must(await spawnStep(steps.storePath, { timeoutMs: 60_000 }), "pnpm store path").stdout);
      if (storePath !== inputs.fixtureStore) throw new Error(`pnpm resolves the fixture store to ${String(storePath)}, not ${inputs.fixtureStore}`);
      assertAllowed(allow, { kind: "mkdir", path: dirname(inputs.fixtureStore) });
      mkdirSync(dirname(inputs.fixtureStore), { recursive: true, mode: 0o700 });
      must(await spawnStep(steps.storeClone, { timeoutMs: 15 * 60_000 }), "cp -c -R (store clone)");
      assertAllowed(allow, steps.storeProjects);
      rmSync(steps.storeProjects.path, { recursive: true, force: true });
    });
    await timed("pnpm install --offline", async () => { transcript.install = tail(must(await spawnStep(steps.install, { timeoutMs: 15 * 60_000 }), "pnpm install")); });
    await timed("pnpm run build (initial)", async () => { must(await spawnStep(steps.build, { timeoutMs: 20 * 60_000 }), "pnpm run build"); });
    const initialMarker = (await readBuildAttestation(allow.checkout)).attestation;
    if (initialMarker.state !== "attested" || initialMarker.commit !== inputs.sourceHead || initialMarker.sourceState !== "clean") {
      throw new Error("the initial fixture build is not attested clean at HEAD");
    }

    // 3b. npm-handoff: the npm layout, from the built release; then the build checkout goes.
    if (npm) {
      await timed("npm layout (pnpm deploy)", async () => {
        assertAllowed(allow, steps.npmParents);
        mkdirSync(steps.npmParents.path, { recursive: true, mode: 0o700 });
        transcript.npmDeploy = tail(must(await spawnStep(steps.npmDeploy, { timeoutMs: 15 * 60_000 }), "pnpm deploy"));
        for (const path of steps.npmTrim.paths) {
          assertAllowed(allow, { ...steps.npmTrim, path });
          rmSync(path, { force: true });
        }
        assertAllowed(allow, steps.npmShim);
        mkdirSync(dirname(allow.npm.shim), { mode: 0o700 });
        symlinkSync("../lib/node_modules/@mono-agent/app/dist/cli.js", allow.npm.shim);
        const printed = must(await spawnStep(steps.npmVersion, { timeoutMs: 60_000 }), "the npm CLI's --version").stdout.trim();
        if (printed !== `mono-agent ${String(inputs.version)}`) throw new Error(`the npm install's CLI reports ${printed}, not mono-agent ${String(inputs.version)}`);
        if (realpathSync(allow.npm.cliPath) !== allow.npm.cliPath || realpathSync(allow.npm.shim) !== allow.npm.cliPath) {
          throw new Error("the npm install's CLI or shim is not canonical inside the fixture");
        }
        transcript.npmBefore = { fingerprint: npmFingerprint(), shim: shimTarget() };
        if (transcript.npmBefore.fingerprint === undefined) throw new Error("the npm install could not be fingerprinted");
      });
    }

    // 4. Enrollment and trust of the local upstream (production trust rules).
    await timed("enroll + trust", async () => {
      if (clone) must(await spawnStep(steps.originTrusted, { timeoutMs: 60_000 }), "git remote set-url (trusted origin)");
      transcript.enroll = tail(must(await spawnStep(steps.enroll, { timeoutMs: 120_000 }), "update status --channel nightly"));
      if (clone) must(await spawnStep(steps.originFixture, { timeoutMs: 60_000 }), "git remote set-url (fixture upstream)");
      assertAllowed(allow, steps.trustUpstream);
      const policy = JSON.parse(readFileSync(paths.policyPath, "utf8"));
      const temporary = `${paths.policyPath}.fixture-${randomBytes(4).toString("hex")}`;
      writeFileSync(temporary, `${JSON.stringify({ ...policy, trustedUpstreams: [allow.upstream] }, undefined, 2)}\n`, { mode: 0o600, flag: "wx" });
      renameSync(temporary, paths.policyPath);
      const read = await readUpdatePolicy(paths);
      if (npm) {
        if (read.kind !== "valid" || read.policy.sourceKind !== "npm-install" || read.policy.packageRoot !== allow.npm.packageRoot
          || read.policy.channel !== "nightly" || read.policy.trustedUpstreams?.length !== 1 || read.policy.trustedUpstreams[0] !== allow.upstream) {
          throw new Error(`the fixture policy is not a valid nightly enrollment of the fixture npm install trusting the fixture upstream (${read.kind})`);
        }
        transcript.policyBefore = read.policy;
      } else if (read.kind !== "valid" || read.policy.channel !== "nightly" || read.policy.checkoutPath !== allow.checkout
        || read.policy.trustedUpstreams?.[0] !== allow.upstream) {
        throw new Error(`the fixture policy is not a valid nightly enrollment of the fixture checkout trusting the fixture upstream (${read.kind})`);
      }
      if (clone) {
        const problems = evaluateManagedCloneEnrollment({ policy: read.policy, checkout: allow.checkout, upstream: allow.upstream });
        transcript.failures.push(...problems.map((problem) => `enrollment: ${problem}`));
        if (problems.length > 0) throw new Error("the managed clone was not enrolled as such");
      }
    });

    if (npm) {
      await timed("competing CLI enrollment refusal", async () => {
        const before = readFileSync(paths.policyPath);
        const result = await spawnStep(steps.competingEnroll, { timeoutMs: 120_000 });
        const after = readFileSync(paths.policyPath);
        const response = JSON.parse(result.stdout);
        transcript.competingEnroll = {
          exitCode: result.code, response, unchanged: before.equals(after),
          beforeSha256: createHash("sha256").update(before).digest("hex"),
          afterSha256: createHash("sha256").update(after).digest("hex"),
        };
        if (result.code !== 1 || response.ok !== false || response.code !== "update_policy_failed"
          || !response.message.includes("Use the enrolled install") || !response.message.includes(allow.npm.packageRoot)
          || !transcript.competingEnroll.unchanged) throw new Error("a competing CLI was not refused with the incumbent policy intact");
        assertAllowed(allow, steps.removeBuildCheckout);
        rmSync(allow.checkout, { recursive: true, force: true });
      });
    }

    // 5. Loopback provider and the fixture agent's files.
    const apiKey = randomBytes(16).toString("hex");
    provider = await startLoopbackProvider({ apiKey, model: PROVIDER_MODEL });
    allow.ports.provider = provider.port;
    assertAllowed(allow, { ...steps.provider, port: provider.port });
    assertAllowed(allow, { kind: "mkdir", path: join(home, "agents") });
    mkdirSync(join(home, "agents"), { mode: 0o700 });
    const writeAgent = async ({ folderStep, filesStep, folder, config, port, label, name }) => {
      assertAllowed(allow, folderStep);
      mkdirSync(folder, { mode: 0o700 });
      assertAllowed(allow, filesStep);
      writeFileSync(join(folder, "IDENTITY.md"), "# Identity\n\n## Role\n\nA disposable fixture agent. Answer briefly.\n", { mode: 0o600, flag: "wx" });
      writeFileSync(join(folder, ".env"), `${KEY_ENV}=${apiKey}\n`, { mode: 0o600, flag: "wx" });
      writeFileSync(config, `${JSON.stringify({
        agent: { name },
        runtime: { model: `${PROVIDER_ID}:${PROVIDER_MODEL}`, workspace: "." },
        context: { identityPath: "IDENTITY.md", selectedSkills: [] },
        tools: { allowedTools: [], disallowedTools: [] },
        providers: { [PROVIDER_ID]: { type: "openai_compat", baseUrl: provider.baseUrl, apiKeyEnv: KEY_ENV, models: [{ name: PROVIDER_MODEL, capabilities: { context_window: 32768 } }] } },
        openaiApi: { enabled: true, host: "127.0.0.1", port, modelId: AGENT_MODEL_ID },
      }, undefined, 2)}\n`, { mode: 0o600, flag: "wx" });
      if (realpathSync(config) !== config) throw new Error("the agent config path is not canonical");
      const derived = (await probe({ op: "label", configPath: config })).label;
      if (derived !== label) throw new Error(`the fixture derives the agent label ${String(derived)}, not the allowlisted ${label}`);
    };
    await writeAgent({
      folderStep: steps.agentFolder, filesStep: steps.agentFiles, folder: allow.agentFolder, config: allow.agentConfig,
      port: allow.ports.agentApi, label: allow.agentLabel, name: "Fixture Agent",
    });
    if (npm) {
      await writeAgent({
        folderStep: steps.stoppedAgentFolder, filesStep: steps.stoppedAgentFiles, folder: allow.stoppedAgent.folder, config: allow.stoppedAgent.config,
        port: allow.ports.stoppedAgentApi, label: allow.stoppedAgent.label, name: "Fixture Stopped Agent",
      });
    }

    // 6. Console and agent from the fixture checkout.
    await timed("web start", async () => { transcript.webStart = tail(must(await spawnStep(steps.webStart, { timeoutMs: 10 * 60_000 }), "web start")); });
    transcript.launcherIdentity = assertFixtureLauncherIdentity(allow);
    await timed("agent start", async () => { transcript.agentStart = tail(must(await spawnStep(steps.agentStart, { timeoutMs: 10 * 60_000 }), "start (agent)")); });
    const agentModels = async () => {
      assertAllowed(allow, { kind: "http", port: allow.ports.agentApi });
      const response = await fetch(`http://127.0.0.1:${String(allow.ports.agentApi)}/v1/models`, { signal: AbortSignal.timeout(2_000), redirect: "error" });
      return response.ok;
    };
    const agentUp = Date.now() + 120_000;
    while (!await agentModels().catch(() => false)) {
      if (Date.now() > agentUp) throw new Error("the fixture agent's OpenAI-compatible channel did not answer");
      await new Promise((resolvePromise) => { setTimeout(resolvePromise, 500); });
    }
    // npm-handoff: an installed agent the npm CLI owns but that is stopped
    // (definitions kept): the move must plan it not-running and leave it on npm.
    if (npm) {
      await timed("stopped agent", async () => {
        transcript.stoppedAgentStart = tail(must(await spawnStep(steps.stoppedAgentStart, { timeoutMs: 10 * 60_000 }), "start (stopped agent)"));
        for (const step of [steps.stoppedAgentHelperBootout, steps.stoppedAgentBootout]) {
          const result = await launchctl(step.args);
          if (result.code !== 0) throw new Error(`launchctl ${step.args.join(" ")} exited ${String(result.code)}`);
        }
        for (const label of [allow.stoppedAgent.helperLabel, allow.stoppedAgent.label]) {
          // `launchctl bootout` returns before launchd forgets the label (the worker is still exiting): poll, bounded.
          const until = Date.now() + STOPPED_AGENT_BOOTOUT_WAIT_MS;
          let state = (await printLabel(label)).state;
          while (state !== "absent" && Date.now() < until) {
            await new Promise((resolvePromise) => { setTimeout(resolvePromise, 500); });
            state = (await printLabel(label)).state;
          }
          if (state !== "absent") throw new Error(`${label} is still loaded ${String(STOPPED_AGENT_BOOTOUT_WAIT_MS / 1_000)} s after its bootout`);
          if (!existsSync(join(home, "Library", "LaunchAgents", `${label}.plist`))) throw new Error(`${label}'s definition is gone; the agent is not installed-and-stopped`);
        }
        if (helperController(allow.stoppedAgent.helperLabel) !== allow.npm.cliPath) throw new Error("the stopped agent's helper does not name the npm CLI as controller");
      });
    }
    // Both recovery helpers run one pass at load, after a label-derived
    // dispersion delay (up to 120 s). Record it and wait for it before the
    // busy turn, so its lifecycle work can never overlap the update: in run 2
    // the agent helper's permission repair (launchd-created 0644 logs, #1523)
    // restarted the busy agent mid-update. Since the fix the pass must find
    // owner-only logs and leave both services' PIDs alone.
    // Each freshly bootstrapped helper runs one load pass; it holds its
    // agent's per-label lifecycle lock while it works. Wait until each has
    // ended (not running, last exit recorded): it must exit 0 and leave its
    // service's PID alone.
    const awaitHelperPasses = async (what) => {
      const services = [[allow.webMaintenanceLabel, allow.webLabel], [allow.helperLabel, allow.agentLabel]];
      const pidsBefore = Object.fromEntries(await Promise.all(services.map(async ([, label]) => [label, (await printLabel(label)).pid])));
      const passes = {};
      const until = Date.now() + HELPER_FIRST_PASS_WAIT_MS;
      for (const [helper, service] of services) {
        let pass;
        for (;;) {
          const printed = await launchctl(["print", `gui/${String(uid)}/${helper}`]);
          const excerpt = printed.code === 0 ? printExcerpt(printed.stdout) : { state: "absent" };
          if (excerpt.pid === undefined && excerpt.lastExit !== undefined && excerpt.lastExit !== "(never exited)") { pass = excerpt; break; }
          if (Date.now() > until) throw new Error(`the recovery helper ${helper} did not finish its ${what} within ${String(HELPER_FIRST_PASS_WAIT_MS / 1_000)} s`);
          await new Promise((resolvePromise) => { setTimeout(resolvePromise, 1_000); });
        }
        const pidAfter = (await printLabel(service)).pid;
        passes[helper] = { observedDoneAt: new Date().toISOString(), lastExit: pass.lastExit, runs: pass.runs, servicePidBefore: pidsBefore[service], servicePidAfter: pidAfter };
        if (pass.lastExit !== "0") transcript.failures.push(`the recovery helper ${helper} ended its ${what} with exit ${String(pass.lastExit)}`);
        if (pidAfter === undefined || pidAfter !== pidsBefore[service]) transcript.failures.push(`the ${what} of ${helper} restarted its service (PID ${String(pidsBefore[service])} → ${String(pidAfter)})`);
      }
      return passes;
    };
    await timed("helpers' first pass", async () => {
      transcript.logModesAfterStart = logModes();
      transcript.helperFirstPass = await awaitHelperPasses("first pass");
      transcript.helperStatusAfterFirstPass = helperEvidence();
    });
    // Managed clone: another CLI's lifecycle commands on clone-controlled services are refused.
    if (clone) {
      await timed("other-CLI lifecycle refusals", async () => {
        transcript.guardProbes = {};
        for (const [name, step, label] of [["stop", steps.guardAgentStop, allow.agentLabel], ["web stop", steps.guardWebStop, allow.webLabel]]) {
          const pidBefore = (await printLabel(label)).pid;
          const result = await spawnStep(step, { timeoutMs: 120_000 });
          const pidAfter = (await printLabel(label)).pid;
          const problems = evaluateCloneLifecycleRefusal({
            what: name, exitCode: result.code, output: `${result.stdout}\n${result.stderr}`, message: MANAGED_CLONE_LIFECYCLE_REFUSAL, pidBefore, pidAfter,
          });
          transcript.guardProbes[name] = { exitCode: result.code, output: tail(result), pidBefore, pidAfter };
          transcript.failures.push(...problems.map((problem) => `guard: ${problem}`));
        }
      });
      if (transcript.failures.some((failure) => failure.startsWith("guard: "))) throw new Error("another CLI was not refused on the clone's services");
    }
    const oldWeb = await printLabel(allow.webLabel);
    const consoleBefore = await bootstrapConsole();
    const oldAgent = await probe({ op: "agent", label: allow.agentLabel });
    transcript.before = {
      console: { pid: oldWeb.pid, startIdentity: await startIdentity(oldWeb.pid), build: consoleBefore.build, appearance: consoleBefore.appearance },
      agent: oldAgent, helper: await printLabel(allow.helperLabel),
    };
    if (oldWeb.pid === undefined || oldAgent.state !== "running" || oldAgent.pid === undefined) throw new Error("the fixture console or agent is not running");
    if (oldAgent.build?.commit !== inputs.sourceHead || consoleBefore.build?.commit !== inputs.sourceHead) {
      throw new Error(`the fixture services do not run the initial build (agent manifest ${String(oldAgent.build?.commit ?? "not found")}, console ${String(consoleBefore.build?.commit ?? "unreadable")})`);
    }

    // 7. Console probes and samples through all three updates.
    const probes = [];
    const samples = [];
    let probing = true;
    const probeLoop = (async () => {
      while (probing) {
        const at = new Date().toISOString();
        let ok = false;
        try {
          const response = await fetch(`http://127.0.0.1:${String(allow.ports.console)}/healthz`, { signal: AbortSignal.timeout(1_000), redirect: "error" });
          ok = response.ok;
          await response.arrayBuffer().catch(() => undefined);
        } catch { ok = false; }
        const entry = { at, ok };
        if (ok) entry.pid = (await printLabel(allow.webLabel)).pid;
        if (probes.length < 8_000) probes.push(entry);
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
      }
    })();
    let lastSample = "";
    const sampleLoop = (async () => {
      while (probing) {
        const sample = { labels: {}, files: fixtureWebFiles(), status: readSmallJson(join(webState, "log-maintenance-status.json")) };
        for (const label of allow.labels) {
          const printed = await launchctl(["print", `gui/${String(uid)}/${label}`]).catch(() => undefined);
          sample.labels[label] = printed === undefined ? { state: "unknown" } : printed.code === 0 ? printExcerpt(printed.stdout) : { state: "absent" };
        }
        const key = JSON.stringify(sample);
        if (key !== lastSample && samples.length < 1_200) { samples.push({ at: new Date().toISOString(), ...sample }); lastSample = key; }
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_000));
      }
    })();
    stopProbe = async () => {
      if (!probing) return;
      probing = false;
      await Promise.all([probeLoop, sampleLoop]);
      transcript.samples = samples;
      const outages = classifyOutages(outagesFromProbes(probes), {
        launchBoundaryAt: transcript.runs.first?.journal?.phases?.find((phase) => phase.name === "web:launch-boundary")?.at,
        helperStatuses: samples.flatMap((sample) => (sample.status === undefined ? [] : [sample.status])),
        helperRunning: samples.filter((sample) => sample.labels[allow.webMaintenanceLabel]?.pid !== undefined).map((sample) => ({ at: sample.at })),
      });
      transcript.consoleOutages = { probes: probes.length, outages };
      for (const outage of outages) {
        if (outage.explanation === "unexplained") transcript.failures.push(`an unexplained console outage began at ${outage.firstFailureAt}`);
        if (outage.firstSuccessAt === undefined) transcript.failures.push(`the console did not answer again after the outage at ${outage.firstFailureAt}`);
      }
      const replacements = outages.filter((outage) => outage.explanation === "replacement");
      if (replacements.length !== 1) transcript.failures.push(`expected exactly one console outage bracketing update #1's web:launch-boundary, saw ${String(replacements.length)}`);
      if (replacements[0]?.pidAfter !== undefined && replacements[0].pidAfter === replacements[0].pidBefore) {
        transcript.failures.push("the console that answered after the replacement outage still has the previous PID");
      }
    };

    // 8. Candidate #1 on the fixture upstream.
    const pushCandidate = async (n, packageManager) => {
      assertAllowed(allow, steps.candidate1);
      const indexEnv = { GIT_INDEX_FILE: join(home, ".candidate-index") };
      const old = await gitOut(allow.upstream, ["rev-parse", "refs/heads/main"]);
      await gitOut(allow.upstream, ["read-tree", "refs/heads/main"], indexEnv);
      const blob = await gitOut(allow.upstream, ["hash-object", "-w", "--stdin"], indexEnv, `Fixture update candidate ${String(n)} (${allow.scope.fixtureId.slice(0, 16)}).\n`);
      await gitOut(allow.upstream, ["update-index", "--add", "--cacheinfo", `100644,${blob},${CANDIDATE_FILE}`], indexEnv);
      // Which pnpm runs the root build and packages/web's nested build (and, optionally, another pin).
      const recorder = await gitOut(allow.upstream, ["hash-object", "-w", "--stdin"], indexEnv, pnpmRecorderSource());
      await gitOut(allow.upstream, ["update-index", "--add", "--cacheinfo", `100644,${recorder},${PNPM_RECORDER_PATH}`], indexEnv);
      for (const [path, edit] of [["package.json", (text) => instrumentRootManifest(text, packageManager)], ["packages/web/package.json", instrumentWebManifest]]) {
        const edited = await gitOut(allow.upstream, ["hash-object", "-w", "--stdin"], indexEnv, edit(await gitOut(allow.upstream, ["show", `${old}:${path}`])));
        await gitOut(allow.upstream, ["update-index", "--cacheinfo", `100644,${edited},${path}`], indexEnv);
      }
      const tree = await gitOut(allow.upstream, ["write-tree"], indexEnv);
      const commit = await gitOut(allow.upstream, ["commit-tree", tree, "-p", old, "-m", `test: fixture update candidate ${String(n)}`], indexEnv);
      await gitOut(allow.upstream, ["update-ref", "refs/heads/main", commit, old], indexEnv);
      rmSync(indexEnv.GIT_INDEX_FILE, { force: true });
      return commit;
    };
    const candidate1 = { version, commit: await timed("candidate #1", async () => await pushCandidate(1)) };
    transcript.candidates = [candidate1.commit];
    // npm-handoff: the managed clone's reservation does not exist before the move.
    const cloneExistedBefore = npm ? existsSync(join(home, ".mono-agent", "updates", "source")) : undefined;
    if (npm && !viaConsole) {
      // The npm CLI's status offers the move (its check asks the fixture upstream with ls-remote only).
      await timed("move offer (status)", async () => {
        const offered = await spawnStep(steps.moveOffer, { timeoutMs: 120_000 });
        let parsed;
        try { parsed = JSON.parse(offered.stdout.trim().split("\n").at(-1)); } catch { parsed = undefined; }
        transcript.moveOffer = {
          exitCode: offered.code, checkError: parsed?.checkError ?? null,
          apply: parsed?.status?.apply, target: parsed?.status?.target, lastCheckedAt: parsed?.status?.lastCheckedAt,
          ...(parsed === undefined ? { output: tail(offered) } : {}),
        };
        const problems = offered.code === 0 && parsed !== undefined ? evaluateMoveOffer({ offer: parsed, candidate: candidate1 }) : [`update status --json exited ${String(offered.code)}`];
        transcript.failures.push(...problems.map((problem) => `offer: ${problem}`));
      });
    }

    if (npm && !viaConsole) {
      const discardRoot = join(paths.directory, "discarded");
      const source = dirname(allow.clone.repo);
      const buildReady = ".fixture-build-ready";
      const originalPolicy = readFileSync(paths.policyPath);
      const priorPids = { agent: oldAgent.pid, web: oldWeb.pid };
      const priorStarts = { agent: await startIdentity(oldAgent.pid), web: await startIdentity(oldWeb.pid) };
      const withFaultyTarget = async (label, script, run) => {
        assertAllowed(allow, steps.candidate1);
        const indexEnv = { GIT_INDEX_FILE: join(home, ".candidate-index") };
        const good = candidate1.commit;
        const manifest = JSON.parse(await gitOut(allow.upstream, ["show", `${good}:package.json`]));
        manifest.scripts.build = script;
        await gitOut(allow.upstream, ["read-tree", good], indexEnv);
        const blob = await gitOut(allow.upstream, ["hash-object", "-w", "--stdin"], indexEnv, `${JSON.stringify(manifest, null, 2)}\n`);
        await gitOut(allow.upstream, ["update-index", "--cacheinfo", `100644,${blob},package.json`], indexEnv);
        const tree = await gitOut(allow.upstream, ["write-tree"], indexEnv);
        const fault = await gitOut(allow.upstream, ["commit-tree", tree, "-p", good, "-m", `test: fixture ${label}`], indexEnv);
        rmSync(indexEnv.GIT_INDEX_FILE, { force: true });
        await gitOut(allow.upstream, ["update-ref", "refs/heads/main", fault, good]);
        try { return await run(fault); }
        finally { await gitOut(allow.upstream, ["update-ref", "refs/heads/main", good, fault]); }
      };
      const verifyUntouched = async (result, journal, fault, outcome) => {
        const pids = { agent: (await probe({ op: "agent", label: allow.agentLabel })).pid, web: (await printLabel(allow.webLabel)).pid };
        const starts = { agent: await startIdentity(pids.agent), web: await startIdentity(pids.web) };
        const policyUnchanged = originalPolicy.equals(readFileSync(paths.policyPath));
        const discards = existsSync(discardRoot) ? readdirSync(discardRoot) : [];
        const sourceFree = !existsSync(source);
        const aside = journal === undefined ? undefined : join(discardRoot, journal.operationId, "repo");
        const head = aside !== undefined && existsSync(aside) ? await gitOut(aside, ["rev-parse", "HEAD"]) : undefined;
        if (result.code !== 1 || journal?.state !== "terminal" || journal.outcome?.result !== outcome || journal.target?.commit !== fault
          || journal.services.length !== 0 || !sourceFree || head !== fault || discards.join() !== journal.operationId || !policyUnchanged
          || pids.agent !== priorPids.agent || pids.web !== priorPids.web || starts.agent !== priorStarts.agent || starts.web !== priorStarts.web) {
          throw new Error(`unexpected ${outcome} handoff evidence: ${JSON.stringify({ code: result.code, outcome: journal?.outcome, pids, starts, policyUnchanged, sourceFree, discards, head })}`);
        }
        return { exitCode: result.code, output: tail(result), journal, pids, starts, policyUnchanged, sourceFree, discards, head };
      };
      transcript.preCutover = { priorPids, priorStarts };
      await timed("killed pre-cutover updater", async () => {
        // Bounded wait: no writes after the marker. Exit the build even if the
        // runner's isolated child group outlives the injected SIGKILL.
        const stall = `const fs=require('node:fs');const j=JSON.parse(fs.readFileSync(require('node:path').join(process.env.HOME,'.mono-agent','updates','apply-journal.json'),'utf8'));fs.writeFileSync('${buildReady}','');const t=setInterval(()=>{try{process.kill(j.updater.pid,0)}catch{process.exit(0)}},100);setTimeout(()=>process.exit(41),120000);`;
        await withFaultyTarget("killed handoff runner", `node -e \"${stall}\"`, async (fault) => {
          let earlyExit;
          const following = spawnStep(steps.update1, { timeoutMs: 180_000 }).then((result) => { earlyExit = result; return result; });
          const deadline = Date.now() + 150_000;
          while (!existsSync(join(allow.clone.repo, buildReady))) {
            if (earlyExit !== undefined) throw new Error(`the move exited before the injected build: ${tail(earlyExit).join(" | ")}`);
            if (Date.now() >= deadline) throw new Error("the next move did not enter its pre-cutover build");
            await new Promise((resolvePromise) => { setTimeout(resolvePromise, 250); });
          }
          const running = await journalNow();
          const updater = await printLabel(allow.updaterLabel);
          if (running?.state !== "running" || running.handoff?.progress.stage !== "published" || running.target?.commit !== fault
            || updater.pid === undefined || running.updater.pid !== updater.pid || running.services.length !== 0) {
            throw new Error("could not prove the fixture updater was live and still pre-cutover");
          }
          must(await launchctl(steps.killMoveRunner.args), "launchctl kill fixture updater");
          const until = Date.now() + 15_000;
          let ended;
          do {
            ended = await printLabel(allow.updaterLabel);
            if (ended.state === "absent" || (ended.state === "loaded" && ended.pid === undefined && ended.jobState === "not running")) break;
            if (Date.now() >= until) throw new Error("the killed fixture updater did not end");
            await new Promise((resolvePromise) => { setTimeout(resolvePromise, 100); });
          } while (true);
          if (await startIdentity(updater.pid) === running.updater.processStartedAt) throw new Error("the injected SIGKILL did not end the updater");
          const reconciled = must(await spawnStep(steps.reconcileMove, { timeoutMs: 30_000 }), "reconcile the killed move");
          const result = await following;
          const journal = await journalNow();
          transcript.preCutover.abandoned = { updater, ended, reconciliation: tail(reconciled),
            ...await verifyUntouched(result, journal, fault, "abandoned") };
        });
      });
      await timed("failed managed clone build", async () => {
        await withFaultyTarget("failed handoff build", 'node -e "process.exit(42)"', async (fault) => {
          const result = await spawnStep(steps.update1, { timeoutMs: 180_000 });
          const journal = await journalNow();
          transcript.preCutover.failed = await verifyUntouched(result, journal, fault, "failed");
          if (!journal.phases.some((phase) => phase.name === "handoff:failed" && phase.detail?.includes("pnpm run build exited 42"))) {
            throw new Error("the move did not fail at the injected build step");
          }
        });
      });
    }

    // 9. Busy: an owner turn whose provider stream the loopback server holds open.
    await timed("busy turn", async () => {
      assertAllowed(allow, steps.busyTurn);
      provider.arm();
      turnRequest = request({
        host: "127.0.0.1", port: allow.ports.agentApi, path: "/v1/chat/completions", method: "POST",
        headers: { "content-type": "application/json" },
      }, (response) => {
        transcript.turnResponse = { status: response.statusCode };
        response.on("data", () => undefined);
        response.on("close", () => { transcript.turnResponse.closedAt = new Date().toISOString(); });
        response.on("error", () => undefined);
      });
      turnRequest.on("error", (error) => { transcript.turnRequestError = { at: new Date().toISOString(), code: error.code ?? "error" }; });
      turnRequest.end(JSON.stringify({ model: AGENT_MODEL_ID, stream: true, messages: [{ role: "user", content: "Fixture: start a long answer." }] }));
      await provider.waitForHeld(120_000);
      // Only this turn's stream is held: anything later (e.g. a resumed turn in
      // the new worker) is answered at once.
      provider.disarm();
      let busy;
      const until = Date.now() + 20_000;
      do {
        busy = await probe({ op: "activity", label: allow.agentLabel, pid: oldAgent.pid });
        if (busy.disposition === "busy") break;
        await new Promise((resolvePromise) => { setTimeout(resolvePromise, 500); });
      } while (Date.now() < until);
      transcript.busy = busy;
      if (busy.disposition !== "busy") throw new Error(`the agent is not busy with the held turn (activity ${String(busy.disposition)})`);
    });

    // 10. Update #1: no options (npm-handoff: the move, from the npm CLI or through the console).
    const resetPnpmRecord = () => { assertAllowed(allow, steps.pnpmRecord); rmSync(steps.pnpmRecord.path, { force: true }); };
    resetPnpmRecord();
    const oldAgentIdentity = await startIdentity(oldAgent.pid);
    const updateStartedAt = new Date().toISOString();
    const viaApi = viaConsole ? await timed("the move (console API)", async () => await consoleMove(candidate1)) : undefined;
    const update1 = viaConsole
      ? { code: viaApi.apply?.status === 202 ? 0 : 1, stdout: "", stderr: "" }
      : await timed(npm ? "the move (npm CLI)" : "update #1", async () => await spawnStep(steps.update1, { timeoutMs: 30 * 60_000 }));
    const journal1 = await journalNow();
    transcript.runs.first = viaConsole
      ? { console: viaApi, startedAt: updateStartedAt, journal: journal1 }
      : { exitCode: update1.code, output: tail(update1), startedAt: updateStartedAt, journal: journal1 };
    await provider.waitForHeldClosed(15_000).catch(() => undefined);
    const newWeb = await printLabel(allow.webLabel);
    const consoleAfter = await bootstrapConsole().catch(() => ({ build: null, appearance: {} }));
    const newAgent = await probe({ op: "agent", label: allow.agentLabel });
    const oldAlive = await startIdentity(oldAgent.pid);
    const hold = existsSync(paths.holdPath);
    const updatedCheckout = npm ? allow.clone.repo : allow.checkout;
    const cloneMissing = npm && !existsSync(join(updatedCheckout, ".git"));
    const marker1 = cloneMissing ? { state: "missing" } : (await readBuildAttestation(updatedCheckout)).attestation;
    const head1 = cloneMissing ? undefined : await gitOut(updatedCheckout, ["rev-parse", "HEAD"]);
    const evidence1 = {
      journal: journal1, candidate: candidate1, agentLabel: allow.agentLabel,
      busy: transcript.busy, oldAgent: { pid: oldAgent.pid }, newAgent: { pid: newAgent.pid, build: newAgent.build },
      // Alive only when the same PID still has the same OS incarnation.
      oldAgentAlive: oldAlive !== undefined && oldAlive === oldAgentIdentity,
      oldConsole: { pid: oldWeb.pid }, newConsole: { pid: newWeb.pid, startIdentity: await startIdentity(newWeb.pid) },
      updateStartedAt, held: provider.held().map(({ closedAt, closedBy }) => ({ closedAt, closedBy })),
      servedBuild: consoleAfter.build, consoleName: allow.consoleName,
      appearanceBefore: consoleBefore.appearance, appearanceAfter: consoleAfter.appearance,
      holdPresent: hold, attestation: marker1, checkoutHead: head1,
    };
    transcript.runs.first.evidence = { ...evidence1, journal: undefined };
    const problems1 = evaluateFirstUpdate(evidence1);
    if (viaConsole) {
      if (viaApi.blockerProblems?.length > 0) problems1.push(...viaApi.blockerProblems.map((problem) => `readiness: ${problem}`));
      if (viaApi.offerProblems?.length > 0) problems1.push(...viaApi.offerProblems.map((problem) => `offer: ${problem}`));
      problems1.push(...evaluateConsoleMove({
        apply: viaApi.apply, polls: viaApi.polls, journal: journal1, sourceKindAfter: viaApi.sourceKindAfter,
        launchBoundaryAt: journal1?.phases?.find((phase) => phase.name === "web:launch-boundary")?.at,
      }));
    } else if (update1.code !== 0) problems1.push(`${npm ? "the move" : "update #1"} exited ${String(update1.code)}`);
    if (npm) {
      const read = await readUpdatePolicy(paths);
      const handoff = {
        journal: journal1, npm: { packageRoot: allow.npm.packageRoot, cliPath: allow.npm.cliPath }, clone: allow.clone, upstream: allow.upstream,
        release: { version, commit: inputs.sourceHead }, candidate: candidate1,
        cohortLabels: [allow.agentLabel, allow.webLabel], stoppedAgentLabel: allow.stoppedAgent.label,
        cloneExistedBefore,
        controllers: { agent: helperController(allow.helperLabel), console: consoleController(), stoppedAgent: helperController(allow.stoppedAgent.helperLabel) },
        stoppedAgentLoaded: (await printLabel(allow.stoppedAgent.label)).state !== "absent" || (await printLabel(allow.stoppedAgent.helperLabel)).state !== "absent",
        npmBefore: transcript.npmBefore?.fingerprint, npmAfter: npmFingerprint(), shimBefore: transcript.npmBefore?.shim, shimAfter: shimTarget(),
        policyBefore: transcript.policyBefore, policyAfter: read.kind === "valid" ? read.policy : undefined,
        symbolicRef: cloneMissing ? undefined : await symbolicRef(allow.clone.repo), cloneHead: head1,
      };
      transcript.runs.first.handoff = { ...handoff, journal: undefined, policyBefore: undefined };
      problems1.push(...evaluateHandoff(handoff));
    }
    if (clone) {
      const branch = {
        journal: journal1, expectReattach: true, candidate: candidate1,
        symbolicRef: await symbolicRef(allow.checkout), localMain: await gitOut(allow.checkout, ["rev-parse", "refs/heads/main"]),
      };
      transcript.runs.first.branch = { symbolicRef: branch.symbolicRef, localMain: branch.localMain, reattachMain: journal1?.plan?.reattachMain ?? null };
      problems1.push(...evaluateManagedCloneBranch(branch));
    }
    const answeredLast = probes.filter((entry) => entry.ok).at(-1)?.pid;
    if (answeredLast !== undefined && answeredLast !== newWeb.pid) problems1.push("the console answering the probes is not launchd's new console PID");
    // (a) The compatible host pnpm, for the top-level build and every nested pnpm call.
    const pnpm1 = readPnpmRecords(home);
    const builtWith1 = npm ? journal1?.handoff?.progress?.build?.pnpm : journal1?.plan?.tools?.pnpm;
    transcript.runs.first.pnpm = { records: pnpm1, builtWith: builtWith1 ?? null, planned: journal1?.plan?.tools?.pnpm ?? null };
    problems1.push(...evaluatePnpmExecution({ records: pnpm1, expectedVersion: inputs.pnpmHost.version }).map((problem) => `pnpm: ${problem}`));
    if (JSON.stringify(builtWith1) !== JSON.stringify(inputs.pnpmHost.argv)) problems1.push("pnpm: the build did not record the compatible host pnpm as its tool");
    transcript.failures.push(...problems1.map((problem) => `update #1: ${problem}`));
    if (problems1.length > 0) throw new Error(`${npm ? "the move's" : "update #1"} evidence failed; later runs skipped`);

    // npm-handoff: the npm CLI (`mono-agent` on PATH) may no longer stop the moved services.
    if (npm) {
      // The move bootstrapped both helpers anew; until each load pass ends it
      // holds the lifecycle lock, and a stop then (correctly) answers "another
      // lifecycle command is already active" instead of reaching the guard.
      await timed("helpers' pass after the move", async () => {
        transcript.helperPassAfterMove = await awaitHelperPasses("pass after the move");
      });
      await timed("npm CLI lifecycle refusals", async () => {
        transcript.guardProbes = {};
        for (const [name, step, label] of [["stop", steps.npmGuardAgentStop, allow.agentLabel], ["web stop", steps.npmGuardWebStop, allow.webLabel]]) {
          const pidBefore = (await printLabel(label)).pid;
          const result = await spawnStep(step, { timeoutMs: 120_000 });
          const pidAfter = (await printLabel(label)).pid;
          const problems = evaluateCloneLifecycleRefusal({
            what: name, exitCode: result.code, output: `${result.stdout}\n${result.stderr}`, message: MANAGED_CLONE_LIFECYCLE_REFUSAL, pidBefore, pidAfter,
          });
          transcript.guardProbes[name] = { exitCode: result.code, output: tail(result), pidBefore, pidAfter };
          transcript.failures.push(...problems.map((problem) => `guard: ${problem}`));
        }
      });
      if (transcript.failures.some((failure) => failure.startsWith("guard: "))) throw new Error("the npm CLI was not refused on the moved services");
    }

    // 11. Update #2: nothing to do.
    const update2 = await timed("update #2", async () => await spawnStep(steps.update2, { timeoutMs: 10 * 60_000 }));
    const journal2 = await journalNow();
    const updater2 = await printLabel(allow.updaterLabel);
    const problems2 = evaluateNothingToDo({
      exitCode: update2.code, stdout: update2.stdout, operationBefore: journal1?.operationId, operationAfter: journal2?.operationId,
      updaterLoaded: updater2.state !== "absent",
    });
    transcript.runs.second = { exitCode: update2.code, output: tail(update2) };
    transcript.failures.push(...problems2.map((problem) => `update #2: ${problem}`));

    // 12. Update #3: --agent only, onto candidate #2, which pins the fixture pnpm (b).
    const fixturePnpm = await timed("fixture pnpm tarball", async () => {
      assertAllowed(allow, steps.fixturePnpmTarball);
      const packed = packFixturePnpm(inputs.fixturePnpm.source, inputs.fixturePnpm.from, inputs.fixturePnpm.version);
      // tools/ may already exist (update #1's launcher lived there); both stay owner-only.
      for (const directory of [join(paths.directory, "tools"), dirname(inputs.fixturePnpm.tarball)]) {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        if (!lstatSync(directory).isDirectory()) throw new Error(`${directory} is not a directory`);
        chmodSync(directory, 0o700);
      }
      writeFileSync(inputs.fixturePnpm.tarball, packed.tarball, { mode: 0o600, flag: "wx" });
      return { version: inputs.fixturePnpm.version, sha512: packed.sha512 };
    });
    transcript.fixturePnpm = { version: fixturePnpm.version, sha512: fixturePnpm.sha512, from: inputs.fixturePnpm.from };
    const candidate2 = { version, commit: await timed("candidate #2", async () => await pushCandidate(2, `pnpm@${fixturePnpm.version}+sha512.${fixturePnpm.sha512}`)) };
    resetPnpmRecord();
    transcript.candidates.push(candidate2.commit);
    const consoleMid = { pid: newWeb.pid, servedCommit: consoleAfter.build?.commit };
    const update3 = await timed("update #3 --agent", async () => await spawnStep(steps.update3, { timeoutMs: 30 * 60_000 }));
    const journal3 = await journalNow();
    const agent3 = await probe({ op: "agent", label: allow.agentLabel });
    const web3 = await printLabel(allow.webLabel);
    const console3 = await bootstrapConsole().catch(() => ({ build: null }));
    const problems3 = evaluateSubsetUpdate({
      journal: journal3, previousOperationId: journal1?.operationId, candidate: candidate2, agentLabel: allow.agentLabel,
      oldAgentPid: newAgent.pid, newAgent: { pid: agent3.pid, build: agent3.build },
      consoleBefore: consoleMid, consoleAfter: { pid: web3.pid, servedCommit: console3.build?.commit },
    });
    if (update3.code !== 0) problems3.push(`update #3 exited ${String(update3.code)}`);
    if (clone || npm) {
      problems3.push(...evaluateManagedCloneBranch({
        journal: journal3, expectReattach: false, candidate: candidate2,
        symbolicRef: await symbolicRef(updatedCheckout), localMain: await gitOut(updatedCheckout, ["rev-parse", "refs/heads/main"]),
      }));
    }
    // (b) The updater's private copy, installed from the fixture tarball: top-level and nested.
    const privateRoot = join(paths.directory, "tools", `pnpm-${fixturePnpm.version}-${fixturePnpm.sha512}`);
    const pnpm3 = readPnpmRecords(home);
    problems3.push(...evaluatePnpmExecution({ records: pnpm3, expectedVersion: fixturePnpm.version, privateRoot: join(privateRoot, "package") }).map((problem) => `pnpm: ${problem}`));
    // The v1 plan names the private copy by its directory (version and sha512), readable by older consoles.
    if (JSON.stringify(journal3?.plan?.tools?.pnpm) !== JSON.stringify([journal3?.plan?.tools?.node, privateRoot]) || journal3?.plan?.tools?.pnpmVersion !== fixturePnpm.version) {
      problems3.push("pnpm: the plan does not name the updater's private copy of the fixture pin");
    }
    if (!update3.stdout.includes(`will install pnpm ${fixturePnpm.version} privately`)) problems3.push("pnpm: the CLI did not say it will install the fixture pnpm");
    if (!existsSync(privateRoot)) problems3.push("pnpm: the private copy was not published");
    if (existsSync(join(paths.directory, "tools")) && readdirSync(join(paths.directory, "tools")).some((name) => name.startsWith(".launcher-") || name.startsWith(".staging-"))) {
      problems3.push("pnpm: a launcher or staging directory was left behind");
    }
    transcript.runs.third = {
      exitCode: update3.code, output: tail(update3), journal: journal3,
      pnpm: { records: pnpm3, planned: journal3?.plan?.tools?.pnpm ?? null, published: existsSync(privateRoot) },
    };
    transcript.failures.push(...problems3.map((problem) => `update #3: ${problem}`));
  } catch (error) {
    transcript.failures.push(`run failed: ${scrubRunnerLogMessage(error instanceof Error ? error.message : String(error))}`);
  }
  clearTimeout(deadline);
  await finish();
}

await main();
