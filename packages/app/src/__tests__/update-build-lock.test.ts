import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  acquireBuildLock,
  BuildLockBusyError,
  buildLockPath,
  describeBuildLock,
  inspectBuildLock,
  reclaimAbandonedBuildLock,
  releaseBuildLock,
} from "../service/update/build-lock.js";
import { readBuildAttestation } from "../service/update/install.js";

interface ScriptLock { readonly fd: number }
interface ProvenanceModule {
  acquireBuildLock(repo: string): ScriptLock;
  releaseBuildLock(repo: string, lock: ScriptLock): void;
  BUILD_LOCK_FILENAME: string;
}
const script = async (): Promise<ProvenanceModule> =>
  await import(new URL("../../../../scripts/lib/build-provenance.mjs", import.meta.url).href) as ProvenanceModule;

let repo: string | undefined;
afterEach(async () => { if (repo !== undefined) await rm(repo, { recursive: true, force: true }); repo = undefined; });
async function freshRepo(): Promise<string> {
  repo = await realpath(await mkdtemp(join(tmpdir(), "mono-agent-build-lock-")));
  return repo;
}

describe("build lock (TypeScript twin of scripts/lib/build-provenance.mjs)", () => {
  it("is wire-compatible with the script in both orders", async () => {
    const provenance = await script();
    const root = await freshRepo();
    expect(provenance.BUILD_LOCK_FILENAME).toBe(".mono-agent-build.lock");

    // Script first: TypeScript refuses, the app reader reports a build in progress.
    const scriptLock = provenance.acquireBuildLock(root);
    const scriptBytes = await readFile(buildLockPath(root), "utf8");
    expect(() => acquireBuildLock(root)).toThrow(BuildLockBusyError);
    expect((await readBuildAttestation(root)).attestation).toEqual({ state: "unattested", reason: "building" });
    provenance.releaseBuildLock(root, scriptLock);

    // TypeScript first: the script refuses; identical bytes and mode.
    const lock = acquireBuildLock(root);
    expect(await readFile(buildLockPath(root), "utf8")).toBe(scriptBytes.replace(/"pid":\d+/u, `"pid":${String(process.pid)}`));
    expect((await stat(buildLockPath(root))).mode & 0o777).toBe(0o600);
    expect(() => provenance.acquireBuildLock(root)).toThrow();
    expect(inspectBuildLock(root)).toEqual({ state: "held", pid: process.pid, pidAlive: true });
    releaseBuildLock(root, lock);
    expect(inspectBuildLock(root)).toEqual({ state: "absent" });

    // And the script can take it again afterwards.
    provenance.releaseBuildLock(root, provenance.acquireBuildLock(root));
  });

  it("never removes a legacy, foreign or dead-owner lock; it explains it", async () => {
    const root = await freshRepo();
    await writeFile(buildLockPath(root), "legacy build lock\n", { mode: 0o600 });
    const legacy = inspectBuildLock(root);
    expect(legacy.state).toBe("unprovable");
    expect(describeBuildLock(legacy)).toContain("remove .mono-agent-build.lock");
    expect(() => acquireBuildLock(root)).toThrow(BuildLockBusyError);
    expect(await readFile(buildLockPath(root), "utf8")).toBe("legacy build lock\n");

    await writeFile(buildLockPath(root), `${JSON.stringify({ schemaVersion: 1, pid: 999_999 })}\n`, { mode: 0o600 });
    const dead = inspectBuildLock(root, () => false);
    expect(dead).toEqual({ state: "held", pid: 999_999, pidAlive: false });
    expect(describeBuildLock(dead)).toContain("no longer running");
    expect(() => acquireBuildLock(root)).toThrow(BuildLockBusyError);
    expect(await readFile(buildLockPath(root), "utf8")).toContain("999999");
  });

  it("refuses to release a lock whose inode was replaced", async () => {
    const root = await freshRepo();
    const lock = acquireBuildLock(root);
    await rm(buildLockPath(root));
    await writeFile(buildLockPath(root), "someone else\n", { mode: 0o600 });
    expect(() => releaseBuildLock(root, lock)).toThrow(/identity changed/u);
    expect(await readFile(buildLockPath(root), "utf8")).toBe("someone else\n");
  });
});

describe.skipIf(process.platform === "win32")("reclaiming the lock of a root build the update killed", () => {
  /** A child that takes the build lock with the SCRIPT's own code and then hangs, as a killed root build would. */
  async function scriptLockHolder(root: string): Promise<{ readonly pid: number; kill(): Promise<void> }> {
    const moduleUrl = new URL("../../../../scripts/lib/build-provenance.mjs", import.meta.url).href;
    const child = spawn(process.execPath, ["--input-type=module", "-e",
      `const { acquireBuildLock } = await import(${JSON.stringify(moduleUrl)}); acquireBuildLock(${JSON.stringify(root)}); setInterval(() => {}, 1000);`],
    { stdio: "ignore", detached: true });
    let exited = false;
    const exit = new Promise((resolve) => child.once("exit", () => { exited = true; resolve(undefined); }));
    const kill = async (): Promise<void> => {
      if (exited) return;
      try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already gone */ }
      await exit;
    };
    try {
      // A complete, valid record naming the child (not only the pathname), generous for a loaded host.
      const deadline = Date.now() + 30_000;
      for (;;) {
        const inspection = inspectBuildLock(root);
        if (inspection.state === "held" && inspection.pid === child.pid) break;
        if (Date.now() > deadline) throw new Error("the script did not take the lock");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } catch (error) {
      await kill();
      throw error;
    }
    return { pid: child.pid!, kill };
  }

  it("removes exactly the script lock whose writer is proven gone, and keeps a live, older or foreign one", async () => {
    const root = await freshRepo();
    const started = Date.now();
    const holder = await scriptLockHolder(root);
    try {
      // Still running: kept (after the bounded wait).
      expect(await reclaimAbandonedBuildLock(root, { createdAtOrAfterMs: started, waitMs: 200 })).toMatchObject({ state: "kept", detail: expect.stringMatching(/still running/u) });
      await holder.kill();
      // A lock created before this build step started is never this build's: kept.
      expect(await reclaimAbandonedBuildLock(root, { createdAtOrAfterMs: Date.now() + 60_000 })).toMatchObject({ state: "kept", detail: expect.stringMatching(/predates/u) });
      expect(await reclaimAbandonedBuildLock(root, { createdAtOrAfterMs: started })).toEqual({ state: "reclaimed", pid: holder.pid });
      expect(inspectBuildLock(root)).toEqual({ state: "absent" });
      // The script (and the TypeScript twin) can build again.
      const provenance = await script();
      provenance.releaseBuildLock(root, provenance.acquireBuildLock(root));
      expect(await reclaimAbandonedBuildLock(root, { createdAtOrAfterMs: started })).toEqual({ state: "absent" });
      // A legacy or foreign file is never removed.
      await writeFile(buildLockPath(root), "legacy\n", { mode: 0o600 });
      expect(await reclaimAbandonedBuildLock(root, { createdAtOrAfterMs: started })).toMatchObject({ state: "kept", detail: expect.stringMatching(/legacy or foreign/u) });
      expect(existsSync(buildLockPath(root))).toBe(true);
    } finally {
      // Never leak the detached holder, whatever failed above.
      await holder.kill();
    }
  });

  it("keeps a recent lock with a dead PID unless it is byte- and metadata-exact", async () => {
    const root = await freshRepo();
    const started = Date.now();
    const deadPid = 2_147_483_000;
    const cases: readonly (readonly [string, number])[] = [
      [`${JSON.stringify({ schemaVersion: 1, pid: deadPid, note: "extra" })}\n`, 0o600],
      [`{ "schemaVersion": 1, "pid": ${String(deadPid)} }\n`, 0o600],
      [`${JSON.stringify({ pid: deadPid, schemaVersion: 1 })}\n`, 0o600],
      [`${JSON.stringify({ schemaVersion: 1, pid: deadPid })}\n`, 0o644],
    ];
    for (const [bytes, mode] of cases) {
      await writeFile(buildLockPath(root), bytes, { mode });
      await chmod(buildLockPath(root), mode);
      expect((await reclaimAbandonedBuildLock(root, { createdAtOrAfterMs: started, isAlive: () => false })).state).toBe("kept");
      expect(existsSync(buildLockPath(root))).toBe(true);
      await rm(buildLockPath(root));
    }
    // The canonical record, owner-only: reclaimed.
    await writeFile(buildLockPath(root), `${JSON.stringify({ schemaVersion: 1, pid: deadPid })}\n`, { mode: 0o600 });
    await chmod(buildLockPath(root), 0o600);
    expect(await reclaimAbandonedBuildLock(root, { createdAtOrAfterMs: started, isAlive: () => false })).toEqual({ state: "reclaimed", pid: deadPid });
  });
});
