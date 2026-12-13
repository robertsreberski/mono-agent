import { createHash } from "node:crypto";
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";

import { afterEach, describe, expect, it } from "vitest";

import {
  defaultManagedBackgroundRuntimeDeps,
  ensureManagedBackgroundRuntime as ensureManagedBackgroundRuntimeImpl,
  ensureUpdateRunnerRuntime,
  ManagedRuntimeLaunchError,
  verifyManagedRuntimeLaunch,
} from "../service/managed-runtime/background-runtime.js";
import { verifyManagedRuntimeMaintenanceEntrypoint } from "../service/managed-runtime/managed-runtime-maintenance-entry.js";
import {
  encodeRunnerLaunchProof,
  materializeRunnerLaunch,
  UPDATE_RUNNER_INCOMPATIBLE_DETAIL,
  UpdateRunnerIncompatibleError,
  verifyRunnerLaunch,
} from "../service/update/apply-runner-launch.js";
import { UPDATE_APPLY_RUNNER_ENTRY_FILE } from "../service/update/apply-runner-entry-file.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

const sha256 = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

/** A fictional published app: CLI, recovery-helper entry and updater-runner entry. */
const RUNNER_DECLARATION = "// mono-agent-update-runner-capabilities: isolated-runtime-1\n";

async function fixturePackage(options: { readonly olderRunner?: boolean } = {}): Promise<{ readonly root: string; readonly cliPath: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "mono-agent-pin-source-")));
  roots.push(root);
  const cliPath = join(root, "dist", "cli.js");
  await mkdir(dirname(cliPath), { recursive: true });
  await writeFile(cliPath, "#!/usr/bin/env node\nconsole.log('fixture cli');\n");
  await writeFile(join(root, "dist", "launchd-maintenance-entry.js"), "#!/usr/bin/env node\nexport const helper = true;\n");
  // An older build's runner entry has no declaration: its own verifier only knows the agent namespace.
  await writeFile(join(root, "dist", UPDATE_APPLY_RUNNER_ENTRY_FILE),
    `#!/usr/bin/env node\n${options.olderRunner === true ? "" : RUNNER_DECLARATION}export const runner = true;\n`);
  await writeFile(join(root, "package.json"), `${JSON.stringify({ name: "@mono-agent/app", version: "4.5.6", type: "module" })}\n`);
  return { root, cliPath };
}

async function homeFixture(): Promise<string> {
  const home = await realpath(await mkdtemp(join(tmpdir(), "mono-agent-pin-home-")));
  roots.push(home);
  return home;
}

/** An agent-namespace runtime as `mono-agent start`/`web start` prepares it (fictional clock). */
async function ensureAgentRuntime(input: { readonly currentCliPath: string; readonly homeDir: string }) {
  let now = Date.now();
  return await ensureManagedBackgroundRuntimeImpl({ ...input, nodePath: process.execPath }, {
    ...defaultManagedBackgroundRuntimeDeps(), now: () => now, sleep: async (ms) => { now += ms; },
  });
}

/**
 * Deterministic stand-in for a metadata-only change (for example an extended
 * attribute) inside a closure: same mode, new directory ctime. Full
 * verification binds directory ctimes, so the next preparation of this closure
 * id repairs it at the same path.
 */
async function driftDirectoryMetadata(installRoot: string): Promise<void> {
  const dist = join(installRoot, "node_modules", "@mono-agent", "app", "dist");
  const before = await lstat(dist, { bigint: true });
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  await chmod(dist, Number(before.mode & 0o7777n));
  expect((await lstat(dist, { bigint: true })).ctimeNs).not.toBe(before.ctimeNs);
}

const helperEntry = (cliPath: string): string => join(dirname(cliPath), "launchd-maintenance-entry.js");

async function expectLaunchRefusal(promise: Promise<unknown>, reason: ManagedRuntimeLaunchError["reason"], homeDir: string): Promise<void> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(ManagedRuntimeLaunchError);
  expect((error as ManagedRuntimeLaunchError).reason).toBe(reason);
  expect((error as Error).message).not.toContain(homeDir);
}

describe("updater runner preparation in its own runtime namespace", () => {
  it("leaves two consumers' shared pinned root, marker and launch and helper proofs intact even when that root drifted", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    // Two agents (fictional Morgan and Riley) and the console started from one CLI share one closure.
    const morgan = await ensureAgentRuntime({ currentCliPath: source.cliPath, homeDir });
    const riley = await ensureAgentRuntime({ currentCliPath: source.cliPath, homeDir });
    expect(riley.installRoot).toBe(morgan.installRoot);
    expect(riley.launchProof).toBe(morgan.launchProof);
    const agentMarker = join(morgan.installRoot, ".mono-agent-runtime.json");
    const markerBefore = await readFile(agentMarker);
    const agentVersionAbiDir = dirname(morgan.installRoot);
    await driftDirectoryMetadata(morgan.installRoot);
    const agentEntriesBefore = (await readdir(agentVersionAbiDir)).sort();

    // Production wiring shared by `mono-agent update` and console Apply/Move.
    const launch = await materializeRunnerLaunch({ currentCliPath: source.cliPath, homeDir });

    // The peers' root is untouched: same path, same marker bytes, nothing quarantined.
    expect(await readFile(agentMarker)).toEqual(markerBefore);
    expect((await readdir(agentVersionAbiDir)).sort()).toEqual(agentEntriesBefore);
    expect(agentEntriesBefore).not.toContain("quarantine");
    for (const consumer of [morgan, riley]) {
      await expect(verifyManagedRuntimeLaunch({ currentCliPath: consumer.cliPath, launchProof: consumer.launchProof, homeDir }))
        .resolves.toMatchObject({ installRoot: morgan.installRoot });
      await expect(verifyManagedRuntimeMaintenanceEntrypoint({
        currentEntrypointPath: helperEntry(consumer.cliPath), launchProof: consumer.launchProof, homeDir,
      })).resolves.toBeUndefined();
    }
    const runnerRoot = join(homeDir, ".mono-agent", "runtimes", "update-runner");
    expect(launch.entryPath.startsWith(`${runnerRoot}/`)).toBe(true);
    expect(launch.entryPath.endsWith(`/node_modules/@mono-agent/app/dist/${UPDATE_APPLY_RUNNER_ENTRY_FILE}`)).toBe(true);
    expect(Buffer.from(launch.launchProof, "base64url").toString("utf8")).not.toContain(homeDir);
    // Verified before import exactly as the runner and a resume verify it.
    await expect(verifyRunnerLaunch({ currentEntrypointPath: launch.entryPath, launchProof: launch.launchProof, homeDir, isolatedOnly: true }))
      .resolves.toBeUndefined();
    await expect(verifyRunnerLaunch({ currentEntrypointPath: launch.entryPath, launchProof: launch.launchProof, homeDir }))
      .resolves.toBeUndefined();

    // Reusable: a second preparation fast-reuses the same finalized runner.
    expect(await materializeRunnerLaunch({ currentCliPath: source.cliPath, homeDir })).toEqual(launch);

    // A runner repair stays inside its namespace: same path, new verified proof, old proof refused.
    await driftDirectoryMetadata(dirname(dirname(dirname(dirname(dirname(launch.entryPath))))));
    const repaired = await materializeRunnerLaunch({ currentCliPath: source.cliPath, homeDir });
    expect(repaired.entryPath).toBe(launch.entryPath);
    expect(repaired.launchProof).not.toBe(launch.launchProof);
    await expect(verifyRunnerLaunch({ currentEntrypointPath: repaired.entryPath, launchProof: repaired.launchProof, homeDir, isolatedOnly: true }))
      .resolves.toBeUndefined();
    await expect(verifyRunnerLaunch({ currentEntrypointPath: launch.entryPath, launchProof: launch.launchProof, homeDir }))
      .rejects.toThrow(/does not match its managed runtime launch proof/u);
    expect(await readdir(join(dirname(dirname(dirname(dirname(dirname(dirname(launch.entryPath))))))))).toContain("quarantine");
    expect(await readFile(agentMarker)).toEqual(markerBefore);
    await expect(verifyManagedRuntimeLaunch({ currentCliPath: morgan.cliPath, launchProof: morgan.launchProof, homeDir }))
      .resolves.toMatchObject({ installRoot: morgan.installRoot });

    // The drift was real: an agent-namespace preparation of that closure repairs it in place.
    expect((await ensureAgentRuntime({ currentCliPath: source.cliPath, homeDir })).verificationMode).toBe("repaired");
  });

  it("never lets a runner-namespace closure launch a service or authenticate a recovery helper", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    const runner = await ensureUpdateRunnerRuntime({ currentCliPath: source.cliPath, nodePath: process.execPath, homeDir });
    expect(runner.installRoot.startsWith(join(homeDir, ".mono-agent", "runtimes", "update-runner"))).toBe(true);
    // Its own (agent-style) proof is intact, yet the namespace is not launchable.
    await expectLaunchRefusal(
      verifyManagedRuntimeLaunch({ currentCliPath: runner.cliPath, launchProof: runner.launchProof, homeDir }), "integrity", homeDir);
    await expect(verifyManagedRuntimeMaintenanceEntrypoint({
      currentEntrypointPath: helperEntry(runner.cliPath), launchProof: runner.launchProof, homeDir,
    })).rejects.toThrow(/invalid managed runtime layout/u);
    // A byte-identical copy under another namespace name is rejected as well.
    const other = runner.installRoot.replace("/runtimes/update-runner/", "/runtimes/other-runner/");
    await mkdir(dirname(other), { recursive: true, mode: 0o700 });
    await cp(runner.installRoot, other, { recursive: true, verbatimSymlinks: true });
    const marker = await readFile(join(runner.installRoot, ".mono-agent-runtime.json"));
    const entryPath = join(dirname(runner.cliPath), UPDATE_APPLY_RUNNER_ENTRY_FILE);
    const proof = encodeRunnerLaunchProof({
      schema: "mono-agent.update-apply-runner-launch.v1",
      markerSha256: sha256(marker),
      runnerEntrySha256: sha256(await readFile(entryPath)),
      installedAt: (JSON.parse(marker.toString("utf8")) as { installedAt: string }).installedAt,
    });
    await expect(verifyRunnerLaunch({ currentEntrypointPath: entryPath, launchProof: proof, homeDir })).resolves.toBeUndefined();
    await expect(verifyRunnerLaunch({
      currentEntrypointPath: entryPath.replace("/runtimes/update-runner/", "/runtimes/other-runner/"), launchProof: proof, homeDir,
    })).rejects.toThrow(/invalid managed runtime layout/u);
    // Malformed: an extra path segment inside the namespace, and a malformed proof.
    await expect(verifyRunnerLaunch({
      currentEntrypointPath: entryPath.replace("/runtimes/update-runner/", "/runtimes/update-runner/extra/"), launchProof: proof, homeDir,
    })).rejects.toThrow(/invalid managed runtime layout/u);
    await expect(verifyRunnerLaunch({ currentEntrypointPath: entryPath, launchProof: "not-a-proof", homeDir }))
      .rejects.toThrow(/malformed|invalid schema|not valid JSON/u);
  });

  it("refuses to prepare a runner whose entry predates the isolated runtime, before any admission", async () => {
    const source = await fixturePackage({ olderRunner: true });
    const homeDir = await homeFixture();
    const error = await materializeRunnerLaunch({ currentCliPath: source.cliPath, homeDir }).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(UpdateRunnerIncompatibleError);
    expect((error as Error).message).toBe(UPDATE_RUNNER_INCOMPATIBLE_DETAIL);
    expect((error as Error).message).not.toContain(homeDir);
    // No fallback: nothing was prepared in the agent namespace.
    await expect(lstat(join(homeDir, ".mono-agent", "runtimes", "agent-app"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps accepting a genuine legacy runner recorded in the agent namespace only for an existing launch or resume", async () => {
    const source = await fixturePackage({ olderRunner: true });
    const homeDir = await homeFixture();
    // What an earlier build recorded: the runner entry of an agent-namespace closure.
    const legacy = await ensureAgentRuntime({ currentCliPath: source.cliPath, homeDir });
    const marker = await readFile(join(legacy.installRoot, ".mono-agent-runtime.json"));
    const entryPath = join(dirname(legacy.cliPath), UPDATE_APPLY_RUNNER_ENTRY_FILE);
    const genuine = {
      schema: "mono-agent.update-apply-runner-launch.v1" as const,
      markerSha256: sha256(marker),
      runnerEntrySha256: sha256(await readFile(entryPath)),
      installedAt: (JSON.parse(marker.toString("utf8")) as { installedAt: string }).installedAt,
    };
    await expect(verifyRunnerLaunch({ currentEntrypointPath: entryPath, launchProof: encodeRunnerLaunchProof(genuine), homeDir }))
      .resolves.toBeUndefined();
    // A new runner is never admitted from the agent namespace.
    await expect(verifyRunnerLaunch({ currentEntrypointPath: entryPath, launchProof: encodeRunnerLaunchProof(genuine), homeDir, isolatedOnly: true }))
      .rejects.toThrow(/invalid managed runtime layout/u);
    // Legacy acceptance is not weaker: a wrong entry digest or tampered entry is refused.
    await expect(verifyRunnerLaunch({
      currentEntrypointPath: entryPath, launchProof: encodeRunnerLaunchProof({ ...genuine, runnerEntrySha256: "c".repeat(64) }), homeDir,
    })).rejects.toThrow(/does not match its managed runtime launch proof/u);
    await writeFile(entryPath, "export const runner = 'tampered';\n");
    await expect(verifyRunnerLaunch({ currentEntrypointPath: entryPath, launchProof: encodeRunnerLaunchProof(genuine), homeDir }))
      .rejects.toThrow(/does not match its managed runtime launch proof/u);
  });
});

describe("a pin whose runtime was already replaced at the same path", () => {
  it("is refused as a pin mismatch, distinct from tampering and a missing root, without leaking paths", async () => {
    const source = await fixturePackage();
    const homeDir = await homeFixture();
    const first = await ensureAgentRuntime({ currentCliPath: source.cliPath, homeDir });
    await driftDirectoryMetadata(first.installRoot);
    const replaced = await ensureAgentRuntime({ currentCliPath: source.cliPath, homeDir });
    expect(replaced.verificationMode).toBe("repaired");
    expect(replaced.installRoot).toBe(first.installRoot);
    expect(replaced.launchProof).not.toBe(first.launchProof);

    // The stale pin is classified, never accepted; its helper cannot verify itself either.
    await expectLaunchRefusal(verifyManagedRuntimeLaunch({ currentCliPath: first.cliPath, launchProof: first.launchProof, homeDir }), "mismatch", homeDir);
    await expect(verifyManagedRuntimeMaintenanceEntrypoint({
      currentEntrypointPath: helperEntry(first.cliPath), launchProof: first.launchProof, homeDir,
    })).rejects.toThrow(/does not match its managed runtime launch proof/u);
    // The replacement's own proof verifies for both the worker and its helper.
    await expect(verifyManagedRuntimeLaunch({ currentCliPath: replaced.cliPath, launchProof: replaced.launchProof, homeDir }))
      .resolves.toMatchObject({ installRoot: replaced.installRoot });
    await expect(verifyManagedRuntimeMaintenanceEntrypoint({
      currentEntrypointPath: helperEntry(replaced.cliPath), launchProof: replaced.launchProof, homeDir,
    })).resolves.toBeUndefined();

    // Genuine tampering stays an integrity refusal, for the current and the stale pin alike.
    const cliBytes = await readFile(replaced.cliPath);
    await writeFile(replaced.cliPath, "console.log('tampered');\n");
    await expectLaunchRefusal(verifyManagedRuntimeLaunch({ currentCliPath: replaced.cliPath, launchProof: replaced.launchProof, homeDir }), "integrity", homeDir);
    await expectLaunchRefusal(verifyManagedRuntimeLaunch({ currentCliPath: first.cliPath, launchProof: first.launchProof, homeDir }), "integrity", homeDir);
    await writeFile(replaced.cliPath, cliBytes);
    await expectLaunchRefusal(verifyManagedRuntimeLaunch({ currentCliPath: first.cliPath, launchProof: first.launchProof, homeDir }), "mismatch", homeDir);
    // A changed marker together with a changed pinned helper entry is integrity, not a mismatch.
    const helperBytes = await readFile(helperEntry(replaced.cliPath));
    await writeFile(helperEntry(replaced.cliPath), "export const helper = 'tampered';\n");
    await expectLaunchRefusal(verifyManagedRuntimeLaunch({ currentCliPath: first.cliPath, launchProof: first.launchProof, homeDir }), "integrity", homeDir);
    await writeFile(helperEntry(replaced.cliPath), helperBytes);
    // Rewriting only the install time is also just a mismatch: the wording never claims a replacement happened.
    const markerPath = join(replaced.installRoot, ".mono-agent-runtime.json");
    const markerBytes = await readFile(markerPath);
    const marker = JSON.parse(markerBytes.toString("utf8")) as Record<string, unknown>;
    await writeFile(markerPath, `${JSON.stringify({ ...marker, installedAt: "2001-02-03T04:05:06.000Z" }, undefined, 2)}\n`, { mode: 0o600 });
    const rewritten = await verifyManagedRuntimeLaunch({ currentCliPath: replaced.cliPath, launchProof: replaced.launchProof, homeDir })
      .then(() => undefined, (caught: unknown) => caught as ManagedRuntimeLaunchError);
    expect(rewritten?.reason).toBe("mismatch");
    expect(rewritten?.message).toMatch(/may have been replaced/u);
    await writeFile(markerPath, markerBytes, { mode: 0o600 });
    // A malformed proof is an integrity refusal; a removed root is missing.
    await expectLaunchRefusal(verifyManagedRuntimeLaunch({ currentCliPath: first.cliPath, launchProof: "%%%", homeDir }), "integrity", homeDir);
    await rm(replaced.installRoot, { recursive: true, force: true });
    await expectLaunchRefusal(verifyManagedRuntimeLaunch({ currentCliPath: first.cliPath, launchProof: first.launchProof, homeDir }), "missing", homeDir);
  });
});
