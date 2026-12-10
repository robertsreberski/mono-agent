import { chmodSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildLaunchdMaintenancePlistXml, buildLaunchdMaintenanceProgramArguments, deriveLaunchdLabel, launchdMaintenanceEntrypointPathForCli, WEB_LAUNCHD_LABEL,
} from "../service/launchd/launchd.js";
import type { LaunchctlResult } from "../service/launchd/launchd.js";
import { startWebBackground, stopWebBackground } from "../service/web/service.js";
import {
  MANAGED_CLONE_LAYOUT_REFUSAL,
  MANAGED_CLONE_MOVE_REFUSAL,
  MANAGED_CLONE_MOVE_STOP_REFUSAL,
  MANAGED_CLONE_STOP_UNVERIFIABLE_REFUSAL,
  MANAGED_CLONE_UNVERIFIABLE_REFUSAL,
  managedCloneLifecycleGuard,
  managedCloneStoppedPath,
  readManagedCloneStopped,
  releaseManagedCloneStop,
  retainManagedCloneStop,
} from "../service/update/managed-clone-guard.js";
import type { ManagedCloneGuardInput } from "../service/update/managed-clone-guard.js";
import { serviceOwnershipReproof } from "../service/update/apply-cutover-lifecycle.js";
import { APPLY_JOURNAL_SCHEMA, writeApplyJournal } from "../service/update/apply-journal.js";
import type { ApplyJournal } from "../service/update/apply-journal.js";
import { HANDOFF_PLAN_SCHEMA } from "../service/update/handoff-plan.js";
import type { HandoffPlan } from "../service/update/handoff-plan.js";
import { MANAGED_CLONE_LIFECYCLE_REFUSAL, managedClonePaths } from "../service/update/managed-clone.js";
import type { WebRecordBinding, WebRecordRead } from "../service/update/inventory.js";
import { ensurePrivateUpdatesDirectory, readUpdatePolicy, updatePaths } from "../service/update/policy.js";
import { createUpdateFixture } from "./fixtures/update-check-fixture.js";
import type { UpdateFixture } from "./fixtures/update-check-fixture.js";

const created: UpdateFixture[] = [];
afterEach(() => {
  for (const f of created.splice(0)) f.cleanup();
});

const STOP_CLONE = { kind: "clone-caller", cloneCli: "/unused", retain: true } as const;

interface Host {
  readonly f: UpdateFixture;
  readonly cloneCli: string;
  readonly npmCli: string;
  readonly launchAgents: string;
  /** launchctl print result for every label not in `printed` (113 = not loaded, 1 = unreadable). */
  printCode: number;
  /** Exact `launchctl print` output of loaded labels. */
  readonly printed: Map<string, string>;
  readonly launchctl: ReturnType<typeof vi.fn>;
  /** A stopped agent's definitions on disk, its helper recording `controllerCli`; returns its label. */
  addAgent(name: string, controllerCli: string): string;
  /** Its recovery helper loaded in launchd, recording `controllerCli` (possibly unlike the plist on disk). */
  loadHelper(name: string, controllerCli: string): void;
  guard(callerCli: string, label: string, command: ManagedCloneGuardInput["command"], web?: WebRecordRead): ReturnType<typeof managedCloneLifecycleGuard>;
}

/** One agent's recovery helper definition, recording `controllerCli`. */
function helperForIn(f: UpdateFixture, name: string, controllerCli: string) {
  const agentDir = join(f.root, "agents", name);
  mkdirSync(agentDir, { recursive: true });
  const configPath = join(agentDir, "mono-agent.config.json");
  const label = deriveLaunchdLabel(configPath);
  const helperLabel = label.replace(/^com\.mono-agent\./u, "com.mono-agent-maintenance.");
  const input = {
    label: helperLabel, nodePath: "/usr/local/bin/node",
    cliPath: launchdMaintenanceEntrypointPathForCli(join(f.home, ".mono-agent", "runtimes", "agent-app", "0.27.1", name, "dist", "cli.js")),
    configPath, cwd: join(f.home, ".mono-agent"), controllerCliPath: controllerCli, agentCwd: agentDir, agentPath: "/usr/bin:/bin",
    expectedManagedRuntimeLaunch: "proof_abc123", environment: { PATH: "/usr/bin:/bin" }, calendarMinute: 7,
  };
  return { label, helperLabel, input };
}

/** A home with a managed clone at the fixed path and an npm-style CLI elsewhere. */
function host(options: { readonly managedClone?: boolean } = {}): Host {
  const f = createUpdateFixture({ managedClone: options.managedClone ?? true });
  created.push(f);
  const cloneCli = join(f.packageRoot, "dist", "cli.js");
  const npmRoot = join(f.root, "prefix", "lib", "node_modules", "@mono-agent", "app");
  mkdirSync(join(npmRoot, "dist"), { recursive: true });
  const npmCli = join(npmRoot, "dist", "cli.js");
  writeFileSync(npmCli, "");
  const launchAgents = join(f.home, "Library", "LaunchAgents");
  mkdirSync(launchAgents, { recursive: true });
  const helperFor = (name: string, controllerCli: string) => helperForIn(f, name, controllerCli);
  writeFileSync(join(launchAgents, `${WEB_LAUNCHD_LABEL}.plist`), "<plist/>\n", { mode: 0o600 });
  const h: Host = {
    f, cloneCli, npmCli, launchAgents,
    printCode: 113,
    printed: new Map(),
    launchctl: vi.fn(async (args: readonly string[]): Promise<LaunchctlResult> => {
      const output = h.printed.get(args[1]?.split("/").at(-1) ?? "");
      if (output !== undefined) return { code: 0, stdout: output, stderr: "" };
      return { code: h.printCode, stdout: "", stderr: h.printCode === 113 ? "Could not find service" : "" };
    }),
    addAgent(name, controllerCli) {
      const { label, helperLabel, input } = helperFor(name, controllerCli);
      const write = (path: string, contents: string): void => { writeFileSync(path, contents, { mode: 0o600 }); chmodSync(path, 0o600); };
      write(join(launchAgents, `${label}.plist`), "<?xml version=\"1.0\"?><plist version=\"1.0\"><dict/></plist>\n");
      write(join(launchAgents, `${helperLabel}.plist`), buildLaunchdMaintenancePlistXml(input));
      return label;
    },
    loadHelper(name, controllerCli) {
      const { helperLabel, input } = helperFor(name, controllerCli);
      const args = buildLaunchdMaintenanceProgramArguments(input);
      h.printed.set(helperLabel, [
        `${helperLabel} = {`, `\tpath = ${join(launchAgents, `${helperLabel}.plist`)}`, `\tprogram = ${args[0]!}`,
        "\targuments = {", ...args.map((argument) => `\t\t${argument}`), "\t}", "}",
      ].join("\n"));
    },
    guard: async (callerCli, label, command, web = { kind: "absent" }) => await managedCloneLifecycleGuard({
      homeDir: f.home, callerCli, label, command, uid: 501, git: f.env().git!,
      ownership: { launchctl: h.launchctl, webRecordRead: async () => web },
    }),
  };
  return h;
}

const record = (controllerCli: string): WebRecordRead => ({ kind: "valid", binding: {
  host: "127.0.0.1", port: 5050, theme: "evergreen", controllerCli, runtimeCli: "/managed/dist/cli.js", runtimeNode: "/managed/node",
} satisfies WebRecordBinding });

const AGENT = "com.mono-agent.atlas-0123abcd";

function clonePolicy(h: Host): void {
  h.f.writePolicy({ schema: "mono-agent.update-policy.v2", sourceKind: "updater-managed-clone" });
}

describe("managed clone lifecycle guard — ordinary hosts are unaffected", () => {
  it("is a no-op without a policy, under an ordinary checkout policy and under an npm policy, and never reads launchd", async () => {
    const h = host({ managedClone: false });
    expect(await h.guard(h.npmCli, AGENT, "start")).toEqual({ kind: "not-applicable" });
    h.f.writePolicy({ schema: "mono-agent.update-policy.v2" });
    expect(await h.guard(h.cloneCli, AGENT, "restart")).toEqual({ kind: "not-applicable" });
    expect(await h.guard(h.npmCli, WEB_LAUNCHD_LABEL, "stop", record(h.cloneCli))).toEqual({ kind: "not-applicable" });
    h.f.writePolicy({ schema: "mono-agent.update-policy.v2", sourceKind: "npm-install", packageRoot: join(h.npmCli, "..", ".."), checkoutPath: undefined, channel: "stable" });
    expect(await h.guard(h.npmCli, AGENT, "stop")).toEqual({ kind: "not-applicable" });
    // Even with unreadable launchd and contradicting definitions, nothing is probed or refused.
    h.printCode = 1;
    const atlas = h.addAgent("atlas", h.npmCli);
    h.loadHelper("atlas", h.cloneCli);
    for (const command of ["start", "restart", "stop", "reset"] as const) {
      expect(await h.guard(h.npmCli, atlas, command)).toEqual({ kind: "not-applicable" });
      expect(await h.guard(h.cloneCli, atlas, command)).toEqual({ kind: "not-applicable" });
    }
    expect(h.launchctl).not.toHaveBeenCalled();
    await retainManagedCloneStop(h.f.home, AGENT, { kind: "not-applicable" });
    expect(await readManagedCloneStopped(h.f.home)).toEqual([]);
  });

  it("stays a no-op with an invalid policy when no managed clone checkout exists", async () => {
    const h = host({ managedClone: false });
    h.f.writePolicy({ schema: "mono-agent.update-policy.v2" });
    writeFileSync(updatePaths(h.f.home).policyPath, "{not json", { mode: 0o600 });
    const git = vi.fn();
    for (const command of ["start", "restart", "stop", "reset"] as const) {
      expect(await managedCloneLifecycleGuard({ homeDir: h.f.home, callerCli: h.npmCli, label: AGENT, command, uid: 501, git, ownership: { launchctl: h.launchctl } }))
        .toEqual({ kind: "not-applicable" });
    }
    expect(git).not.toHaveBeenCalled();
    expect(h.launchctl).not.toHaveBeenCalled();
  });

  it("is a no-op for a clone policy that does not bind the fixed path", async () => {
    const h = host({ managedClone: false });
    h.f.writePolicy({ schema: "mono-agent.update-policy.v2", sourceKind: "updater-managed-clone" });
    expect(await h.guard(h.npmCli, WEB_LAUNCHD_LABEL, "restart", record(h.f.packageRoot))).toEqual({ kind: "not-applicable" });
    expect(h.launchctl).not.toHaveBeenCalled();
  });
});

describe("managed clone lifecycle guard — under a clone policy", () => {
  it("fails closed for every caller when the policy is invalid but the managed clone checkout exists", async () => {
    const h = host();
    clonePolicy(h);
    writeFileSync(updatePaths(h.f.home).policyPath, "{not json", { mode: 0o600 });
    const git = vi.fn();
    for (const caller of [h.npmCli, h.cloneCli]) {
      for (const command of ["start", "restart", "stop", "reset"] as const) {
        const decision = await managedCloneLifecycleGuard({ homeDir: h.f.home, callerCli: caller, label: AGENT, command, uid: 501, git, ownership: { launchctl: h.launchctl } });
        expect(decision).toEqual({ kind: "refused", message: expect.stringMatching(/update policy .* is invalid .* a managed clone exists.*nothing was changed\. Repair the policy, or remove it and re-enroll the clone/u) });
      }
    }
    // One lstat decides: no git and no launchd.
    expect(git).not.toHaveBeenCalled();
    expect(h.launchctl).not.toHaveBeenCalled();
    // Repaired, the ordinary clone rules apply again.
    clonePolicy(h);
    expect(await h.guard(h.cloneCli, AGENT, "start")).toEqual({ kind: "clone-caller", cloneCli: h.cloneCli });
  });

  it("refuses another CLI on a clone-controlled service with the fixed message", async () => {
    const h = host();
    clonePolicy(h);
    for (const command of ["start", "restart", "stop", "reset"] as const) {
      expect(await h.guard(h.npmCli, WEB_LAUNCHD_LABEL, command, record(h.cloneCli))).toEqual({ kind: "refused", message: MANAGED_CLONE_LIFECYCLE_REFUSAL });
    }
    const atlas = h.addAgent("atlas", h.cloneCli);
    expect(await h.guard(h.npmCli, atlas, "restart")).toEqual({ kind: "refused", message: MANAGED_CLONE_LIFECYCLE_REFUSAL });
    // Only `launchctl print` is used to prove it.
    expect(h.launchctl.mock.calls.every(([args]) => (args as readonly string[])[0] === "print")).toBe(true);
  });

  it("refuses when the evidence points to the clone but launchd cannot be read, and when evidence is unreadable", async () => {
    const h = host();
    clonePolicy(h);
    const atlas = h.addAgent("atlas", h.cloneCli);
    const beacon = h.addAgent("beacon", h.npmCli);
    h.printCode = 1;
    expect(await h.guard(h.npmCli, atlas, "restart")).toEqual({ kind: "refused", message: MANAGED_CLONE_LIFECYCLE_REFUSAL });
    expect(await h.guard(h.npmCli, WEB_LAUNCHD_LABEL, "restart", record(h.cloneCli))).toEqual({ kind: "refused", message: MANAGED_CLONE_LIFECYCLE_REFUSAL });
    // The helper records another install but cannot be verified: not the clone's, not retained.
    expect(await h.guard(h.npmCli, beacon, "restart")).toEqual({ kind: "allowed" });
    // Nothing on disk, but launchd cannot be read: not proven absent.
    expect(await h.guard(h.npmCli, AGENT, "start")).toEqual({ kind: "refused", message: MANAGED_CLONE_UNVERIFIABLE_REFUSAL });
    h.printCode = 113;
    // A malformed helper plist or an unreadable console record is not absence either.
    writeFileSync(join(h.launchAgents, `${beacon.replace("com.mono-agent.", "com.mono-agent-maintenance.")}.plist`), "<plist><dict>", { mode: 0o600 });
    expect(await h.guard(h.npmCli, beacon, "start")).toEqual({ kind: "refused", message: MANAGED_CLONE_UNVERIFIABLE_REFUSAL });
    expect(await h.guard(h.npmCli, WEB_LAUNCHD_LABEL, "start", { kind: "invalid" })).toEqual({ kind: "refused", message: MANAGED_CLONE_UNVERIFIABLE_REFUSAL });
  });

  it("treats loaded definitions that contradict the ones on disk as unverifiable, never as foreign", async () => {
    const h = host();
    clonePolicy(h);
    // An older npm helper plist restored on disk while the clone's helper is still loaded.
    const atlas = h.addAgent("atlas", h.npmCli);
    h.loadHelper("atlas", h.cloneCli);
    for (const command of ["start", "restart", "stop"] as const) {
      expect(await h.guard(h.npmCli, atlas, command)).toEqual({ kind: "refused", message: MANAGED_CLONE_UNVERIFIABLE_REFUSAL });
    }
    // The other way round as well: the disk names the clone, the loaded helper another install.
    const beacon = h.addAgent("beacon", h.cloneCli);
    h.loadHelper("beacon", h.npmCli);
    expect(await h.guard(h.npmCli, beacon, "restart")).toEqual({ kind: "refused", message: MANAGED_CLONE_UNVERIFIABLE_REFUSAL });
    // A loaded console whose definition cannot be read against its record proves nothing either.
    h.printed.set(WEB_LAUNCHD_LABEL, `${WEB_LAUNCHD_LABEL} = {\n\tprogram = /bin/sh\n}`);
    expect(await h.guard(h.npmCli, WEB_LAUNCHD_LABEL, "restart", record(h.npmCli))).toEqual({ kind: "refused", message: MANAGED_CLONE_UNVERIFIABLE_REFUSAL });
    // Agreeing definitions keep their exact answers.
    const cedar = h.addAgent("cedar", h.npmCli);
    h.loadHelper("cedar", h.npmCli);
    expect(await h.guard(h.npmCli, cedar, "restart")).toEqual({ kind: "allowed" });
  });

  it("does not let a stale helper plist mask a loaded clone helper when the agent plist is missing", async () => {
    const h = host();
    clonePolicy(h);
    // npm's old helper plist on disk, no agent plist, the clone's helper still loaded.
    const atlas = h.addAgent("atlas", h.npmCli);
    rmSync(join(h.launchAgents, `${atlas}.plist`));
    h.loadHelper("atlas", h.cloneCli);
    for (const command of ["start", "restart", "stop"] as const) {
      expect(await h.guard(h.npmCli, atlas, command)).toEqual({ kind: "refused", message: MANAGED_CLONE_UNVERIFIABLE_REFUSAL });
    }
    expect(await h.guard(h.cloneCli, atlas, "stop")).toEqual({ kind: "refused", message: MANAGED_CLONE_STOP_UNVERIFIABLE_REFUSAL });
    // The same stale plist with nothing loaded still only records another install.
    h.printed.clear();
    expect(await h.guard(h.npmCli, atlas, "stop")).toEqual({ kind: "allowed" });
  });

  it("treats a loaded service that records no controller as unverifiable, unlike an absent one", async () => {
    const h = host();
    clonePolicy(h);
    // A running console whose service record is missing, or names no controller.
    h.printed.set(WEB_LAUNCHD_LABEL, `${WEB_LAUNCHD_LABEL} = {\n\tprogram = /usr/bin/env\n}`);
    const noController: WebRecordRead = { kind: "valid", binding: { host: "127.0.0.1", port: 5050 } };
    for (const web of [{ kind: "absent" } as const, noController]) {
      expect(await h.guard(h.cloneCli, WEB_LAUNCHD_LABEL, "stop", web)).toEqual({ kind: "refused", message: MANAGED_CLONE_STOP_UNVERIFIABLE_REFUSAL });
      expect(await h.guard(h.npmCli, WEB_LAUNCHD_LABEL, "restart", web)).toEqual({ kind: "refused", message: MANAGED_CLONE_UNVERIFIABLE_REFUSAL });
    }
    // A running agent with no recovery helper anywhere.
    h.printed.set(AGENT, `${AGENT} = {\n\tprogram = /usr/bin/env\n}`);
    expect(await h.guard(h.cloneCli, AGENT, "stop")).toEqual({ kind: "refused", message: MANAGED_CLONE_STOP_UNVERIFIABLE_REFUSAL });
    expect(await h.guard(h.npmCli, AGENT, "start")).toEqual({ kind: "refused", message: MANAGED_CLONE_UNVERIFIABLE_REFUSAL });
    expect(await readManagedCloneStopped(h.f.home)).toEqual([]);
    // Not loaded: genuinely absent (agent) or unclaimed definitions (console) stay usable.
    h.printed.clear();
    expect(await h.guard(h.cloneCli, AGENT, "stop")).toEqual({ kind: "clone-caller", cloneCli: h.cloneCli, retain: false });
    expect(await h.guard(h.npmCli, AGENT, "start")).toEqual({ kind: "allowed" });
    expect(await h.guard(h.cloneCli, WEB_LAUNCHD_LABEL, "stop", noController)).toEqual({ kind: "clone-caller", cloneCli: h.cloneCli, retain: false });
    expect(await h.guard(h.npmCli, WEB_LAUNCHD_LABEL, "start", { kind: "absent" })).toEqual({ kind: "allowed" });
  });

  it("refuses the clone's own stop on ambiguous evidence and reserves nothing", async () => {
    const h = host();
    clonePolicy(h);
    h.printCode = 1;
    // Launchd cannot be read for an unused label: the stop is refused, not reserved.
    expect(await h.guard(h.cloneCli, AGENT, "stop")).toEqual({ kind: "refused", message: MANAGED_CLONE_STOP_UNVERIFIABLE_REFUSAL });
    expect(await h.guard(h.cloneCli, WEB_LAUNCHD_LABEL, "stop", { kind: "invalid" })).toEqual({ kind: "refused", message: MANAGED_CLONE_STOP_UNVERIFIABLE_REFUSAL });
    expect(await readManagedCloneStopped(h.f.home)).toEqual([]);
    // Once launchd answers, the label is proven absent and another CLI may use it.
    h.printCode = 113;
    expect(await h.guard(h.cloneCli, AGENT, "stop")).toEqual({ kind: "clone-caller", cloneCli: h.cloneCli, retain: false });
    expect(await h.guard(h.npmCli, AGENT, "start")).toEqual({ kind: "allowed" });
    // The clone's start and restart need no evidence and are never refused for it.
    h.printCode = 1;
    expect(await h.guard(h.cloneCli, AGENT, "restart")).toEqual({ kind: "clone-caller", cloneCli: h.cloneCli });
  });

  it("leaves proven-foreign and genuinely unclaimed services alone, even when the clone once retained a foreign one", async () => {
    const h = host();
    clonePolicy(h);
    await retainManagedCloneStop(h.f.home, WEB_LAUNCHD_LABEL, { ...STOP_CLONE });
    expect(await h.guard(h.npmCli, WEB_LAUNCHD_LABEL, "start", record(h.npmCli))).toEqual({ kind: "allowed" });
    // An agent with no definitions and nothing loaded, never retained.
    expect(await h.guard(h.npmCli, AGENT, "start")).toEqual({ kind: "allowed" });
    const beacon = h.addAgent("beacon", h.npmCli);
    expect(await h.guard(h.npmCli, beacon, "restart")).toEqual({ kind: "allowed" });
  });

  it("lets the clone's own CLI act and retains on stop exactly what points to the clone", async () => {
    const h = host();
    clonePolicy(h);
    expect(await h.guard(h.cloneCli, AGENT, "start")).toEqual({ kind: "clone-caller", cloneCli: h.cloneCli });
    expect(h.launchctl).not.toHaveBeenCalled();
    expect(await h.guard(h.cloneCli, WEB_LAUNCHD_LABEL, "stop", record(h.npmCli))).toEqual({ kind: "clone-caller", cloneCli: h.cloneCli, retain: false });
    const atlas = h.addAgent("atlas", h.cloneCli);
    const stop = await h.guard(h.cloneCli, atlas, "stop");
    expect(stop).toEqual({ kind: "clone-caller", cloneCli: h.cloneCli, retain: true });

    // Retained BEFORE the definitions are removed; afterwards (no evidence) other CLIs stay refused.
    await retainManagedCloneStop(h.f.home, atlas, stop);
    expect(await readManagedCloneStopped(h.f.home)).toEqual([atlas]);
    rmSync(join(h.launchAgents, `${atlas}.plist`));
    rmSync(join(h.launchAgents, `${atlas.replace("com.mono-agent.", "com.mono-agent-maintenance.")}.plist`));
    for (const command of ["start", "restart", "stop"] as const) {
      expect(await h.guard(h.npmCli, atlas, command)).toEqual({ kind: "refused", message: MANAGED_CLONE_LIFECYCLE_REFUSAL });
    }
    // Started again by the clone, the definitions prove it; the retained entry is dropped.
    await releaseManagedCloneStop(h.f.home, atlas, { kind: "clone-caller", cloneCli: h.cloneCli });
    expect(await readManagedCloneStopped(h.f.home)).toEqual([]);
    expect(await h.guard(h.npmCli, atlas, "start")).toEqual({ kind: "allowed" });
  });

  it("never rebuilds an unreadable record and never evicts at capacity", async () => {
    const h = host();
    clonePolicy(h);
    const { file } = managedCloneStoppedPath(h.f.home);
    writeFileSync(file, "{not json", { mode: 0o600 });
    chmodSync(file, 0o600);
    expect(await h.guard(h.npmCli, AGENT, "start")).toEqual({ kind: "refused", message: expect.stringContaining("is unreadable; nothing was changed") });
    // A proven foreign service is still left alone.
    expect(await h.guard(h.npmCli, WEB_LAUNCHD_LABEL, "start", record(h.npmCli))).toEqual({ kind: "allowed" });
    // The clone's stop cannot save the label: it must not stop, and the record is left as it is.
    await expect(retainManagedCloneStop(h.f.home, AGENT, STOP_CLONE)).rejects.toThrow(/unreadable; nothing was changed\. Repair it/u);
    await expect(releaseManagedCloneStop(h.f.home, AGENT, STOP_CLONE)).rejects.toThrow(/unreadable/u);
    expect(await readManagedCloneStopped(h.f.home)).toBe("unreadable");

    const full = Array.from({ length: 256 }, (_, index) => `com.mono-agent.agent${String(index).padStart(3, "0")}-0123abcd`).sort();
    writeFileSync(file, `${JSON.stringify({ schema: "mono-agent.managed-clone-stopped.v1", labels: full })}\n`, { mode: 0o600 });
    await expect(retainManagedCloneStop(h.f.home, AGENT, STOP_CLONE)).rejects.toThrow(/record is full/u);
    expect(await readManagedCloneStopped(h.f.home)).toEqual(full);
    // An entry already retained needs no room.
    await retainManagedCloneStop(h.f.home, full[0]!, STOP_CLONE);
  });

  it("grants no exemption and releases nothing when the clone's layout cannot be verified", async () => {
    const h = host();
    clonePolicy(h);
    await retainManagedCloneStop(h.f.home, AGENT, STOP_CLONE);
    // The enrolled repo is replaced by a symlink to an ordinary checkout.
    const other = createUpdateFixture();
    created.push(other);
    renameSync(h.f.checkout, join(h.f.root, "moved-clone"));
    symlinkSync(other.checkout, h.f.checkout);
    const otherCli = join(other.packageRoot, "dist", "cli.js");
    // Neither the ordinary checkout's CLI nor the literal fixed path is the clone now.
    expect(await h.guard(otherCli, AGENT, "start")).toEqual({ kind: "refused", message: MANAGED_CLONE_LAYOUT_REFUSAL });
    expect(await h.guard(h.cloneCli, AGENT, "start")).toEqual({ kind: "refused", message: MANAGED_CLONE_LAYOUT_REFUSAL });
    // Evidence naming the fixed path literally still points to the clone.
    expect(await h.guard(otherCli, WEB_LAUNCHD_LABEL, "stop", record(h.cloneCli))).toEqual({ kind: "refused", message: MANAGED_CLONE_LAYOUT_REFUSAL });
    // A service proven to belong to another install stays manageable.
    expect(await h.guard(otherCli, WEB_LAUNCHD_LABEL, "stop", record(h.npmCli))).toEqual({ kind: "allowed" });
  });
});

describe("managed clone lifecycle guard — web console lifecycle", () => {
  const webDeps = (h: Host, guard: () => Promise<ManagedCloneGuardResult>) => {
    const calls: string[][] = [];
    let locked = 0;
    let errors = "";
    return {
      calls, locked: () => locked, errors: () => errors,
      deps: {
        platform: "darwin" as const, homeDir: h.f.home, getuid: () => 501,
        prepareState: async () => undefined,
        acquireLifecycleLock: async () => { locked += 1; return async () => undefined; },
        launchctl: async (args: readonly string[]) => { calls.push([...args]); return { code: 113, stdout: "", stderr: "Could not find service" }; },
        managedCloneGuard: guard,
        stdout: { write: () => undefined },
        stderr: { write: (text: string) => { errors += text; } },
      },
    };
  };
  type ManagedCloneGuardResult = Awaited<ReturnType<typeof managedCloneLifecycleGuard>>;

  it("refuses web start/restart and stop under the lifecycle lock before touching launchd", async () => {
    const h = host();
    const run = webDeps(h, async () => ({ kind: "refused", message: MANAGED_CLONE_LIFECYCLE_REFUSAL }));
    expect(await startWebBackground({ positionals: [], env: {}, loopback: true, port: 50_124 }, run.deps, true)).toBe(1);
    expect(await stopWebBackground({ positionals: [], env: {} }, run.deps)).toBe(1);
    expect(run.locked()).toBe(2);
    expect(run.calls.filter((args) => args[0] !== "print")).toEqual([]);
    expect(run.errors()).toContain(MANAGED_CLONE_LIFECYCLE_REFUSAL);
  });

  it("does not stop the clone's console when its retention cannot be saved", async () => {
    const h = host();
    clonePolicy(h);
    const { file } = managedCloneStoppedPath(h.f.home);
    writeFileSync(file, "{not json", { mode: 0o600 });
    const run = webDeps(h, async () => ({ kind: "clone-caller", cloneCli: h.cloneCli, retain: true }));
    expect(await stopWebBackground({ positionals: [], env: {} }, run.deps)).toBe(1);
    expect(run.calls.filter((args) => args[0] !== "print")).toEqual([]);
    expect(run.errors()).toContain("mono-agent web was not stopped");
  });
});

describe("managed clone lifecycle guard — an unresolved move under the npm policy", () => {
  const MOVE_AT = "2026-12-10T10:00:00.000Z";
  async function moving(h: Host, services: ApplyJournal["services"], state: ApplyJournal["state"] = "running"): Promise<void> {
    const npmRoot = join(h.npmCli, "..", "..");
    h.f.writePolicy({ schema: "mono-agent.update-policy.v2", sourceKind: "npm-install", packageRoot: npmRoot, checkoutPath: undefined, channel: "nightly" });
    const clone = managedClonePaths(h.f.home);
    const plan: HandoffPlan = {
      schema: HANDOFF_PLAN_SCHEMA, operationId: "op-0123456789abcdef",
      npm: { packageRoot: npmRoot, cliPath: h.npmCli, version: "0.27.1" },
      clone: { repo: clone.repo, packageRoot: clone.packageRoot, cliPath: clone.cliPath },
      pins: { endpoint: "https://github.com/example/mono-agent.git", installedVersion: "0.27.1", tagObject: "a".repeat(40), tagCommit: "b".repeat(40), mainCommit: "c".repeat(40) },
      tools: { node: "/usr/local/bin/node", git: "/usr/bin/git" },
      cohort: [{ id: "svc_atlas", kind: "agent", label: AGENT, helperSourceGuard: null }], managedElsewhere: [], notRunning: [],
    };
    await ensurePrivateUpdatesDirectory(updatePaths(h.f.home));
    await writeApplyJournal(updatePaths(h.f.home), {
      schema: APPLY_JOURNAL_SCHEMA, operationId: plan.operationId, checkoutPath: clone.repo, target: { channel: "nightly", commit: "c".repeat(40) },
      handoff: { plan, progress: { stage: "admitted", attempt: 1 } }, state, createdAt: MOVE_AT, updatedAt: MOVE_AT,
      phases: [{ name: "submitting", at: MOVE_AT }, ...(state === "terminal" ? [{ name: "terminal" as const, at: MOVE_AT }] : [])],
      services, updater: { label: "com.mono-agent-update" },
      outcome: state === "terminal" ? { result: "succeeded", at: MOVE_AT } : null,
    });
  }
  const entry = (state: ApplyJournal["services"][number]["state"], extra: Partial<ApplyJournal["services"][number]> = {}) =>
    ({ id: AGENT, kind: "agent" as const, label: AGENT, state, updatedAt: MOVE_AT, ...extra });

  it("refuses every caller but the clone's CLI on a transferred or in-flight member, and leaves the rest alone", async () => {
    for (const member of [entry("new"), entry("restarting"), entry("failed", { stoppedDefinition: "d".repeat(64) })]) {
      const h = host({ managedClone: false });
      await moving(h, [member]);
      for (const command of ["start", "restart", "stop", "reset"] as const) {
        expect(await h.guard(h.npmCli, AGENT, command)).toEqual({ kind: "refused", message: MANAGED_CLONE_MOVE_REFUSAL });
      }
      for (const command of ["start", "restart", "reset"] as const) {
        expect(await h.guard(managedClonePaths(h.f.home).cliPath, AGENT, command)).toEqual({ kind: "allowed" });
      }
      // Nothing can retain a moved member for the clone before the commit, so even the clone's stop waits for it.
      expect(await h.guard(managedClonePaths(h.f.home).cliPath, AGENT, "stop")).toEqual({ kind: "refused", message: MANAGED_CLONE_MOVE_STOP_REFUSAL });
      // Members the move has not touched yet, and other labels, stay with the npm CLI.
      expect(await h.guard(h.npmCli, "com.mono-agent.other-0123abcd", "restart")).toEqual({ kind: "not-applicable" });
      expect(h.launchctl).not.toHaveBeenCalled();
    }
    const h = host({ managedClone: false });
    await moving(h, [entry("pending")]);
    expect(await h.guard(h.npmCli, AGENT, "restart")).toEqual({ kind: "not-applicable" });
  });

  it("protects a resumable move too, and nothing once it ended", async () => {
    let h = host({ managedClone: false });
    await moving(h, [entry("failed", { stoppedDefinition: "d".repeat(64) })], "resumable");
    expect(await h.guard(h.npmCli, AGENT, "start")).toMatchObject({ kind: "refused" });
    h = host({ managedClone: false });
    await moving(h, [entry("new")], "terminal");
    expect(await h.guard(h.npmCli, AGENT, "start")).toEqual({ kind: "not-applicable" });
  });

  it("refuses on an unreadable journal only while the managed clone's reservation exists", async () => {
    const h = host({ managedClone: false });
    await moving(h, [entry("new")]);
    writeFileSync(join(updatePaths(h.f.home).directory, "apply-journal.json"), "{not json", { mode: 0o600 });
    expect(await h.guard(h.npmCli, AGENT, "restart")).toEqual({ kind: "not-applicable" });
    mkdirSync(managedClonePaths(h.f.home).container, { recursive: true, mode: 0o700 });
    expect(await h.guard(h.npmCli, AGENT, "restart")).toEqual({ kind: "refused", message: MANAGED_CLONE_UNVERIFIABLE_REFUSAL });
  });

  it("re-reads the policy when the journal it reads ended after an npm policy read (a commit in between)", async () => {
    const h = host();
    const agent = h.addAgent("atlas", h.cloneCli);
    await moving(h, [{ id: agent, kind: "agent", label: agent, state: "new", updatedAt: MOVE_AT }], "terminal");
    const npmRead = await readUpdatePolicy(updatePaths(h.f.home));
    expect(npmRead).toMatchObject({ kind: "valid", policy: { sourceKind: "npm-install" } });
    // The commit binds the policy, then ends the journal: the guard's first policy read saw npm.
    clonePolicy(h);
    let reads = 0;
    const readPolicy: typeof readUpdatePolicy = async (paths) => { reads += 1; return reads === 1 ? npmRead : await readUpdatePolicy(paths); };
    const decision = await managedCloneLifecycleGuard({
      homeDir: h.f.home, callerCli: h.npmCli, label: agent, command: "restart", uid: 501, git: h.f.env().git!,
      ownership: { launchctl: h.launchctl, webRecordRead: async () => ({ kind: "absent" }) }, readPolicy,
    });
    // 5a's guard decides: the label points to the clone, so another CLI is refused.
    expect(decision).toEqual({ kind: "refused", message: MANAGED_CLONE_LIFECYCLE_REFUSAL });
    expect(reads).toBe(2);
    // Without a commit in between (the policy is still npm), the ended move protects nothing.
    reads = 0;
    const steady: typeof readUpdatePolicy = async () => { reads += 1; return npmRead; };
    expect(await managedCloneLifecycleGuard({
      homeDir: h.f.home, callerCli: h.npmCli, label: agent, command: "restart", uid: 501, git: h.f.env().git!,
      ownership: { launchctl: h.launchctl, webRecordRead: async () => ({ kind: "absent" }) }, readPolicy: steady,
    })).toEqual({ kind: "not-applicable" });
    expect(reads).toBe(2);
  });

  it("never reads the journal under an ordinary checkout policy", async () => {
    const h = host({ managedClone: false });
    await moving(h, [entry("new")]);
    h.f.writePolicy({ schema: "mono-agent.update-policy.v2" });
    expect(await h.guard(h.npmCli, AGENT, "restart")).toEqual({ kind: "not-applicable" });
  });
});

describe("a move's ownership re-proof of members it has not moved yet", () => {
  it("still recognizes the frozen npm controller after the npm installation was removed mid-move", async () => {
    const h = host({ managedClone: false });
    const npm = realpathSync(h.npmCli);
    const atlas = h.addAgent("atlas", npm);
    const other = h.addAgent("beacon", join(h.f.root, "elsewhere", "dist", "cli.js"));
    const input = { homeDir: h.f.home, uid: 501, launchctl: h.launchctl };
    expect(await serviceOwnershipReproof(npm, input, { frozen: true })(atlas)).toBeUndefined();
    rmSync(join(npm, "..", ".."), { recursive: true });
    // Ordinary re-proof: the recorded controller no longer exists, so ownership is unprovable.
    expect(await serviceOwnershipReproof(npm, input)(atlas)).toMatchObject({ kind: "unprovable" });
    // The move's frozen incumbent: the definitions still name exactly it, so the member is still this install's.
    expect(await serviceOwnershipReproof(npm, input, { frozen: true })(atlas)).toBeUndefined();
    // Only that literal path: another missing controller is never adopted.
    expect(await serviceOwnershipReproof(npm, input, { frozen: true })(other)).toMatchObject({ kind: "unprovable" });
  });
});
