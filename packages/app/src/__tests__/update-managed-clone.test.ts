import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { renderUpdateReport } from "../cli/commands/update-command.js";
import { reproveApplyPlan, runApplyBuild } from "../service/update/apply-build.js";
import type { ApplyBuildDeps, BuildCommandRunner } from "../service/update/apply-build.js";
import { clearUpdateHold } from "../service/update/apply-hold.js";
import { APPLY_JOURNAL_SCHEMA } from "../service/update/apply-journal.js";
import type { ApplyJournal } from "../service/update/apply-journal.js";
import { parseApplyPlan } from "../service/update/apply-plan.js";
import type { ApplyPlan } from "../service/update/apply-plan.js";
import { applyHasNothingToDo, runApplyPreflight } from "../service/update/apply-preflight.js";
import type { ApplyRefusalCode } from "../service/update/apply-preflight.js";
import { changeUpdatePolicy, readHostUpdateStatus, runHostUpdateCheck } from "../service/update/host-update.js";
import { detectInstall, effectiveInstall, runnerSourceRefusal } from "../service/update/install.js";
import { classifyManagedCloneRoot, MANAGED_CLONE_COMMAND, MANAGED_CLONE_LIFECYCLE_REFUSAL } from "../service/update/managed-clone.js";
import { parseUpdatePolicy, readUpdatePolicy, updatePaths } from "../service/update/policy.js";
import { DEFAULT_TRUSTED_UPSTREAMS } from "../service/update/upstream.js";
import { createUpdateFixture, fakeMetadata, STARTING_VERSION } from "./fixtures/update-check-fixture.js";
import type { UpdateFixture } from "./fixtures/update-check-fixture.js";

const created: UpdateFixture[] = [];
afterEach(() => {
  for (const f of created.splice(0)) f.cleanup();
});
function clone(): UpdateFixture {
  const f = createUpdateFixture({ managedClone: true });
  created.push(f);
  return f;
}
function ordinary(): UpdateFixture {
  const f = createUpdateFixture();
  created.push(f);
  return f;
}

const TOOLS = { node: "/opt/example/bin/node", pnpm: ["/opt/example/bin/node", "/opt/example/lib/pnpm.mjs"], pnpmVersion: "11.18.0", git: "/usr/bin/git" };

function writeClonePolicy(f: UpdateFixture, channel: "nightly" | "stable" = "nightly", overrides: Record<string, unknown> = {}): void {
  f.writePolicy({ schema: "mono-agent.update-policy.v2", sourceKind: "updater-managed-clone", channel, ...overrides });
}

function preflight(f: UpdateFixture, latest?: string) {
  return runApplyPreflight({
    env: f.env({ platform: "darwin", ...(latest === undefined ? {} : { metadata: fakeMetadata({ latest }) }) }),
    operationId: "op-0123456789",
    resolveTools: async () => TOOLS,
    freeBytes: async () => ({ device: "1", free: 100 * 1024 ** 3 }),
    guiDomain: async () => true,
  });
}

function codes(result: Awaited<ReturnType<typeof preflight>>): ApplyRefusalCode[] {
  return result.kind === "refused" ? result.refusals.map((refusal) => refusal.code) : [];
}

/** A release commit on upstream main with an annotated tag, as the release workflow publishes it. */
function release(f: UpdateFixture, version: string): string {
  const commit = f.commitIn(f.work, `release: ${version}`, { "packages/app/package.json": `${JSON.stringify({ name: "@mono-agent/app", version })}\n` });
  f.git(f.work, "tag", "-a", "-m", `release ${version}`, `v${version}`);
  f.git(f.work, "push", "-q", "origin", "main", `v${version}`);
  return commit;
}

/** The state a stable apply leaves: detached at the release, the marker attesting it. */
function detachAtRelease(f: UpdateFixture, commit: string): void {
  f.git(f.checkout, "fetch", "-q", "--no-tags", "origin", "main");
  f.git(f.checkout, "checkout", "-q", "--detach", commit);
  f.writeMarker(commit);
}

function runningJournal(plan: ApplyPlan): ApplyJournal {
  const at = "2026-11-28T10:00:00.000Z";
  return {
    schema: APPLY_JOURNAL_SCHEMA, operationId: plan.operationId, checkoutPath: plan.checkoutPath,
    target: { channel: plan.channel, commit: plan.targetCommit, ...(plan.targetVersion === undefined ? {} : { version: plan.targetVersion }) },
    plan, state: "running", createdAt: at, updatedAt: at,
    phases: [{ name: "submitting", at }, { name: "running", at }], services: [],
    updater: { label: "com.mono-agent-update", pid: 4242, processStartedAt: "example" }, outcome: null,
  };
}

/** Fake pnpm: install succeeds; the build publishes the marker for HEAD (no provenance script needed here). */
function fakePnpm(f: UpdateFixture, calls: string[][]): BuildCommandRunner {
  return async (argv) => {
    calls.push([...argv.slice(2)]);
    if (argv[2] === "run") f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    return { code: 0, stdout: "", stderr: "", timedOut: false, truncated: false };
  };
}

async function build(f: UpdateFixture, plan: ApplyPlan, calls: string[][] = [], overrides: Partial<ApplyBuildDeps> = {}) {
  let journal = runningJournal(plan);
  const result = await runApplyBuild({
    paths: updatePaths(f.home), plan, now: () => new Date("2026-11-28T10:01:00.000Z"), git: f.env().git!,
    run: fakePnpm(f, calls), drain: async () => true, mutate: async (change) => (journal = change(journal)), homeDir: f.home,
    ...overrides,
  });
  return { result, journal: () => journal };
}

/** The kind the install acts as under the home's current policy. */
async function effective(f: UpdateFixture, packageRoot = f.packageRoot) {
  return effectiveInstall(await detectInstall(packageRoot, f.env().git, { homeDir: f.home }), await readUpdatePolicy(updatePaths(f.home)));
}

describe("managed clone — recognition", () => {
  it("recognizes only the fixed, private layout, and only for its own home", async () => {
    const f = clone();
    const git = f.env().git;
    // Detection marks the candidate; only its clone enrollment makes it the clone.
    expect(await detectInstall(f.packageRoot, git, { homeDir: f.home })).toMatchObject({
      kind: "existing-checkout", checkoutRoot: f.checkout, managedClone: { eligible: true },
    });
    writeClonePolicy(f);
    expect(await effective(f)).toMatchObject({ kind: "updater-managed-clone", checkoutRoot: f.checkout });
    // Without the owner's home (or for another home) it is an ordinary checkout.
    expect(await detectInstall(f.packageRoot, git)).toMatchObject({ kind: "existing-checkout" });
    const otherHome = join(f.root, "home", "avery");
    mkdirSync(otherHome);
    expect(await detectInstall(f.packageRoot, git, { homeDir: otherHome })).toMatchObject({ kind: "existing-checkout" });
  });

  it("leaves an ordinary checkout an existing-checkout", async () => {
    const f = ordinary();
    expect(await detectInstall(f.packageRoot, f.env().git, { homeDir: f.home })).toMatchObject({ kind: "existing-checkout", checkoutRoot: f.checkout });
  });

  it("refuses a reservation that is not owner-only, a repo others can write, or another owner", async () => {
    const f = clone();
    const git = f.env().git;
    const source = join(f.home, ".mono-agent", "updates", "source");
    writeClonePolicy(f);
    chmodSync(source, 0o755);
    expect(await detectInstall(f.packageRoot, git, { homeDir: f.home })).toMatchObject({ managedClone: { eligible: false } });
    expect(await effective(f)).toMatchObject({ kind: "unsupported", unsupportedReason: expect.stringContaining("managed checkout location cannot be verified") });
    chmodSync(source, 0o700);
    chmodSync(f.checkout, 0o777);
    expect((await effective(f)).kind).toBe("unsupported");
    chmodSync(f.checkout, 0o755);
    expect((await effective(f)).kind).toBe("updater-managed-clone");
    const otherUid = (process.getuid?.() ?? 0) + 1;
    expect(await classifyManagedCloneRoot(f.home, f.checkout, git, otherUid)).toMatchObject({ kind: "refused" });
  });

  it("never recognizes a symlinked reservation or checkout as the clone", async () => {
    const f = ordinary();
    const git = f.env().git;
    const updates = join(f.home, ".mono-agent", "updates");
    mkdirSync(updates, { recursive: true, mode: 0o700 });
    chmodSync(join(f.home, ".mono-agent"), 0o700);
    mkdirSync(join(updates, "source"), { mode: 0o700 });
    // `repo` is a symlink to the ordinary checkout: its CLI is still that checkout's.
    symlinkSync(f.checkout, join(updates, "source", "repo"));
    expect(await detectInstall(join(updates, "source", "repo", "packages", "app"), git, { homeDir: f.home })).toMatchObject({ kind: "existing-checkout", checkoutRoot: f.checkout });
    rmSync(join(updates, "source"), { recursive: true });
    // A symlinked container is not the reservation either.
    symlinkSync(join(f.root), join(updates, "source"));
    expect((await detectInstall(f.packageRoot, git, { homeDir: f.home })).kind).toBe("existing-checkout");
  });

  it("refuses other checkouts inside the reservation, linked worktrees and unrelated directories", async () => {
    const f = clone();
    const git = f.env().git;
    const scratch = join(f.home, ".mono-agent", "updates", "source", "scratch-op-0001");
    f.git(f.root, "clone", "-q", f.upstream, scratch);
    mkdirSync(join(scratch, "packages", "app", "dist"), { recursive: true });
    expect(await detectInstall(join(scratch, "packages", "app"), git, { homeDir: f.home })).toMatchObject({
      kind: "unsupported", unsupportedReason: expect.stringContaining("not the managed clone"),
    });
    // A linked worktree at the fixed path (its .git is a file) is not the clone.
    renameSync(f.checkout, join(f.root, "moved-clone"));
    f.git(join(f.root, "moved-clone"), "worktree", "add", "-q", "--detach", f.checkout);
    expect(await detectInstall(f.packageRoot, git, { homeDir: f.home })).toMatchObject({
      kind: "existing-checkout", managedClone: { eligible: false, reason: expect.stringContaining("not a real directory") },
    });
    writeClonePolicy(f);
    expect((await effective(f)).kind).toBe("unsupported");
    // An unrelated directory at the fixed path is no mono-agent workspace.
    rmSync(f.checkout, { recursive: true, force: true });
    mkdirSync(join(f.checkout, "packages", "app"), { recursive: true });
    writeFileSync(join(f.checkout, "packages", "app", "package.json"), `${JSON.stringify({ name: "@mono-agent/app", version: STARTING_VERSION })}\n`);
    expect((await detectInstall(f.packageRoot, git, { homeDir: f.home })).kind).toBe("unsupported");
  });
});

describe("managed clone — enrollment and status", () => {
  it("enrolls only from an approved origin and only where no policy exists", async () => {
    const f = clone();
    await expect(changeUpdatePolicy(f.env(), { channel: "nightly" })).rejects.toThrow(/cannot be enrolled: .*not a trusted mono-agent upstream/u);
    expect(() => readFileSync(join(f.home, ".mono-agent", "updates", "policy.json"))).toThrow();
    f.git(f.checkout, "remote", "set-url", "origin", DEFAULT_TRUSTED_UPSTREAMS[0]);
    const enrolled = await changeUpdatePolicy(f.env(), { channel: "nightly" });
    expect(enrolled).toMatchObject({
      enrolled: true,
      policy: { schema: "mono-agent.update-policy.v2", sourceKind: "updater-managed-clone", packageRoot: f.packageRoot, checkoutPath: f.checkout, channel: "nightly" },
    });
    // The channel of its own enrollment can change.
    expect((await changeUpdatePolicy(f.env(), { channel: "stable" })).policy.channel).toBe("stable");
  });

  it("never replaces another enrollment, and no other CLI silently replaces the clone's", async () => {
    const f = clone();
    f.git(f.checkout, "remote", "set-url", "origin", DEFAULT_TRUSTED_UPSTREAMS[0]);
    const other = ordinary();
    // An ordinary checkout enrolled in the same home.
    const ordinaryEnv = other.env({ homeDir: f.home });
    await changeUpdatePolicy(ordinaryEnv, { channel: "nightly" });
    await expect(changeUpdatePolicy(f.env(), { channel: "nightly" })).rejects.toThrow(/Use the enrolled install/u);
    const status = await readHostUpdateStatus(f.env());
    expect(status.status.enrollment).toBe("mismatch");
    expect(status.detail.enrollmentDetail).toContain(other.packageRoot);
    // A live npm enrollment is not replaced either, even at the fixed clone path.
    const npm = join(f.home, "npm", "node_modules", "@mono-agent", "app");
    mkdirSync(npm, { recursive: true });
    f.writePolicy({ schema: "mono-agent.update-policy.v2", sourceKind: "npm-install", packageRoot: npm, checkoutPath: undefined, channel: "stable", trustedUpstreams: DEFAULT_TRUSTED_UPSTREAMS });
    await expect(changeUpdatePolicy(f.env(), { channel: "nightly" })).rejects.toThrow(npm);
    rmSync(npm, { recursive: true });
    await expect(changeUpdatePolicy(f.env(), { channel: "nightly" })).resolves.toMatchObject({
      enrolled: true, policy: { sourceKind: "updater-managed-clone", packageRoot: f.packageRoot },
    });

    writeClonePolicy(f);
    await expect(changeUpdatePolicy(ordinaryEnv, { channel: "stable" })).rejects.toThrow(/enrolls the managed clone.*Use the enrolled install/u);
    const elsewhere = await readHostUpdateStatus(ordinaryEnv);
    expect(elsewhere.status.enrollment).toBe("mismatch");
    expect(elsewhere.detail.enrollmentDetail).toContain(MANAGED_CLONE_COMMAND);
    expect(elsewhere.detail.enrollmentDetail).not.toContain("re-enroll");
    expect(elsewhere.detail.controller).toEqual({
      sourceKind: "updater-managed-clone", cliPath: join(f.packageRoot, "dist", "cli.js"), command: MANAGED_CLONE_COMMAND, thisCli: false,
    });
    expect(renderUpdateReport(elsewhere)).toContain(`Controller: the managed clone. Run \`${MANAGED_CLONE_COMMAND}\` followed by the same command`);
  });

  it("keeps an ordinary enrollment of the checkout at the fixed path working as an ordinary checkout", async () => {
    const f = clone();
    // Enrolled as an ordinary checkout before the path was reserved.
    f.writePolicy({ schema: "mono-agent.update-policy.v2", sourceKind: "existing-checkout" });
    const status = await readHostUpdateStatus(f.env());
    expect(status.status).toMatchObject({ enrollment: "enrolled", install: { sourceKind: "existing-checkout" } });
    expect(status.detail.controller).toBeUndefined();
    // An explicit channel change stays an ordinary enrollment (no clone origin check).
    expect((await changeUpdatePolicy(f.env(), { channel: "stable" })).policy).toMatchObject({ sourceKind: "existing-checkout", channel: "stable", checkoutPath: f.checkout });
    f.writePolicy({ schema: "mono-agent.update-policy.v2", sourceKind: "existing-checkout" });
    const target = f.publish("feat: newer main");
    const result = await preflight(f);
    expect(result.kind).toBe("plan");
    if (result.kind === "plan") {
      expect(result.plan.sourceKind).toBeUndefined();
      expect(result.plan.targetCommit).toBe(target);
    }
    // Detached, it is refused for nightly exactly like any ordinary checkout.
    f.git(f.checkout, "checkout", "-q", "--detach");
    expect(codes(await preflight(f))).toContain("checkout-not-on-main");
  });

  it("upgrades a legacy ordinary binding of exactly the fixed-path checkout, and adopts no other", async () => {
    const f = clone();
    f.git(f.checkout, "remote", "set-url", "origin", DEFAULT_TRUSTED_UPSTREAMS[0]);
    // Written before policies named their packageRoot.
    f.writePolicy({ schema: "mono-agent.update-policy.v2", sourceKind: "existing-checkout", packageRoot: undefined });
    const legacy = await readHostUpdateStatus(f.env());
    expect(legacy.detail.enrollmentDetail).toMatch(/update status --channel/u);
    expect(legacy.detail.controller).toBeUndefined();
    expect((await changeUpdatePolicy(f.env(), { channel: "stable" })).policy).toMatchObject({
      sourceKind: "existing-checkout", packageRoot: f.packageRoot, checkoutPath: f.checkout, channel: "stable",
    });
    // Its explicit opt-outs survive the upgrade, each on its own.
    for (const optOut of [{ allowConsoleApply: false }, { autoCheck: false }] as const) {
      f.writePolicy({ schema: "mono-agent.update-policy.v2", sourceKind: "existing-checkout", packageRoot: undefined, allowConsoleApply: true, ...optOut });
      const changed = await changeUpdatePolicy(f.env(), { channel: "stable" });
      expect(changed).toMatchObject({
        enrolled: false, previousChannel: "nightly", policy: { channel: "stable", packageRoot: f.packageRoot, allowConsoleApply: true, ...optOut },
      });
    }
    // Another checkout's legacy binding is not this install's enrollment.
    const other = ordinary();
    f.writePolicy({ schema: "mono-agent.update-policy.v2", sourceKind: "existing-checkout", packageRoot: undefined, checkoutPath: other.checkout });
    const legacyElsewhere = await readHostUpdateStatus(f.env());
    expect(legacyElsewhere.detail.enrollmentDetail).toContain(other.checkout);
    expect(legacyElsewhere.detail.enrollmentDetail).toContain("Use that checkout");
    expect(legacyElsewhere.detail.enrollmentDetail).not.toContain("remove");
    expect(JSON.stringify(legacyElsewhere.status)).not.toContain(other.checkout);
    await expect(changeUpdatePolicy(f.env(), { channel: "stable" })).rejects.toThrow(other.checkout);
    expect(JSON.parse(readFileSync(updatePaths(f.home).policyPath, "utf8"))).toMatchObject({ checkoutPath: other.checkout });
  });

  it("refuses a legacy v1 policy that names the clone and requires its package binding", () => {
    const base = { sourceKind: "updater-managed-clone", checkoutPath: "/Users/example/.mono-agent/updates/source/repo", channel: "nightly", updatedAt: "2026-12-01T00:00:00.000Z" };
    expect(parseUpdatePolicy({ ...base, schema: "mono-agent.update-policy.v1", allowConsoleApply: true, packageRoot: `${base.checkoutPath}/packages/app` })).toMatch(/legacy/u);
    expect(parseUpdatePolicy({ ...base, schema: "mono-agent.update-policy.v2" })).toMatch(/packageRoot/u);
    expect(parseUpdatePolicy({ ...base, schema: "mono-agent.update-policy.v2", packageRoot: `${base.checkoutPath}/packages/app` })).toMatchObject({ sourceKind: "updater-managed-clone" });
  });

  it("checks nightly like a source checkout and shows the clone as this install's controller", async () => {
    const f = clone();
    writeClonePolicy(f);
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    const target = f.publish("feat: newer main");
    const outcome = await runHostUpdateCheck(f.env());
    expect(outcome.error).toBeNull();
    expect(outcome.report.status).toMatchObject({
      enrollment: "enrolled", install: { sourceKind: "updater-managed-clone" },
      target: { channel: "nightly", ref: "main", commit: target }, availability: { state: "available" },
    });
    expect(outcome.report.detail.controller).toMatchObject({ thisCli: true, command: MANAGED_CLONE_COMMAND });
    const text = renderUpdateReport(outcome.report);
    expect(text).toContain(`Install: managed clone ${f.checkout}`);
    expect(text).toContain("Controller: the managed clone (this CLI)");
  });
});

describe("managed clone — in-place updates", () => {
  it("builds nightly in place on main and pins the source kind in the plan", async () => {
    const f = clone();
    writeClonePolicy(f);
    const target = f.publish("feat: newer main");
    const result = await preflight(f);
    expect(result.kind).toBe("plan");
    if (result.kind !== "plan") return;
    expect(result.plan).toMatchObject({ sourceKind: "updater-managed-clone", checkoutPath: f.checkout, targetCommit: target, currentBranch: "main" });
    expect(result.plan.reattachMain).toBeUndefined();
    expect(parseApplyPlan(JSON.parse(JSON.stringify(result.plan)))).toEqual(result.plan);
    const calls: string[][] = [];
    const { result: built } = await build(f, result.plan, calls);
    expect(built).toEqual({ ok: true, built: true });
    expect(f.git(f.checkout, "rev-parse", "HEAD")).toBe(target);
    expect(f.git(f.checkout, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
  });

  it("refuses a plan whose clone policy or private layout changed before the build", async () => {
    const f = clone();
    writeClonePolicy(f);
    f.publish("feat: newer main");
    const result = await preflight(f);
    if (result.kind !== "plan") throw new Error("expected a plan");
    const paths = updatePaths(f.home);
    const git = f.env().git!;
    expect(await reproveApplyPlan(git, paths, result.plan)).toBeUndefined();
    chmodSync(join(f.home, ".mono-agent", "updates", "source"), 0o750);
    expect(await reproveApplyPlan(git, paths, result.plan)).toMatch(/managed checkout location cannot be verified/u);
    chmodSync(join(f.home, ".mono-agent", "updates", "source"), 0o700);
    // An ordinary checkout policy no longer authorizes a clone plan.
    f.writePolicy({ schema: "mono-agent.update-policy.v2" });
    expect(await reproveApplyPlan(git, paths, result.plan)).toMatch(/policy changed/u);
  });

  it("stable builds the registry release at its exact trusted tag, forward only", async () => {
    const f = clone();
    writeClonePolicy(f, "stable");
    const tagCommit = release(f, "0.28.0");
    const result = await preflight(f, "0.28.0");
    expect(result.kind).toBe("plan");
    if (result.kind !== "plan") return;
    expect(result.plan).toMatchObject({ sourceKind: "updater-managed-clone", channel: "stable", targetCommit: tagCommit, targetVersion: "0.28.0" });
    await build(f, result.plan);
    await clearUpdateHold(updatePaths(f.home), result.plan.operationId);
    expect(f.git(f.checkout, "rev-parse", "HEAD")).toBe(tagCommit);
    expect(() => f.git(f.checkout, "symbolic-ref", "-q", "HEAD")).toThrow();
    // A later release tag that declares a lower version is never a target, although it descends.
    release(f, "0.27.5");
    expect(codes(await preflight(f, "0.27.5"))).toEqual(["stable-downgrade"]);
  });

  it("reattaches a detached release to nightly main without visiting an older tree", async () => {
    const f = clone();
    const tagCommit = release(f, "0.28.0");
    detachAtRelease(f, tagCommit);
    const oldMain = f.git(f.checkout, "rev-parse", "refs/heads/main");
    const target = f.publish("feat: after the release");
    writeClonePolicy(f, "nightly");
    const result = await preflight(f);
    expect(result.kind).toBe("plan");
    if (result.kind !== "plan") return;
    expect(result.plan).toMatchObject({ currentBranch: null, currentCommit: tagCommit, targetCommit: target, reattachMain: { from: oldMain } });
    expect(parseApplyPlan(JSON.parse(JSON.stringify(result.plan)))).toEqual(result.plan);
    const { result: built, journal } = await build(f, result.plan);
    expect(built).toEqual({ ok: true, built: true });
    expect(f.git(f.checkout, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(f.git(f.checkout, "rev-parse", "refs/heads/main")).toBe(target);
    expect(f.git(f.checkout, "rev-parse", "HEAD")).toBe(target);
    // The checkout moved once, straight from the release to the target (one checkout phase).
    expect(journal().phases.filter((phase) => phase.name === "build:checkout")).toHaveLength(1);
    // HEAD went from the release straight to the target (the older local main was never checked out).
    expect(oldMain).not.toBe(tagCommit);
    const positions = f.git(f.checkout, "reflog", "--format=%H", "HEAD").split("\n");
    const sinceRelease = positions.slice(0, positions.indexOf(tagCommit));
    expect(sinceRelease.length).toBeGreaterThan(0);
    expect(new Set(sinceRelease)).toEqual(new Set([target]));
  });

  it("creates local main at the target when the detached clone has none", async () => {
    const f = clone();
    const tagCommit = release(f, "0.28.0");
    detachAtRelease(f, tagCommit);
    f.git(f.checkout, "branch", "-q", "-D", "main");
    const target = f.publish("feat: after the release");
    writeClonePolicy(f, "nightly");
    const result = await preflight(f);
    expect(result).toMatchObject({ kind: "plan", plan: { reattachMain: { from: null }, targetCommit: target } });
    if (result.kind !== "plan") return;
    expect((await build(f, result.plan)).result).toEqual({ ok: true, built: true });
    expect(f.git(f.checkout, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(f.git(f.checkout, "rev-parse", "HEAD")).toBe(target);
  });

  it("publishes main for a same-SHA branch-only move instead of reporting nothing to do", async () => {
    const f = clone();
    const tagCommit = release(f, "0.28.0");
    detachAtRelease(f, tagCommit);
    writeClonePolicy(f, "nightly");
    const result = await preflight(f);
    expect(result.kind).toBe("already-built");
    if (result.kind !== "already-built") return;
    expect(result.plan).toMatchObject({ targetCommit: tagCommit, reattachMain: { from: f.git(f.checkout, "rev-parse", "refs/heads/main") } });
    expect(result.restart).toEqual([]);
    expect(applyHasNothingToDo(result)).toBe(false);
    const calls: string[][] = [];
    const { result: built } = await build(f, result.plan, calls);
    await clearUpdateHold(updatePaths(f.home), result.plan.operationId);
    expect(built).toEqual({ ok: true, built: false });
    expect(calls).toEqual([]);
    expect(f.git(f.checkout, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(f.git(f.checkout, "rev-parse", "refs/heads/main")).toBe(tagCommit);
    // Now on main at the target: nothing to do.
    const again = await preflight(f);
    expect(again.kind === "already-built" && applyHasNothingToDo(again)).toBe(true);
  });

  it("refuses a reattach when local main moved after the preflight", async () => {
    const f = clone();
    const tagCommit = release(f, "0.28.0");
    detachAtRelease(f, tagCommit);
    f.publish("feat: after the release");
    writeClonePolicy(f, "nightly");
    const result = await preflight(f);
    if (result.kind !== "plan") throw new Error("expected a plan");
    f.git(f.checkout, "update-ref", "refs/heads/main", f.git(f.checkout, "rev-parse", "refs/mono-agent-update/apply/main"));
    const { result: built } = await build(f, result.plan);
    expect(built).toMatchObject({ ok: false, step: "verify-plan", detail: expect.stringContaining("local main moved") });
    expect(f.git(f.checkout, "rev-parse", "HEAD")).toBe(tagCommit);
  });

  it("reattaches only from a verified release whose history fast-forwards", async () => {
    const f = clone();
    writeClonePolicy(f, "nightly");
    // Detached at a local commit that is neither a release nor local main.
    f.git(f.checkout, "checkout", "-q", "--detach");
    f.commitIn(f.checkout, "local: detached work");
    f.publish("feat: newer main");
    // The release proof's own cause is reported: here no upstream tag for the declared version.
    const notRelease = await preflight(f);
    expect(notRelease).toMatchObject({ kind: "refused", refusals: [{
      code: "checkout-not-at-release", message: expect.stringContaining(`could not be matched to the upstream release v${STARTING_VERSION}`),
    }] });
    // Detached exactly at local main, which is no release, is refused the same way.
    f.git(f.checkout, "checkout", "-q", "--detach", "main");
    expect(codes(await preflight(f))).toEqual(["checkout-not-at-release"]);
    f.git(f.checkout, "checkout", "-q", "main");
    // A verified release, but local main carries unpublished work.
    const tagCommit = release(f, "0.28.0");
    f.git(f.checkout, "fetch", "-q", "--no-tags", "origin", "main");
    f.git(f.checkout, "checkout", "-q", "main");
    f.commitIn(f.checkout, "local: unpublished work");
    f.git(f.checkout, "checkout", "-q", "--detach", tagCommit);
    expect(codes(await preflight(f))).toEqual(["not-fast-forward"]);
  });

  it("refuses a symbolic local main, in the preflight and again under the build lock", async () => {
    const f = clone();
    const tagCommit = release(f, "0.28.0");
    detachAtRelease(f, tagCommit);
    f.publish("feat: after the release");
    writeClonePolicy(f, "nightly");
    const result = await preflight(f);
    if (result.kind !== "plan") throw new Error("expected a plan");
    // `main` becomes a symbolic ref to another branch: advancing it would move that branch.
    f.git(f.checkout, "branch", "-q", "other", "refs/heads/main");
    f.git(f.checkout, "symbolic-ref", "refs/heads/main", "refs/heads/other");
    expect(codes(await preflight(f))).toEqual(["checkout-unsupported-layout"]);
    const { result: built } = await build(f, result.plan);
    expect(built).toMatchObject({ ok: false, step: "verify-plan", detail: expect.stringContaining("symbolic ref") });
    expect(f.git(f.checkout, "rev-parse", "HEAD")).toBe(tagCommit);
  });

  it("never reattaches to a nightly main that declares a lower app version, re-proven on the pinned commits", async () => {
    const f = clone();
    const tagCommit = release(f, "0.28.0");
    detachAtRelease(f, tagCommit);
    writeClonePolicy(f, "nightly");
    const ok = f.publish("feat: after the release");
    const result = await preflight(f);
    if (result.kind !== "plan") throw new Error("expected a plan");
    const lower = f.publish("chore: lower version", { "packages/app/package.json": `${JSON.stringify({ name: "@mono-agent/app", version: "0.27.5" })}\n` });
    expect(codes(await preflight(f))).toEqual(["version-downgrade"]);
    // The runner compares the pinned commits themselves.
    f.git(f.checkout, "fetch", "-q", "--no-tags", "origin", "main");
    const git = f.env().git!;
    expect(await reproveApplyPlan(git, updatePaths(f.home), result.plan)).toBeUndefined();
    expect(result.plan.targetCommit).toBe(ok);
    expect(await reproveApplyPlan(git, updatePaths(f.home), { ...result.plan, targetCommit: lower })).toMatch(/lower than the detached release 0\.28\.0/u);
    // An unreadable version is refused, not compared.
    const unreadable = f.publish("chore: drop the version", { "packages/app/package.json": "{}\n" });
    f.git(f.checkout, "fetch", "-q", "--no-tags", "origin", "main");
    expect(await reproveApplyPlan(git, updatePaths(f.home), { ...result.plan, targetCommit: unreadable })).toMatch(/could not be read/u);
  });

  it("refuses a reattach while the clone has another worktree, in the preflight and again under the build lock", async () => {
    const f = clone();
    const tagCommit = release(f, "0.28.0");
    detachAtRelease(f, tagCommit);
    f.publish("feat: after the release");
    writeClonePolicy(f, "nightly");
    const result = await preflight(f);
    if (result.kind !== "plan") throw new Error("expected a plan");
    // The owner adds a linked worktree on main while the clone is detached.
    const readiness = async () => (await readHostUpdateStatus(f.env({ platform: "darwin" }), { readiness: {
      guiDomain: async () => true, freeBytes: async () => ({ device: "1", free: 100 * 1024 ** 3 }), forecastPnpm: async (pin) => ({ kind: "host", version: pin.version }),
    } })).detail.readiness?.blockers.map((blocker) => blocker.code);
    expect(await readiness()).not.toContain("checkout-unsupported-layout");
    const linked = join(f.root, "linked");
    f.git(f.checkout, "worktree", "add", "-q", linked, "main");
    expect(codes(await preflight(f))).toEqual(["checkout-unsupported-layout"]);
    // Status's readiness shares the local reattach layout check (no upstream needed).
    expect(await readiness()).toContain("checkout-unsupported-layout");
    const { result: built } = await build(f, result.plan);
    expect(built).toMatchObject({ ok: false, step: "verify-plan", detail: expect.stringContaining("another worktree") });
    expect(f.git(f.checkout, "rev-parse", "HEAD")).toBe(tagCommit);
    expect(() => f.git(f.checkout, "symbolic-ref", "-q", "HEAD")).toThrow();
    expect(f.git(linked, "rev-parse", "HEAD")).toBe(result.plan.reattachMain!.from);
  });

  it("leaves an interrupted reattach as an ordinary nightly checkout, rebuilt by hand", async () => {
    const f = clone();
    const tagCommit = release(f, "0.28.0");
    detachAtRelease(f, tagCommit);
    const first = f.publish("feat: first nightly");
    writeClonePolicy(f, "nightly");
    const result = await preflight(f);
    if (result.kind !== "plan") throw new Error("expected a plan");
    // The runner stops right after attaching (here: the install fails), before the build is attested.
    let journal = runningJournal(result.plan);
    const stopped = await runApplyBuild({
      paths: updatePaths(f.home), plan: result.plan, now: () => new Date("2026-11-28T10:01:00.000Z"), git: f.env().git!,
      run: async () => ({ code: 1, stdout: "", stderr: "interrupted", timedOut: false, truncated: false }),
      drain: async () => true, mutate: async (change) => (journal = change(journal)), homeDir: f.home,
    });
    expect(stopped).toMatchObject({ ok: false, step: "install" });
    await clearUpdateHold(updatePaths(f.home), result.plan.operationId);
    expect(f.git(f.checkout, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(f.git(f.checkout, "rev-parse", "HEAD")).toBe(first);
    // Without an attested build no runner is launched; the owner gets the rebuild instruction.
    expect(await runnerSourceRefusal(f.checkout)).toMatchObject({ reason: "unattested", detail: expect.stringContaining("pnpm install --frozen-lockfile && pnpm run build") });
    // Once rebuilt, the next update is an ordinary nightly fast-forward on main.
    f.writeMarker(first);
    const second = f.publish("feat: second nightly");
    const next = await preflight(f);
    expect(next).toMatchObject({ kind: "plan", plan: { currentBranch: "main", currentCommit: first, targetCommit: second } });
    if (next.kind === "plan") expect(next.plan.reattachMain).toBeUndefined();
  });

  it("re-proves the clone's own git directory under the build lock, after the drain", async () => {
    const f = clone();
    writeClonePolicy(f);
    f.publish("feat: newer main");
    const result = await preflight(f);
    if (result.kind !== "plan") throw new Error("expected a plan");
    const before = f.git(f.checkout, "rev-parse", "HEAD");
    // A compatible object and ref store elsewhere; during the drain .git/commondir is pointed at it.
    const elsewhere = join(f.root, "elsewhere.git");
    f.git(f.root, "clone", "-q", "--bare", f.checkout, elsewhere);
    // One cohort agent, so the runner drains (its helper's lifecycle lock) between the proofs.
    const plan: ApplyPlan = { ...result.plan, cohort: [{ id: "svc_atlas", kind: "agent", label: "com.mono-agent.atlas-0123abcd", helperSourceGuard: true }] };
    const { result: built } = await build(f, plan, [], {
      drain: async () => { writeFileSync(join(f.checkout, ".git", "commondir"), `${elsewhere}\n`); return true; },
    });
    expect(built).toMatchObject({ ok: false, step: "verify-plan", detail: expect.stringContaining("managed checkout location cannot be verified") });
    rmSync(join(f.checkout, ".git", "commondir"));
    expect(f.git(f.checkout, "rev-parse", "HEAD")).toBe(before);
    expect(f.git(elsewhere, "rev-parse", "refs/heads/main")).toBe(before);
  });

  it("points another checkout's update at the clone under a clone policy", async () => {
    const f = clone();
    writeClonePolicy(f);
    const other = ordinary();
    const result = await runApplyPreflight({
      env: other.env({ platform: "darwin", homeDir: f.home }), operationId: "op-0123456789", resolveTools: async () => TOOLS,
      freeBytes: async () => ({ device: "1", free: 100 * 1024 ** 3 }), guiDomain: async () => true,
    });
    expect(result).toMatchObject({ kind: "refused", refusals: expect.arrayContaining([
      expect.objectContaining({ code: "policy-mismatch", message: expect.stringContaining(MANAGED_CLONE_COMMAND) }),
    ]) });
  });

  it("keeps the ordinary checkout's detached-nightly refusal", async () => {
    const f = ordinary();
    const tagCommit = release(f, "0.28.0");
    detachAtRelease(f, tagCommit);
    f.publish("feat: after the release");
    f.writePolicy({ channel: "nightly" });
    expect(codes(await preflight(f))).toEqual(["checkout-not-on-main"]);
  });
});

describe("managed clone — plan schema", () => {
  it("keeps ordinary plans readable and rejects a reattach outside the clone", () => {
    const plan: ApplyPlan = {
      schema: "mono-agent.update-apply-plan.v1", operationId: "op-0123456789", checkoutPath: "/Users/example/src/mono-agent",
      checkoutIdentity: { root: "1:2", gitDir: "1:3" }, controllerCli: "/Users/example/src/mono-agent/packages/app/dist/cli.js", channel: "nightly",
      targetCommit: "c".repeat(40), currentCommit: "b".repeat(40), currentBranch: "main", alreadyBuilt: false, tools: TOOLS,
      cohort: [], managedElsewhere: [], notRunning: [], selection: { agents: "all", console: true },
    };
    expect(parseApplyPlan(plan)).toEqual(plan);
    expect(parseApplyPlan({ ...plan, sourceKind: "existing-checkout" })).toMatch(/source kind/u);
    expect(parseApplyPlan({ ...plan, currentBranch: null, reattachMain: { from: null } })).toMatch(/reattach/u);
    expect(parseApplyPlan({ ...plan, sourceKind: "updater-managed-clone", currentBranch: null, reattachMain: { from: null } })).toMatchObject({ reattachMain: { from: null } });
    expect(parseApplyPlan({ ...plan, sourceKind: "updater-managed-clone", currentBranch: "main", reattachMain: { from: null } })).toMatch(/reattach/u);
  });
});

describe("managed clone — fixed lifecycle refusal", () => {
  it("names the clone's command exactly", () => {
    expect(MANAGED_CLONE_LIFECYCLE_REFUSAL).toBe(
      "This service is controlled by the managed clone. Use `node \"$HOME/.mono-agent/updates/source/repo/packages/app/dist/cli.js\"` followed by the same command.",
    );
  });

  it("shows no clone controller on an ordinary host", async () => {
    const f = ordinary();
    f.writePolicy({ channel: "nightly" });
    const report = await readHostUpdateStatus(f.env());
    expect(report.status.enrollment).toBe("enrolled");
    expect(report.detail.controller).toBeUndefined();
    expect(renderUpdateReport(report)).not.toContain("Controller:");
  });

  it("names no controller for a clone policy that does not bind the fixed path, as the lifecycle guard ignores it", async () => {
    const f = ordinary();
    // Structurally valid, but naming this ordinary checkout instead of ~/.mono-agent/updates/source/repo.
    f.writePolicy({ schema: "mono-agent.update-policy.v2", sourceKind: "updater-managed-clone" });
    const report = await readHostUpdateStatus(f.env());
    expect(report.detail.controller).toBeUndefined();
    expect(renderUpdateReport(report)).not.toContain("Controller:");
  });
});
