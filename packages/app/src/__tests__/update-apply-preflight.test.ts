import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { APPLY_MAIN_REF, PNPM_PIN_MISSING, resolvePlanTools, runApplyPreflight } from "../service/update/apply-preflight.js";
import type { ApplyPreflightInput, ApplyRefusalCode } from "../service/update/apply-preflight.js";
import type { ApplyPlanTools } from "../service/update/apply-plan.js";
import { collectUpdateInventory, StrictInventoryRefusal } from "../service/update/inventory.js";
import { writeApplyJournal } from "../service/update/apply-journal.js";
import { writeUpdateHold } from "../service/update/apply-hold.js";
import { updatePaths, withUpdateLock } from "../service/update/policy.js";
import { adjacentNpmCli, privatePnpmDirectory } from "../service/update/pnpm-toolchain.js";
import { restartOnlyTools } from "../service/update/apply-plan.js";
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
    const indexBefore = readFileSync(join(f.checkout, ".git", "index"));
    const indexInode = statSync(join(f.checkout, ".git", "index"), { bigint: true }).ino;
    const result = await preflight(f);
    expect(result.kind).toBe("plan");
    if (result.kind !== "plan") return;
    expect(result.plan).toMatchObject({
      operationId: "op-0123456789", checkoutPath: f.checkout, channel: "nightly", targetCommit: target,
      currentCommit: before, currentBranch: "main", alreadyBuilt: false, tools: TOOLS, cohort: [], managedElsewhere: [], notRunning: [], selection: { agents: "all", console: true },
      controllerCli: join(f.packageRoot, "dist", "cli.js"),
    });
    expect(result.plan.checkoutIdentity.root).toMatch(/^\d+:\d+$/u);
    expect(headOf(f)).toBe(before);
    // The index is byte-for-byte and inode-identical (status ran with optional locks off).
    expect(readFileSync(join(f.checkout, ".git", "index")).equals(indexBefore)).toBe(true);
    expect(statSync(join(f.checkout, ".git", "index"), { bigint: true }).ino).toBe(indexInode);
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

  it("ignores a shallow boundary that is unreachable from the checkout and the target", async () => {
    const f = setup();
    f.publish("feat: newer main");
    const emptyTree = f.git(f.checkout, "hash-object", "-t", "tree", "-w", "--stdin");
    const unrelated = f.git(f.checkout, "commit-tree", "-m", "unrelated root", emptyTree);
    writeFileSync(join(f.checkout, ".git", "shallow"), `${unrelated}\n`);
    expect(f.git(f.checkout, "rev-parse", "--is-shallow-repository")).toBe("true");
    expect((await preflight(f)).kind).toBe("plan");
  });

  it("refuses without enrollment, with a pending operation and with a hold", async () => {
    const f = setup();
    const paths = updatePaths(f.home);
    await writeUpdateHold(paths, { checkoutPath: f.checkout, operationId: "op-earlier-0001", createdAt: "2026-11-28T09:00:00.000Z" });
    await writeApplyJournal(paths, {
      schema: "mono-agent.update-apply-journal.v1", operationId: "op-earlier-0001", checkoutPath: f.checkout, target: null,
      state: "running", createdAt: "2026-11-28T09:00:00.000Z", updatedAt: "2026-11-28T09:00:00.000Z",
      phases: [{ name: "submitting", at: "2026-11-28T09:00:00.000Z" }, { name: "running", at: "2026-11-28T09:00:00.000Z" }],
      services: [], updater: { label: "com.mono-agent-update", pid: 4242, processStartedAt: "example" }, outcome: null,
    });
    f.writePolicy({ checkoutPath: "/home/example/other-checkout" });
    expect(codes(await preflight(f))).toEqual(expect.arrayContaining(["policy-mismatch", "apply-hold-present", "apply-operation-pending"]));
  });

  it("refuses a non-macOS host and an unavailable GUI domain", async () => {
    const f = setup();
    // Linux (systemd) refuses honestly with its own reason and next step; other platforms are unsupported.
    const linux = await runApplyPreflight({ env: f.env(), operationId: "op-0123456789" });
    expect(codes(linux)).toEqual(["systemd-apply-unsupported"]);
    expect(linux.kind === "refused" ? linux.refusals[0]!.message : "").toMatch(/not supported on Linux systemd hosts yet/u);
    expect(codes(await runApplyPreflight({ env: f.env({ platform: "win32" }), operationId: "op-0123456789" }))).toEqual(["unsupported-platform"]);
    expect(codes(await preflight(f, { guiDomain: async () => false }))).toContain("no-gui-domain");
  });

  it("refuses unsupported layouts before git status can run a configured filter", async () => {
    const f = setup();
    f.git(f.checkout, "config", "filter.example.clean", "cat");
    f.git(f.checkout, "config", "core.sparseCheckout", "true");
    const seen: string[][] = [];
    const env = f.env({ platform: "darwin" });
    const recording = { ...env, git: (async (args, options) => { seen.push([...args]); return await env.git!(args, options); }) as typeof env.git };
    const result = await preflight(f, { env: recording });
    expect(codes(result).filter((code) => code === "checkout-unsupported-layout")).toHaveLength(2);
    expect(seen.some((args) => args[0] === "status")).toBe(false);
  });

  it("refuses submodules at HEAD and at the target", async () => {
    const f = setup();
    f.publish("chore: add a submodule file", { ".gitmodules": "[submodule \"x\"]\n\tpath = x\n\turl = ./x\n" });
    expect(codes(await preflight(f))).toEqual(["checkout-unsupported-layout"]);
    f.git(f.checkout, "pull", "-q", "--ff-only");
    expect(codes(await preflight(f))).toContain("checkout-unsupported-layout");
  });

  it("resolves tools for the pnpm version the TARGET pins", async () => {
    const f = setup();
    f.publish("chore: newer pnpm", { "package.json": `${JSON.stringify({ name: "mono-agent", private: true, packageManager: "pnpm@11.19.0" })}\n` });
    const pins: unknown[] = [];
    await preflight(f, { resolveTools: async (_checkout, pinned) => { pins.push(pinned); return TOOLS; } });
    expect(pins).toEqual([{ version: "11.19.0" }]);
  });

  it("serializes the target fetch with the update-check lock", async () => {
    const f = setup();
    f.publish("feat: newer main");
    const paths = updatePaths(f.home);
    const result = await withUpdateLock(paths.checkLockPath, "The update check", async () => await preflight(f, { lockWaitMs: 100 }));
    expect(result).toMatchObject({ kind: "refused", refusals: [expect.objectContaining({ code: "target-unresolved", message: expect.stringContaining("retry shortly") })] });
  });

  it("a restart-only (already built) update resolves no pnpm, even when the target pins none", async () => {
    const f = setup();
    f.publish("chore: no pin", { "package.json": `${JSON.stringify({ name: "mono-agent", private: true })}\n` });
    f.git(f.checkout, "pull", "-q", "--ff-only");
    f.writeMarker(headOf(f));
    const pins: unknown[] = [];
    const result = await preflight(f, { resolveTools: async (_checkout, pin) => { pins.push(pin); return restartOnlyTools(TOOLS.node, TOOLS.git); } });
    expect(result).toMatchObject({ kind: "already-built", plan: { tools: { node: TOOLS.node, git: TOOLS.git, pnpm: [TOOLS.node], pnpmVersion: "0.0.0" } } });
    expect(result.kind !== "refused" && result.pnpm).toBeUndefined();
    expect(pins).toEqual([undefined]);
  });

  it("reports \"will install\" for a private pnpm without installing or downloading anything", async () => {
    const f = setup();
    const hash = "c".repeat(128);
    f.publish("chore: newer pnpm", { "package.json": `${JSON.stringify({ name: "mono-agent", private: true, packageManager: `pnpm@11.20.0+sha512.${hash}` })}\n` });
    const node = join(f.root, "runtime", "bin", "node");
    mkdirSync(join(f.root, "runtime", "lib", "node_modules", "npm", "bin"), { recursive: true });
    mkdirSync(join(f.root, "runtime", "bin"), { recursive: true });
    writeFileSync(adjacentNpmCli(node), "// fictional npm\n");
    const asked: string[] = [];
    // Homebrew's pnpm is a newer major: not compatible, so the updater's own copy is planned.
    const probe = {
      resolve: async (path: string) => { asked.push(path); return path === "/opt/homebrew/bin/pnpm" ? path : undefined; },
      trusted: async () => true, isScript: async () => false, version: async () => "12.28.0",
    };
    const result = await preflight(f, {
      resolveTools: async (_checkout, pin, homeDir) => await resolvePlanTools(pin!, { node, git: TOOLS.git, paths: updatePaths(homeDir), probe, fixtureHome: null }),
    });
    expect(result).toMatchObject({ kind: "plan", pnpm: { source: "install", version: "11.20.0" }, plan: { tools: { node, pnpmVersion: "11.20.0", pnpm: [node, privatePnpmDirectory(updatePaths(f.home), { version: "11.20.0", sha512: hash })] } } });
    expect(result.kind === "plan" && "pnpmForecast" in result.plan.tools).toBe(false);
    expect(asked).toEqual([join(f.root, "runtime", "bin", "pnpm"), "/opt/homebrew/bin/pnpm", "/usr/local/bin/pnpm"]);
    // Read-only: no tools directory, no staging, nothing downloaded.
    expect(existsSync(join(f.home, ".mono-agent", "updates", "tools"))).toBe(false);
    // Without a hash in the pin there is nothing to verify a download against: refused before admission.
    f.publish("chore: unhashed pin", { "package.json": `${JSON.stringify({ name: "mono-agent", private: true, packageManager: "pnpm@11.20.0" })}\n` });
    const refused = await preflight(f, {
      resolveTools: async (_checkout, pin, homeDir) => await resolvePlanTools(pin!, { node, git: TOOLS.git, paths: updatePaths(homeDir), probe, fixtureHome: null }),
    });
    expect(refused).toMatchObject({ kind: "refused", refusals: [{ code: "pnpm-version-mismatch", message: expect.stringContaining("no sha512 hash") }] });
  });

  it("refuses a prerelease or range pnpm pin with fixed guidance, before resolving any tool", async () => {
    for (const packageManager of ["pnpm@11.0.0-rc.1", "pnpm@^11.18.0", undefined]) {
      const f = setup();
      f.publish("chore: pin", { "package.json": `${JSON.stringify({ name: "mono-agent", private: true, ...(packageManager === undefined ? {} : { packageManager }) })}\n` });
      let resolved = false;
      const result = await preflight(f, { resolveTools: async () => { resolved = true; return TOOLS; } });
      expect(result).toMatchObject({ kind: "refused", refusals: [{ code: "tool-unavailable", message: PNPM_PIN_MISSING }] });
      expect(resolved).toBe(false);
      fixture?.cleanup();
      fixture = undefined;
    }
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
    // Annotated, so "peeled" is real: the tag object differs from its commit.
    f.git(f.work, "tag", "-a", "-m", `release ${version}`, `v${version}`);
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
    expect(f.git(f.work, "rev-parse", "v0.28.0")).not.toBe(tagCommit);
    expect(f.git(f.checkout, "rev-parse", "refs/heads/main")).toBe(before);
  });

  it("accepts a detached HEAD only when it IS the upstream release it declares (retry after a stable apply)", async () => {
    const f = setup("stable");
    const tagCommit = release(f, "0.28.0");
    // The state a stable apply leaves: detached at the release, no local tag.
    f.git(f.checkout, "fetch", "-q", "--no-tags", "origin", "main");
    f.git(f.checkout, "checkout", "-q", "--detach", tagCommit);
    expect(() => f.git(f.checkout, "rev-parse", "--verify", "--quiet", "refs/tags/v0.28.0")).toThrow();
    f.writeMarker(tagCommit);
    expect((await preflight(f, {}, "0.28.0")).kind).toBe("already-built");
    // Retry after a failed install (marker invalid): a plan to build in place.
    rmSync(join(f.checkout, ".mono-agent-build.json"));
    const retry = await preflight(f, {}, "0.28.0");
    expect(retry).toMatchObject({ kind: "plan", plan: { currentCommit: tagCommit, targetCommit: tagCommit, currentBranch: null } });

    // A detached commit that merely declares the version is not that release.
    f.git(f.checkout, "checkout", "-q", "-b", "scratch");
    const impostor = f.commitIn(f.checkout, "local: same version, other commit", { "notes.txt": "impostor\n" });
    f.git(f.checkout, "checkout", "-q", "--detach", impostor);
    expect(codes(await preflight(f, {}, "0.28.0"))).toEqual(["checkout-not-at-release"]);
    // A named branch other than main is refused as such.
    f.git(f.checkout, "checkout", "-q", "scratch");
    const named = await preflight(f, {}, "0.28.0");
    expect(named).toMatchObject({ kind: "refused", refusals: [expect.objectContaining({ code: "checkout-not-at-release", message: expect.stringContaining("`scratch`") })] });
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
  const base = {
    platform: "darwin" as const, homeDir: "/home/example", uid: 501,
    launchctl: async () => ({ code: 113, stdout: "", stderr: "" }), listLoadedLabels: async () => [] as string[],
  };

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

  it("throws on truncation of the managed namespaces only, and on unknown ownership", async () => {
    // Unrelated LaunchAgents never count toward the refusing cap.
    const unrelated = Array.from({ length: 300 }, (_, index) => `com.example.item-${String(index)}.plist`);
    expect((await collectUpdateInventory("/opt/example/dist/cli.js", { ...base, strict: true, listDirectory: async () => unrelated })).services).toEqual([]);
    const many = Array.from({ length: 300 }, (_, index) => `com.mono-agent-maintenance.item-${String(index)}.plist`);
    await expect(collectUpdateInventory("/opt/example/dist/cli.js", { ...base, strict: true, listDirectory: async () => many }))
      .rejects.toMatchObject({ code: "listing-truncated" });
    const unknown = collectUpdateInventory("/opt/example/dist/cli.js", {
      ...base, strict: true,
      listDirectory: async () => ["com.mono-agent.example-0123abcd.plist"],
      readPlist: async () => { throw new Error("unreadable"); },
    });
    await expect(unknown).rejects.toMatchObject({ code: "unknown-ownership", services: [{ label: "com.mono-agent.example-0123abcd" }] });
  });

  it("refuses a loaded mono-agent job whose plist is gone, and a failed live listing", async () => {
    const orphaned = collectUpdateInventory("/opt/example/dist/cli.js", {
      ...base, strict: true, listDirectory: async () => ["com.example.other.plist"],
      listLoadedLabels: async () => ["com.example.other", "com.mono-agent.alpha-0123abcd", "com.mono-agent-maintenance.alpha-0123abcd", "com.mono-agent-web", "com.apple.example"],
    });
    await expect(orphaned).rejects.toMatchObject({
      code: "loaded-without-definition",
      services: [{ label: "com.mono-agent-maintenance.alpha-0123abcd" }, { label: "com.mono-agent-web" }, { label: "com.mono-agent.alpha-0123abcd" }],
    });
    await expect(collectUpdateInventory("/opt/example/dist/cli.js", {
      ...base, strict: true, listDirectory: async () => [], listLoadedLabels: async () => { throw new Error("launchctl list failed"); },
    })).rejects.toMatchObject({ code: "listing-failed" });
    // Status and the console never list the live domain.
    expect((await collectUpdateInventory("/opt/example/dist/cli.js", {
      ...base, listDirectory: async () => [], listLoadedLabels: async () => { throw new Error("must not be called"); },
    })).services).toEqual([]);
  });
});
