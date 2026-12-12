import { existsSync, renameSync, symlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { cleanBuildOutputs } from "../clean-dist.mjs";

const tempDirs = [];

async function fixtureRepo(directories) {
  const repoRoot = await mkdtemp(join(tmpdir(), "mono-agent-clean-dist-"));
  tempDirs.push(repoRoot);
  for (const directory of directories) {
    await mkdir(join(repoRoot, directory), { recursive: true });
  }
  return repoRoot;
}

async function childPreload(source) {
  const preloadRoot = await mkdtemp(join(tmpdir(), "mono-agent-clean-dist-preload-"));
  tempDirs.push(preloadRoot);
  const preloadPath = join(preloadRoot, "preload.cjs");
  await writeFile(preloadPath, source);
  return preloadPath;
}

function childEnvironment(preloadPath) {
  return {
    ...process.env,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require=${preloadPath}`.trim(),
  };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("clean-dist", () => {
  it("removes build output across every workspace parent, including nested webapp and extension bundles", async () => {
    const repoRoot = await fixtureRepo([
      "packages/channel-telegram/dist",
      "packages/channel-telegram/src",
      "packages/web/webapp/dist",
      "packages/web/extension/dist",
      "extras/channel-whatsapp/dist",
      "demos/final-agent/dist",
      "demos/generic-fixture/dist",
    ]);
    await writeFile(join(repoRoot, "packages/channel-telegram/dist/ask.js"), "");
    await writeFile(join(repoRoot, "packages/channel-telegram/src/index.ts"), "");
    await writeFile(join(repoRoot, "demos/final-agent/dist/cli.js"), "runnable legacy demo");
    await writeFile(join(repoRoot, "demos/generic-fixture/dist/index.js"), "fixture");

    const removed = cleanBuildOutputs({ repoRoot, log: () => {} });

    expect(removed.sort()).toEqual([
      "demos/final-agent/dist",
      "extras/channel-whatsapp/dist",
      "packages/channel-telegram/dist",
      "packages/web/extension/dist",
      "packages/web/webapp/dist",
    ]);
    expect(existsSync(join(repoRoot, "packages/channel-telegram/dist"))).toBe(false);
    expect(existsSync(join(repoRoot, "demos/final-agent/dist/cli.js"))).toBe(false);
    expect((await readdir(join(repoRoot, "demos/final-agent"))).some(
      (entry) => entry.startsWith(".dist.cleaning-"),
    )).toBe(false);
    // Sources are never touched — only generated output is removed.
    expect(existsSync(join(repoRoot, "packages/channel-telegram/src/index.ts"))).toBe(true);
    // Generic demo-named fixtures are outside the exact retired output contract.
    expect(existsSync(join(repoRoot, "demos/generic-fixture/dist/index.js"))).toBe(true);
  });

  it("removes declaration output without requiring every package to emit types", async () => {
    const repoRoot = await fixtureRepo([
      "packages/turn/types",
      "packages/config/src",
    ]);
    await writeFile(join(repoRoot, "packages/turn/types/x.d.ts"), "");
    await writeFile(join(repoRoot, "packages/config/src/index.ts"), "");
    const logs = [];

    expect(cleanBuildOutputs({ repoRoot, log: (message) => logs.push(message) })).toEqual([
      "packages/turn/types",
    ]);
    expect(logs).toEqual([
      "removed packages/turn/types",
      "clean: removed 1 build output directory",
    ]);
    expect(existsSync(join(repoRoot, "packages/turn/types/x.d.ts"))).toBe(false);
    // A package that has no declaration-only output is traversed without changing its sources.
    expect(existsSync(join(repoRoot, "packages/config/src/index.ts"))).toBe(true);
  });

  it("removes only untracked retired turn products with the matching authored twin", async () => {
    const repoRoot = await fixtureRepo(["packages/turn/src/nested", "packages/other/src"]);
    execFileSync("git", ["init", "--quiet", repoRoot]);
    const retired = ["index.js", "index.js.map", "nested/runner.mjs", "nested/runner.mjs.map", "map-only.js.map", "tracked-map.js"];
    const retained = ["index.ts", "nested/runner.mts", "map-only.ts", "orphan.js", "orphan.js.map", "orphan.mjs", "orphan.mjs.map",
      "tracked.ts", "tracked.js", "tracked.js.map", "tracked-map.ts", "tracked-map.js.map", "wrong-twin.ts", "wrong-twin.mjs", "index.d.ts"];
    for (const file of [...retired, ...retained]) await writeFile(join(repoRoot, "packages/turn/src", file), file);
    for (const file of ["index.ts", "index.js", "index.js.map"]) await writeFile(join(repoRoot, "packages/other/src", file), file);
    execFileSync("git", ["-C", repoRoot, "add", "--", "packages/turn/src/tracked.js", "packages/turn/src/tracked.js.map", "packages/turn/src/tracked-map.js.map"]);

    cleanBuildOutputs({ repoRoot, log: () => {} });

    for (const file of retired) expect(existsSync(join(repoRoot, "packages/turn/src", file)), file).toBe(false);
    for (const file of retained) expect(await readFile(join(repoRoot, "packages/turn/src", file), "utf8")).toBe(file);
    for (const file of ["index.ts", "index.js", "index.js.map"]) expect(await readFile(join(repoRoot, "packages/other/src", file), "utf8")).toBe(file);
    cleanBuildOutputs({ repoRoot, log: () => {} });
    for (const file of retained) expect(existsSync(join(repoRoot, "packages/turn/src", file)), file).toBe(true);
  });

  it("preserves source products when a tracked-path inventory cannot be established", async () => {
    const repoRoot = await fixtureRepo(["packages/turn/src"]);
    for (const file of ["index.ts", "index.js"]) await writeFile(join(repoRoot, "packages/turn/src", file), file);
    cleanBuildOutputs({ repoRoot, log: () => {} });
    expect(await readFile(join(repoRoot, "packages/turn/src/index.js"), "utf8")).toBe("index.js");
  });

  it("is idempotent and tolerates absent workspace parents", async () => {
    const repoRoot = await fixtureRepo(["packages/config/dist"]);

    expect(cleanBuildOutputs({ repoRoot, log: () => {} })).toEqual(["packages/config/dist"]);
    expect(cleanBuildOutputs({ repoRoot, log: () => {} })).toEqual([]);
  });

  it("does not follow a symlinked retired-demo parent outside the repository", async () => {
    const repoRoot = await fixtureRepo(["demos"]);
    const externalRoot = await mkdtemp(join(tmpdir(), "mono-agent-external-demo-"));
    tempDirs.push(externalRoot);
    await mkdir(join(externalRoot, "dist"));
    await writeFile(join(externalRoot, "dist/cli.js"), "external data");
    await symlink(externalRoot, join(repoRoot, "demos/final-agent"), "dir");
    const logs = [];

    expect(cleanBuildOutputs({ repoRoot, log: (line) => logs.push(line) })).toEqual([]);

    expect(existsSync(join(externalRoot, "dist/cli.js"))).toBe(true);
    expect(logs).toContain(
      "skipped demos/final-agent/dist: a parent path is a symbolic link",
    );
  });

  it("fails closed when a validated retired-demo parent is swapped to an external symlink", async () => {
    const repoRoot = await fixtureRepo(["demos/final-agent/dist"]);
    const externalRoot = await mkdtemp(join(tmpdir(), "mono-agent-external-demo-race-"));
    tempDirs.push(externalRoot);
    await mkdir(join(externalRoot, "dist"));
    await writeFile(join(externalRoot, "dist/cli.js"), "external data");
    const originalParent = join(repoRoot, "demos/final-agent");
    const movedParent = join(repoRoot, "demos/final-agent-original");
    const logs = [];

    const removed = cleanBuildOutputs({
      repoRoot,
      log: (line) => logs.push(line),
      beforeRetiredOutputRemoval: () => {
        renameSync(originalParent, movedParent);
        symlinkSync(externalRoot, originalParent, "dir");
      },
    });

    expect(removed).toEqual([]);
    expect(existsSync(join(externalRoot, "dist/cli.js"))).toBe(true);
    expect(existsSync(join(movedParent, "dist"))).toBe(true);
    expect(logs).toContain(
      "skipped demos/final-agent/dist: path identity changed during deletion",
    );
  });

  it("fails closed when the validated parent inode is moved outside and linked back", async () => {
    const repoRoot = await fixtureRepo(["demos/final-agent/dist"]);
    const outsideRoot = await mkdtemp(join(tmpdir(), "mono-agent-moved-demo-parent-"));
    tempDirs.push(outsideRoot);
    const originalParent = join(repoRoot, "demos/final-agent");
    const movedParent = join(outsideRoot, "moved-final-agent");
    await writeFile(join(originalParent, "dist/cli.js"), "moved outside data");
    const logs = [];

    const removed = cleanBuildOutputs({
      repoRoot,
      log: (line) => logs.push(line),
      beforeRetiredOutputRemoval: () => {
        renameSync(originalParent, movedParent);
        symlinkSync(movedParent, originalParent, "dir");
      },
    });

    expect(removed).toEqual([]);
    expect(existsSync(join(movedParent, "dist/cli.js"))).toBe(true);
    expect(logs).toContain(
      "skipped demos/final-agent/dist: path identity changed during deletion",
    );
  });

  it("does not report success when the named entry is replaced after inspection", async () => {
    const repoRoot = await fixtureRepo([
      "demos/final-agent/dist",
      "demos/final-agent/replacement",
    ]);
    const parent = join(repoRoot, "demos/final-agent");
    await writeFile(join(parent, "dist/cli.js"), "original runnable demo");
    await writeFile(join(parent, "replacement/keep.txt"), "replacement data");
    const logs = [];

    const removed = cleanBuildOutputs({
      repoRoot,
      log: (line) => logs.push(line),
      beforeRetiredOutputRemoval: () => {
        renameSync(join(parent, "dist"), join(parent, "dist.original"));
        renameSync(join(parent, "replacement"), join(parent, "dist"));
      },
    });

    expect(removed).toEqual([]);
    expect(await readFile(join(parent, "dist/keep.txt"), "utf8")).toBe("replacement data");
    expect(await readFile(join(parent, "dist.original/cli.js"), "utf8")).toBe(
      "original runnable demo",
    );
    expect(logs).toContain(
      "skipped demos/final-agent/dist: path identity changed during deletion",
    );
    expect(logs).not.toContain("removed demos/final-agent/dist");
  });

  it("quarantines but does not delete an entry replaced immediately after the child inspection", async () => {
    const repoRoot = await fixtureRepo([
      "demos/final-agent/dist",
      "demos/final-agent/replacement",
    ]);
    const parent = join(repoRoot, "demos/final-agent");
    await writeFile(join(parent, "dist/cli.js"), "original runnable demo");
    await writeFile(join(parent, "replacement/keep.txt"), "replacement data");
    const preloadPath = await childPreload(`
const fs = require("node:fs");
const nativeLstatSync = fs.lstatSync;
let swapped = false;
fs.lstatSync = function patchedLstatSync(candidate, ...args) {
  const details = nativeLstatSync.call(this, candidate, ...args);
  if (!swapped && candidate === "dist") {
    swapped = true;
    fs.renameSync("dist", "dist.original");
    fs.renameSync("replacement", "dist");
  }
  return details;
};
`);
    const logs = [];

    const removed = cleanBuildOutputs({
      repoRoot,
      log: (line) => logs.push(line),
      retiredOutputChildEnv: childEnvironment(preloadPath),
    });

    expect(removed).toEqual([]);
    const pending = (await readdir(parent)).filter((entry) => entry.startsWith(".dist.cleaning-"));
    expect(pending).toHaveLength(1);
    expect(await readFile(join(parent, pending[0], "keep.txt"), "utf8")).toBe("replacement data");
    expect(await readFile(join(parent, "dist.original/cli.js"), "utf8")).toBe(
      "original runnable demo",
    );
    expect(logs.some((line) => line.includes("quarantine identity mismatch")
      && line.includes(`inspect`)
      && line.includes(pending[0]))).toBe(true);
    expect(logs).not.toContain("removed demos/final-agent/dist");
  });

  it("reports a quarantine cleanup failure and preserves the inspected entry", async () => {
    const repoRoot = await fixtureRepo(["demos/final-agent/dist"]);
    const parent = join(repoRoot, "demos/final-agent");
    await writeFile(join(parent, "dist/cli.js"), "original runnable demo");
    const preloadPath = await childPreload(`
const fs = require("node:fs");
const nativeRmSync = fs.rmSync;
fs.rmSync = function patchedRmSync(candidate, options) {
  if (typeof candidate === "string" && candidate.startsWith(".dist.cleaning-")) {
    const error = new Error("injected quarantine cleanup failure");
    error.code = "EIO";
    throw error;
  }
  return nativeRmSync.call(this, candidate, options);
};
`);

    let cleanupError;
    try {
      cleanBuildOutputs({
        repoRoot,
        log: () => {},
        retiredOutputChildEnv: childEnvironment(preloadPath),
      });
    } catch (error) {
      cleanupError = error;
    }

    expect(cleanupError).toMatchObject({
      code: "RETIRED_OUTPUT_QUARANTINE_CLEANUP_FAILED",
      quarantineState: "retained",
    });
    expect(cleanupError.message).toContain("quarantine cleanup failed (EIO)");
    expect(cleanupError.quarantinePath).toMatch(/\.dist\.cleaning-/u);
    expect(await readFile(join(cleanupError.quarantinePath, "cli.js"), "utf8")).toBe(
      "original runnable demo",
    );
    expect(existsSync(join(parent, "dist"))).toBe(false);
  });

  it("detects a retained pending deletion on the next cleanup invocation", async () => {
    const repoRoot = await fixtureRepo(["demos/final-agent/dist"]);
    const parent = join(repoRoot, "demos/final-agent");
    await writeFile(join(parent, "dist/cli.js"), "original runnable demo");
    const preloadPath = await childPreload(`
const fs = require("node:fs");
const nativeRmSync = fs.rmSync;
fs.rmSync = function patchedRmSync(candidate, options) {
  if (typeof candidate === "string" && candidate.startsWith(".dist.cleaning-")) return;
  return nativeRmSync.call(this, candidate, options);
};
`);
    const firstLogs = [];

    const firstRemoved = cleanBuildOutputs({
      repoRoot,
      log: (line) => firstLogs.push(line),
      retiredOutputChildEnv: childEnvironment(preloadPath),
    });

    expect(firstRemoved).toEqual([]);
    const pending = (await readdir(parent)).filter((entry) => entry.startsWith(".dist.cleaning-"));
    expect(pending).toHaveLength(1);
    expect(await readFile(join(parent, pending[0], "cli.js"), "utf8")).toBe(
      "original runnable demo",
    );
    expect(firstLogs.some((line) => line.includes("quarantine cleanup incomplete")
      && line.includes("remains at")
      && line.includes(pending[0]))).toBe(true);
    expect(firstLogs).not.toContain("removed demos/final-agent/dist");

    const secondLogs = [];
    const secondRemoved = cleanBuildOutputs({
      repoRoot,
      log: (line) => secondLogs.push(line),
    });

    expect(secondRemoved).toEqual([]);
    expect(await readFile(join(parent, pending[0], "cli.js"), "utf8")).toBe(
      "original runnable demo",
    );
    const canonicalPending = join(await realpath(parent), pending[0]);
    expect(secondLogs).toContain(
      `skipped demos/final-agent/dist: retained pending deletion requires inspection at ${canonicalPending}`,
    );
    expect(secondLogs).not.toContain("removed demos/final-agent/dist");
  });

  it("classifies a signal-terminated remover after rename and detects its pending entry on retry", async () => {
    const repoRoot = await fixtureRepo(["demos/final-agent/dist"]);
    const parent = join(repoRoot, "demos/final-agent");
    await writeFile(join(parent, "dist/cli.js"), "original runnable demo");
    const preloadPath = await childPreload(`
const fs = require("node:fs");
const nativeRenameSync = fs.renameSync;
fs.renameSync = function patchedRenameSync(source, destination) {
  nativeRenameSync.call(this, source, destination);
  if (source === "dist" && String(destination).startsWith(".dist.cleaning-")) {
    process.kill(process.pid, "SIGTERM");
  }
};
`);
    const firstLogs = [];

    let protocolError;
    try {
      cleanBuildOutputs({
        repoRoot,
        log: (line) => firstLogs.push(line),
        retiredOutputChildEnv: childEnvironment(preloadPath),
      });
    } catch (error) {
      protocolError = error;
    }

    expect(protocolError).toMatchObject({
      code: "RETIRED_OUTPUT_REMOVAL_PROTOCOL_FAILED",
      quarantineState: "retained",
      signal: "SIGTERM",
      exitCode: null,
    });
    expect(protocolError.message).toContain("terminated by signal SIGTERM");
    expect(protocolError.message).toContain("quarantine state is retained");
    expect(protocolError.quarantinePath).toMatch(/\.dist\.cleaning-/u);
    expect(await readFile(join(protocolError.quarantinePath, "cli.js"), "utf8")).toBe(
      "original runnable demo",
    );
    expect(firstLogs).not.toContain("removed demos/final-agent/dist");

    const secondLogs = [];
    expect(cleanBuildOutputs({
      repoRoot,
      log: (line) => secondLogs.push(line),
    })).toEqual([]);
    expect(secondLogs).toContain(
      `skipped demos/final-agent/dist: retained pending deletion requires inspection at ${protocolError.quarantinePath}`,
    );
    expect(await readFile(join(protocolError.quarantinePath, "cli.js"), "utf8")).toBe(
      "original runnable demo",
    );
    expect(secondLogs).not.toContain("removed demos/final-agent/dist");
  });

  it("does not start a new retired-output cleanup while a prior pending entry exists", async () => {
    const repoRoot = await fixtureRepo([
      "demos/final-agent/dist",
      "demos/final-agent/.dist.cleaning-11111111-2222-3333-4444-555555555555",
    ]);
    const parent = join(repoRoot, "demos/final-agent");
    const pending = join(parent, ".dist.cleaning-11111111-2222-3333-4444-555555555555");
    await writeFile(join(parent, "dist/cli.js"), "new runnable demo");
    await writeFile(join(pending, "cli.js"), "retained runnable demo");
    const logs = [];

    const removed = cleanBuildOutputs({ repoRoot, log: (line) => logs.push(line) });

    expect(removed).toEqual([]);
    expect(await readFile(join(parent, "dist/cli.js"), "utf8")).toBe("new runnable demo");
    expect(await readFile(join(pending, "cli.js"), "utf8")).toBe("retained runnable demo");
    const canonicalPending = join(
      await realpath(parent),
      ".dist.cleaning-11111111-2222-3333-4444-555555555555",
    );
    expect(logs).toContain(
      `skipped demos/final-agent/dist: retained pending deletion requires inspection at ${canonicalPending}`,
    );
    expect(logs).not.toContain("removed demos/final-agent/dist");
  });
});
