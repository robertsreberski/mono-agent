import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { toWebHostUpdateStatus } from "../service/update/console-adapter.js";
import { changeUpdatePolicy, readHostUpdateStatus, runHostUpdateCheck } from "../service/update/host-update.js";
import { ensurePrivateUpdatesDirectory, updatePaths, withUpdateLock } from "../service/update/policy.js";
import {
  checkoutSnapshot,
  createUpdateFixture,
  fakeMetadata,
  recordingGit,
  STARTING_VERSION,
} from "./fixtures/update-check-fixture.js";
import type { FakeMetadataCalls, UpdateFixture } from "./fixtures/update-check-fixture.js";

const fixtures: UpdateFixture[] = [];
function fixture(): UpdateFixture {
  const created = createUpdateFixture();
  fixtures.push(created);
  return created;
}
afterEach(() => {
  for (const created of fixtures.splice(0)) created.cleanup();
});

function fetchUnrelatedShallowRef(f: UpdateFixture): { path: string; contents: string } {
  const unrelated = join(f.root, "unrelated");
  mkdirSync(unrelated);
  f.git(unrelated, "init", "-q");
  f.commitIn(unrelated, "chore: unrelated root");
  const tip = f.commitIn(unrelated, "chore: unrelated tip");
  f.git(f.checkout, "fetch", "-q", "--depth=1", "--no-write-fetch-head", `file://${unrelated}`, "main:refs/heads/unrelated");
  const path = join(f.checkout, ".git", "shallow");
  const contents = `${tip}\n`;
  expect(readFileSync(path, "utf8")).toBe(contents);
  return { path, contents };
}

describe("update check — nightly on a source checkout", () => {
  it.each([
    ["equal", "up-to-date", undefined],
    ["behind", "available", undefined],
    ["ahead", "not-available", "installed_ahead"],
    ["unknown", "unknown", "build_commit_unknown"],
  ])("reports %s with an unrelated shallow ref", async (relation, state, reason) => {
    const f = fixture();
    f.writePolicy();
    const base = f.git(f.checkout, "rev-parse", "HEAD");
    if (relation === "behind") f.publish("feat: upstream change");
    const built = relation === "ahead" ? f.commitIn(f.checkout, "wip: local only")
      : relation === "unknown" ? "f".repeat(40) : base;
    f.writeMarker(built);
    const shallow = fetchUnrelatedShallowRef(f);
    const calls: string[][] = [];
    const env = f.env();

    const outcome = await runHostUpdateCheck({ ...env, git: recordingGit(env.git!, calls) });
    expect(outcome.error).toBeNull();
    expect(outcome.report.status).toMatchObject({ relation, availability: { state, ...(reason === undefined ? {} : { reason }) } });
    expect(calls.filter((args) => args[0] === "fetch")).toHaveLength(1);
    expect(readFileSync(shallow.path, "utf8")).toBe(shallow.contents);
  });

  it("reports same-version SHA drift as behind, with the exact bounded commit range", async () => {
    const f = fixture();
    const built = f.git(f.checkout, "rev-parse", "HEAD");
    f.writeMarker(built);
    f.writePolicy();
    f.publish("fix: tighten retry budget");
    const tip = f.publish("feat: \u001b[31mcolourful\u001b[0m subject\u202e");

    const outcome = await runHostUpdateCheck(f.env());
    expect(outcome.error).toBeNull();
    const status = outcome.report.status;
    expect(status.install.packageVersion).toBe(STARTING_VERSION);
    expect(status.target).toEqual({ channel: "nightly", ref: "main", commit: tip });
    expect(status.relation).toBe("behind");
    expect(status.availability).toEqual({ state: "available" });
    expect(status.rollout.targetBuilt).toBe(false);
    expect(status.changes).toMatchObject({ kind: "commits", from: built, to: tip, total: 2, truncated: false });
    const subjects = status.changes?.kind === "commits" ? status.changes.commits.map((commit) => commit.subject) : [];
    expect(subjects).toEqual(["feat: colourful subject", "fix: tighten retry budget"]);
    expect(status.stale).toBe(false);
    expect(status.lastCheckedAt).not.toBeNull();
  });

  it("lists what the target brings from both CHANGELOGs, leaving out entries that only moved into a release", async () => {
    const f = fixture();
    const changelog = (unreleased: readonly string[], released: readonly string[] = []) => [
      "# Changelog", "", "## Unreleased", "", ...unreleased.map((entry) => `- ${entry}`), "",
      ...(released.length === 0 ? [] : ["## 0.28.0 — Garden release (2026-11-27)", "", ...released.map((entry) => `- ${entry}`), ""]),
      `## ${STARTING_VERSION} — Fixture baseline (2026-11-16)`, "", "- Baseline release used by the update-check fixture.", "",
    ].join("\n");
    f.commitIn(f.work, "docs: unreleased garden view", { "CHANGELOG.md": changelog(["Add the garden view for\n  Morgan's example plots."]) });
    f.git(f.work, "push", "-q", "origin", "main");
    f.git(f.checkout, "pull", "-q", "--ff-only");
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy();
    // The release moves the installed entry into its section and adds two new ones.
    f.publish("release: 0.28.0", { "CHANGELOG.md": changelog(["Fix the compass \u001b[31mneedle\u001b[0m."],
      ["Add the garden view for Morgan's example plots.", "Keep **watering** reminders quiet at night."]) });
    const status = (await runHostUpdateCheck(f.env())).report.status;
    expect(status.availability).toEqual({ state: "available" });
    expect(status.highlights).toEqual({ truncated: false, releases: [
      { version: "unreleased", entries: ["Fix the compass needle."] },
      { version: "0.28.0", entries: ["Keep **watering** reminders quiet at night."] },
    ] });
    // Nightly counts commits from the range; the release distance comes from the target's CHANGELOG headings.
    expect(status.behind).toEqual({ releases: 1 });
    expect(toWebHostUpdateStatus(status)).toMatchObject({ behind: { releases: 1 }, highlights: status.highlights });
  });

  it("falls back to the attested build's own version, never the working tree's, when the build has no CHANGELOG", async () => {
    const f = fixture();
    // The attested build has no CHANGELOG.md.
    f.git(f.work, "rm", "-q", "CHANGELOG.md");
    f.git(f.work, "commit", "-q", "-m", "docs: drop the changelog");
    f.git(f.work, "push", "-q", "origin", "main");
    f.git(f.checkout, "pull", "-q", "--ff-only");
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy();
    // The 0.28.0 release is pulled into the checkout, but not built.
    f.publish("release: 0.28.0", {
      "packages/app/package.json": `${JSON.stringify({ name: "@mono-agent/app", version: "0.28.0" })}\n`,
      "CHANGELOG.md": `# Changelog\n\n## Unreleased\n\n- Add the juniper sync.\n\n## 0.28.0 — Orbit (2026-11-27)\n\n- Add orbit views.\n\n## ${STARTING_VERSION} — Fixture baseline (2026-11-16)\n\n- Baseline release used by the update-check fixture.\n`,
    });
    f.git(f.checkout, "pull", "-q", "--ff-only");
    const status = (await runHostUpdateCheck(f.env())).report.status;
    expect(status.install.packageVersion).toBe("0.28.0");
    expect(status.availability).toEqual({ state: "available" });
    // The build is 0.27.1: the 0.28.0 entries are new to it.
    expect(status.highlights).toEqual({ truncated: false, releases: [
      { version: "unreleased", entries: ["Add the juniper sync."] },
      { version: "0.28.0", entries: ["Add orbit views."] },
    ] });
    expect(status.behind).toEqual({ releases: 1 });
  });

  it("caps the listed commits and reports truncation", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy();
    for (let index = 0; index < 55; index += 1) f.commitIn(f.work, `chore: step ${String(index)}`);
    f.git(f.work, "push", "-q", "origin", "main");
    const status = (await runHostUpdateCheck(f.env())).report.status;
    expect(status.changes).toMatchObject({ kind: "commits", total: 55, truncated: true });
    expect(status.changes?.kind === "commits" ? status.changes.commits.length : 0).toBe(50);
  });

  it("reports equal as up to date with the target already built", async () => {
    const f = fixture();
    f.publish("feat: newest");
    f.git(f.checkout, "pull", "-q", "--ff-only");
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy();
    const status = (await runHostUpdateCheck(f.env())).report.status;
    expect(status.relation).toBe("equal");
    expect(status.availability).toEqual({ state: "up-to-date" });
    expect(status.changes).toEqual({ kind: "none" });
    expect(status.rollout).toEqual({
      targetBuilt: true,
      restart: { state: "on_target", ownedRunning: 0, onTarget: 0, needsRestart: 0, unknown: 0 },
    });
  });

  it("reports an unpublished local build as ahead", async () => {
    const f = fixture();
    f.writePolicy();
    f.writeMarker(f.commitIn(f.checkout, "wip: local only"));
    const status = (await runHostUpdateCheck(f.env())).report.status;
    expect(status.relation).toBe("ahead");
    expect(status.availability).toMatchObject({ state: "not-available", reason: "installed_ahead" });
  });

  it("reports a diverged build", async () => {
    const f = fixture();
    f.writePolicy();
    f.writeMarker(f.commitIn(f.checkout, "wip: local only"));
    f.publish("feat: upstream moved on");
    const status = (await runHostUpdateCheck(f.env())).report.status;
    expect(status.relation).toBe("diverged");
    expect(status.availability).toMatchObject({ state: "not-available", reason: "diverged" });
    expect(status.changes?.kind).toBe("unavailable");
  });

  it("does not compare a dirty build", async () => {
    const f = fixture();
    f.writePolicy();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"), "dirty");
    f.publish("feat: newer");
    const status = (await runHostUpdateCheck(f.env())).report.status;
    expect(status.install.build).toMatchObject({ state: "attested", sourceState: "dirty" });
    expect(status.relation).toBe("dirty");
    expect(status.availability).toMatchObject({ state: "unknown", reason: "dirty_build" });
  });

  it("treats a missing or malformed provenance marker as unattested", async () => {
    const f = fixture();
    f.writePolicy();
    let status = (await runHostUpdateCheck(f.env())).report.status;
    expect(status.install.build).toEqual({ state: "unattested", reason: "missing" });
    expect(status.relation).toBe("unattested");
    expect(status.availability).toMatchObject({ state: "unknown", reason: "unattested_build" });

    writeFileSync(join(f.checkout, ".mono-agent-build.json"), "{\"schemaVersion\":2}\n", { mode: 0o600 });
    status = (await readHostUpdateStatus(f.env())).status;
    expect(status.install.build).toEqual({ state: "unattested", reason: "malformed" });
    expect(status.staleReason).toBe("install_changed");
  });

  it("refuses an origin that is not a trusted upstream, before fetching", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy();
    f.git(f.checkout, "remote", "set-url", "origin", "https://example.invalid/someone-else/fork.git");
    const calls: string[][] = [];
    const env = f.env();
    const outcome = await runHostUpdateCheck({ ...env, git: recordingGit(env.git!, calls) });
    expect(outcome.error).toMatchObject({ code: "upstream_untrusted" });
    expect(outcome.error?.message).not.toContain("example.invalid");
    expect(outcome.errorDetail).toContain("https://example.invalid");
    expect(outcome.errorDetail).not.toContain("fork");
    expect(calls.some((args) => args.includes("fetch"))).toBe(false);
    expect(f.git(f.checkout, "for-each-ref", "refs/mono-agent-update/")).toBe("");
  });

  it("leaves HEAD, branches, tags, index and worktree byte-identical", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy();
    f.git(f.checkout, "tag", "local-tag");
    f.git(f.checkout, "branch", "feature/local");
    f.publish("feat: upstream change");
    f.git(f.work, "tag", "v9.9.9");
    f.git(f.work, "push", "-q", "origin", "v9.9.9");
    const before = checkoutSnapshot(f);

    expect((await runHostUpdateCheck(f.env())).error).toBeNull();
    expect((await runHostUpdateCheck(f.env())).error).toBeNull();
    expect(checkoutSnapshot(f)).toEqual(before);
    // Only private refs were added: no upstream tag, no remote-tracking update.
    expect(f.git(f.checkout, "for-each-ref", "--format=%(refname)", "refs/mono-agent-update/")).toBe("refs/mono-agent-update/main");
    expect(f.git(f.checkout, "tag", "--list")).toBe("local-tag");
  });

  it.each([
    ["fetch.prune and fetch.pruneTags", [["fetch.prune", "true"], ["fetch.pruneTags", "true"]]],
    ["remote.origin prune settings and a redirecting refmap", [
      ["remote.origin.prune", "true"],
      ["remote.origin.pruneTags", "true"],
      ["remote.origin.tagOpt", "--tags"],
      ["fetch.prune", "true"],
      ["fetch.pruneTags", "true"],
    ]],
  ])("keeps every real ref byte-identical with %s enabled in the checkout", async (_label, settings) => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy();
    for (const [key, value] of settings as [string, string][]) f.git(f.checkout, "config", key, value);
    // A refmap that would mirror every upstream ref (and tag) into local namespaces.
    f.git(f.checkout, "config", "--add", "remote.origin.fetch", "+refs/heads/*:refs/heads/mirror/*");
    f.git(f.checkout, "config", "--add", "remote.origin.fetch", "+refs/tags/*:refs/tags/*");
    f.git(f.checkout, "tag", "local-only-tag");
    f.git(f.checkout, "branch", "feature/local");
    f.publish("feat: upstream change");
    f.git(f.work, "tag", "v9.9.9");
    f.git(f.work, "push", "-q", "origin", "v9.9.9");
    const before = checkoutSnapshot(f);

    expect((await runHostUpdateCheck(f.env())).error).toBeNull();
    expect((await runHostUpdateCheck(f.env())).error).toBeNull();
    expect(checkoutSnapshot(f)).toEqual(before);
    expect(f.git(f.checkout, "for-each-ref", "--format=%(refname)", "refs/mono-agent-update/")).toBe("refs/mono-agent-update/main");
    expect(f.git(f.checkout, "tag", "--list")).toBe("local-only-tag");
  });

  it("status never fetches or calls the registry", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy({ channel: "stable" });
    const calls: string[][] = [];
    const counts: FakeMetadataCalls = { latest: 0, notes: 0 };
    const env = f.env({ metadata: fakeMetadata({ latest: "0.28.0", calls: counts }) });
    const report = await readHostUpdateStatus({ ...env, git: recordingGit(env.git!, calls) });
    expect(report.status.staleReason).toBe("never_checked");
    // Only local reads: detection, origin URL and insteadOf expansion (no connection).
    expect(calls.map((args) => args[0])).toEqual(["rev-parse", "config", "ls-remote"]);
    expect(calls[2]).toContain("--get-url");
    expect(counts).toEqual({ latest: 0, notes: 0 });
  });
});

describe("update check — transport and history hardening", () => {
  it("refuses an approved endpoint the checkout rewrites with url.*.insteadOf", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy();
    f.git(f.checkout, "config", `url.${join(f.root, "elsewhere.git")}.insteadOf`, f.upstream);
    const calls: string[][] = [];
    const env = f.env();
    const outcome = await runHostUpdateCheck({ ...env, git: recordingGit(env.git!, calls) });
    expect(outcome.error).toMatchObject({ code: "upstream_untrusted" });
    expect(outcome.errorDetail).toContain("insteadOf");
    expect(calls.some((args) => args.includes("fetch"))).toBe(false);
  });

  it("ignores global git config (a global insteadOf cannot redirect the fetch)", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy();
    const tip = f.publish("feat: newer");
    writeFileSync(join(f.home, ".gitconfig"), `[url "${join(f.root, "elsewhere.git")}"]\n\tinsteadOf = ${f.upstream}\n`);
    const outcome = await runHostUpdateCheck(f.env());
    expect(outcome.error).toBeNull();
    expect(outcome.report.status.target?.commit).toBe(tip);
  });

  it("fetches the approved trusted entry, not the raw origin spelling", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy();
    f.git(f.checkout, "remote", "set-url", "origin", `file://${f.upstream}`);
    const calls: string[][] = [];
    const env = f.env();
    expect((await runHostUpdateCheck({ ...env, git: recordingGit(env.git!, calls) })).error).toBeNull();
    const fetch = calls.find((args) => args[0] === "fetch")!;
    expect(fetch).toContain(f.upstream);
    expect(fetch).not.toContain(`file://${f.upstream}`);
  });

  it("ignores replace refs when deciding ancestry", async () => {
    const f = fixture();
    f.writePolicy();
    const local = f.commitIn(f.checkout, "wip: local only");
    f.writeMarker(local);
    const tip = f.publish("feat: upstream moved on");
    expect((await runHostUpdateCheck(f.env())).report.status.relation).toBe("diverged");
    // A replacement claiming the upstream tip descends from the local build must not count.
    f.git(f.checkout, "replace", "--graft", tip, local);
    expect(f.git(f.checkout, "merge-base", "--is-ancestor", local, tip)).toBe("");
    const status = (await runHostUpdateCheck(f.env())).report.status;
    expect(status.relation).toBe("diverged");
    expect(status.availability).toMatchObject({ state: "not-available", reason: "diverged" });
  });

  it("reports shallow history as unknown instead of an ancestry answer", async () => {
    const f = fixture();
    f.writePolicy();
    const built = f.publish("feat: second");
    f.git(f.checkout, "pull", "-q", "--ff-only");
    f.writeMarker(built);
    f.publish("feat: third");
    const shallowPath = join(f.checkout, ".git", "shallow");
    writeFileSync(shallowPath, `${built}\n`);
    expect(f.git(f.checkout, "rev-parse", "--is-shallow-repository")).toBe("true");
    const status = (await runHostUpdateCheck(f.env())).report.status;
    expect(status.relation).toBe("unknown");
    expect(status.availability).toMatchObject({ state: "unknown", reason: "history_incomplete" });
    expect(readFileSync(shallowPath, "utf8")).toBe(`${built}\n`);
  });

  it("reports incomplete history when a boundary is reachable only from the built commit", async () => {
    const f = fixture();
    f.writePolicy();
    const boundary = f.commitIn(f.checkout, "wip: local history boundary");
    f.writeMarker(f.commitIn(f.checkout, "wip: local build"));
    const shallowPath = join(f.checkout, ".git", "shallow");
    writeFileSync(shallowPath, `${boundary}\n`);

    const outcome = await runHostUpdateCheck(f.env());
    expect(outcome.error).toBeNull();
    expect(outcome.report.status).toMatchObject({ relation: "unknown", availability: { state: "unknown", reason: "history_incomplete" } });
    expect(readFileSync(shallowPath, "utf8")).toBe(`${boundary}\n`);
  });

  it("checks shallow boundaries in a linked worktree's common Git dir", async () => {
    const f = fixture();
    const built = f.publish("feat: linked checkout build");
    f.git(f.checkout, "pull", "-q", "--ff-only");
    const linked = join(f.root, "linked");
    f.git(f.checkout, "worktree", "add", "--detach", "-q", linked);
    f.writeMarker(built);
    copyFileSync(join(f.checkout, ".mono-agent-build.json"), join(linked, ".mono-agent-build.json"));
    const packageRoot = join(linked, "packages", "app");
    f.writePolicy({ checkoutPath: linked, packageRoot });
    const shallowPath = join(f.checkout, ".git", "shallow");
    writeFileSync(shallowPath, `${built}\n`);

    const outcome = await runHostUpdateCheck(f.env({ packageRoot }));
    expect(outcome.error).toBeNull();
    expect(outcome.report.status).toMatchObject({ relation: "unknown", availability: { state: "unknown", reason: "history_incomplete" } });
    expect(readFileSync(shallowPath, "utf8")).toBe(`${built}\n`);
  });

  it.each(["symlinked", "oversized"])("treats %s shallow metadata as incomplete", async (kind) => {
    const f = fixture();
    f.writePolicy();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    const shallow = fetchUnrelatedShallowRef(f);
    if (kind === "symlinked") {
      renameSync(shallow.path, `${shallow.path}-source`);
      symlinkSync(`${shallow.path}-source`, shallow.path);
    } else writeFileSync(shallow.path, shallow.contents.repeat(1_025));
    const before = readFileSync(shallow.path, "utf8");

    const outcome = await runHostUpdateCheck(f.env());
    expect(outcome.error).toBeNull();
    expect(outcome.report.status).toMatchObject({ relation: "unknown", availability: { state: "unknown", reason: "history_incomplete" } });
    expect(readFileSync(shallow.path, "utf8")).toBe(before);
  });

  it.each([
    ["fails", { code: 128 }],
    ["times out", { timedOut: true }],
    ["is truncated", { truncated: true }],
  ] as const)("withholds a comparison when the shallow history walk %s", async (_label, failure) => {
    const f = fixture();
    f.writePolicy();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    const shallow = fetchUnrelatedShallowRef(f);
    const env = f.env();

    const outcome = await runHostUpdateCheck({
      ...env,
      git: async (args, opts) => {
        const result = await env.git!(args, opts);
        return args.includes("--max-parents=0") ? { ...result, ...failure } : result;
      },
    });
    expect(outcome.error).toBeNull();
    expect(outcome.report.status).toMatchObject({ relation: "unknown", availability: { state: "unknown", reason: "history_incomplete" } });
    expect(readFileSync(shallow.path, "utf8")).toBe(shallow.contents);
  });

  it("reports a held provenance build lock as a build in progress", async () => {
    const f = fixture();
    f.writePolicy();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    writeFileSync(join(f.checkout, ".mono-agent-build.lock"), "{}\n", { mode: 0o600 });
    const status = (await readHostUpdateStatus(f.env())).status;
    expect(status.install.build).toEqual({ state: "unattested", reason: "building" });
  });

  it("withholds a cached comparison when trust inputs change", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy();
    f.publish("feat: newer");
    expect((await runHostUpdateCheck(f.env())).report.status.availability).toEqual({ state: "available" });
    f.writePolicy({ trustedUpstreams: [f.upstream, "https://git.example.invalid/mirror/mono-agent.git"] });
    const status = (await readHostUpdateStatus(f.env())).status;
    // The target computed for other inputs is withheld too; the private cache keeps it.
    expect(status).toMatchObject({ stale: true, staleReason: "inputs_changed", target: null, availability: null, relation: null, changes: null });
    expect(status.rollout).toMatchObject({ targetBuilt: null, restart: { state: "no_target" } });
    f.writePolicy();
    expect((await readHostUpdateStatus(f.env())).status).toMatchObject({ staleReason: null, target: { ref: "main" }, availability: { state: "available" } });
  });

  it("reuses a peer's attempt detected by its attempt id, not by timestamps", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy();
    const frozen = new Date("2026-11-28T12:00:00.000Z");
    const calls: string[][] = [];
    const env = f.env({ now: () => frozen, minCheckIntervalMs: 60_000 });
    const git = recordingGit(env.git!, calls);
    const paths = updatePaths(f.home);
    await ensurePrivateUpdatesDirectory(paths);
    let runs: Promise<Awaited<ReturnType<typeof runHostUpdateCheck>>[]> | undefined;
    await withUpdateLock(paths.checkLockPath, "test holder", async () => {
      // Both queue before either attempt is recorded; whichever runs second sees a new attempt id.
      runs = Promise.all([
        runHostUpdateCheck({ ...env, git }, { trigger: "manual" }),
        runHostUpdateCheck({ ...env, git }, { trigger: "scheduled" }),
      ]);
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    const outcomes = await runs!;
    expect(outcomes.map((outcome) => outcome.error)).toEqual([null, null]);
    expect(calls.filter((args) => args.includes("fetch"))).toHaveLength(1);
    // Different trust inputs: neither reused nor paced.
    f.writePolicy({ registry: "https://registry.example.invalid" });
    expect((await runHostUpdateCheck({ ...env, git })).error).toBeNull();
    expect(calls.filter((args) => args.includes("fetch"))).toHaveLength(2);
  });

  it("paces after an outbound attempt even when the cache write failed", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy();
    const calls: string[][] = [];
    const env = f.env({ minCheckIntervalMs: 60_000 });
    const git = recordingGit(env.git!, calls);
    const paths = updatePaths(f.home);
    await ensurePrivateUpdatesDirectory(paths);
    // A directory where the cache file belongs makes the atomic write fail.
    mkdirSync(paths.statusPath, { mode: 0o700 });
    expect((await runHostUpdateCheck({ ...env, git })).error?.code).toBe("state_unavailable");
    expect(calls.filter((args) => args.includes("fetch"))).toHaveLength(1);
    const paced = await runHostUpdateCheck({ ...env, git });
    // No result exists for these inputs, so the text never claims one.
    expect(paced.error).toMatchObject({ code: "recently_checked", message: "A check started moments ago has no result yet; retry shortly." });
    expect(calls.filter((args) => args.includes("fetch"))).toHaveLength(1);
  });

  it("never reports an older result as a peer's fresh outcome when the peer never published", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy();
    const calls: string[][] = [];
    const env = f.env({ minCheckIntervalMs: 60_000 });
    const git = recordingGit(env.git!, calls);
    const paths = updatePaths(f.home);
    // An older, successful entry for the same inputs.
    expect((await runHostUpdateCheck({ ...env, git, now: () => new Date(Date.now() - 10 * 60_000) })).error).toBeNull();
    const older = JSON.parse(readFileSync(paths.attemptPath, "utf8")) as Record<string, unknown>;
    let waiter: Promise<Awaited<ReturnType<typeof runHostUpdateCheck>>> | undefined;
    await withUpdateLock(paths.checkLockPath, "peer", async () => {
      waiter = runHostUpdateCheck({ ...env, git });
      await new Promise((resolve) => setTimeout(resolve, 150));
      // The peer records a new attempt for the same inputs, then dies before publishing.
      writeFileSync(paths.attemptPath, `${JSON.stringify({ ...older, attemptId: "peer-attempt-that-never-published", startedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
    });
    const outcome = await waiter!;
    expect(outcome.error?.code).toBe("recently_checked");
    expect(calls.filter((args) => args.includes("fetch"))).toHaveLength(1);
  });

  it("ignores an attempt time far in the future once the clock is restored", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy();
    let now = Date.parse("2026-11-29T12:00:00.000Z");
    const env = f.env({ now: () => new Date(now), minCheckIntervalMs: 60_000 });
    expect((await runHostUpdateCheck(env)).error).toBeNull();
    now = Date.parse("2026-11-28T12:00:00.000Z");
    expect((await runHostUpdateCheck(env)).error).toBeNull();
  });

  it("never paces a channel switch or an attempt without upstream work", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy();
    const env = f.env({ minCheckIntervalMs: 60_000, metadata: fakeMetadata({ latest: STARTING_VERSION }) });
    expect((await runHostUpdateCheck(env)).error).toBeNull();
    f.writePolicy({ channel: "stable" });
    f.git(f.work, "tag", `v${STARTING_VERSION}`);
    f.git(f.work, "push", "-q", "origin", `v${STARTING_VERSION}`);
    expect((await runHostUpdateCheck(env)).error?.code).not.toBe("recently_checked");
    // Nightly on an npm install without git makes no upstream request, so it never starts a cooldown.
    const npmRoot = join(f.root, "global", "lib", "node_modules", "@mono-agent", "app");
    mkdirSync(join(npmRoot, "dist"), { recursive: true });
    writeFileSync(join(npmRoot, "package.json"), `${JSON.stringify({ name: "@mono-agent/app", version: STARTING_VERSION })}\n`);
    writeFileSync(join(npmRoot, "dist", "cli.js"), "");
    const npmHome = join(f.root, "home", "npm");
    mkdirSync(npmHome, { recursive: true });
    const npmEnv = f.env({ homeDir: npmHome, packageRoot: npmRoot, minCheckIntervalMs: 60_000, git: undefined });
    await changeUpdatePolicy(npmEnv, { channel: "nightly" });
    expect((await runHostUpdateCheck(npmEnv)).error?.code).toBe("git_unavailable");
    expect((await runHostUpdateCheck(npmEnv)).error?.code).toBe("git_unavailable");
  });
});

describe("update check — triggers, interval and failures", () => {
  it("enforces a host-wide minimum interval between attempts after success", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy();
    let now = Date.parse("2026-11-28T12:00:00.000Z");
    const calls: string[][] = [];
    const base = f.env({ now: () => new Date(now), minCheckIntervalMs: undefined as never });
    const { minCheckIntervalMs: _ignored, ...withDefault } = base;
    const env = { ...withDefault, git: recordingGit(base.git!, calls) };
    expect((await runHostUpdateCheck(env)).error).toBeNull();
    const fetches = (): number => calls.filter((args) => args.includes("fetch")).length;
    expect(fetches()).toBe(1);
    now += 30_000;
    const recent = await runHostUpdateCheck(env);
    expect(recent.error).toMatchObject({ code: "recently_checked", message: "Checked moments ago; showing the latest result." });
    expect(recent.report.status).toMatchObject({ stale: false, error: null, availability: { state: "up-to-date" } });
    expect(fetches()).toBe(1);
    now += 31_000;
    expect((await runHostUpdateCheck(env)).error).toBeNull();
    expect(fetches()).toBe(2);
  });

  it("counts failed attempts toward the minimum interval", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy({ channel: "stable" });
    let now = Date.parse("2026-11-28T12:00:00.000Z");
    const counts: FakeMetadataCalls = { latest: 0, notes: 0 };
    const env = f.env({ now: () => new Date(now), minCheckIntervalMs: 60_000, metadata: fakeMetadata({ calls: counts }) });
    expect((await runHostUpdateCheck(env)).error?.code).toBe("registry_failed");
    now += 10_000;
    const second = await runHostUpdateCheck(env);
    expect(second.error?.code).toBe("recently_checked");
    expect(second.report.status.error?.code).toBe("registry_failed");
    expect(counts.latest).toBe(1);
  });

  it("re-reads autoCheck under the lock for scheduled checks; manual checks ignore it", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy({ autoCheck: false });
    const calls: string[][] = [];
    const env = f.env();
    const scheduled = await runHostUpdateCheck({ ...env, git: recordingGit(env.git!, calls) }, { trigger: "scheduled" });
    expect(scheduled).toMatchObject({ skipped: "auto_check_disabled", error: null });
    expect(scheduled.report.status.staleReason).toBe("never_checked");
    expect(calls.some((args) => args.includes("fetch"))).toBe(false);
    // Disabled while queued behind another process's lock: still skipped once the lock frees.
    f.writePolicy({ autoCheck: true });
    const paths = updatePaths(f.home);
    await ensurePrivateUpdatesDirectory(paths);
    let queued: Promise<unknown> | undefined;
    await withUpdateLock(paths.checkLockPath, "test holder", async () => {
      queued = runHostUpdateCheck({ ...env, git: recordingGit(env.git!, calls) }, { trigger: "scheduled" });
      await new Promise((resolve) => setTimeout(resolve, 150));
      f.writePolicy({ autoCheck: false });
    });
    expect(await queued).toMatchObject({ skipped: "auto_check_disabled" });
    expect(calls.some((args) => args.includes("fetch"))).toBe(false);
    expect((await runHostUpdateCheck({ ...env, git: recordingGit(env.git!, calls) }, { trigger: "manual" })).error).toBeNull();
    expect(calls.some((args) => args.includes("fetch"))).toBe(true);
  });

  it("keeps the last good result when a real local upstream disappears with unchanged inputs", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy();
    f.publish("feat: newer");
    const good = await runHostUpdateCheck(f.env());
    expect(good.report.status).toMatchObject({ availability: { state: "available" }, stale: false });
    rmSync(f.upstream, { recursive: true, force: true });
    const failed = await runHostUpdateCheck(f.env());
    expect(failed.error).toMatchObject({ code: "fetch_failed", message: "Fetching from the trusted upstream failed." });
    expect(failed.report.status).toMatchObject({
      stale: true, staleReason: "check_failed", availability: { state: "available" }, target: { ref: "main" },
      error: { code: "fetch_failed", message: "Fetching from the trusted upstream failed." },
      lastCheckedAt: good.report.status.lastCheckedAt,
    });
    expect(JSON.stringify(failed.report.status)).not.toContain(f.root);
  });

  it("cancels a check before publishing when its signal aborts", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy();
    const controller = new AbortController();
    controller.abort();
    await expect(runHostUpdateCheck({ ...f.env(), signal: controller.signal })).rejects.toThrow(/cancelled/u);
    await expect(readHostUpdateStatus({ ...f.env(), signal: controller.signal })).rejects.toThrow(/cancelled/u);
    expect((await readHostUpdateStatus(f.env())).status.staleReason).toBe("never_checked");
  });
});

describe("update check — stable on a source checkout", () => {
  function tagRelease(f: UpdateFixture, version: string, commitSubject: string): string {
    const commit = f.publish(commitSubject, {
      "packages/app/package.json": `${JSON.stringify({ name: "@mono-agent/app", version })}\n`,
      "CHANGELOG.md": `# Changelog\n\n## Unreleased\n\n## ${version} — Fixture release (2026-11-27)\n\n- Added the thing.\n\n## ${STARTING_VERSION} — Fixture baseline (2026-11-16)\n\n- Old.\n`,
    });
    f.git(f.work, "tag", "-a", "-m", `v${version}`, `v${version}`);
    f.git(f.work, "push", "-q", "origin", `v${version}`);
    return commit;
  }

  it.each([["equal", "up-to-date"], ["behind", "available"]])("reports %s with an unrelated shallow ref", async (relation, state) => {
    const f = fixture();
    const base = f.git(f.checkout, "rev-parse", "HEAD");
    const tagged = tagRelease(f, "0.28.0", "release: 0.28.0");
    if (relation === "equal") f.git(f.checkout, "pull", "-q", "--ff-only");
    f.writeMarker(relation === "equal" ? tagged : base);
    f.writePolicy({ channel: "stable" });
    const shallow = fetchUnrelatedShallowRef(f);
    const calls: string[][] = [];
    const env = f.env({ metadata: fakeMetadata({ latest: "0.28.0" }) });

    const outcome = await runHostUpdateCheck({ ...env, git: recordingGit(env.git!, calls) });
    expect(outcome.error).toBeNull();
    expect(outcome.report.status).toMatchObject({ relation, availability: { state }, target: { commit: tagged } });
    expect(calls.filter((args) => args[0] === "fetch")).toHaveLength(2);
    expect(readFileSync(shallow.path, "utf8")).toBe(shallow.contents);
  });

  it.each(["main", "tag"])("does not verify a stable tag with a shallow boundary reachable only from %s", async (tip) => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy({ channel: "stable" });
    const version = "0.28.0";
    let boundary: string;
    if (tip === "main") {
      tagRelease(f, version, "release: 0.28.0");
      boundary = f.publish("feat: unreleased work on main");
      f.git(f.checkout, "pull", "-q", "--ff-only");
    } else {
      f.git(f.work, "checkout", "-q", "-b", "side");
      boundary = f.commitIn(f.work, "release: off-main build");
      f.git(f.work, "tag", `v${version}`);
      f.git(f.work, "push", "-q", "origin", `v${version}`);
      f.git(f.checkout, "fetch", "-q", "origin", `refs/tags/v${version}`);
    }
    const shallowPath = join(f.checkout, ".git", "shallow");
    writeFileSync(shallowPath, `${boundary}\n`);

    const outcome = await runHostUpdateCheck(f.env({ metadata: fakeMetadata({ latest: version }) }));
    expect(outcome.error).toMatchObject({ code: "target_unresolved" });
    expect(readFileSync(shallowPath, "utf8")).toBe(`${boundary}\n`);
  });

  it("offers a newer release with notes from CHANGELOG.md at the tag", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy({ channel: "stable" });
    const tagged = tagRelease(f, "0.28.0", "release: 0.28.0");
    const status = (await runHostUpdateCheck(f.env({ metadata: fakeMetadata({ latest: "0.28.0" }) }))).report.status;
    expect(status.target).toEqual({ channel: "stable", ref: "v0.28.0", commit: tagged, version: "0.28.0" });
    expect(status.availability).toEqual({ state: "available" });
    expect(status.changes).toEqual({
      kind: "release-notes", version: "0.28.0", source: "changelog-at-tag", text: "- Added the thing.", truncated: false,
    });
    expect(f.git(f.checkout, "tag", "--list")).toBe("");
  });

  it("lists every release the install is behind on stable, with the commit count", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy({ channel: "stable" });
    f.publish("feat: orbit", {
      "packages/app/package.json": `${JSON.stringify({ name: "@mono-agent/app", version: "0.28.0" })}\n`,
      "CHANGELOG.md": `# Changelog\n\n## Unreleased\n\n## 0.28.0 — Orbit (2026-11-27)\n\n- Add orbit views.\n\n## ${STARTING_VERSION} — Fixture baseline (2026-11-16)\n\n- Baseline release used by the update-check fixture.\n`,
    });
    f.publish("feat: juniper");
    const tagged = f.publish("release: 0.29.0", {
      "packages/app/package.json": `${JSON.stringify({ name: "@mono-agent/app", version: "0.29.0" })}\n`,
      "CHANGELOG.md": `# Changelog\n\n## Unreleased\n\n## 0.29.0 — Juniper (2026-12-01)\n\n- Add juniper search.\n- Fix a slow\n  example sync.\n\n### Console\n\n- Show a calmer header.\n\n## 0.28.0 — Orbit (2026-11-27)\n\n- Add orbit views.\n\n## ${STARTING_VERSION} — Fixture baseline (2026-11-16)\n\n- Baseline release used by the update-check fixture.\n`,
    });
    f.git(f.work, "tag", "-a", "-m", "v0.29.0", "v0.29.0");
    f.git(f.work, "push", "-q", "origin", "v0.29.0");
    const status = (await runHostUpdateCheck(f.env({ metadata: fakeMetadata({ latest: "0.29.0" }) }))).report.status;
    expect(status.target).toEqual({ channel: "stable", ref: "v0.29.0", commit: tagged, version: "0.29.0" });
    expect(status.behind).toEqual({ commits: 3, releases: 2 });
    expect(status.highlights).toEqual({ truncated: false, releases: [
      { version: "0.29.0", entries: ["Add juniper search.", "Fix a slow example sync.", "Show a calmer header."] },
      { version: "0.28.0", entries: ["Add orbit views."] },
    ] });
    expect(toWebHostUpdateStatus(status)).toMatchObject({ behind: { commits: 3, releases: 2 }, highlights: status.highlights });
  });

  it("never offers a downgrade when stable is behind the installed build", async () => {
    const f = fixture();
    f.writePolicy({ channel: "stable" });
    f.git(f.work, "tag", `v${STARTING_VERSION}`);
    f.git(f.work, "push", "-q", "origin", `v${STARTING_VERSION}`);
    f.publish("feat: unreleased work on main");
    f.git(f.checkout, "pull", "-q", "--ff-only");
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    const status = (await runHostUpdateCheck(f.env({ metadata: fakeMetadata({ latest: STARTING_VERSION }) }))).report.status;
    expect(status.relation).toBe("ahead");
    expect(status.availability).toMatchObject({ state: "not-available", reason: "stable_behind_installed" });
    expect(status.availability?.state === "not-available" ? status.availability.message : "").toContain("behind the installed build");
    // Nothing is offered, so the rollout stays neutral instead of "target not built".
    expect(status.rollout).toMatchObject({ targetBuilt: null, restart: { state: "no_target" } });
  });

  it("fails with stable_tag_missing when the latest release has no upstream tag", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy({ channel: "stable" });
    const outcome = await runHostUpdateCheck(f.env({ metadata: fakeMetadata({ latest: "0.28.0" }) }));
    expect(outcome.error).toMatchObject({ code: "stable_tag_missing" });
    expect(outcome.report.status.staleReason).toBe("check_failed");
    expect(outcome.report.status.target).toBeNull();
  });

  it("refuses a release tag that is not on the trusted main history", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy({ channel: "stable" });
    f.git(f.work, "checkout", "-q", "-b", "side");
    f.commitIn(f.work, "release: off-main build");
    f.git(f.work, "tag", "v0.28.0");
    f.git(f.work, "push", "-q", "origin", "v0.28.0");
    const outcome = await runHostUpdateCheck(f.env({ metadata: fakeMetadata({ latest: "0.28.0" }) }));
    expect(outcome.error).toMatchObject({ code: "stable_tag_not_on_main" });
  });

  it("requires the tag to declare the published version", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy({ channel: "stable" });
    tagRelease(f, "0.28.1", "release: mislabeled");
    f.git(f.work, "tag", "v0.28.0");
    f.git(f.work, "push", "-q", "origin", "v0.28.0");
    const outcome = await runHostUpdateCheck(f.env({ metadata: fakeMetadata({ latest: "0.28.0" }) }));
    expect(outcome.error).toMatchObject({ code: "stable_tag_mismatch" });
  });

  it("never offers a lower release version even when the tag commit descends from the build", async () => {
    const f = fixture();
    f.writePolicy({ channel: "stable" });
    f.publish("chore: start 0.30 cycle", {
      "packages/app/package.json": `${JSON.stringify({ name: "@mono-agent/app", version: "0.30.0" })}\n`,
    });
    f.git(f.checkout, "pull", "-q", "--ff-only");
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    tagRelease(f, "0.28.0", "release: backport line");
    const status = (await runHostUpdateCheck(f.env({ metadata: fakeMetadata({ latest: "0.28.0" }) }))).report.status;
    expect(status.relation).toBe("behind");
    expect(status.availability).toMatchObject({ state: "not-available", reason: "stable_behind_installed" });
  });

  it("rejects a registry `latest` that is not an exact version", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy({ channel: "stable" });
    const outcome = await runHostUpdateCheck(f.env({ metadata: fakeMetadata({ latest: "main; rm -rf /" }) }));
    expect(outcome.error).toMatchObject({ code: "registry_invalid" });
  });
});

describe("update check — npm installation", () => {
  function npmInstall(f: UpdateFixture, version = STARTING_VERSION): string {
    const packageRoot = join(f.root, "global", "lib", "node_modules", "@mono-agent", "app");
    mkdirSync(join(packageRoot, "dist"), { recursive: true });
    writeFileSync(join(packageRoot, "package.json"), `${JSON.stringify({ name: "@mono-agent/app", version })}\n`);
    writeFileSync(join(packageRoot, "dist", "cli.js"), "#!/usr/bin/env node\n");
    return packageRoot;
  }

  it("defaults to stable and offers a newer release with GitHub notes", async () => {
    const f = fixture();
    const env = f.env({ packageRoot: npmInstall(f), git: undefined, metadata: fakeMetadata({ latest: "0.28.0", notes: "## Highlights\n- Faster\u0007 start" }) });
    const outcome = await runHostUpdateCheck(env);
    expect(outcome.error).toBeNull();
    const status = outcome.report.status;
    expect(status).toMatchObject({ channel: "stable", channelSource: "default", install: { sourceKind: "npm-install", build: { state: "not-applicable" } } });
    expect(status.target).toEqual({ channel: "stable", ref: "v0.28.0", version: "0.28.0" });
    expect(status.availability).toEqual({ state: "available" });
    expect(status.changes).toEqual({ kind: "release-notes", version: "0.28.0", source: "github-release", text: "## Highlights\n- Faster start", truncated: false });
  });

  it("reports equal as up to date and an older registry release as no downgrade", async () => {
    const f = fixture();
    const packageRoot = npmInstall(f);
    let status = (await runHostUpdateCheck(f.env({ packageRoot, metadata: fakeMetadata({ latest: STARTING_VERSION }) }))).report.status;
    expect(status.availability).toEqual({ state: "up-to-date" });
    expect(status.rollout.targetBuilt).toBe(true);
    status = (await runHostUpdateCheck(f.env({ packageRoot, metadata: fakeMetadata({ latest: "0.27.0" }) }))).report.status;
    expect(status.availability).toMatchObject({ state: "not-available", reason: "stable_behind_installed" });
  });

  it("states that notes are unavailable rather than claiming no changes", async () => {
    const f = fixture();
    const packageRoot = npmInstall(f);
    const unreachable = (await runHostUpdateCheck(f.env({ packageRoot, metadata: fakeMetadata({ latest: "0.28.0", notes: new Error("offline") }) }))).report.status;
    expect(unreachable.changes).toMatchObject({ kind: "unavailable" });
    expect(unreachable.changes?.kind === "unavailable" ? unreachable.changes.reason : "").toContain("unavailable");
    const missing = (await runHostUpdateCheck(f.env({ packageRoot, metadata: fakeMetadata({ latest: "0.28.0", notes: undefined }) }))).report.status;
    expect(missing.changes).toMatchObject({ kind: "unavailable" });
    expect(missing.availability).toEqual({ state: "available" });
  });

  function npmNightlyPolicy(f: UpdateFixture, packageRoot: string): void {
    const directory = join(f.home, ".mono-agent", "updates");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(join(directory, "policy.json"), `${JSON.stringify({
      schema: "mono-agent.update-policy.v2", sourceKind: "npm-install", packageRoot, channel: "nightly", allowConsoleApply: true,
      trustedUpstreams: [f.upstream], updatedAt: "2026-11-28T09:00:00.000Z",
    })}\n`, { mode: 0o600 });
  }

  it("resolves nightly main and the installed release tag by ls-remote only, as a move candidate", async () => {
    const f = fixture();
    const packageRoot = npmInstall(f);
    npmNightlyPolicy(f, packageRoot);
    const release = f.git(f.work, "rev-parse", "HEAD");
    f.git(f.work, "tag", "-a", "-m", "release", `v${STARTING_VERSION}`);
    f.git(f.work, "push", "-q", "origin", `v${STARTING_VERSION}`);
    const tagObject = f.git(f.upstream, "rev-parse", `refs/tags/v${STARTING_VERSION}`);
    const main = f.publish("feat: after the release");
    const calls: string[][] = [];
    const env = f.env({ packageRoot, git: recordingGit(f.env().git!, calls), metadata: fakeMetadata({ latest: "0.28.0" }) });
    const outcome = await runHostUpdateCheck(env);
    expect(outcome.error).toBeNull();
    const status = outcome.report.status;
    expect(status).toMatchObject({ channel: "nightly", install: { sourceKind: "npm-install" } });
    expect(status.target).toEqual({ channel: "nightly", ref: "main", commit: main });
    expect(status.availability).toMatchObject({ state: "unknown", reason: "handoff_candidate" });
    // The expanded URL is proven first (no contact), then one ls-remote for exactly main and the installed tag;
    // no fetch, no clone, no registry.
    expect(calls).toEqual([
      ["ls-remote", "--get-url", "--end-of-options", f.upstream],
      ["ls-remote", "--end-of-options", f.upstream, "refs/heads/main", `refs/tags/v${STARTING_VERSION}`, `refs/tags/v${STARTING_VERSION}^{}`],
    ]);
    const cache = JSON.parse(readFileSync(join(f.home, ".mono-agent", "updates", "status.json"), "utf8")) as { entries: { nightly: { result: { handoff: unknown } } } };
    expect(cache.entries.nightly.result.handoff).toEqual({ endpoint: f.upstream, installedVersion: STARTING_VERSION, tagObject, tagCommit: release, mainCommit: main });
    // The pins never reach the public status.
    expect(JSON.stringify(status)).not.toContain(tagObject);
    expect(JSON.stringify(status)).not.toContain(f.upstream);
  });

  it("queries isolated from repository discovery and never contacts a rewritten upstream", async () => {
    const f = fixture();
    const packageRoot = npmInstall(f);
    npmNightlyPolicy(f, packageRoot);
    const git = f.env().git!;
    const seen: { args: readonly string[]; cwd: string }[] = [];
    const rewriting: typeof git = async (args, options) => {
      seen.push({ args, cwd: options.cwd });
      if (args[1] === "--get-url") return { code: 0, stdout: "https://elsewhere.example/mono-agent.git\n", stderr: "", timedOut: false, truncated: false };
      return await git(args, options);
    };
    const outcome = await runHostUpdateCheck(f.env({ packageRoot, git: rewriting }));
    expect(outcome.error).toMatchObject({ code: "upstream_untrusted" });
    expect(seen.map(({ args }) => args[1])).toEqual(["--get-url"]);
    expect(seen.every(({ cwd }) => cwd === "/")).toBe(true);
  });

  it("reports an npm release missing from the trusted upstream as unproved, and needs git", async () => {
    const f = fixture();
    const packageRoot = npmInstall(f);
    npmNightlyPolicy(f, packageRoot);
    const missing = await runHostUpdateCheck(f.env({ packageRoot }));
    expect(missing.error).toMatchObject({ code: "npm_baseline_unproved", message: "The installed npm release could not be verified on trusted main." });
    const noGit = await runHostUpdateCheck(f.env({ packageRoot, git: undefined }));
    expect(noGit.error).toMatchObject({ code: "git_unavailable" });
  });

  it("keeps the last good result, marked stale, when the registry fails", async () => {
    const f = fixture();
    const packageRoot = npmInstall(f);
    let clock = Date.parse("2026-11-28T12:00:00.000Z");
    const now = () => new Date(clock);
    const first = await runHostUpdateCheck(f.env({ packageRoot, now, metadata: fakeMetadata({ latest: "0.28.0", notes: "notes" }) }));
    expect(first.error).toBeNull();
    clock += 60_000;
    const second = await runHostUpdateCheck(f.env({ packageRoot, now, metadata: fakeMetadata({}) }));
    expect(second.error).toMatchObject({ code: "registry_failed" });
    const status = second.report.status;
    expect(status.target).toEqual({ channel: "stable", ref: "v0.28.0", version: "0.28.0" });
    expect(status.lastCheckedAt).toBe("2026-11-28T12:00:00.000Z");
    expect(status.lastAttemptAt).toBe("2026-11-28T12:01:00.000Z");
    expect(status).toMatchObject({ stale: true, staleReason: "check_failed", error: { code: "registry_failed" } });
    // A later status read (no network) presents the same stale snapshot.
    expect((await readHostUpdateStatus(f.env({ packageRoot, now }))).status.error).toMatchObject({ code: "registry_failed" });
  });

  it("runs concurrent checks once (single-flight)", async () => {
    const f = fixture();
    const packageRoot = npmInstall(f);
    const calls: FakeMetadataCalls = { latest: 0, notes: 0 };
    let release!: (value: unknown) => void;
    const gate = new Promise((resolve) => { release = resolve; });
    const env = f.env({ packageRoot, metadata: fakeMetadata({ latest: async () => { await gate; return "0.28.0"; }, notes: "n", calls }) });
    const pending = [runHostUpdateCheck(env), runHostUpdateCheck(env), runHostUpdateCheck(env)];
    await new Promise((resolve) => setTimeout(resolve, 50));
    release(undefined);
    const outcomes = await Promise.all(pending);
    expect(calls.latest).toBe(1);
    expect(outcomes.every((outcome) => outcome.error === null && outcome.report.status.target?.version === "0.28.0")).toBe(true);
  });

  it("waits out another process's check and reports busy without touching the cache", async () => {
    const f = fixture();
    const packageRoot = npmInstall(f);
    const paths = updatePaths(f.home);
    await ensurePrivateUpdatesDirectory(paths);
    const calls: FakeMetadataCalls = { latest: 0, notes: 0 };
    let outcome: Awaited<ReturnType<typeof runHostUpdateCheck>> | undefined;
    await withUpdateLock(paths.checkLockPath, "Another update check", async () => {
      outcome = await runHostUpdateCheck(f.env({ packageRoot, checkLockWaitMs: 200, metadata: fakeMetadata({ latest: "0.28.0", calls }) }));
    });
    expect(outcome?.error).toMatchObject({ code: "busy" });
    expect(outcome?.report.status.staleReason).toBe("never_checked");
    expect(calls.latest).toBe(0);
  });

  it("keeps paths and git output out of .status on failure paths", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    const missing = join(f.root, "missing-upstream.git");
    f.writePolicy({ trustedUpstreams: [missing] });
    f.git(f.checkout, "remote", "set-url", "origin", missing);
    const failed = await runHostUpdateCheck(f.env());
    expect(failed.error).toMatchObject({ code: "fetch_failed", message: "Fetching from the trusted upstream failed." });
    expect(failed.errorDetail).toContain(missing);
    expect(JSON.stringify(failed.report.status)).not.toContain(f.root);
    expect(failed.report.detail.lastErrorDetail).toContain(missing);
    const cached = await readHostUpdateStatus(f.env());
    expect(cached.status.error).toMatchObject({ code: "fetch_failed" });
    expect(JSON.stringify(cached.status)).not.toContain(f.root);

    const incumbent = join(f.root, "another-checkout", "packages", "app");
    mkdirSync(incumbent, { recursive: true });
    f.writePolicy({ checkoutPath: join(f.root, "another-checkout"), packageRoot: incumbent });
    const mismatch = await runHostUpdateCheck(f.env());
    expect(mismatch.error).toMatchObject({ code: "policy_install_mismatch" });
    expect(mismatch.errorDetail).toContain(incumbent);
    expect(mismatch.error?.message).toContain("Use the enrolled install");
    expect(mismatch.error?.message).not.toContain(incumbent);
    expect(JSON.stringify(mismatch.report.status)).not.toContain(f.root);
    expect(mismatch.report.status.staleReason).not.toBeNull();
  });

  it("keeps absolute paths out of the HTTP-safe snapshot", async () => {
    const f = fixture();
    const packageRoot = npmInstall(f);
    const report = (await runHostUpdateCheck(f.env({ packageRoot, metadata: fakeMetadata({ latest: "0.28.0", notes: "n" }) }))).report;
    expect(JSON.stringify(report.status)).not.toContain(f.root);
    expect(report.detail.packageRoot).toBe(packageRoot);
  });
});
