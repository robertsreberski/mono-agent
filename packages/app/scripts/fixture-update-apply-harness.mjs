#!/usr/bin/env node
// Opt-in real-launchd harness for `update apply` phase 1: prove that a one-shot
// launchd updater job, submitted by a process that then exits, keeps running
// while the managed web console of a FIXTURE scope is replaced, and records
// progress before and after the old console process is gone.
//
// Never run by test suites. Modes:
//   --plan [--transcript <file>]   read-only: print the allowlist and every
//                                  launchctl command and file write the real
//                                  run WOULD perform; mutate nothing.
//   --execute --transcript <file>  real run inside a fresh fixture account home
//                                  under /private/tmp (macOS only).
// Internal: --submit-child (the submitting process; runs under the fixture env).
//
// Safety: the fixture lives under the fixed, validated parent realpath("/tmp")
// (never the caller's TMPDIR) and no child receives TMPDIR, so every hop —
// controller, web worker, web-maintenance helper, updater — validates the scope
// against the same temp root. Every harness-owned mutation is asserted against
// an exact allowlist (labels, filesystem root, port) before it happens. Child
// processes run with the internal fixture account home, whose seam refuses any
// launchctl mutation outside the three fixture-suffixed labels and admissible
// fixture plists. Before/after snapshots are LIMITED evidence (launchd label
// names and shallow directory metadata), not proof that nothing changed.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  boundedTail, classifyOutages, compareEvidence, labelEvidence, outagesFromProbes, parseLaunchctlList, printExcerpt, scrubJson, summarizeEvidence,
} from "./fixture-harness-evidence.mjs";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(appRoot, "..", "..");
const dist = (path) => new URL(`../dist/${path}`, import.meta.url).href;
const cliPath = join(appRoot, "dist", "cli.js");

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

const TEMP_PARENT_INPUT = "/tmp";
const READ_ONLY_LAUNCHCTL = new Set(["print", "list"]);
const JOURNAL_DEADLINE_MS = 300_000;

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

function buildAllowlist({ fixtureId, fixtureHome, port }) {
  const scope = { home: fixtureHome, fixtureId, labelSuffix: `.fixture-${fixtureId.slice(0, 16)}` };
  const labels = FIXTURE_SCOPED_PRODUCTION_LABELS.map((label) => scopedFixedServiceLabel(label, scope));
  for (const label of labels) {
    if (FIXTURE_SCOPED_PRODUCTION_LABELS.includes(label) || label.startsWith("com.mono-agent.")) fail(`unsafe fixture label ${label}`);
  }
  // The fixture's macOS launcher identity (bundle id, bundle name, TCC ids) is
  // scoped too, so it can never share LaunchServices/TCC identity with the
  // real shared launcher.
  const launcher = {
    id: `dev.mono-agent.launcher${scope.labelSuffix}`,
    name: `Mono Agent Fixture ${fixtureId.slice(0, 16)}`,
    tccPrefix: `dev.mono-agent.tcc${scope.labelSuffix}`,
  };
  if (launcher.id === "dev.mono-agent.launcher" || launcher.name === "Mono Agent" || launcher.tccPrefix === "dev.mono-agent.tcc") {
    fail("the fixture launcher identity would be a production identity");
  }
  return { labels, root: fixtureHome, port, scope, consoleName: `fixture-${fixtureId.slice(0, 16)}`, launcher };
}

/** Fail unless the fixture's shared launcher carries exactly the fixture-scoped identity and no production bundle exists. */
function assertFixtureLauncherIdentity(allow) {
  const launchers = join(allow.root, ".mono-agent", "launchers");
  const names = existsSync(launchers) ? readdirSync(launchers).filter((name) => name.endsWith(".app")) : [];
  if (names.includes("Mono Agent.app")) throw new Error("a production-named launcher bundle was created in the fixture");
  if (!names.includes(`${allow.launcher.name}.app`)) throw new Error("the fixture-scoped launcher bundle was not created");
  const info = readFileSync(join(launchers, `${allow.launcher.name}.app`, "Contents", "Info.plist"), "utf8");
  const ids = [...info.matchAll(/<key>CFBundleIdentifier<\/key><string>([^<]*)<\/string>/gu)].map((match) => match[1]);
  if (ids.length !== 1 || ids[0] !== allow.launcher.id) throw new Error(`the fixture launcher identifier is ${String(ids.join(","))}, not ${allow.launcher.id}`);
  return { id: ids[0], bundle: `${allow.launcher.name}.app` };
}

/** Assert BEFORE every harness-owned mutation. */
function assertAllowed(allow, step) {
  if (step.kind === "launchctl") {
    const [command, ...rest] = step.args;
    if (READ_ONLY_LAUNCHCTL.has(command)) return;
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
  if (step.kind === "validate") return;
  if (step.kind === "spawn") {
    if (step.env?.[FIXTURE_ACCOUNT_HOME_ENV] !== allow.root || step.env?.HOME !== allow.root) {
      fail("a child would run outside the fixture account home");
    }
    for (const name of ["TMPDIR", "TMP", "TEMP"]) {
      if (step.env?.[name] !== undefined) fail(`a child would receive ${name}`);
    }
    if (step.port !== undefined && step.port !== allow.port) fail(`port ${String(step.port)} is outside the allowlist`);
    return;
  }
  fail(`unknown step kind ${String(step.kind)}`);
}

// ---------------------------------------------------------------- read-only probes

function runCapture(executable, args, env = process.env, timeoutMs = 60_000) {
  return new Promise((resolvePromise) => {
    const child = spawn(executable, args, { env, stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => resolvePromise({ code: 127, stdout, stderr: String(error), pid: child.pid, exitedAt: new Date().toISOString() }));
    child.on("close", (code) => resolvePromise({ code: code ?? 1, stdout, stderr, pid: child.pid, exitedAt: new Date().toISOString() }));
  });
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

async function snapshot(allow, real) {
  return {
    ...labelEvidence(await loadedLabels(), allow.labels),
    launchAgents: directoryListing(real.launchAgents, "metadata"),
    stateRoot: directoryListing(real.stateRoot, "types"),
  };
}

const summarizeSnapshot = summarizeEvidence;

function describeSnapshot(name, snap) {
  const { strict, informational } = summarizeEvidence(snap);
  log(`  ${name} (limited evidence — label names, PIDs and shallow entry metadata only):`);
  log(`    strict: ${String(strict.monoAgentNamespaceLabels.count)} mono-agent namespace labels outside the allowlist, `
    + `${String(strict.monoAgentNamespaceLabels.running)} with a PID (digest ${strict.monoAgentNamespaceLabels.digest}); `
    + `${String(strict.realLaunchAgentsNamesSizesMtimes.count)} real LaunchAgents entries by name/size/mtime (digest ${strict.realLaunchAgentsNamesSizesMtimes.digest}); `
    + `${String(strict.realMonoAgentTopLevelNamesTypes.count)} real ~/.mono-agent top-level entries by name/type (digest ${strict.realMonoAgentTopLevelNamesTypes.digest})`);
  log(`    informational (never fails the run): ${String(informational.otherLoadedGuiLabels.count)} other loaded gui labels (digest ${informational.otherLoadedGuiLabels.digest})`);
}

function compareSnapshots(before, after) {
  return compareEvidence(before, after).problems;
}

function ephemeralLoopbackPort() {
  return new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolvePromise(typeof address === "object" && address !== null ? address.port : 0));
    });
  });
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

function expectedBuild() {
  const version = JSON.parse(readFileSync(join(appRoot, "package.json"), "utf8")).version;
  let stamp = {};
  try { stamp = JSON.parse(readFileSync(join(appRoot, "dist", "build-identity.json"), "utf8")); } catch { /* unstamped */ }
  return { version, ...(typeof stamp.commit === "string" ? { commit: stamp.commit } : {}), ...(typeof stamp.sourceState === "string" ? { sourceState: stamp.sourceState } : {}) };
}

// ---------------------------------------------------------------- the step list

function stepsFor(allow, uid) {
  const home = allow.root;
  const [webLabel, webMaintenanceLabel, updaterLabel] = allow.labels;
  const env = fixtureEnvironment(home);
  const updates = join(home, ".mono-agent", "updates");
  const target = (label) => `gui/${String(uid)}/${label}`;
  return {
    mkdirHome: { kind: "mkdir", path: home, detail: "fixture account home (mkdtemp under the validated temp parent, mode 0700)" },
    marker: { kind: "write", path: join(home, FIXTURE_ACCOUNT_HOME_MARKER_FILE), detail: "fixture marker (0600, schema + random id)" },
    seedState: { kind: "mkdir", path: join(home, ".mono-agent"), detail: "seed owner-private state parent (0700)" },
    seedLibrary: { kind: "mkdir", path: join(home, "Library"), detail: "seed owner-private Library parent (0700)" },
    validate: { kind: "validate", detail: "validate the fixture with the seam's own checks against temp root /tmp (read-only)" },
    webStart: {
      kind: "spawn", env, port: allow.port,
      argv: [process.execPath, cliPath, "web", "start", "--host", "127.0.0.1", "--port", String(allow.port), "--name", allow.consoleName],
      detail: "start the fixture managed web console from this worktree's build",
      childEffects: [
        `write ${join(home, ".mono-agent", "web")}/ (state, service.json, logs, SQLite, push identity, notify-ingress.json)`,
        `materialize runtime under ${join(home, ".mono-agent", "runtimes", "agent-app")}`,
        `create and ad-hoc sign (codesign) the FIXTURE-SCOPED shared macOS launcher ${join(home, ".mono-agent", "launchers", `${allow.launcher.name}.app`)} (CFBundleIdentifier ${allow.launcher.id}; TCC ids ${allow.launcher.tccPrefix}.*; never the production identity; the web plist starts through it)`,
        `write ${join(home, "Library", "LaunchAgents", `${webLabel}.plist`)}`,
        `write ${join(home, "Library", "LaunchAgents", `${webMaintenanceLabel}.plist`)}`,
        `launchctl bootstrap gui/${String(uid)} ${join(home, "Library", "LaunchAgents", `${webMaintenanceLabel}.plist`)}`,
        `launchctl bootstrap gui/${String(uid)} ${join(home, "Library", "LaunchAgents", `${webLabel}.plist`)}`,
        `console listens on 127.0.0.1:${String(allow.port)} and a second loopback listener 127.0.0.1:<ephemeral> (notification ingress, port 0, recorded in ${join(home, ".mono-agent", "web", "notify-ingress.json")})`,
      ],
    },
    oldWeb: { kind: "launchctl", args: ["print", target(webLabel)], detail: "record the old web PID (+ ps lstart)" },
    downtimeProbe: { kind: "launchctl", args: ["print", target(webLabel)], detail: "probe GET http://127.0.0.1:<port>/healthz (redirect: error) every ~250 ms through the WHOLE run, sampling the web PID after each success; every outage is classified (replacement | web-maintenance-pass | unexplained → fail)" },
    sample: { kind: "launchctl", args: ["print", target("<each fixture label>")], detail: `about once a second, changes only: pid/state/last exit code/runs of the three fixture labels, name/mode/size of the files in ${join(home, ".mono-agent", "web")} and logs/, and the helper's log-maintenance-status.json (scrubbed)` },
    submit: {
      kind: "spawn", env, argv: [process.execPath, fileURLToPath(import.meta.url), "--submit-child"],
      detail: "submitting process: materialize the runner closure, admit the updater job, exit (pid and exit time recorded)",
      childEffects: [
        `write ${join(updates, ".apply.lock")} (operation lock; removed on release)`,
        `write ${join(updates, "apply-journal.json")} (state submitting)`,
        `write ${join(updates, "apply-updater.plist")}`,
        `launchctl bootstrap gui/${String(uid)} ${join(updates, "apply-updater.plist")}`,
        `updater job (${updaterLabel}) then: journal running → web:restarting → web:launch-boundary → web:new|web:failed → terminal; private log ${join(updates, "apply-runner.log")}`,
        `updater in-process web restart: launchctl bootout ${target(webMaintenanceLabel)}, bootout ${target(webLabel)}, rewrite both fixture plists, bootstrap both`,
      ],
    },
    updaterAfterSubmit: { kind: "launchctl", args: ["print", target(updaterLabel)], detail: "sample the updater right after the submitter exited (proof it outlives it)" },
    poll: { kind: "launchctl", args: ["print", target(updaterLabel)], detail: "poll journal (fixture file) and updater PID / last exit code (read-only)" },
    newWeb: { kind: "launchctl", args: ["print", target(webLabel)], detail: "record the new web PID (+ ps lstart); GET /api/v1/bootstrap with redirect: error" },
    copyRunnerLog: { kind: "validate", detail: `copy ${join(updates, "apply-runner.log")} (scrubbed, path- and secret-free) into the transcript before cleanup` },
    copyConsoleEvidence: { kind: "validate", detail: `copy (scrubbed, bounded) the console's web.out.log/web.err.log tails, log-maintenance-status.json, log-monitor-status.json and any maintenance intent from ${join(home, ".mono-agent", "web")} into the transcript before cleanup` },
    crossCheck: { kind: "validate", detail: "fail unless the journal's web newPid AND newProcessStartedAt equal launchd's final PID and its UTC ps lstart, and that PID answered the last probe" },
    cleanupUpdater: { kind: "launchctl", args: ["bootout", target(updaterLabel)], detail: "cleanup: remove the updater job if still loaded" },
    webStop: {
      kind: "spawn", env, argv: [process.execPath, cliPath, "web", "stop"], detail: "cleanup: stop the fixture console",
      childEffects: [`launchctl bootout ${target(webMaintenanceLabel)}`, `launchctl bootout ${target(webLabel)}`],
    },
    cleanupWeb: { kind: "launchctl", args: ["bootout", target(webLabel)], detail: "cleanup: only if still loaded" },
    cleanupMaintenance: { kind: "launchctl", args: ["bootout", target(webMaintenanceLabel)], detail: "cleanup: only if still loaded" },
    proveAbsent: { kind: "launchctl", args: ["print", `${target("<each fixture label>")}`], detail: "strict absence proof per label (exit 113 \"Could not find service\")" },
    remove: { kind: "remove", path: home, detail: "cleanup: remove the fixture account home recursively — ONLY if all three labels are proven absent" },
  };
}

function printStep(step, index) {
  const n = String(index + 1).padStart(2, " ");
  if (step.kind === "launchctl") log(`  ${n}. launchctl ${step.args.join(" ")}  — ${step.detail}`);
  else if (step.kind === "validate") log(`  ${n}. ${step.detail}`);
  else if (step.kind === "spawn") {
    log(`  ${n}. spawn ${step.argv.join(" ")}  — ${step.detail}`);
    log(`      env: ${Object.keys(step.env).sort().map((key) => (key === "PATH" ? "PATH=…" : `${key}=${step.env[key]}`)).join(" ")}  (no TMPDIR/TMP/TEMP)`);
    for (const effect of step.childEffects ?? []) log(`      child (fixture-scoped, launchctl-guarded): ${effect}`);
  } else log(`  ${n}. ${step.kind} ${step.path}  — ${step.detail}`);
}

// ---------------------------------------------------------------- submit child

async function submitChild() {
  const home = process.env[FIXTURE_ACCOUNT_HOME_ENV];
  if (home === undefined) fail("--submit-child requires the fixture account home");
  const { accountHomeDirectory } = await import(dist("host/account-home.js"));
  const { makeLaunchctlRunner } = await import(dist("service/launchd/launchd.js"));
  const { updatePaths } = await import(dist("service/update/policy.js"));
  const { admitUpdaterJob } = await import(dist("service/update/apply-updater.js"));
  const { materializeRunnerLaunch } = await import(dist("service/update/apply-runner-launch.js"));
  const { ensureManagedBackgroundRuntime } = await import(dist("service/managed-runtime/background-runtime.js"));
  if (accountHomeDirectory() !== home) fail("the seam did not resolve the fixture account home");
  const launch = await materializeRunnerLaunch({
    ensureRuntime: async () => await ensureManagedBackgroundRuntime({ currentCliPath: cliPath, nodePath: process.execPath }),
  });
  const result = await admitUpdaterJob({
    paths: updatePaths(home),
    runner: makeLaunchctlRunner(),
    uid: process.getuid(),
    now: () => new Date(),
    operationId: `fixture-${randomBytes(8).toString("hex")}`,
    checkoutPath: realpathSync(repoRoot),
    launch,
  });
  log(JSON.stringify(result));
  process.exit(result.kind === "submitted" ? 0 : 1);
}

// ---------------------------------------------------------------- main

function parseArguments(argv) {
  const [mode, ...rest] = argv;
  let transcript;
  for (let index = 0; index < rest.length; index += 1) {
    if (rest[index] === "--transcript" && rest[index + 1] !== undefined) { transcript = rest[index + 1]; index += 1; continue; }
    fail(`unknown argument ${rest[index]}`);
  }
  return { mode, transcript };
}

async function main() {
  const { mode, transcript: transcriptArg } = parseArguments(process.argv.slice(2));
  if (mode === "--submit-child") return await submitChild();
  if (mode !== "--plan" && mode !== "--execute") {
    process.stderr.write("Usage: node packages/app/scripts/fixture-update-apply-harness.mjs --plan [--transcript <file>] | --execute --transcript <file>\n");
    process.exit(2);
  }
  if (process.env[FIXTURE_ACCOUNT_HOME_ENV] !== undefined) fail("run the harness itself outside any fixture scope");
  if (process.platform !== "darwin") fail("the harness requires macOS launchd");
  if (!existsSync(cliPath)) fail("build this worktree first (pnpm run build)");
  const plan = mode === "--plan";
  if (!plan && transcriptArg === undefined) fail("--execute requires --transcript <file>");
  const uid = process.getuid();
  const realHome = userInfo().homedir;
  const real = { launchAgents: join(realHome, "Library", "LaunchAgents"), stateRoot: join(realHome, ".mono-agent") };
  // Validated BEFORE anything is created: fixed parent, never the caller's TMPDIR.
  const tempParent = validatedTempParent(realHome);
  const transcriptPath = validatedTranscriptPath(transcriptArg, realHome, tempParent);
  const fixtureId = randomBytes(16).toString("hex");
  const port = await ephemeralLoopbackPort();
  if (port === 0 || port === 5050) fail("could not choose a non-default loopback port");
  const build = expectedBuild();
  const before = await snapshot({ labels: [] }, real);
  const fixtureHome = plan ? join(tempParent, "mono-agent-fixture-XXXXXX") : mkdtempSync(join(tempParent, "mono-agent-fixture-"));
  const allow = buildAllowlist({ fixtureId, fixtureHome, port });

  log(`[harness] mode: ${plan ? "plan (dry run — nothing is mutated)" : "execute"}`);
  log(`[harness] temp parent: ${tempParent} (realpath of /tmp; root-owned, sticky, disjoint from the real home; children get no TMPDIR)`);
  log("[harness] ALLOWLIST");
  for (const label of allow.labels) log(`  launchd label: gui/${String(uid)}/${label}`);
  log(`  filesystem root: ${allow.root}${plan ? "  (exact suffix chosen by mkdtemp at execution)" : ""}`);
  log(`  port: 127.0.0.1:${String(allow.port)} (console); plus each console's notification ingress on 127.0.0.1:<ephemeral, port 0>`);
  log(`  console name: ${allow.consoleName} (the bootstrap probe accepts only this console)`);
  log(`  fixture id: ${fixtureId}`);
  log(`  macOS launcher identity: ${allow.launcher.id} ("${allow.launcher.name}.app"; TCC ${allow.launcher.tccPrefix}.*) — asserted after web start; never dev.mono-agent.launcher`);
  log(`  expected served build: ${JSON.stringify(build)}`);
  log(`  transcript: ${transcriptPath ?? "(none)"}${plan && transcriptPath !== undefined ? " (validated; would be written by --execute)" : ""}`);
  log("[harness] SNAPSHOT (before)");
  describeSnapshot("before", before);
  const steps = stepsFor(allow, uid);
  for (const step of Object.values(steps)) if (step.kind !== "launchctl" || step.args[0] !== "print") assertAllowed(allow, step);
  log("[harness] SEQUENCE");
  Object.values(steps).forEach(printStep);
  if (plan) {
    const after = await snapshot({ labels: [] }, real);
    const problems = compareSnapshots(before, after);
    log("[harness] SNAPSHOT (after plan)");
    describeSnapshot("after", after);
    if (problems.length > 0) fail(`state changed during a read-only plan: ${problems.join("; ")}`);
    log("[harness] plan complete: no launchctl mutation and no file write was performed.");
    return;
  }
  await execute({ allow, steps, uid, real, before, build, transcriptPath, tempParent });
}

async function execute({ allow, steps, uid, real, before, build, transcriptPath, tempParent }) {
  const [webLabel, , updaterLabel] = allow.labels;
  const home = allow.root;
  const env = fixtureEnvironment(home);
  const transcript = {
    schema: "mono-agent.fixture-update-apply-transcript.v1",
    startedAt: new Date().toISOString(),
    fixtureId: allow.scope.fixtureId,
    labels: allow.labels,
    port: allow.port,
    expectedBuild: build,
    phases: [],
    failures: [],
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
    };
  };
  const startTime = async (pid) => (pid === undefined ? undefined : (await runCapture("/bin/ps", ["-o", "lstart=", "-p", String(pid)])).stdout.trim() || undefined);
  // Same form as the runner's process-incarnation start id (UTC `ps lstart`).
  const startIdentity = async (pid) => {
    if (pid === undefined) return undefined;
    const printed = await runCapture("/bin/ps", ["-p", String(pid), "-o", "lstart="], { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" });
    const normalized = printed.stdout.trim().replace(/\s+/gu, " ");
    return printed.code === 0 && normalized.length > 0 ? `posix-utc-lstart:${normalized}` : undefined;
  };
  const spawnStep = async (step) => {
    assertAllowed(allow, step);
    return await runCapture(step.argv[0], step.argv.slice(1), env, 600_000);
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
  const consoleEvidence = async () => {
    const tail = (name) => {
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
    const intents = fixtureWebFiles().filter((file) => /^logs\/\.mono-agent-launchd-log-.*-maintenance\.v1\.json$/u.test(file.name));
    return {
      files: fixtureWebFiles(),
      consoleStdoutTail: tail("web.out.log"),
      consoleStderrTail: tail("web.err.log"),
      maintenanceStatus: readSmallJson(join(webState, "log-maintenance-status.json")),
      monitorStatus: readSmallJson(join(webState, "log-monitor-status.json")),
      maintenanceIntents: intents.map((file) => ({ name: file.name, content: readSmallJson(join(webState, file.name)) })),
    };
  };

  let cleanupPromise;
  const cleanup = () => (cleanupPromise ??= (async () => {
    const result = { labels: {}, rootRemoved: false };
    try {
      if ((await printLabel(updaterLabel)).state === "loaded") await launchctl(["bootout", `gui/${String(uid)}/${updaterLabel}`]);
      if (existsSync(cliPath) && existsSync(join(home, FIXTURE_ACCOUNT_HOME_MARKER_FILE))) {
        const stopped = await spawnStep(steps.webStop);
        result.webStopExit = stopped.code;
      }
      for (const label of allow.labels) {
        if ((await printLabel(label)).state === "loaded") await launchctl(["bootout", `gui/${String(uid)}/${label}`]);
      }
    } catch (error) {
      result.error = String(error);
    }
    for (const label of allow.labels) {
      const probe = await printLabel(label).catch(() => ({ state: "unknown", code: -1 }));
      result.labels[label] = { state: probe.state, printExit: probe.code };
    }
    const allAbsent = allow.labels.every((label) => result.labels[label].state === "absent");
    if (allAbsent) {
      assertAllowed(allow, { kind: "remove", path: home });
      if (existsSync(join(home, FIXTURE_ACCOUNT_HOME_MARKER_FILE)) || readdirSync(home).length === 0) {
        rmSync(home, { recursive: true, force: true });
        result.rootRemoved = !existsSync(home);
      }
    } else {
      result.manualCleanup = allow.labels
        .filter((label) => result.labels[label].state !== "absent")
        .map((label) => `launchctl bootout gui/${String(uid)}/${label}`);
    }
    return result;
  })());

  let stopProbe = async () => undefined;
  let finished = false;
  const finish = async (reason) => {
    if (finished) return;
    finished = true;
    if (reason !== undefined) transcript.failures.push(reason);
    await stopProbe().catch(() => undefined);
    // Path- and secret-free by construction (scrubbed at write; pinned by test).
    try {
      const runnerLog = join(home, ".mono-agent", "updates", "apply-runner.log");
      if (existsSync(runnerLog) && lstatSync(runnerLog).isFile() && lstatSync(runnerLog).size <= 256 * 1024) {
        transcript.runnerLog = readFileSync(runnerLog, "utf8").split("\n").filter((line) => line.length > 0);
      }
    } catch (error) { transcript.runnerLogError = String(error); }
    try { transcript.consoleEvidence = await consoleEvidence(); } catch (error) { transcript.consoleEvidenceError = String(error); }
    transcript.cleanup = await cleanup();
    if (Object.values(transcript.cleanup.labels).some((entry) => entry.state !== "absent")) {
      transcript.failures.push("a fixture label could not be proven absent; the fixture root was kept");
    }
    let after;
    try { after = await snapshot(allow, real); } catch (error) { transcript.failures.push(`after-snapshot failed: ${String(error)}`); }
    transcript.snapshots = { before: summarizeSnapshot(before), ...(after === undefined ? {} : { after: summarizeSnapshot(after) }) };
    if (after !== undefined) {
      const problems = compareSnapshots(before, after);
      if (problems.length > 0) transcript.failures.push(`limited snapshot evidence changed: ${problems.join("; ")}`);
    }
    transcript.finishedAt = new Date().toISOString();
    transcript.ok = transcript.failures.length === 0;
    log("[harness] TRANSCRIPT");
    log(JSON.stringify(transcript, undefined, 2));
    try { writeFileSync(transcriptPath, `${JSON.stringify(transcript, undefined, 2)}\n`, { mode: 0o600, flag: "wx" }); }
    catch (error) { process.stderr.write(`[harness] could not write the transcript: ${String(error)}\n`); transcript.ok = false; }
    for (const line of transcript.cleanup.manualCleanup ?? []) process.stderr.write(`[harness] manual cleanup required: ${line}\n`);
    if (transcript.cleanup.manualCleanup !== undefined) process.stderr.write(`[harness] fixture root kept: ${home} (remove after the bootouts)\n`);
    process.stderr.write(transcript.ok ? "[harness] OK\n" : `[harness] FAIL: ${transcript.failures.join("; ")}\n`);
    process.exit(transcript.ok ? 0 : 1);
  };
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => { void finish(`interrupted by ${signal}`); });
  }

  try {
    if (!isInsideOrEqual(home, tempParent) || home === tempParent) throw new Error("the fixture is not inside the temp parent");
    chmodSync(home, 0o700);
    assertAllowed(allow, steps.marker);
    writeFileSync(steps.marker.path, JSON.stringify({ schema: FIXTURE_ACCOUNT_HOME_MARKER_SCHEMA, fixtureId: allow.scope.fixtureId }), { mode: 0o600, flag: "wx" });
    for (const step of [steps.seedState, steps.seedLibrary]) {
      assertAllowed(allow, step);
      mkdirSync(step.path, { mode: 0o700 });
      chmodSync(step.path, 0o700);
    }
    // The seam's own validation, against the temp root every child will see.
    resolveFixtureAccountScope(home, { HOME: home }, { ...defaultFixtureAccountHomeProbe(), tmpdir: () => TEMP_PARENT_INPUT });

    const started = await spawnStep(steps.webStart);
    if (started.code !== 0) throw new Error(`fixture web start exited ${String(started.code)}: ${started.stderr.slice(0, 400)}`);
    transcript.launcherIdentity = assertFixtureLauncherIdentity(allow);
    const oldWeb = await printLabel(webLabel);
    transcript.oldWeb = { pid: oldWeb.pid, startedAt: await startTime(oldWeb.pid) };

    // Probe the console every ~250 ms through the WHOLE run (every outage, with
    // launchd's PID right after each success), and sample the three fixture
    // labels plus the console's log/maintenance files about once a second,
    // keeping only changes. Together they explain every outage.
    const probes = [];
    const samples = [];
    let probing = true;
    const probeLoop = (async () => {
      while (probing) {
        const at = new Date().toISOString();
        let ok = false;
        try {
          const response = await fetch(`http://127.0.0.1:${String(allow.port)}/healthz`, { signal: AbortSignal.timeout(1_000), redirect: "error" });
          ok = response.ok;
          await response.arrayBuffer().catch(() => undefined);
        } catch { ok = false; }
        const entry = { at, ok };
        if (ok) entry.pid = (await printLabel(webLabel)).pid;
        if (probes.length < 4_000) probes.push(entry);
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
      }
    })();
    let lastSample = "";
    const sampleLoop = (async () => {
      while (probing) {
        const sample = { labels: {}, files: fixtureWebFiles(), status: readSmallJson(join(home, ".mono-agent", "web", "log-maintenance-status.json")) };
        for (const label of allow.labels) {
          const printed = await launchctl(["print", `gui/${String(uid)}/${label}`]).catch(() => undefined);
          sample.labels[label] = printed === undefined ? { state: "unknown" } : printed.code === 0 ? printExcerpt(printed.stdout) : { state: "absent" };
        }
        const key = JSON.stringify(sample);
        if (key !== lastSample && samples.length < 600) { samples.push({ at: new Date().toISOString(), ...sample }); lastSample = key; }
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_000));
      }
    })();
    stopProbe = async () => {
      if (!probing) return;
      probing = false;
      await Promise.all([probeLoop, sampleLoop]);
      transcript.samples = samples;
      const helperLabel = allow.labels[1];
      const outages = classifyOutages(outagesFromProbes(probes), {
        launchBoundaryAt: transcript.phases.find((phase) => phase.name === "web:launch-boundary")?.at,
        helperStatuses: samples.flatMap((sample) => (sample.status === undefined ? [] : [sample.status])),
        helperRunning: samples.filter((sample) => sample.labels[helperLabel]?.pid !== undefined).map((sample) => ({ at: sample.at })),
      });
      transcript.consoleOutages = { probes: probes.length, outages };
      for (const outage of outages) {
        if (outage.explanation === "unexplained") transcript.failures.push(`an unexplained console outage began at ${outage.firstFailureAt}`);
        if (outage.firstSuccessAt === undefined) transcript.failures.push(`the console did not answer again after the outage at ${outage.firstFailureAt}`);
      }
      const replacements = outages.filter((outage) => outage.explanation === "replacement");
      if (replacements.length !== 1) transcript.failures.push(`expected exactly one outage bracketing web:launch-boundary, saw ${String(replacements.length)}`);
      if (replacements[0]?.pidAfter !== undefined && replacements[0].pidAfter === replacements[0].pidBefore) {
        transcript.failures.push("the console that answered after the replacement outage still has the previous PID");
      }
    };
    const submitted = await spawnStep(steps.submit);
    transcript.submitter = { pid: submitted.pid, exitCode: submitted.code, exitedAt: submitted.exitedAt, output: submitted.stdout.trim().slice(0, 400) };
    const sample = await printLabel(updaterLabel);
    transcript.updaterAfterSubmitterExit = { sampledAt: new Date().toISOString(), state: sample.state, jobState: sample.jobState, pid: sample.pid };
    if (submitted.code !== 0) throw new Error("the submitting process did not admit the updater job");

    const journalPath = join(home, ".mono-agent", "updates", "apply-journal.json");
    const deadline = Date.now() + JOURNAL_DEADLINE_MS;
    const seen = new Set();
    let journal;
    while (Date.now() < deadline) {
      try { journal = JSON.parse(readFileSync(journalPath, "utf8")); } catch { journal = undefined; }
      for (const phase of journal?.phases ?? []) {
        const key = `${phase.name}@${phase.at}`;
        if (!seen.has(key)) { seen.add(key); transcript.phases.push({ name: phase.name, at: phase.at }); }
      }
      if (journal?.state === "running" && transcript.updater === undefined) {
        const updater = await printLabel(updaterLabel);
        transcript.updater = {
          pid: updater.pid,
          startedAt: await startTime(updater.pid),
          journalPid: journal.updater.pid,
          journalProcessStartedAt: journal.updater.processStartedAt,
        };
      }
      if (journal?.state === "terminal") break;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
    }
    transcript.outcome = journal?.outcome ?? null;
    // Keep probing a few seconds past terminal so the last outage is seen closed.
    const probeDeadline = Date.now() + 30_000;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 3_000));
    while (probes.at(-1)?.ok !== true && Date.now() < probeDeadline) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
    }
    await stopProbe();
    transcript.services = journal?.services ?? [];
    const newWeb = await printLabel(webLabel);
    transcript.newWeb = { pid: newWeb.pid, startedAt: await startTime(newWeb.pid), startIdentity: await startIdentity(newWeb.pid) };
    // The runner's recorded incarnation must be the console answering at the end.
    const recorded = transcript.services.find((service) => service.id === "web");
    const answeredLast = probes.filter((probe) => probe.ok).at(-1)?.pid;
    if (recorded?.newPid === undefined || recorded.newPid !== newWeb.pid || answeredLast !== recorded.newPid) {
      transcript.failures.push("the console answering at the end is not the PID the journal recorded as newPid");
    }
    if (recorded?.newProcessStartedAt === undefined || recorded.newProcessStartedAt !== transcript.newWeb.startIdentity) {
      transcript.failures.push("the console answering at the end is not the incarnation the journal recorded (start identity differs)");
    }
    try {
      const response = await fetch(`http://127.0.0.1:${String(allow.port)}/api/v1/bootstrap`, {
        signal: AbortSignal.timeout(5_000),
        redirect: "error",
      });
      const body = response.ok ? await response.json() : undefined;
      transcript.servedBuild = body?.console?.build ?? null;
      transcript.servedConsoleName = body?.console?.displayName ?? null;
    } catch (error) {
      transcript.servedBuild = null;
      transcript.servedError = String(error);
    }
    const updaterJob = await printLabel(updaterLabel);
    transcript.updaterJob = { state: updaterJob.state, jobState: updaterJob.jobState, lastExit: updaterJob.lastExit };

    if (journal?.state !== "terminal") transcript.failures.push("the journal did not reach terminal before the deadline");
    else if (journal.outcome?.result !== "succeeded") transcript.failures.push(`the operation ended ${String(journal.outcome?.result)}: ${String(journal.outcome?.detail ?? "")}`);
    if (transcript.servedConsoleName !== allow.consoleName) transcript.failures.push("the answering console is not this fixture's console");
    if (transcript.servedBuild?.version !== build.version || transcript.servedBuild?.commit !== build.commit) {
      transcript.failures.push("the served build does not match this worktree's build");
    }
    if (transcript.oldWeb.pid === undefined || transcript.newWeb.pid === undefined || transcript.oldWeb.pid === transcript.newWeb.pid) {
      transcript.failures.push("no distinct old and new web PIDs were observed");
    }
  } catch (error) {
    transcript.failures.push(`run failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  await finish();
}

await main();
