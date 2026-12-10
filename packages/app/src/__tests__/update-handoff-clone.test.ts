import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { cloneInto, nodeSatisfies } from "../service/update/handoff-clone.js";
import type { HandoffPins } from "../service/update/handoff-tips.js";
import { createUpdateFixture, STARTING_VERSION } from "./fixtures/update-check-fixture.js";
import type { UpdateFixture } from "./fixtures/update-check-fixture.js";

const created: UpdateFixture[] = [];
afterEach(() => {
  for (const f of created.splice(0)) f.cleanup();
});

/** Upstream with the installed release tagged (annotated) and a later main. */
function upstream(): { f: UpdateFixture; pins: HandoffPins } {
  const f = createUpdateFixture();
  created.push(f);
  const release = f.git(f.work, "rev-parse", "HEAD");
  f.git(f.work, "tag", "-a", "-m", "release", `v${STARTING_VERSION}`);
  f.git(f.work, "push", "-q", "origin", `v${STARTING_VERSION}`);
  const main = f.publish("feat: after the release", {
    "packages/app/package.json": `${JSON.stringify({ name: "@mono-agent/app", version: "0.28.0", engines: { node: ">=24.15.0" } })}\n`,
  });
  return {
    f,
    pins: {
      endpoint: f.upstream, installedVersion: STARTING_VERSION, tagObject: f.git(f.upstream, "rev-parse", `refs/tags/v${STARTING_VERSION}`),
      tagCommit: release, mainCommit: main,
    },
  };
}

function scratch(f: UpdateFixture): string {
  const path = join(f.root, "scratch");
  mkdirSync(path, { mode: 0o700 });
  return path;
}

describe("managed clone creation — fetch and verify the pins", () => {
  it("clones exactly the pinned main onto local main, with origin and no hooks", async () => {
    const { f, pins } = upstream();
    const path = scratch(f);
    const result = await cloneInto({ git: f.env().git!, checkout: path, pins, trustedUpstreams: [f.upstream], nodeVersion: "24.15.0" });
    expect(result).toEqual({ targetVersion: "0.28.0" });
    expect(f.git(path, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(f.git(path, "rev-parse", "HEAD")).toBe(pins.mainCommit);
    expect(f.git(path, "config", "--get", "remote.origin.url")).toBe(f.upstream);
    expect(f.git(path, "rev-parse", "--is-shallow-repository")).toBe("false");
    // No template: no sample hooks were copied.
    expect(existsSync(join(path, ".git", "hooks")) ? readdirSync(join(path, ".git", "hooks")) : []).toEqual([]);
  });

  it("refuses a main that moved since the confirmation, a changed tag and an untrusted endpoint", async () => {
    const { f, pins } = upstream();
    const git = f.env().git!;
    await expect(cloneInto({ git, checkout: scratch(f), pins: { ...pins, mainCommit: pins.tagCommit }, trustedUpstreams: [f.upstream], nodeVersion: "24.15.0" }))
      .rejects.toMatchObject({ code: "target-moved" });
    mkdirSync(join(f.root, "s2"), { mode: 0o700 });
    await expect(cloneInto({ git, checkout: join(f.root, "s2"), pins: { ...pins, tagObject: pins.mainCommit }, trustedUpstreams: [f.upstream], nodeVersion: "24.15.0" }))
      .rejects.toMatchObject({ code: "npm-baseline-unproved" });
    mkdirSync(join(f.root, "s3"), { mode: 0o700 });
    await expect(cloneInto({ git, checkout: join(f.root, "s3"), pins, trustedUpstreams: ["/srv/example/other.git"], nodeVersion: "24.15.0" }))
      .rejects.toMatchObject({ code: "upstream-untrusted" });
  });

  it("refuses a wrong floor: a missing release tag or one that is not on trusted main", async () => {
    const { f, pins } = upstream();
    const git = f.env().git!;
    await expect(cloneInto({ git, checkout: scratch(f), pins: { ...pins, installedVersion: "0.27.9" }, trustedUpstreams: [f.upstream], nodeVersion: "24.15.0" }))
      .rejects.toMatchObject({ code: "npm-baseline-unproved" });
    // A release tag on a side branch, not on main.
    f.git(f.work, "checkout", "-q", "-b", "side", pins.tagCommit);
    const side = f.commitIn(f.work, "side release", { "packages/app/package.json": `${JSON.stringify({ name: "@mono-agent/app", version: "0.27.2" })}\n` });
    f.git(f.work, "tag", "-a", "-m", "side", "v0.27.2");
    f.git(f.work, "push", "-q", "origin", "v0.27.2");
    mkdirSync(join(f.root, "s2"), { mode: 0o700 });
    await expect(cloneInto({ git, checkout: join(f.root, "s2"), trustedUpstreams: [f.upstream], nodeVersion: "24.15.0",
      pins: { ...pins, installedVersion: "0.27.2", tagObject: f.git(f.upstream, "rev-parse", "refs/tags/v0.27.2"), tagCommit: side } }))
      .rejects.toMatchObject({ code: "npm-baseline-unproved" });
  });

  it("refuses a target lower than the installed release and a Node outside the target's engines", async () => {
    const { f, pins } = upstream();
    const git = f.env().git!;
    await expect(cloneInto({ git, checkout: scratch(f), pins, trustedUpstreams: [f.upstream], nodeVersion: "22.0.0" }))
      .rejects.toMatchObject({ code: "node-incompatible" });
    const lower = f.publish("chore: lower", { "packages/app/package.json": `${JSON.stringify({ name: "@mono-agent/app", version: "0.27.0" })}\n` });
    mkdirSync(join(f.root, "s2"), { mode: 0o700 });
    await expect(cloneInto({ git, checkout: join(f.root, "s2"), pins: { ...pins, mainCommit: lower }, trustedUpstreams: [f.upstream], nodeVersion: "24.15.0" }))
      .rejects.toMatchObject({ code: "npm-downgrade" });
  });

  it("reports a fetch that exceeds its deadline as unreachable", async () => {
    const { f, pins } = upstream();
    const inner = f.env().git!;
    const git: typeof inner = async (args, options) => {
      if (args[0] === "fetch") {
        expect(options.timeoutMs).toBe(600_000);
        return { code: null, stdout: "", stderr: "", timedOut: true, truncated: false } as unknown as Awaited<ReturnType<typeof inner>>;
      }
      return await inner(args, options);
    };
    await expect(cloneInto({ git, checkout: scratch(f), pins, trustedUpstreams: [f.upstream], nodeVersion: "24.15.0" }))
      .rejects.toMatchObject({ code: "upstream-unreachable", message: expect.stringContaining("10 minutes") });
  });
});

describe("node engines check", () => {
  it("evaluates exactly the project's full-version lower bound and refuses every other form", () => {
    expect(nodeSatisfies("24.15.0", ">=24.15.0")).toBe("satisfied");
    expect(nodeSatisfies("v25.1.0", ">=24.15.0")).toBe("satisfied");
    expect(nodeSatisfies("24.16.3", ">= 24.15.0")).toBe("satisfied");
    expect(nodeSatisfies("24.14.9", ">=24.15.0")).toBe("unsatisfied");
    expect(nodeSatisfies("24.15.0-pre", ">=24.15.0")).toBe("unsatisfied");
    // Never approximated: a bare major is not read as an exact version, nor are ranges, carets, tildes or tags.
    for (const range of ["24", ">=24", ">=24.15", "^24.1 || ^26", ">=24 <25", "~24.15", "24.x", "latest", ">=24.15.0 <26.0.0", ">=24.15.0 || >=26.0.0"]) {
      expect(nodeSatisfies("24.15.0", range)).toBe("unsupported");
    }
  });

  it("refuses an unsupported engines form with the node-incompatible code", async () => {
    const { f, pins } = upstream();
    const main = f.publish("chore: engines", { "package.json": `${JSON.stringify({ name: "mono-agent", private: true, engines: { node: "24" } })}\n` });
    await expect(cloneInto({ git: f.env().git!, checkout: scratch(f), pins: { ...pins, mainCommit: main }, trustedUpstreams: [f.upstream], nodeVersion: "24.15.0" }))
      .rejects.toMatchObject({ code: "node-incompatible", message: expect.stringContaining("not the form the updater evaluates") });
  });
});
