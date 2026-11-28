import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  acquireBuildLock,
  BuildLockBusyError,
  buildLockPath,
  describeBuildLock,
  inspectBuildLock,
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
