#!/usr/bin/env node
// Opt-in real-launchd harness for `update apply` phase 1: prove that a one-shot
// launchd updater job, submitted by a process that then exits, keeps running
// while the managed web console of a FIXTURE scope is replaced, and records
// progress before and after the old console process is gone.
//
// Never run by test suites. Modes:
//   --plan     read-only: print the allowlist and every launchctl command and
//              file write the real run WOULD perform; mutate nothing.
//   --execute  real run inside a fresh fixture account home (macOS only).
// Internal: --submit-child (the submitting process; runs under the fixture env).
//
// Safety: every harness-owned mutation is asserted against an exact allowlist
// (labels, filesystem root, port) before it happens. Child processes run with
// the internal fixture account home, whose seam refuses any launchctl mutation
// outside fixture-suffixed labels / fixture plists. Before/after snapshots of
// loaded gui labels outside the allowlist, the real LaunchAgents directory and
// the real ~/.mono-agent top level must be identical, or the run fails.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = (path) => new URL(`../dist/${path}`, import.meta.url).href;
const cliPath = join(appRoot, "dist", "cli.js");

const {
  FIXTURE_ACCOUNT_HOME_ENV,
  FIXTURE_ACCOUNT_HOME_MARKER_FILE,
  FIXTURE_ACCOUNT_HOME_MARKER_SCHEMA,
  scopedFixedServiceLabel,
} = await import(dist("host/fixture-account-home.js"));

const PRODUCTION_LABELS = ["com.mono-agent-web", "com.mono-agent-web-maintenance", "com.mono-agent-update"];
const READ_ONLY_LAUNCHCTL = new Set(["print", "list"]);

function fail(message) {
  process.stderr.write(`[harness] FAIL: ${message}\n`);
  process.exit(1);
}

function log(line) { process.stdout.write(`${line}\n`); }

// ---------------------------------------------------------------- allowlist

function buildAllowlist({ fixtureId, fixtureHome, port }) {
  const scope = { home: fixtureHome, fixtureId, labelSuffix: `.fixture-${fixtureId.slice(0, 16)}` };
  const labels = PRODUCTION_LABELS.map((label) => scopedFixedServiceLabel(label, scope));
  for (const label of labels) {
    if (PRODUCTION_LABELS.includes(label) || label.startsWith("com.mono-agent.")) fail(`unsafe fixture label ${label}`);
  }
  return { labels, root: fixtureHome, port, scope };
}

function isInsideRoot(path, root) {
  const absolute = resolve(path);
  return absolute === root || absolute.startsWith(`${root}${sep}`);
}

/** Assert BEFORE every harness-owned mutation. */
function assertAllowed(allow, step) {
  if (step.kind === "launchctl") {
    const [command, ...rest] = step.args;
    if (READ_ONLY_LAUNCHCTL.has(command)) return;
    const target = rest.at(-1) ?? "";
    const label = /^gui\/\d+\/(.+)$/u.exec(target)?.[1];
    const ok = (command === "bootout" && label !== undefined && allow.labels.includes(label))
      || (command === "bootstrap" && isInsideRoot(target, allow.root));
    if (!ok) fail(`launchctl ${step.args.join(" ")} is outside the allowlist`);
    return;
  }
  if (step.kind === "mkdir" || step.kind === "write" || step.kind === "remove") {
    if (!isInsideRoot(step.path, allow.root)) fail(`${step.kind} ${step.path} is outside the allowlist`);
    return;
  }
  if (step.kind === "spawn") {
    if (step.env?.[FIXTURE_ACCOUNT_HOME_ENV] !== allow.root || step.env?.HOME !== allow.root) {
      fail("a child would run outside the fixture account home");
    }
    if (step.port !== undefined && step.port !== allow.port) fail(`port ${String(step.port)} is outside the allowlist`);
    return;
  }
  fail(`unknown step kind ${String(step.kind)}`);
}

// ---------------------------------------------------------------- snapshots (read-only)

function runCapture(executable, args, env = process.env, timeoutMs = 60_000) {
  return new Promise((resolvePromise) => {
    const child = spawn(executable, args, { env, stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => resolvePromise({ code: 127, stdout, stderr: String(error) }));
    child.on("close", (code) => resolvePromise({ code: code ?? 1, stdout, stderr }));
  });
}

async function loadedLabels() {
  const listed = await runCapture("/bin/launchctl", ["list"]);
  if (listed.code !== 0) fail(`launchctl list exited ${String(listed.code)}`);
  return listed.stdout.split("\n").slice(1).map((line) => line.split("\t")[2]).filter((label) => label !== undefined && label.length > 0).sort();
}

function directoryListing(path) {
  if (!existsSync(path)) return [];
  return readdirSync(path).sort().map((name) => {
    const details = lstatSync(join(path, name));
    return `${name}\t${String(details.size)}\t${String(details.mtimeMs)}`;
  });
}

async function snapshot(allow, real) {
  const labels = (await loadedLabels()).filter((label) => !allow.labels.includes(label));
  return { labels, launchAgents: directoryListing(real.launchAgents), stateRoot: directoryListing(real.stateRoot) };
}

function digest(lines) {
  return createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 16);
}

function describeSnapshot(name, snap) {
  // Counts and digests only: the owner's label and file names never enter the output.
  log(`  ${name}: ${String(snap.labels.length)} loaded gui labels outside the allowlist (digest ${digest(snap.labels)}), `
    + `${String(snap.launchAgents.length)} real LaunchAgents entries (digest ${digest(snap.launchAgents)}), `
    + `${String(snap.stateRoot.length)} real ~/.mono-agent top-level entries (digest ${digest(snap.stateRoot)})`);
}

function compareSnapshots(before, after) {
  const problems = [];
  for (const key of ["labels", "launchAgents", "stateRoot"]) {
    const left = new Set(before[key]);
    const right = new Set(after[key]);
    const added = [...right].filter((item) => !left.has(item)).length;
    const removed = [...left].filter((item) => !right.has(item)).length;
    if (added + removed > 0) problems.push(`${key}: ${String(added)} added/changed, ${String(removed)} removed/changed`);
  }
  return problems;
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

function fixtureEnvironment(home) {
  return {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: home,
    [FIXTURE_ACCOUNT_HOME_ENV]: home,
    ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }),
    ...(process.env.USER === undefined ? {} : { USER: process.env.USER }),
    ...(process.env.LOGNAME === undefined ? {} : { LOGNAME: process.env.LOGNAME }),
    LANG: "C",
  };
}

// ---------------------------------------------------------------- the step list

function stepsFor(allow, uid) {
  const home = allow.root;
  const [webLabel, webMaintenanceLabel, updaterLabel] = allow.labels;
  const env = fixtureEnvironment(home);
  const updates = join(home, ".mono-agent", "updates");
  return [
    { kind: "mkdir", path: home, detail: "fixture account home (mkdtemp, mode 0700)" },
    { kind: "write", path: join(home, FIXTURE_ACCOUNT_HOME_MARKER_FILE), detail: "fixture marker (0600, schema + random id)" },
    {
      kind: "spawn", env, port: allow.port, argv: [process.execPath, cliPath, "web", "start", "--host", "127.0.0.1", "--port", String(allow.port)],
      detail: "start the fixture managed web console from this worktree's build",
      childEffects: [
        `write ${join(home, ".mono-agent", "web", "service.json")}`,
        `materialize runtime under ${join(home, ".mono-agent", "runtimes", "agent-app")}`,
        `write ${join(home, "Library", "LaunchAgents", `${webLabel}.plist`)}`,
        `write ${join(home, "Library", "LaunchAgents", `${webMaintenanceLabel}.plist`)}`,
        `launchctl bootstrap gui/${String(uid)} ${join(home, "Library", "LaunchAgents", `${webMaintenanceLabel}.plist`)}`,
        `launchctl bootstrap gui/${String(uid)} ${join(home, "Library", "LaunchAgents", `${webLabel}.plist`)}`,
      ],
    },
    { kind: "launchctl", args: ["print", `gui/${String(uid)}/${webLabel}`], detail: "record the old web PID" },
    {
      kind: "spawn", env, argv: [process.execPath, fileURLToPath(import.meta.url), "--submit-child"],
      detail: "submitting process: materialize the runner closure, admit the updater job, exit",
      childEffects: [
        `write ${join(updates, ".apply.lock")} (operation lock; removed on release)`,
        `write ${join(updates, "apply-journal.json")} (state submitting)`,
        `write ${join(updates, "apply-updater.plist")}`,
        `launchctl bootstrap gui/${String(uid)} ${join(updates, "apply-updater.plist")}`,
        `updater job (${updaterLabel}) then: journal running → web:restarting → web:launch-boundary → web:new|web:failed → terminal`,
        `updater in-process web restart: launchctl bootout gui/${String(uid)}/${webMaintenanceLabel}, bootout gui/${String(uid)}/${webLabel}, rewrite both fixture plists, bootstrap both`,
      ],
    },
    { kind: "launchctl", args: ["print", `gui/${String(uid)}/${updaterLabel}`], detail: "poll updater PID / last exit code (read-only)" },
    { kind: "launchctl", args: ["print", `gui/${String(uid)}/${webLabel}`], detail: "record the new web PID (read-only)" },
    { kind: "launchctl", args: ["bootout", `gui/${String(uid)}/${updaterLabel}`], detail: "cleanup: remove the ended updater job" },
    {
      kind: "spawn", env, argv: [process.execPath, cliPath, "web", "stop"], detail: "cleanup: stop the fixture console",
      childEffects: [`launchctl bootout gui/${String(uid)}/${webMaintenanceLabel}`, `launchctl bootout gui/${String(uid)}/${webLabel}`],
    },
    { kind: "launchctl", args: ["bootout", `gui/${String(uid)}/${webLabel}`], detail: "cleanup: only if still loaded" },
    { kind: "launchctl", args: ["bootout", `gui/${String(uid)}/${webMaintenanceLabel}`], detail: "cleanup: only if still loaded" },
    { kind: "remove", path: home, detail: "cleanup: remove the fixture account home recursively" },
  ];
}

function printStep(step, index) {
  const n = String(index + 1).padStart(2, " ");
  if (step.kind === "launchctl") log(`  ${n}. launchctl ${step.args.join(" ")}  — ${step.detail}`);
  else if (step.kind === "spawn") {
    log(`  ${n}. spawn ${step.argv.join(" ")}  — ${step.detail}`);
    log(`      env: ${Object.keys(step.env).sort().map((key) => (key === "PATH" ? "PATH=…" : `${key}=${step.env[key]}`)).join(" ")}`);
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
    checkoutPath: realpathSync(resolve(appRoot, "..", "..")),
    restartMode: "now",
    launch,
  });
  log(JSON.stringify(result));
  process.exit(result.kind === "submitted" ? 0 : 1);
}

// ---------------------------------------------------------------- main

async function main() {
  const mode = process.argv[2];
  if (mode === "--submit-child") return await submitChild();
  if (mode !== "--plan" && mode !== "--execute") {
    process.stderr.write("Usage: node packages/app/scripts/fixture-update-apply-harness.mjs --plan | --execute\n");
    process.exit(2);
  }
  if (process.env[FIXTURE_ACCOUNT_HOME_ENV] !== undefined) fail("run the harness itself outside any fixture scope");
  if (process.platform !== "darwin") fail("the harness requires macOS launchd");
  if (!existsSync(cliPath)) fail("build this worktree first (pnpm run build)");
  const uid = process.getuid();
  const realHome = userInfo().homedir;
  const real = { launchAgents: join(realHome, "Library", "LaunchAgents"), stateRoot: join(realHome, ".mono-agent") };
  const tempRoot = realpathSync(tmpdir());
  const plan = mode === "--plan";
  const fixtureId = randomBytes(16).toString("hex");
  const fixtureHome = plan ? join(tempRoot, "mono-agent-fixture-XXXXXX") : mkdtempSync(join(tempRoot, "mono-agent-fixture-"));
  const port = await ephemeralLoopbackPort();
  if (port === 0 || port === 5050) fail("could not choose a non-default loopback port");
  const allow = buildAllowlist({ fixtureId, fixtureHome, port });

  log(`[harness] mode: ${plan ? "plan (dry run — nothing is mutated)" : "execute"}`);
  log("[harness] ALLOWLIST");
  for (const label of allow.labels) log(`  launchd label: gui/${String(uid)}/${label}`);
  log(`  filesystem root: ${allow.root}${plan ? "  (exact suffix chosen by mkdtemp at execution)" : ""}`);
  log(`  port: 127.0.0.1:${String(allow.port)}`);
  log(`  fixture id: ${fixtureId}`);
  log("[harness] SNAPSHOT (before)");
  const before = await snapshot(allow, real);
  describeSnapshot("before", before);
  const steps = stepsFor(allow, uid);
  for (const step of steps) assertAllowed(allow, step);
  log("[harness] SEQUENCE");
  steps.forEach(printStep);
  if (plan) {
    const after = await snapshot(allow, real);
    const problems = compareSnapshots(before, after);
    log("[harness] SNAPSHOT (after plan)");
    describeSnapshot("after", after);
    if (problems.length > 0) fail(`state changed during a read-only plan: ${problems.join("; ")}`);
    log("[harness] plan complete: no launchctl mutation and no file write was performed.");
    return;
  }
  await execute(allow, steps, uid, real, before);
}

async function execute(allow, steps, uid, real, before) {
  const [webLabel, , updaterLabel] = allow.labels;
  const evidence = { transitions: [] };
  const home = allow.root;
  const env = fixtureEnvironment(home);
  const launchctl = async (args) => {
    assertAllowed(allow, { kind: "launchctl", args });
    return await runCapture("/bin/launchctl", args);
  };
  const pidOf = async (label) => {
    const printed = await launchctl(["print", `gui/${String(uid)}/${label}`]);
    const pid = /^\tpid = (\d+)$/mu.exec(printed.stdout)?.[1];
    const exit = /^\tlast exit code = (.+)$/mu.exec(printed.stdout)?.[1];
    return { loaded: printed.code === 0, pid: pid === undefined ? undefined : Number(pid), lastExit: exit };
  };
  const startTime = async (pid) => (pid === undefined ? undefined : (await runCapture("/bin/ps", ["-o", "lstart=", "-p", String(pid)])).stdout.trim());
  const spawnStep = async (argv) => {
    assertAllowed(allow, { kind: "spawn", env, port: undefined });
    return await runCapture(argv[0], argv.slice(1), env, 300_000);
  };
  try {
    chmodSync(home, 0o700);
    const marker = join(home, FIXTURE_ACCOUNT_HOME_MARKER_FILE);
    assertAllowed(allow, { kind: "write", path: marker });
    writeFileSync(marker, JSON.stringify({ schema: FIXTURE_ACCOUNT_HOME_MARKER_SCHEMA, fixtureId: allow.scope.fixtureId }), { mode: 0o600, flag: "wx" });
    const started = await spawnStep(steps[2].argv);
    if (started.code !== 0) throw new Error(`fixture web start exited ${String(started.code)}: ${started.stderr.slice(0, 400)}`);
    const oldWeb = await pidOf(webLabel);
    evidence.oldWeb = { pid: oldWeb.pid, startedAt: await startTime(oldWeb.pid) };
    const submitted = await spawnStep(steps[4].argv);
    evidence.submitter = { exit: submitted.code, output: submitted.stdout.trim().slice(0, 400) };
    if (submitted.code !== 0) throw new Error("the submitting process did not admit the updater job");
    const journalPath = join(home, ".mono-agent", "updates", "apply-journal.json");
    const deadline = Date.now() + 300_000;
    let journal;
    const seen = new Set();
    while (Date.now() < deadline) {
      try { journal = JSON.parse(readFileSync(journalPath, "utf8")); } catch { journal = undefined; }
      for (const phase of journal?.phases ?? []) {
        const key = `${phase.name}@${phase.at}`;
        if (!seen.has(key)) { seen.add(key); evidence.transitions.push({ name: phase.name, at: phase.at }); }
      }
      if (journal?.state === "running" && evidence.updater === undefined) {
        const updater = await pidOf(updaterLabel);
        evidence.updater = { pid: updater.pid, startedAt: await startTime(updater.pid), journalPid: journal.updater.pid };
      }
      if (journal?.state === "terminal") break;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
    }
    evidence.outcome = journal?.outcome ?? "no terminal outcome before the deadline";
    evidence.journalUpdater = journal?.updater;
    const newWeb = await pidOf(webLabel);
    evidence.newWeb = { pid: newWeb.pid, startedAt: await startTime(newWeb.pid) };
    try {
      const response = await fetch(`http://127.0.0.1:${String(allow.port)}/api/v1/bootstrap`, { signal: AbortSignal.timeout(5_000) });
      evidence.servedBuild = (await response.json()).console?.build;
    } catch (error) { evidence.servedBuild = `unavailable: ${String(error)}`; }
    evidence.updaterJob = await pidOf(updaterLabel);
  } finally {
    await launchctl(["bootout", `gui/${String(uid)}/${updaterLabel}`]);
    await spawnStep(steps[8].argv);
    for (const label of allow.labels) {
      if ((await pidOf(label)).loaded) await launchctl(["bootout", `gui/${String(uid)}/${label}`]);
    }
    assertAllowed(allow, { kind: "remove", path: home });
    if (existsSync(join(home, FIXTURE_ACCOUNT_HOME_MARKER_FILE))) rmSync(home, { recursive: true, force: true });
  }
  log("[harness] EVIDENCE");
  log(JSON.stringify(evidence, undefined, 2));
  const after = await snapshot(allow, real);
  describeSnapshot("after", after);
  const problems = compareSnapshots(before, after);
  if (problems.length > 0) fail(`state outside the allowlist changed: ${problems.join("; ")}`);
  log("[harness] no state outside the allowlist changed.");
}

await main();
