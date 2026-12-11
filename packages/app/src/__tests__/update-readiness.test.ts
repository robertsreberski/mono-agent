import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";

import { afterEach, describe, expect, it, vi } from "vitest";

import { renderUpdateReport } from "../cli/commands/update-command.js";
import { createConsoleHostUpdate } from "../service/update/console-adapter.js";
import { buildLaunchdMaintenancePlistXml, deriveLaunchdLabel } from "../service/launchd/launchd.js";
import { writeUpdateHold } from "../service/update/apply-hold.js";
import { writeApplyJournal } from "../service/update/apply-journal.js";
import type { ApplyJournal } from "../service/update/apply-journal.js";
import type { ApplyRefusal } from "../service/update/apply-preflight.js";
import type { GitRunner } from "../service/update/git.js";
import { READINESS_PENDING_MESSAGE, readHostUpdateStatus, runHostUpdateCheck } from "../service/update/host-update.js";
import type { HostUpdateEnvironment } from "../service/update/host-update.js";
import { ORPHANED_CONTROLLER, serviceId } from "../service/update/inventory.js";
import { managedClonePaths } from "../service/update/managed-clone.js";
import { ensurePrivateUpdatesDirectory, updatePaths } from "../service/update/policy.js";
import { adjacentNpmCli, forecastPnpm } from "../service/update/pnpm-toolchain.js";
import type { HostPnpmProbe } from "../service/update/pnpm-toolchain.js";
import { FIRST_MOVE_UNVERIFIED, HOST_PNPM_UNVERIFIED } from "../service/update/readiness.js";
import type { ReadinessOptions, ReadinessRequest, ReadinessSnapshot } from "../service/update/readiness.js";
import { createUpdateFixture, STARTING_VERSION } from "./fixtures/update-check-fixture.js";
import type { UpdateFixture } from "./fixtures/update-check-fixture.js";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

const GIB = 1024 ** 3;
const HOST_PNPM: NonNullable<ReadinessOptions["forecastPnpm"]> = async (pin) => ({ kind: "host", version: pin.version });
const SEAMS: ReadinessOptions = { guiDomain: async () => true, freeBytes: async () => ({ device: "1", free: 100 * GIB }), forecastPnpm: HOST_PNPM };

function track(f: UpdateFixture): UpdateFixture {
  cleanups.push(f.cleanup);
  return f;
}

/** macOS fixture env: nothing is loaded in launchd (every print answers "not found"). */
function darwin(f: UpdateFixture, overrides: Partial<HostUpdateEnvironment> = {}): HostUpdateEnvironment {
  return f.env({ platform: "darwin", launchctl: async () => ({ code: 113, stdout: "", stderr: "Could not find service" }), ...overrides });
}

/**
 * An installed but stopped agent (fictional "orbit") whose recovery helper
 * records a controller CLI that was removed with its dev checkout.
 */
function orphanAgent(f: UpdateFixture, name = "orbit"): string {
  const agentDir = join(f.root, "agents", name);
  mkdirSync(agentDir, { recursive: true });
  const configPath = join(agentDir, "mono-agent.config.json");
  const label = deriveLaunchdLabel(configPath);
  const suffix = label.slice("com.mono-agent.".length);
  const launchAgents = join(f.home, "Library", "LaunchAgents");
  mkdirSync(launchAgents, { recursive: true });
  const write = (path: string, contents: string): void => { writeFileSync(path, contents, { mode: 0o600 }); chmodSync(path, 0o600); };
  write(join(launchAgents, `${label}.plist`), "<?xml version=\"1.0\"?><plist version=\"1.0\"><dict/></plist>\n");
  write(join(launchAgents, `com.mono-agent-maintenance.${suffix}.plist`), buildLaunchdMaintenancePlistXml({
    label: `com.mono-agent-maintenance.${suffix}`, nodePath: "/usr/local/bin/node",
    cliPath: join(f.home, ".mono-agent", "runtimes", "agent-app", STARTING_VERSION, name, "dist", "update-apply-maintenance.js"),
    configPath, cwd: join(f.home, ".mono-agent"),
    controllerCliPath: join(f.root, "removed-checkout", "packages", "app", "dist", "cli.js"),
    agentCwd: agentDir, agentPath: "/usr/bin:/bin", expectedManagedRuntimeLaunch: "proof_example", environment: { PATH: "/usr/bin:/bin" }, calendarMinute: 7,
  }));
  return label;
}

/** An enrolled source checkout with a checked nightly target one commit ahead (console updates on). */
async function checkoutHost(files?: Readonly<Record<string, string>>) {
  const f = track(createUpdateFixture());
  f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
  f.writePolicy({ allowConsoleApply: true });
  const target = f.publish("feat: newer main", files);
  const check = await runHostUpdateCheck(f.env());
  expect(check.error).toBeNull();
  return { f, target };
}

function recordingGit(git: GitRunner, calls: string[][]): GitRunner {
  return async (args, options) => { calls.push([...args]); return await git(args, options); };
}

/** Every path under `root` with its size and mtime (directories included). */
function tree(root: string): Map<string, string> {
  const entries = new Map<string, string>();
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      const stats = lstatSync(path);
      entries.set(path, `${String(stats.size)}:${String(stats.mtimeMs)}:${String(stats.mode)}`);
      if (stats.isDirectory()) walk(path);
    }
  };
  walk(root);
  return entries;
}

describe("update readiness — in place", () => {
  it("reports every independent blocker at once, naming the orphaned service and its reason, without paths or labels over HTTP", async () => {
    const { f } = await checkoutHost();
    const label = orphanAgent(f);
    writeFileSync(join(f.checkout, "notes-untracked.txt"), "local work\n");
    const report = await readHostUpdateStatus(darwin(f), { readiness: { ...SEAMS, freeBytes: async () => ({ device: "1", free: GIB }) } });
    const apply = report.status.apply;
    expect(apply.available).toBe(false);
    expect(apply.mode).toBe("update");
    const codes = apply.reasons.map((reason) => reason.code);
    expect(codes).toEqual(expect.arrayContaining(["inventory_incomplete", "disk_space_low", "checkout_dirty"]));
    const inventory = apply.reasons.find((reason) => reason.code === "inventory_incomplete")!;
    expect(inventory).toMatchObject({
      message: "The host could not verify the full service roster.",
      remedy: expect.stringContaining("mono-agent restart in its folder"),
      services: [{ id: serviceId(label), displayName: "orbit", reason: ORPHANED_CONTROLLER }],
    });
    for (const reason of apply.reasons.filter((entry) => ["inventory_incomplete", "disk_space_low", "checkout_dirty"].includes(entry.code))) {
      expect(reason.remedy?.length).toBeGreaterThan(0);
    }
    // HTTP-safe: no path, launchd label or local detail.
    const wire = JSON.stringify(report.status);
    for (const secret of [f.root, label, "com.mono-agent", "notes-untracked"]) expect(wire).not.toContain(secret);

    // The CLI shows the same blockers with their local detail, the label and the next step.
    expect(report.detail.readiness).toMatchObject({ state: "blocked" });
    expect(report.detail.readiness!.blockers.map((blocker) => blocker.code)).toEqual(expect.arrayContaining(["inventory-incomplete", "disk-space-low", "checkout-dirty"]));
    const text = renderUpdateReport(report);
    expect(text).toMatch(/Readiness: \d+ blockers would refuse `mono-agent update`:/u);
    expect(text).toContain(`orbit (${label}): ${ORPHANED_CONTROLLER}`);
    expect(text).toContain("Next: Commit, stash or remove them on the host");
    expect(text).toContain("Readiness cannot prove future registry access, build success or a change on the host after this check.");
  });

  it("is read-only: no fetch, no download, no lock and no write anywhere in the fixture", async () => {
    const { f } = await checkoutHost({ "package.json": `${JSON.stringify({ name: "mono-agent", private: true, packageManager: `pnpm@11.20.0+sha512.${"ab".repeat(64)}` })}\n` });
    orphanAgent(f);
    // A runtime whose Node has npm next to it and no host pnpm: the updater would install pnpm.
    const node = join(f.root, "runtime", "bin", "node");
    mkdirSync(dirname(node), { recursive: true });
    symlinkSync(process.execPath, node);
    mkdirSync(dirname(adjacentNpmCli(node)), { recursive: true });
    writeFileSync(adjacentNpmCli(node), "// fictional npm\n");
    const none: HostPnpmProbe = {
      resolve: async () => undefined, trusted: async () => true, isScript: async () => false,
      version: async () => { throw new Error("readiness must never run a pnpm"); },
    };
    const calls: string[][] = [];
    const env = darwin(f, { git: recordingGit(f.env().git!, calls) });
    const refs = f.git(f.checkout, "for-each-ref");
    const before = tree(f.root);
    const report = await readHostUpdateStatus(env, { readiness: {
      ...SEAMS,
      forecastPnpm: async (pin, homeDir) => await forecastPnpm(pin, { node, paths: updatePaths(homeDir), probe: none, fixtureHome: null }),
    } });
    expect(report.status.apply.buildTool).toEqual({ source: "install", version: "11.20.0" });
    expect(tree(f.root)).toEqual(before);
    expect(f.git(f.checkout, "for-each-ref")).toBe(refs);
    expect(existsSync(join(updatePaths(f.home).directory, "tools"))).toBe(false);
    // `ls-remote --get-url` only resolves the configured URL locally (no network).
    expect(calls.filter((args) => ["fetch", "pull", "push", "clone"].includes(args[0]!)
      || (args[0] === "ls-remote" && !args.includes("--get-url")))).toEqual([]);
  });

  it("shows which pnpm the build would run: compatible host, verified private copy, will install, checked when it runs, or why it cannot", async () => {
    const { f } = await checkoutHost();
    const read = async (forecast: NonNullable<ReadinessOptions["forecastPnpm"]>) => await readHostUpdateStatus(darwin(f), { readiness: { ...SEAMS, forecastPnpm: forecast } });
    for (const kind of ["host", "private", "install"] as const) {
      const report = await read(async (pin) => ({ kind, version: pin.version }));
      expect(report.status.apply.buildTool).toEqual({ source: kind, version: "11.18.0" });
      expect(report.status.apply.unverified).toBeUndefined();
      expect(report.detail.readiness).toMatchObject({ state: "ready", blockers: [], buildTool: { source: kind, version: "11.18.0" } });
    }
    expect(renderUpdateReport(await read(async (pin) => ({ kind: "install", version: pin.version }))))
      .toContain("Build tool: the updater will install pnpm 11.18.0 privately before the build");
    // A host pnpm known only by running it (a wrapper): left to the update, not a blocker.
    const unverified = await read(async () => ({ kind: "host-unverified" }));
    expect(unverified.status.apply).toMatchObject({ mode: "update", unverified: [HOST_PNPM_UNVERIFIED] });
    expect(unverified.status.apply.buildTool).toBeUndefined();
    expect(unverified.detail.readiness).toMatchObject({ state: "ready", blockers: [], unverified: [HOST_PNPM_UNVERIFIED] });
    expect(renderUpdateReport(unverified)).toContain(`Checked only when the update runs:\n  · ${HOST_PNPM_UNVERIFIED}`);
    const cannot: ApplyRefusal = { code: "pnpm-version-mismatch", message: "pnpm 12.0.0 is installed at /opt/example/bin/pnpm, but the target pins pnpm 11.18.0, and no npm is next to this Node to install it." };
    const blocked = await read(async () => cannot as Awaited<ReturnType<NonNullable<ReadinessOptions["forecastPnpm"]>>>);
    expect(blocked.status.apply.reasons).toContainEqual(expect.objectContaining({
      code: "pnpm_version_mismatch", message: "No compatible pnpm is installed on the host, and the updater cannot install one.",
    }));
    expect(JSON.stringify(blocked.status)).not.toContain("/opt/example");
    expect(renderUpdateReport(blocked)).toContain(cannot.message);
  });

  it("applies admission's local starting-point and ancestry rules to the checked target, without fetching", async () => {
    // Nightly: a clean local commit on main diverges from the checked target.
    const { f } = await checkoutHost();
    writeFileSync(join(f.checkout, "local.txt"), "local\n");
    f.git(f.checkout, "add", "local.txt");
    f.git(f.checkout, "-c", "user.name=Morgan", "-c", "user.email=morgan@example.invalid", "commit", "-q", "-m", "local work");
    const diverged = await readHostUpdateStatus(darwin(f), { readiness: SEAMS });
    expect(diverged.status.apply.reasons).toContainEqual(expect.objectContaining({ code: "not_fast_forward", remedy: expect.any(String) }));
    expect(diverged.detail.readiness?.blockers.map((blocker) => blocker.code)).toContain("not-fast-forward");

    // Stable: a clean checkout on a branch other than main.
    const stable = await checkoutHost();
    stable.f.writePolicy({ allowConsoleApply: true, channel: "stable" });
    stable.f.git(stable.f.checkout, "checkout", "-q", "-b", "topic");
    const branch = await readHostUpdateStatus(darwin(stable.f), { readiness: SEAMS });
    expect(branch.detail.readiness?.blockers.map((blocker) => blocker.code)).toContain("checkout-not-at-release");
    expect(branch.status.apply.reasons.map((reason) => reason.code)).toContain("checkout_not_at_release");
  });

  it("reports an ended updater's hold unless admission provably clears it (same operation as an in-place journal)", async () => {
    const { f } = await checkoutHost();
    const paths = updatePaths(f.home);
    const journal = (operationId: string): ApplyJournal => ({
      schema: "mono-agent.update-apply-journal.v1", operationId, checkoutPath: f.checkout, target: null,
      state: "terminal", createdAt: "2026-11-28T09:00:00.000Z", updatedAt: "2026-11-28T09:05:00.000Z",
      phases: [{ name: "submitting", at: "2026-11-28T09:00:00.000Z" }, { name: "running", at: "2026-11-28T09:00:00.000Z" }, { name: "terminal", at: "2026-11-28T09:05:00.000Z" }],
      services: [], updater: { label: "com.mono-agent-update" }, outcome: { result: "failed", at: "2026-11-28T09:05:00.000Z", detail: "example" },
    });
    // A: a terminal in-place journal for operation A and a hold for operation B (no updater loaded) — admission refuses the foreign hold.
    await writeApplyJournal(paths, journal("op-alpha-0001"));
    await writeUpdateHold(paths, { checkoutPath: f.checkout, operationId: "op-bravo-0002", createdAt: "2026-11-28T09:00:00.000Z" });
    const foreign = await readHostUpdateStatus(darwin(f), { readiness: SEAMS });
    expect(foreign.status.apply.reasons.map((reason) => reason.code)).toContain("apply_hold_present");
    // B: the hold names the journal's own operation — admission clears it, so it is not reported.
    await writeApplyJournal(paths, journal("op-bravo-0002"));
    const own = await readHostUpdateStatus(darwin(f), { readiness: SEAMS });
    expect(own.status.apply.reasons.map((reason) => reason.code)).not.toContain("apply_hold_present");
  });

  it("the CLI's console summary names the actual whole-surface reason, and says turned off only when the policy turned it off", async () => {
    const { f } = await checkoutHost();
    const ready = await readHostUpdateStatus(darwin(f), { readiness: SEAMS });
    const off = { ...ready, status: { ...ready.status, allowConsoleApply: false, apply: { available: false, reasons: [{ code: "console_apply_disabled", message: "Console-triggered updates are turned off in the host's update policy." }] } } };
    expect(renderUpdateReport(off)).toContain("Console-started updates: turned off in the host's update policy");
    writeFileSync(updatePaths(f.home).policyPath, "{ not json\n", { mode: 0o600 });
    const invalid = await readHostUpdateStatus(darwin(f), { readiness: SEAMS });
    expect(invalid.status.apply.reasons.map((reason) => reason.code)).toEqual(["policy_unusable"]);
    const text = renderUpdateReport(invalid);
    expect(text).toContain(`Console-started updates: ${invalid.status.apply.reasons[0]!.message}`);
    expect(text).not.toContain("turned off in the host's update policy");
  });

  it("reuses an assessment only for the same target and inputs; otherwise withholds the offer as pending", async () => {
    const { f } = await checkoutHost();
    let seen: ReadinessSnapshot | undefined;
    await readHostUpdateStatus(darwin(f), { readiness: { ...SEAMS, observe: (snapshot) => { seen = snapshot; } } });
    expect(seen?.key).toEqual(expect.any(String));
    const reused = await readHostUpdateStatus(darwin(f), { readiness: { reuse: seen! } });
    expect(reused.status.apply.reasons.map((reason) => reason.code)).not.toContain("readiness_pending");
    expect(reused.status.apply.readinessCheckedAt).toBe(seen!.checkedAt);
    // Made for another target (or other inputs): never offered without matching readiness.
    let rejected = false;
    const other = await readHostUpdateStatus(darwin(f), { readiness: { reuse: { ...seen!, key: "another target" }, observe: (_snapshot, wasRejected) => { rejected = wasRejected; } } });
    expect(rejected).toBe(true);
    expect(other.status.apply).toMatchObject({ available: false });
    expect(other.status.apply.reasons).toContainEqual({ code: "readiness_pending", message: READINESS_PENDING_MESSAGE });
    expect(other.status.apply.readinessCheckedAt).toBeUndefined();
  });

  it("is not assessed without the readiness option (the console's apply re-read and older callers)", async () => {
    const { f } = await checkoutHost();
    const plain = await readHostUpdateStatus(darwin(f));
    expect(plain.detail.readiness).toBeUndefined();
    expect(plain.status.apply.reasons.map((reason) => reason.code)).toEqual(["controller_unverified"]);
  });
});

describe("update readiness — the first move of an npm host", () => {
  async function npmHost() {
    const f = track(createUpdateFixture());
    const npmRoot = join(f.home, "global", "lib", "node_modules", "@mono-agent", "app");
    mkdirSync(join(npmRoot, "dist"), { recursive: true });
    writeFileSync(join(npmRoot, "package.json"), `${JSON.stringify({ name: "@mono-agent/app", version: STARTING_VERSION })}\n`);
    writeFileSync(join(npmRoot, "dist", "cli.js"), "");
    await ensurePrivateUpdatesDirectory(updatePaths(f.home));
    const env = darwin(f, { packageRoot: npmRoot });
    f.writePolicy({ schema: "mono-agent.update-policy.v2", sourceKind: "npm-install", packageRoot: npmRoot, checkoutPath: undefined, channel: "nightly", trustedUpstreams: [f.upstream], allowConsoleApply: true });
    return { f, env, npmRoot };
  }

  it("offers the move as a candidate and says what stays unverified until it runs", async () => {
    const { env } = await npmHost();
    const report = await readHostUpdateStatus(env, { readiness: SEAMS });
    const readinessCodes = report.status.apply.reasons.map((reason) => reason.code).filter((code) => !["controller_unverified", "check_required", "no_target"].includes(code));
    expect(readinessCodes).toEqual([]);
    expect(report.status.apply).toMatchObject({ mode: "first-move", unverified: FIRST_MOVE_UNVERIFIED });
    expect(report.detail.readiness).toMatchObject({ state: "candidate", blockers: [], unverified: FIRST_MOVE_UNVERIFIED });
    const text = renderUpdateReport(report);
    expect(text).toContain("Readiness: the move is a candidate");
    expect(text).toContain("not verified until it runs");
    expect(text).toContain("The pnpm the target pins");
    expect(text).toContain("its location is freed, so the move can simply be retried");
  });

  it("never offers candidate B with the readiness cached for candidate A (the console's real cache), even within its interval", async () => {
    const { f, env } = await npmHost();
    // The installed release is tagged upstream (the move's baseline), then main moves on: candidate A.
    f.git(f.work, "tag", "-a", "-m", "release", `v${STARTING_VERSION}`);
    f.git(f.work, "push", "-q", "origin", `v${STARTING_VERSION}`);
    f.publish("feat: candidate A");
    let free = 100 * GIB;
    const seams = (request: ReadinessRequest | undefined): ReadinessRequest | undefined =>
      request === undefined ? undefined : { ...request, guiDomain: async () => true, freeBytes: async () => ({ device: "1", free }) };
    const withSeams = <T extends { readonly readiness?: ReadinessRequest }>(options: T | undefined): T => {
      const readiness = seams(options?.readiness);
      return { ...options, ...(readiness === undefined ? {} : { readiness }) } as T;
    };
    let now = Date.parse("2030-01-02T12:00:00.000Z");
    const clocked = { ...env, now: () => new Date(now), minCheckIntervalMs: 0 };
    expect((await runHostUpdateCheck(clocked)).error).toBeNull();
    const candidateA = (await readHostUpdateStatus(clocked)).status.target?.commit;
    const queue: (() => void)[] = [];
    const adapter = createConsoleHostUpdate({
      environment: async () => ({ kind: "ready", env: clocked }), consoleProcess: { pid: 1, build: undefined },
      setTimer: () => ({ cancel: () => undefined }), clock: () => now, defer: (callback) => { queue.push(callback); }, fixture: true, fixtureAllowed: async () => true,
      engine: {
        read: async (target, options) => await readHostUpdateStatus(target, withSeams(options)),
        check: async (target, options) => await runHostUpdateCheck(target, withSeams(options)),
      },
    });
    adapter.start();
    const ready = async () => { for (;;) { try { return await adapter.status(); } catch { await new Promise((resolve) => { setTimeout(resolve, 10); }); } } };
    const a = await ready();
    expect(a).toMatchObject({ status: { target: { commit: candidateA }, apply: { readinessCheckedAt: expect.any(String) } } });
    expect(a.state === "ready" && a.status.apply.reasons.map((reason) => reason.code)).not.toContain("disk_space_low");
    // Disk space drops; the host's CLI records candidate B (another process), within the readiness interval.
    free = GIB;
    const candidateB = f.publish("feat: candidate B");
    now += 20_000;
    expect((await runHostUpdateCheck(clocked)).error).toBeNull();
    // The next snapshot must not reuse A's readiness for B: the offer is withheld while it is assessed again.
    await adapter.status();
    for (const run of queue.splice(0)) run();
    await vi.waitFor(async () => { expect((await adapter.status())).toMatchObject({ status: { target: { commit: candidateB } } }); });
    const withheld = await adapter.status();
    expect(withheld.state === "ready" && withheld.status.apply.reasons.map((reason) => reason.code)).toContain("readiness_pending");
    expect(withheld.state === "ready" && withheld.status.apply.readinessCheckedAt).toBeFalsy();
    // Assessed again for B: the low disk is reported.
    for (const run of queue.splice(0)) run();
    await vi.waitFor(async () => {
      const b = await adapter.status();
      expect(b.state === "ready" && b.status.apply.reasons.map((reason) => reason.code)).toContain("disk_space_low");
    });
    expect(adapter.checking()).toBe(false);
    adapter.stop();
  });

  it("lists an orphaned controller, an occupied clone location and low disk together before the move is offered", async () => {
    const { f, env } = await npmHost();
    const label = orphanAgent(f, "orbit");
    mkdirSync(join(managedClonePaths(realpathSync(f.home)).container, "leftover"), { recursive: true, mode: 0o700 });
    const report = await readHostUpdateStatus(env, { readiness: { ...SEAMS, freeBytes: async () => ({ device: "1", free: GIB }) } });
    expect(report.status.apply.available).toBe(false);
    expect(report.status.apply.reasons.map((reason) => reason.code)).toEqual(expect.arrayContaining(["move_location_occupied", "inventory_incomplete", "disk_space_low"]));
    expect(report.status.apply.reasons.find((reason) => reason.code === "inventory_incomplete")?.services).toEqual([
      { id: serviceId(label), displayName: "orbit", reason: ORPHANED_CONTROLLER },
    ]);
    expect(JSON.stringify(report.status)).not.toContain(f.root);
    expect(report.detail.readiness?.state).toBe("blocked");
    const text = renderUpdateReport(report);
    expect(text).toMatch(/Readiness: \d+ blockers would refuse the first move to the managed clone:/u);
    expect(text).toContain(`orbit (${label}): ${ORPHANED_CONTROLLER}`);
  });
});
