import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  parkApprovedBackgroundSnapshots, startupApprovalDefinitionHash, sweepOrphanedStartupApprovals,
} from "../service/background/approved-background-snapshot.js";
import { currentLifecycleArtifactOwner } from "../service/launchd/lifecycle-artifact-owner.js";
import { pinInstallerRollbackReferences, sweepLauncherRollbackPins } from "../service/launchd/launcher-rollback-pin.js";

async function temporaryHome() {
  return await realpath(await mkdtemp(join(tmpdir(), "mono-launcher-recovery-")));
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const pid = child.pid;
  if (pid === undefined) throw new Error("Fixture process failed to start");
  await new Promise<void>((done, reject) => {
    child.once("error", reject);
    child.once("exit", () => done());
  });
  return pid;
}

it("sweeps only dead rollback pins and does not interfere with an active CLI installer", async () => {
  const home = await temporaryHome();
  try {
    const managedRoot = join(home, ".mono-agent");
    const agents = join(home, "Library/LaunchAgents");
    await mkdir(managedRoot, { mode: 0o700 });
    await mkdir(agents, { recursive: true, mode: 0o700 });
    const node = join(managedRoot, "cli/releases/gen-123-456/runtime/bin/node");
    const xml = `<key>ProgramArguments</key><array><string>${node}</string></array>`;
    await pinInstallerRollbackReferences(home, agents, [xml]);
    const [active] = await readdir(agents);
    const deadPin = join(agents, ".mono-agent-rollback-Dead00");
    const damaged = join(agents, ".mono-agent-rollback-NoMeta");
    await mkdir(deadPin, { mode: 0o700 });
    await mkdir(damaged, { mode: 0o700 });
    const deadOwner = { ...await currentLifecycleArtifactOwner(), pid: await deadPid() };
    await writeFile(join(deadPin, "owner.json"), JSON.stringify(deadOwner), { mode: 0o600 });
    await writeFile(join(deadPin, "definition-0"), xml, { mode: 0o600 });
    const lock = join(managedRoot, ".cli-install-lock");
    await mkdir(lock, { mode: 0o700 });
    await sweepLauncherRollbackPins(home, agents);
    expect(await readdir(agents)).toHaveLength(3);
    await rm(lock, { recursive: true });
    await sweepLauncherRollbackPins(home, agents);
    expect(await readdir(agents)).toEqual([active, ".mono-agent-rollback-NoMeta"].sort());
    expect(await readFile(join(agents, active!, "definition-0"), "utf8")).toBe(xml);
    await expect(readdir(lock)).rejects.toThrow(/ENOENT/u);
  } finally { await rm(home, { recursive: true, force: true }); }
});

it.each(["previous", "replacement", "unknown", "live", "stopped"] as const)("recovers orphaned approvals only for a proved %s definition", async (scenario) => {
  const managedRoot = await temporaryHome();
  try {
    const label = "com.mono-agent.fixture-1234abcd";
    const store = join(managedRoot, "approved-startup");
    const entry = join(store, label);
    await mkdir(entry, { recursive: true, mode: 0o700 });
    await writeFile(join(entry, "fixture"), "previous approval", { mode: 0o600 });
    const definitions = { previous: startupApprovalDefinitionHash(["/mock/old", "worker"]),
      replacement: startupApprovalDefinitionHash(["/mock/shared", "worker"]) };
    const input = { label, managedRoot };
    await parkApprovedBackgroundSnapshots(input, definitions);
    const [archive] = await readdir(store);
    expect(archive).toMatch(/\.quarantined-/u);
    if (scenario !== "live") {
      const metadata = join(store, archive!, "owner.json");
      await writeFile(metadata, JSON.stringify({ owner: { ...await currentLifecycleArtifactOwner(), pid: await deadPid() }, rollback: definitions }));
    }
    await sweepOrphanedStartupApprovals(input, async () => scenario === "replacement" ? definitions.replacement
      : scenario === "unknown" ? undefined : scenario === "stopped" ? null : definitions.previous);
    if (scenario === "previous") {
      expect(await readdir(store)).toEqual([label]);
      expect(await readFile(join(entry, "fixture"), "utf8")).toBe("previous approval");
    } else {
      expect(await readdir(store)).toEqual(scenario === "unknown" || scenario === "live" ? [archive] : []);
    }
  } finally { await rm(managedRoot, { recursive: true, force: true }); }
});

it.skipIf(process.platform !== "darwin").each(["SIGINT", "SIGTERM"] as const)("defers %s through nested cleanup before taking the signal exit", async (signal) => {
  const helper = new URL("../service/launchd/lifecycle-signal-deferral.ts", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { deferLifecycleSignals } from ${JSON.stringify(helper)};
    const outer = deferLifecycleSignals(), inner = deferLifecycleSignals();
    process.kill(process.pid, ${JSON.stringify(signal)});
    await new Promise(resolve => setTimeout(resolve, 40));
    process.stdout.write('rollback complete\\n');
    inner();
    await new Promise(resolve => setTimeout(resolve, 15));
    process.stdout.write('lifecycle lock released\\n');
    outer();
    setTimeout(() => process.exit(88), 300);
  `], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  let failure = "";
  child.stdout.setEncoding("utf8").on("data", (value: string) => { output += value; });
  child.stderr.setEncoding("utf8").on("data", (value: string) => { failure += value; });
  const result = await new Promise<{ code: number | null; signal: string | null }>((done, reject) => {
    child.once("error", reject);
    child.once("close", (code, observed) => done({ code, signal: observed }));
  });
  expect(result, failure).toEqual({ code: null, signal });
  expect(output).toBe("rollback complete\nlifecycle lock released\n");
});
