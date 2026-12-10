import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { WEB_LAUNCHD_LABEL } from "../service/launchd/launchd.js";
import type { LaunchctlResult } from "../service/launchd/launchd.js";
import { startWebBackground, stopWebBackground } from "../service/web/service.js";
import {
  managedCloneLifecycleGuard,
  managedCloneStoppedPath,
  readManagedCloneStopped,
  recordManagedCloneLifecycle,
} from "../service/update/managed-clone-guard.js";
import type { ManagedCloneGuardInput } from "../service/update/managed-clone-guard.js";
import { MANAGED_CLONE_LIFECYCLE_REFUSAL } from "../service/update/managed-clone.js";
import type { WebRecordBinding } from "../service/update/inventory.js";
import { createUpdateFixture } from "./fixtures/update-check-fixture.js";
import type { UpdateFixture } from "./fixtures/update-check-fixture.js";

const created: UpdateFixture[] = [];
afterEach(() => {
  for (const f of created.splice(0)) f.cleanup();
});

const AGENT = "com.mono-agent.atlas-0123abcd";

interface Host {
  readonly f: UpdateFixture;
  readonly cloneCli: string;
  readonly npmCli: string;
  readonly launchctl: ReturnType<typeof vi.fn>;
  guard(callerCli: string, label: string, command: ManagedCloneGuardInput["command"], webRecord?: WebRecordBinding): ReturnType<typeof managedCloneLifecycleGuard>;
}

/** A home with a managed clone at the fixed path and an npm-style CLI elsewhere. Nothing is loaded in launchd. */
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
  writeFileSync(join(launchAgents, `${WEB_LAUNCHD_LABEL}.plist`), "<plist/>\n", { mode: 0o600 });
  const launchctl = vi.fn(async (): Promise<LaunchctlResult> => ({ code: 113, stdout: "", stderr: "Could not find service" }));
  return {
    f, cloneCli, npmCli, launchctl,
    guard: async (callerCli, label, command, webRecord) => await managedCloneLifecycleGuard({
      homeDir: f.home, callerCli, label, command, uid: 501,
      ownership: { launchctl, webRecord: async () => webRecord },
    }),
  };
}

const record = (controllerCli: string): WebRecordBinding => ({
  host: "127.0.0.1", port: 5050, theme: "evergreen", controllerCli, runtimeCli: "/managed/dist/cli.js", runtimeNode: "/managed/node",
});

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
    expect(h.launchctl).not.toHaveBeenCalled();
    await recordManagedCloneLifecycle(h.f.home, AGENT, "stop", { kind: "not-applicable" });
    expect(await readManagedCloneStopped(h.f.home)).toEqual([]);
  });

  it("is a no-op for a clone policy that does not bind the fixed path", async () => {
    const h = host({ managedClone: false });
    // A hand-edited policy naming an ordinary checkout as the clone guards nothing.
    h.f.writePolicy({ schema: "mono-agent.update-policy.v2", sourceKind: "updater-managed-clone" });
    expect(await h.guard(h.npmCli, WEB_LAUNCHD_LABEL, "restart", record(h.f.packageRoot))).toEqual({ kind: "not-applicable" });
    expect(h.launchctl).not.toHaveBeenCalled();
  });
});

describe("managed clone lifecycle guard — under a clone policy", () => {
  it("refuses another CLI on a clone-controlled service with the fixed message", async () => {
    const h = host();
    clonePolicy(h);
    for (const command of ["start", "restart", "stop", "reset"] as const) {
      expect(await h.guard(h.npmCli, WEB_LAUNCHD_LABEL, command, record(h.cloneCli))).toEqual({ kind: "refused", message: MANAGED_CLONE_LIFECYCLE_REFUSAL });
    }
    // Only `launchctl print` is used to prove it.
    expect(h.launchctl.mock.calls.every(([args]) => (args as readonly string[])[0] === "print")).toBe(true);
  });

  it("leaves services another install controls alone, even when the clone once retained them", async () => {
    const h = host();
    clonePolicy(h);
    await recordManagedCloneLifecycle(h.f.home, WEB_LAUNCHD_LABEL, "stop", { kind: "clone-caller", cloneCli: h.cloneCli, ownedBefore: true });
    expect(await h.guard(h.npmCli, WEB_LAUNCHD_LABEL, "start", record(h.npmCli))).toEqual({ kind: "allowed" });
    // An agent nobody proves (no definitions) and the clone never retained is not claimed.
    expect(await h.guard(h.npmCli, AGENT, "start")).toEqual({ kind: "allowed" });
  });

  it("lets the clone's own CLI act and retains only a clone-controlled label it stopped", async () => {
    const h = host();
    clonePolicy(h);
    expect(await h.guard(h.cloneCli, AGENT, "start")).toEqual({ kind: "clone-caller", cloneCli: h.cloneCli });
    const stopForeign = await h.guard(h.cloneCli, WEB_LAUNCHD_LABEL, "stop", record(h.npmCli));
    expect(stopForeign).toEqual({ kind: "clone-caller", cloneCli: h.cloneCli, ownedBefore: false });
    await recordManagedCloneLifecycle(h.f.home, WEB_LAUNCHD_LABEL, "stop", stopForeign);
    expect(await readManagedCloneStopped(h.f.home)).toEqual([]);

    // The clone stops its own agent: definitions are removed, the label is retained.
    await recordManagedCloneLifecycle(h.f.home, AGENT, "stop", { kind: "clone-caller", cloneCli: h.cloneCli, ownedBefore: true });
    expect(await readManagedCloneStopped(h.f.home)).toEqual([AGENT]);
    for (const command of ["start", "restart", "stop"] as const) {
      expect(await h.guard(h.npmCli, AGENT, command)).toEqual({ kind: "refused", message: MANAGED_CLONE_LIFECYCLE_REFUSAL });
    }
    // Started again by the clone, the definitions prove it; the retained entry is dropped.
    await recordManagedCloneLifecycle(h.f.home, AGENT, "start", { kind: "clone-caller", cloneCli: h.cloneCli });
    expect(await readManagedCloneStopped(h.f.home)).toEqual([]);
    expect(await h.guard(h.npmCli, AGENT, "start")).toEqual({ kind: "allowed" });
  });

  it("fails closed on an unreadable retained record for unproven labels", async () => {
    const h = host();
    clonePolicy(h);
    const { file } = managedCloneStoppedPath(h.f.home);
    writeFileSync(file, "{not json", { mode: 0o600 });
    chmodSync(file, 0o600);
    expect(await h.guard(h.npmCli, AGENT, "start")).toEqual({ kind: "refused", message: MANAGED_CLONE_LIFECYCLE_REFUSAL });
    // A proven foreign service is still left alone.
    expect(await h.guard(h.npmCli, WEB_LAUNCHD_LABEL, "start", record(h.npmCli))).toEqual({ kind: "allowed" });
    // The clone's next stop rebuilds the record from what it proves.
    await recordManagedCloneLifecycle(h.f.home, AGENT, "stop", { kind: "clone-caller", cloneCli: h.cloneCli, ownedBefore: true });
    expect(await readManagedCloneStopped(h.f.home)).toEqual([AGENT]);
  });
});

describe("managed clone lifecycle guard — web console lifecycle", () => {
  const refused = async () => ({ kind: "refused" as const, message: MANAGED_CLONE_LIFECYCLE_REFUSAL });

  it("refuses web start/restart and stop under the lifecycle lock before touching launchd", async () => {
    const h = host();
    const calls: string[][] = [];
    let locked = 0;
    let errors = "";
    const deps = {
      platform: "darwin" as const, homeDir: h.f.home, getuid: () => 501,
      prepareState: async () => undefined,
      acquireLifecycleLock: async () => { locked += 1; return async () => undefined; },
      launchctl: async (args: readonly string[]) => { calls.push([...args]); return { code: 113, stdout: "", stderr: "Could not find service" }; },
      managedCloneGuard: refused,
      stdout: { write: () => undefined },
      stderr: { write: (text: string) => { errors += text; } },
    };
    expect(await startWebBackground({ positionals: [], env: {}, loopback: true, port: 50_124 }, deps, true)).toBe(1);
    expect(await stopWebBackground({ positionals: [], env: {} }, deps)).toBe(1);
    expect(locked).toBe(2);
    expect(calls.filter((args) => args[0] !== "print")).toEqual([]);
    expect(errors).toContain(MANAGED_CLONE_LIFECYCLE_REFUSAL);
  });
});
