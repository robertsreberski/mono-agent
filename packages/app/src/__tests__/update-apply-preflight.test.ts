import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { APPLY_MAIN_REF, runApplyPreflight } from "../service/update/apply-preflight.js";
import type { ApplyPreflightInput, ApplyRefusalCode } from "../service/update/apply-preflight.js";
import type { ApplyPlanTools } from "../service/update/apply-plan.js";
import { collectUpdateInventory, StrictInventoryRefusal } from "../service/update/inventory.js";
import { writeApplyJournal } from "../service/update/apply-journal.js";
import { writeUpdateHold } from "../service/update/apply-hold.js";
import { updatePaths } from "../service/update/policy.js";
import { createUpdateFixture, fakeMetadata, STARTING_VERSION } from "./fixtures/update-check-fixture.js";
import type { UpdateFixture } from "./fixtures/update-check-fixture.js";

const TOOLS: ApplyPlanTools = { node: "/opt/example/bin/node", pnpm: ["/opt/example/bin/node", "/opt/example/lib/pnpm.mjs"], pnpmVersion: "11.18.0", git: "/usr/bin/git" };
let fixture: UpdateFixture | undefined;

afterEach(() => {
  fixture?.cleanup();
  fixture = undefined;
});

function setup(channel: "nightly" | "stable" = "nightly"): UpdateFixture {
  fixture = createUpdateFixture();
  fixture.writePolicy({ channel });
  return fixture;
}

function preflight(f: UpdateFixture, overrides: Partial<ApplyPreflightInput> = {}, latest?: string) {
  return runApplyPreflight({
    env: f.env({ platform: "darwin", ...(latest === undefined ? {} : { metadata: fakeMetadata({ latest }) }) }),
    operationId: "op-0123456789",
    restartMode: "when-idle",
    resolveTools: async () => TOOLS,
    freeBytes: async () => ({ device: "1", free: 100 * 1024 ** 3 }),
    guiDomain: async () => true,
    ...overrides,
  });
}

function codes(result: Awaited<ReturnType<typeof preflight>>): ApplyRefusalCode[] {
  return result.kind === "refused" ? result.refusals.map((refusal) => refusal.code) : [];
}

function headOf(f: UpdateFixture): string {
  return f.git(f.checkout, "rev-parse", "HEAD");
}

describe("apply preflight — nightly", () => {
  it("pins an exact fast-forward plan and leaves HEAD, index and worktree untouched", async () => {
    const f = setup();
    const before = headOf(f);
    const target = f.publish("feat: newer main");
    const result = await preflight(f);
    expect(result.kind).toBe("plan");
    if (result.kind !== "plan") return;
    expect(result.plan).toMatchObject({
      operationId: "op-0123456789", checkoutPath: f.checkout, channel: "nightly", targetCommit: target,
      currentCommit: before, currentBranch: "main", alreadyBuilt: false, tools: TOOLS, cohort: [], managedElsewhere: [], restartMode: "when-idle",
    });
    expect(headOf(f)).toBe(before);
    expect(f.git(f.checkout, "status", "--porcelain")).toBe("");
    expect(f.git(f.checkout, "rev-parse", APPLY_MAIN_REF)).toBe(target);
    expect(f.git(f.checkout, "rev-parse", "refs/heads/main")).toBe(before);
  });

  it("reports already-built as a distinct result, not a refusal", async () => {
    const f = setup();
    f.writeMarker(headOf(f));
    const result = await preflight(f);
    expect(result.kind).toBe("already-built");
  });

  it("builds again at the reached commit when the marker does not attest it", async () => {
    const f = setup();
    const result = await preflight(f);
    expect(result.kind).toBe("plan");
    if (result.kind === "plan") expect(result.plan.targetCommit).toBe(result.plan.currentCommit);
  });

  it("refuses a checkout with local commits (not a fast-forward)", async () => {
    const f = setup();
    f.publish("feat: upstream moves");
    f.commitIn(f.checkout, "local: unpublished work");
    expect(codes(await preflight(f))).toEqual(["not-fast-forward"]);
  });

  it("refuses dirty, untracked and in-progress checkouts and collects every refusal", async () => {
    const f = setup();
    writeFileSync(join(f.checkout, "notes-untracked.txt"), "x\n");
    writeFileSync(join(f.checkout, ".git", "MERGE_HEAD"), `${headOf(f)}\n`);
    mkdirSync(join(f.checkout, ".git", "rebase-merge"));
    writeFileSync(join(f.checkout, ".mono-agent-build.lock"), "legacy\n");
    const result = await preflight(f, { freeBytes: async () => ({ device: "1", free: 1024 }) });
    expect(codes(result)).toEqual(expect.arrayContaining([
      "checkout-dirty", "git-operation-in-progress", "build-lock-present", "disk-space-low",
    ]));
    expect(codes(result).filter((code) => code === "git-operation-in-progress")).toHaveLength(2);
  });

  it("refuses a nightly checkout that is not on local main", async () => {
    const f = setup();
    f.git(f.checkout, "checkout", "-q", "--detach");
    expect(codes(await preflight(f))).toContain("checkout-not-on-main");
  });

  it("refuses a shallow checkout", async () => {
    const f = setup();
    f.publish("feat: second");
    f.git(f.checkout, "pull", "-q", "--ff-only");
    f.git(f.checkout, "fetch", "-q", "--depth", "1", "origin", "main");
    f.git(f.checkout, "reset", "-q", "--hard", "FETCH_HEAD");
    expect(codes(await preflight(f))).toContain("checkout-shallow");
  });

  it("refuses without enrollment, with a pending operation and with a hold", async () => {
    const f = setup();
    const paths = updatePaths(f.home);
    await writeUpdateHold(paths, { checkoutPath: f.checkout, operationId: "op-earlier-0001", createdAt: "2026-11-28T09:00:00.000Z" });
    await writeApplyJournal(paths, {
      schema: "mono-agent.update-apply-journal.v1", operationId: "op-earlier-0001", checkoutPath: f.checkout, target: null,
      restartMode: "now", state: "running", createdAt: "2026-11-28T09:00:00.000Z", updatedAt: "2026-11-28T09:00:00.000Z",
      phases: [{ name: "submitting", at: "2026-11-28T09:00:00.000Z" }, { name: "running", at: "2026-11-28T09:00:00.000Z" }],
      services: [], updater: { label: "com.mono-agent-update", pid: 4242, processStartedAt: "example" }, outcome: null,
    });
    f.writePolicy({ checkoutPath: "/home/example/other-checkout" });
    expect(codes(await preflight(f))).toEqual(expect.arrayContaining(["policy-mismatch", "apply-hold-present", "apply-operation-pending"]));
  });

  it("refuses a non-macOS host and an unavailable GUI domain", async () => {
    const f = setup();
    expect(codes(await runApplyPreflight({ env: f.env(), operationId: "op-0123456789", restartMode: "now" }))).toEqual(["unsupported-platform"]);
    expect(codes(await preflight(f, { guiDomain: async () => false }))).toContain("no-gui-domain");
  });

  it("refuses missing tools", async () => {
    const f = setup();
    const result = await preflight(f, { resolveTools: async () => ({ code: "pnpm-version-mismatch", message: "pnpm 9.0.0 is installed but the checkout pins pnpm 11.18.0" }) });
    expect(codes(result)).toEqual(["pnpm-version-mismatch"]);
  });
});

describe("apply preflight — stable", () => {
  function release(f: UpdateFixture, version: string): string {
    const commit = f.commitIn(f.work, `release: ${version}`, { "packages/app/package.json": `${JSON.stringify({ name: "@mono-agent/app", version })}\n` });
    f.git(f.work, "tag", `v${version}`);
    f.git(f.work, "push", "-q", "origin", "main", `v${version}`);
    return commit;
  }

  it("targets the peeled tag commit and never moves local main", async () => {
    const f = setup("stable");
    const before = headOf(f);
    const tagCommit = release(f, "0.28.0");
    const result = await preflight(f, {}, "0.28.0");
    expect(result.kind).toBe("plan");
    if (result.kind === "plan") expect(result.plan).toMatchObject({ channel: "stable", targetCommit: tagCommit, targetVersion: "0.28.0", currentCommit: before });
    expect(f.git(f.checkout, "rev-parse", "refs/heads/main")).toBe(before);
  });

  it("refuses a tag whose package version differs", async () => {
    const f = setup("stable");
    release(f, "0.28.0");
    f.git(f.work, "tag", "v0.29.0");
    f.git(f.work, "push", "-q", "origin", "v0.29.0");
    expect(codes(await preflight(f, {}, "0.29.0"))).toContain("stable-tag-version-mismatch");
  });

  it("refuses a sideways tag that is not on upstream main", async () => {
    const f = setup("stable");
    f.git(f.work, "checkout", "-q", "-b", "side");
    f.commitIn(f.work, "release: side", { "packages/app/package.json": `${JSON.stringify({ name: "@mono-agent/app", version: "0.28.0" })}\n` });
    f.git(f.work, "tag", "v0.28.0");
    f.git(f.work, "push", "-q", "origin", "v0.28.0");
    // The tag descends from HEAD, but off the trusted main history: refused.
    expect(codes(await preflight(f, {}, "0.28.0"))).toEqual(["stable-tag-not-on-main"]);
  });

  it("refuses a downgrade", async () => {
    const f = setup("stable");
    const old = headOf(f);
    f.git(f.work, "tag", `v0.20.0`, old);
    f.git(f.work, "push", "-q", "origin", "v0.20.0");
    release(f, "0.28.0");
    f.git(f.checkout, "pull", "-q", "--ff-only");
    // npm latest still names an older release than the checkout carries.
    expect(codes(await preflight(f, {}, "0.20.0"))).toEqual(expect.arrayContaining(["stable-downgrade"]));
    expect(STARTING_VERSION).toBe("0.27.1");
  });
});

describe("strict inventory", () => {
  const base = { platform: "darwin" as const, homeDir: "/home/example", uid: 501, launchctl: async () => ({ code: 113, stdout: "", stderr: "" }) };

  it("throws on a listing failure but treats an absent directory as an empty roster", async () => {
    await expect(collectUpdateInventory("/opt/example/dist/cli.js", {
      ...base, strict: true, listDirectory: async () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); },
    })).rejects.toBeInstanceOf(StrictInventoryRefusal);
    const empty = await collectUpdateInventory("/opt/example/dist/cli.js", {
      ...base, strict: true, listDirectory: async () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); },
    });
    expect(empty.services).toEqual([]);
    // Default (status, console) behaviour is unchanged.
    expect((await collectUpdateInventory("/opt/example/dist/cli.js", {
      ...base, listDirectory: async () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); },
    })).services).toEqual([]);
  });

  it("throws on truncation and on unknown ownership", async () => {
    const many = Array.from({ length: 300 }, (_, index) => `com.example.item-${String(index)}.plist`);
    await expect(collectUpdateInventory("/opt/example/dist/cli.js", { ...base, strict: true, listDirectory: async () => many }))
      .rejects.toMatchObject({ code: "listing-truncated" });
    const unknown = collectUpdateInventory("/opt/example/dist/cli.js", {
      ...base, strict: true,
      listDirectory: async () => ["com.mono-agent.example-0123abcd.plist"],
      readPlist: async () => { throw new Error("unreadable"); },
    });
    await expect(unknown).rejects.toMatchObject({ code: "unknown-ownership", services: [{ label: "com.mono-agent.example-0123abcd" }] });
  });
});
