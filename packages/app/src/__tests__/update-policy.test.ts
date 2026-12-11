import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as boundedProcess from "../service/update/bounded-process.js";
import { renderHelp, renderHelpTopic } from "../cli/cli-help.js";
import { parseCliArgs } from "../cli/cli-args.js";
import { parseUpdateArgs, runUpdateCommand } from "../cli/commands/update-command.js";
import type { ApplyJournal } from "../service/update/apply-journal.js";
import type { ApplyPlan } from "../service/update/apply-plan.js";
import { changeUpdatePolicy, readHostUpdateStatus, runHostUpdateCheck } from "../service/update/host-update.js";
import { ensurePrivateUpdatesDirectory, parseUpdatePolicy, updatePaths, withUpdateLock } from "../service/update/policy.js";
import { checkoutSnapshot, createUpdateFixture, fakeMetadata, recordingGit } from "./fixtures/update-check-fixture.js";
import type { UpdateFixture } from "./fixtures/update-check-fixture.js";

const fixtures: UpdateFixture[] = [];
function fixture(): UpdateFixture {
  const created = createUpdateFixture();
  fixtures.push(created);
  return created;
}
afterEach(() => {
  for (const created of fixtures.splice(0)) created.cleanup();
});

function npmPackage(prefix: string): string {
  const root = join(prefix, "lib", "node_modules", "@mono-agent", "app");
  mkdirSync(join(root, "dist"), { recursive: true });
  writeFileSync(join(root, "package.json"), `${JSON.stringify({ name: "@mono-agent/app", version: "0.30.0" })}\n`);
  writeFileSync(join(root, "dist", "cli.js"), "");
  return root;
}

const INSTALL_MANIFEST = {
  schemaVersion: 1, installer: "mono-agent-cli-installer-v1", cliVersion: "0.30.0",
  nodeVersion: "24.15.0", nodeAbi: "137", platform: "darwin", arch: "arm64", archiveSha256: "a".repeat(64),
};

const generationName = (id: number) => `gen-${1_700_000_000_000 + id}-${id}`;

function generation(root: string, id: number, options: { nested?: boolean; manifest?: "missing" | "forged" | "public" | "symlink" } = {}): string {
  const release = join(root, "releases", generationName(id));
  mkdirSync(release, { recursive: true, mode: 0o700 });
  const prefix = join(release, "npm");
  const app = npmPackage(prefix);
  const manifest = join(release, "install.json");
  if (options.manifest !== "missing") {
    const record = options.manifest === "forged" ? { ...INSTALL_MANIFEST, archiveSha256: "not a checksum" } : INSTALL_MANIFEST;
    const text = JSON.stringify(record);
    if (options.manifest === "symlink") {
      writeFileSync(`${manifest}.target`, text, { mode: 0o600 });
      symlinkSync(`${manifest}.target`, manifest);
    } else {
      writeFileSync(manifest, text, { mode: options.manifest === "public" ? 0o644 : 0o600 });
    }
  }
  if (!options.nested) return app;
  const nested = join(prefix, "lib", "node_modules", "create-mono-agent", "node_modules", "@mono-agent", "app");
  mkdirSync(dirname(nested), { recursive: true });
  renameSync(app, nested);
  return nested;
}

const policyPath = (f: UpdateFixture) => join(f.home, ".mono-agent", "updates", "policy.json");

describe("update policy", () => {
  it("reports the hold only in CLI status detail, including an explicit unreadable condition", async () => {
    const f = fixture();
    const paths = updatePaths(f.home);
    await ensurePrivateUpdatesDirectory(paths);
    const command = async (...flags: string[]) => {
      const output: string[] = [];
      expect(await runUpdateCommand(["status", ...flags], f.env(), (text) => output.push(text))).toBe(0);
      return output.join("");
    };
    expect(await command()).toContain("Update hold: not present");
    writeFileSync(paths.holdPath, JSON.stringify({ schema: "mono-agent.update-apply-hold.v1", checkoutPath: f.checkout,
      operationId: "fixture-operation", createdAt: "2030-01-02T00:00:00.000Z" }), { mode: 0o600 });
    const present = JSON.parse(await command("--json"));
    expect(present.detail.updateHold).toBe("present");
    expect(present.status).not.toHaveProperty("updateHold");
    expect((await readHostUpdateStatus(f.env())).detail).not.toHaveProperty("updateHold");
    expect(await command()).toContain("Update hold: present for this checkout");
    writeFileSync(paths.holdPath, JSON.stringify({ schema: "mono-agent.update-apply-hold.v1", checkoutPath: join(f.root, "removed"),
      operationId: "fixture-operation", createdAt: "2030-01-02T00:00:00.000Z" }));
    expect(JSON.parse(await command("--json")).detail.updateHold).toBe("other-checkout");
    expect(await command()).toContain("Update hold: present for a different checkout");
    writeFileSync(paths.holdPath, "{}");
    expect(JSON.parse(await command("--json")).detail.updateHold).toBe("unreadable");
    expect(await command()).toContain("Update hold: unreadable or unsafe");
  });

  it.each([
    ["status"], ["status", "--channel", "stable"],
  ])("forwards both signals for update %s while Git is in flight", async (...args) => {
    const f = fixture();
    const env = f.env();
    const terminate = vi.spyOn(boundedProcess, "terminateActiveProcessGroups").mockImplementation(() => undefined);
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    try {
      for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
        const prior = process.listenerCount(signal);
        let signalled = false;
        const git: NonNullable<typeof env.git> = async (argv, options) => {
          if (!signalled) {
            signalled = true;
            const listeners = process.rawListeners(signal);
            expect(listeners).toHaveLength(prior + 1);
            listeners.at(-1)?.call(process, signal);
          }
          return await env.git!(argv, options);
        };
        expect(await runUpdateCommand(args, { ...env, git }, () => undefined)).toBe(0);
        expect(exit).toHaveBeenCalledExactlyOnceWith(code);
        expect(terminate).toHaveBeenCalledTimes(1);
        expect(terminate.mock.invocationCallOrder[0]).toBeLessThan(exit.mock.invocationCallOrder[0]!);
        expect(process.listenerCount(signal)).toBe(prior);
        terminate.mockClear();
        exit.mockClear();
      }
    } finally {
      terminate.mockRestore();
      exit.mockRestore();
    }
  });

  it("defaults a source checkout to nightly without writing anything", async () => {
    const f = fixture();
    const report = await readHostUpdateStatus(f.env());
    expect(report.status).toMatchObject({
      channel: "nightly",
      channelSource: "default",
      enrollment: "default",
      allowConsoleApply: true,
      apply: { available: false },
    });
    expect(report.status.apply.reasons.map((reason) => reason.code)).toEqual(["apply_unsupported"]);
    expect(() => lstatSync(join(f.home, ".mono-agent", "updates"))).toThrow();
  });

  it("round-trips the channel through an owner-private file; console updates are on unless the file opts out", async () => {
    const f = fixture();
    const changed = await changeUpdatePolicy(f.env(), { channel: "stable" });
    expect(changed).toMatchObject({ previousChannel: null, enrolled: true });
    expect(lstatSync(join(f.home, ".mono-agent", "updates")).mode & 0o777).toBe(0o700);
    expect(lstatSync(policyPath(f)).mode & 0o777).toBe(0o600);
    const stored = JSON.parse(readFileSync(policyPath(f), "utf8")) as Record<string, unknown>;
    expect(stored).toMatchObject({
      schema: "mono-agent.update-policy.v2",
      sourceKind: "existing-checkout",
      packageRoot: f.packageRoot,
      checkoutPath: f.checkout,
      channel: "stable",
    });
    // The default is not stored: only an explicit opt-out appears in the file.
    expect(stored).not.toHaveProperty("allowConsoleApply");
    expect(parseUpdatePolicy(stored)).toMatchObject({ allowConsoleApply: true });
    let status = (await readHostUpdateStatus(f.env())).status;
    expect(status).toMatchObject({ channel: "stable", channelSource: "policy", enrollment: "enrolled", allowConsoleApply: true });
    expect(status.apply).toEqual({
      available: false,
      reasons: [{ code: "apply_unsupported", message: expect.stringContaining("managed macOS install") }],
    });

    // The documented opt-out: edit the policy file. A later channel change keeps it.
    writeFileSync(policyPath(f), JSON.stringify({ ...stored, allowConsoleApply: false }), { mode: 0o600 });
    status = (await readHostUpdateStatus(f.env())).status;
    expect(status.allowConsoleApply).toBe(false);
    expect(status.apply.reasons.map((reason) => reason.code)).toEqual(["console_apply_disabled"]);
    await changeUpdatePolicy(f.env(), { channel: "nightly" });
    expect(JSON.parse(readFileSync(policyPath(f), "utf8"))).toMatchObject({ channel: "nightly", allowConsoleApply: false });
  });

  it("reads a v1 policy as console updates enabled (its false was the written default) and upgrades it on the next write", async () => {
    const f = fixture();
    f.writePolicy({ allowConsoleApply: false });
    expect(JSON.parse(readFileSync(policyPath(f), "utf8"))).toMatchObject({ schema: "mono-agent.update-policy.v1", allowConsoleApply: false });
    expect((await readHostUpdateStatus(f.env())).status).toMatchObject({ enrollment: "enrolled", allowConsoleApply: true });
    await changeUpdatePolicy(f.env(), { channel: "stable" });
    const stored = JSON.parse(readFileSync(policyPath(f), "utf8")) as Record<string, unknown>;
    expect(stored.schema).toBe("mono-agent.update-policy.v2");
    expect(stored).not.toHaveProperty("allowConsoleApply");
  });

  it("replaces a provably missing checkout only on an explicit write, retaining host overrides but not install opt-outs", async () => {
    const f = fixture();
    const removed = join(f.home, "removed-checkout");
    f.writePolicy({
      schema: "mono-agent.update-policy.v2",
      checkoutPath: removed,
      packageRoot: join(removed, "packages", "app"),
      allowConsoleApply: false, autoCheck: false,
      registry: "https://registry.example.invalid",
    });
    const report = await readHostUpdateStatus(f.env());
    let status = report.status;
    expect(status).toMatchObject({ enrollment: "mismatch", channelSource: "default", allowConsoleApply: false });
    expect(report.detail.enrollmentDetail).toMatch(/enrolled install no longer exists.*--channel.*take over/u);
    expect(status.apply.reasons[0]?.message).not.toContain("--channel");
    const outcome = await runHostUpdateCheck(f.env());
    expect(outcome.error).toMatchObject({ code: "policy_install_mismatch" });

    const before = readFileSync(policyPath(f));
    await expect(changeUpdatePolicy(f.env(), {})).rejects.toThrow(/enrolled install no longer exists.*--channel/u);
    expect(readFileSync(policyPath(f))).toEqual(before);
    const changed = await changeUpdatePolicy(f.env(), { channel: "nightly" });
    expect(changed.enrolled).toBe(true);
    expect(changed.policy.autoCheck).toBeUndefined();
    expect(changed.policy).toMatchObject({
      checkoutPath: f.checkout, allowConsoleApply: true, registry: "https://registry.example.invalid", trustedUpstreams: [f.upstream],
    });
    status = (await readHostUpdateStatus(f.env())).status;
    expect(status.enrollment).toBe("enrolled");
  });

  it("refuses a policy file that is not owner-private or not valid", async () => {
    const f = fixture();
    f.writePolicy();
    chmodSync(policyPath(f), 0o644);
    expect((await readHostUpdateStatus(f.env())).status.enrollment).toBe("invalid");
    expect((await runHostUpdateCheck(f.env())).error).toMatchObject({ code: "policy_invalid" });
    await expect(changeUpdatePolicy(f.env(), { channel: "stable" })).rejects.toThrow(/invalid.*repair or remove/u);

    chmodSync(policyPath(f), 0o600);
    writeFileSync(policyPath(f), JSON.stringify({ schema: "mono-agent.update-policy.v1", channel: "beta" }));
    expect((await readHostUpdateStatus(f.env())).status.enrollment).toBe("invalid");
    expect(parseUpdatePolicy({
      schema: "mono-agent.update-policy.v1", sourceKind: "npm-install", channel: "stable", allowConsoleApply: false,
      updatedAt: "2026-11-28T09:00:00.000Z", registry: "http://registry.example.invalid",
    })).toMatch(/HTTPS/u);
    expect(parseUpdatePolicy({
      schema: "mono-agent.update-policy.v1", sourceKind: "npm-install", channel: "stable", allowConsoleApply: false,
      updatedAt: "2026-11-28T09:00:00.000Z", trustedUpstreams: ["https://user:secret@example.invalid/repo.git"],
    })).toMatch(/credentials/u);
  });

  it("refuses a second live npm install without writing or suggesting re-enrollment", async () => {
    const f = fixture();
    const first = f.env({ packageRoot: npmPackage(join(f.root, "prefix-a")) });
    const second = f.env({ packageRoot: npmPackage(join(f.root, "prefix-b")) });
    await changeUpdatePolicy(first, { allowConsoleApply: false });
    const before = readFileSync(policyPath(f));
    expect((await readHostUpdateStatus(first)).status).toMatchObject({ enrollment: "enrolled", allowConsoleApply: false });
    const { status, detail } = await readHostUpdateStatus(second);
    expect(status).toMatchObject({ enrollment: "mismatch", allowConsoleApply: false });
    expect(status.apply.reasons[0]?.message).toContain("Use the enrolled install");
    expect(JSON.stringify(status)).not.toContain(first.packageRoot);
    expect(detail.enrollmentDetail).toContain(first.packageRoot);
    const output: string[] = [];
    expect(await runUpdateCommand(["status", "--channel", "stable", "--json"], second, (text) => output.push(text))).toBe(1);
    expect(JSON.parse(output.join(""))).toMatchObject({ ok: false, code: "update_policy_failed", message: expect.stringContaining(first.packageRoot) });
    expect(output.join("")).not.toContain("--channel");
    expect(readFileSync(policyPath(f))).toEqual(before);
  });

  it("keeps settings when an explicit write rebinds two verified generations under the same root", async () => {
    const f = fixture();
    const root = join(f.home, "installer");
    const first = f.env({ packageRoot: generation(root, 1) });
    const second = f.env({ packageRoot: generation(root, 2, { nested: true }) });
    await changeUpdatePolicy(first, { channel: "nightly", autoCheck: false, allowConsoleApply: false });
    const before = readFileSync(policyPath(f));
    // Generation equivalence is not a read/apply or service authorization rule.
    const report = await readHostUpdateStatus(second);
    expect(report.status.enrollment).toBe("mismatch");
    expect(report.detail.enrollmentDetail).toMatch(/newer copy of the same installer.*--channel.*keep its settings/u);
    expect(report.status.apply.reasons[0]?.message).not.toContain("--channel");
    await expect(changeUpdatePolicy(second, {})).rejects.toThrow(/same installer.*--channel/u);
    expect(readFileSync(policyPath(f))).toEqual(before);
    expect(await changeUpdatePolicy(second, { channel: "stable" })).toMatchObject({
      enrolled: false, previousChannel: "nightly", policy: { packageRoot: second.packageRoot, channel: "stable", autoCheck: false, allowConsoleApply: false },
    });
    expect((await readHostUpdateStatus(first)).status.enrollment).toBe("mismatch");
    expect((await readHostUpdateStatus(second)).status.enrollment).toBe("enrolled");
  });

  it("refuses an older generation over a live newer one, but can rebind after it is gone", async () => {
    const f = fixture();
    const root = join(f.home, "installer");
    const older = f.env({ packageRoot: generation(root, 1) });
    const newer = f.env({ packageRoot: generation(root, 2) });
    await changeUpdatePolicy(newer, { channel: "nightly", autoCheck: false, allowConsoleApply: false });
    const before = readFileSync(policyPath(f));
    const { detail } = await readHostUpdateStatus(older);
    expect(detail.enrollmentDetail).toContain(newer.packageRoot);
    expect(detail.enrollmentDetail).not.toContain("--channel");
    await expect(changeUpdatePolicy(older, { channel: "stable" })).rejects.toThrow(newer.packageRoot);
    expect(readFileSync(policyPath(f))).toEqual(before);

    rmSync(join(root, "releases", generationName(2)), { recursive: true });
    expect(await changeUpdatePolicy(older, { channel: "stable" })).toMatchObject({
      enrolled: false, policy: { packageRoot: older.packageRoot, autoCheck: false, allowConsoleApply: false },
    });
  });

  it("retains installer settings after a proven same-root generation was pruned", async () => {
    const f = fixture();
    const root = join(f.home, "installer");
    const first = f.env({ packageRoot: generation(root, 1) });
    const second = f.env({ packageRoot: generation(root, 2) });
    await changeUpdatePolicy(first, { channel: "nightly", autoCheck: false, allowConsoleApply: false });
    rmSync(join(root, "releases", generationName(1)), { recursive: true });
    expect((await readHostUpdateStatus(second)).detail.enrollmentDetail).toMatch(/enrolled copy no longer exists.*newer copy.*--channel.*keep its settings/u);
    expect(await changeUpdatePolicy(second, { channel: "stable" })).toMatchObject({
      enrolled: false, previousChannel: "nightly", policy: { packageRoot: second.packageRoot, channel: "stable", autoCheck: false, allowConsoleApply: false },
    });
  });

  it("does not inherit settings from a missing generation of a different installer root", async () => {
    const f = fixture();
    const root = join(f.home, "installer");
    const first = f.env({ packageRoot: generation(root, 1) });
    const second = f.env({ packageRoot: generation(join(f.root, "other"), 2) });
    await changeUpdatePolicy(first, { channel: "nightly", autoCheck: false, allowConsoleApply: false });
    rmSync(join(root, "releases", generationName(1)), { recursive: true });
    expect((await readHostUpdateStatus(second)).detail.enrollmentDetail).toMatch(/enrolled install no longer exists.*--channel.*take over/u);
    const changed = await changeUpdatePolicy(second, { channel: "stable" });
    expect(changed).toMatchObject({ enrolled: true, previousChannel: null, policy: { packageRoot: second.packageRoot, allowConsoleApply: true } });
    expect(changed.policy.autoCheck).toBeUndefined();
  });

  it("preserves the policy when the first existing incumbent ancestor is on another device", async () => {
    const f = fixture();
    // Read-only on a distinct filesystem (devfs on macOS, tmpfs/devtmpfs on Linux).
    const device = realpathSync("/dev");
    const incumbent = join(device, basename(f.root), "lib", "node_modules", "@mono-agent", "app");
    f.writePolicy({ sourceKind: "npm-install", packageRoot: incumbent, checkoutPath: undefined });
    expect(statSync(device).dev).not.toBe(statSync(updatePaths(f.home).directory).dev);
    const before = readFileSync(policyPath(f));
    const report = await readHostUpdateStatus(f.env());
    expect(report.detail.enrollmentDetail).not.toContain("--channel");
    await expect(changeUpdatePolicy(f.env(), { channel: "nightly" })).rejects.toThrow(/Could not find or read the enrolled package/u);
    expect(readFileSync(policyPath(f))).toEqual(before);
  });

  it("does not take an unmounted prefix outside home as missing even when its parent is on the home device", async () => {
    const f = fixture();
    // Sibling of home with a shared path prefix, modeling an external mount parent on the same device.
    const mountParent = `${f.home}-volumes`;
    const mount = join(mountParent, "external");
    const incumbent = npmPackage(mount);
    await changeUpdatePolicy(f.env({ packageRoot: incumbent }), { channel: "stable" });
    rmSync(mount, { recursive: true });
    expect(statSync(mountParent).dev).toBe(statSync(updatePaths(f.home).directory).dev);
    const before = readFileSync(policyPath(f));
    const { status, detail } = await readHostUpdateStatus(f.env());
    expect(status.enrollment).toBe("mismatch");
    expect(detail.enrollmentDetail).toContain(incumbent);
    expect(detail.enrollmentDetail).toMatch(/Could not find or read the enrolled package.*confirm that no other install controls the services.*remove .*policy\.json.*by hand/u);
    expect(detail.enrollmentDetail).not.toContain("--channel");
    expect(JSON.stringify(status)).not.toContain(incumbent);
    await expect(changeUpdatePolicy(f.env(), { channel: "nightly" })).rejects.toThrow(incumbent);
    expect(readFileSync(policyPath(f))).toEqual(before);
  });

  it.each(["other-root", "missing", "forged", "public", "symlink"] as const)("refuses installer equivalence for %s", async (variant) => {
    const f = fixture();
    const root = join(f.home, "installer");
    const first = f.env({ packageRoot: generation(root, 1) });
    const second = f.env({ packageRoot: variant === "other-root" ? generation(join(f.root, "other"), 2) : generation(root, 2, { manifest: variant }) });
    await changeUpdatePolicy(first, { channel: "nightly" });
    const before = readFileSync(policyPath(f));
    await expect(changeUpdatePolicy(second, { channel: "stable" })).rejects.toThrow(/Use the enrolled install/u);
    expect(readFileSync(policyPath(f))).toEqual(before);
    // Proof is required for the incumbent too, not just for the current CLI.
    f.writePolicy({ schema: "mono-agent.update-policy.v2", sourceKind: "npm-install", packageRoot: second.packageRoot, checkoutPath: undefined });
    await expect(changeUpdatePolicy(first, { channel: "stable" })).rejects.toThrow(/Use the enrolled install/u);
  });

  it.skipIf(process.getuid?.() === 0)("does not confuse permission failure with a missing incumbent", async () => {
    const f = fixture();
    const prefix = join(f.home, "incumbent");
    const first = f.env({ packageRoot: npmPackage(prefix) });
    await changeUpdatePolicy(first, { channel: "stable" });
    const before = readFileSync(policyPath(f));
    chmodSync(prefix, 0o000);
    try {
      expect(() => lstatSync(first.packageRoot)).toThrow(/EACCES/u);
      const { detail, status } = await readHostUpdateStatus(f.env());
      expect(detail.enrollmentDetail).toContain(first.packageRoot);
      expect(detail.enrollmentDetail).toMatch(/confirm that no other install controls the services.*policy\.json.*by hand/u);
      expect(JSON.stringify(status)).not.toContain(first.packageRoot);
      await expect(changeUpdatePolicy(f.env(), { channel: "nightly" })).rejects.toThrow(first.packageRoot);
      expect(readFileSync(policyPath(f))).toEqual(before);
    } finally {
      chmodSync(prefix, 0o700);
    }
  });

  it.each(["package", "ancestor"])("does not confuse a dangling %s symlink with absence", async (location) => {
    const f = fixture();
    const prefix = join(f.home, "incumbent");
    const root = npmPackage(prefix);
    await changeUpdatePolicy(f.env({ packageRoot: root }), { channel: "stable" });
    const before = readFileSync(policyPath(f));
    const path = location === "package" ? root : prefix;
    rmSync(path, { recursive: true });
    symlinkSync(join(f.root, "nowhere"), path);
    await expect(changeUpdatePolicy(f.env(), { channel: "nightly" })).rejects.toThrow(/Could not find or read the enrolled package/u);
    expect(readFileSync(policyPath(f))).toEqual(before);
  });

  it("keeps the first policy when two different installs compete to enroll", async () => {
    const f = fixture();
    const first = f.env({ packageRoot: npmPackage(join(f.root, "first")) });
    const second = f.env({ packageRoot: npmPackage(join(f.root, "second")) });
    const results = await Promise.allSettled([changeUpdatePolicy(first, { channel: "stable" }), changeUpdatePolicy(second, { channel: "nightly" })]);
    expect(results.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    const winner = results.find((result) => result.status === "fulfilled")!;
    expect(parseUpdatePolicy(JSON.parse(readFileSync(policyPath(f), "utf8")))).toEqual(winner.value.policy);
    const loser = results.find((result) => result.status === "rejected")!;
    expect(loser.reason.message).toContain(winner.value.policy.packageRoot);
  });

  it("refuses an unknown binding but lets the legacy same checkout refresh its package root", async () => {
    const f = fixture();
    f.writePolicy({ sourceKind: "npm-install", packageRoot: undefined, checkoutPath: undefined });
    const before = readFileSync(policyPath(f));
    const { status, detail } = await readHostUpdateStatus(f.env());
    expect(status).toMatchObject({ enrollment: "mismatch", allowConsoleApply: false });
    expect(JSON.stringify(status)).not.toContain("policy.json");
    expect(detail.enrollmentDetail).toMatch(/confirm that no other install controls the services.*remove `~\/.mono-agent\/updates\/policy.json` by hand/u);
    await expect(changeUpdatePolicy(f.env(), { channel: "nightly" })).rejects.toThrow(/confirm that no other install controls the services/u);
    expect(readFileSync(policyPath(f))).toEqual(before);
    f.writePolicy({ schema: "mono-agent.update-policy.v2", packageRoot: undefined, autoCheck: false });
    const check = await runHostUpdateCheck(f.env());
    expect(check.error).toMatchObject({ code: "policy_legacy_binding", message: expect.stringMatching(/legacy form.*--channel.*from this install/u) });
    expect(check.report.status.apply.reasons[0]).toMatchObject({ code: "policy_legacy_binding", message: check.error?.message });
    expect(JSON.stringify(check.report.status)).not.toContain(f.packageRoot);
    expect(await changeUpdatePolicy(f.env(), { channel: "nightly" })).toMatchObject({
      enrolled: false, policy: { packageRoot: f.packageRoot, autoCheck: false },
    });
  });

  it("reports a policy with malformed remote encodings as invalid instead of throwing", async () => {
    const f = fixture();
    f.writePolicy({ trustedUpstreams: ["https://github.com/robertsreberski/mono-agent%zz"] });
    expect((await readHostUpdateStatus(f.env())).status.enrollment).toBe("invalid");
  });

  it("refuses an unsafe state directory chain and never repairs it by path", async () => {
    const f = fixture();
    f.writePolicy();
    const stateRoot = join(f.home, ".mono-agent");
    chmodSync(stateRoot, 0o777);
    expect((await readHostUpdateStatus(f.env())).status.enrollment).toBe("invalid");
    const failed = await runHostUpdateCheck(f.env());
    expect(failed.error).toMatchObject({ code: "state_unavailable" });
    expect(lstatSync(stateRoot).mode & 0o777).toBe(0o777);
    chmodSync(stateRoot, 0o700);

    const updates = join(stateRoot, "updates");
    renameSync(updates, join(f.root, "real-updates"));
    symlinkSync(join(f.root, "real-updates"), updates);
    expect((await readHostUpdateStatus(f.env())).status.enrollment).toBe("invalid");
    expect((await runHostUpdateCheck(f.env())).error).toMatchObject({ code: "state_unavailable" });
  });

  it("switching channel never fetches or changes the checkout", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.publish("feat: upstream change");
    const before = checkoutSnapshot(f);
    const calls: string[][] = [];
    const env = f.env();
    const counts = { latest: 0, notes: 0 };
    await changeUpdatePolicy({ ...env, git: recordingGit(env.git!, calls), metadata: fakeMetadata({ calls: counts }) }, { channel: "stable" });
    await changeUpdatePolicy({ ...env, git: recordingGit(env.git!, calls), metadata: fakeMetadata({ calls: counts }) }, { channel: "nightly" });
    expect(calls.every((args) => args.join(" ") === "rev-parse --show-toplevel")).toBe(true);
    expect(counts).toEqual({ latest: 0, notes: 0 });
    expect(checkoutSnapshot(f)).toEqual(before);
    expect(f.git(f.checkout, "for-each-ref", "refs/mono-agent-update/")).toBe("");
  });
});

describe("update CLI", () => {
  it("is listed in help and parsed as a host-level command", () => {
    expect(renderHelp()).toContain("update [status]");
    const topic = renderHelpTopic("update");
    expect(topic.ok && topic.text).toContain("update status [--channel <stable|nightly>]");
    expect(topic.ok && topic.text).toContain("[--agent <name>]... [--console]");
    // Accurate help: the console is restarted too, on-target services are skipped, and a retry can start a stopped agent.
    expect(renderHelp()).toContain("restart its agents and web console");
    expect(topic.ok && topic.text).toContain("services already on the target are left alone");
    expect(topic.ok && topic.text).toContain("one an earlier failed update left stopped: the next update starts it again");
    expect(parseCliArgs(["update", "status", "--json"])).toMatchObject({ command: "update", positionals: ["status", "--json"] });
  });

  it("parses the two commands strictly and points retired verbs at their replacement", () => {
    expect(parseUpdateArgs([])).toEqual({ action: "apply", selection: { agents: "all", console: true }, json: false });
    expect(parseUpdateArgs(["--agent", "alpha", "--agent", "bravo", "--json"])).toEqual({ action: "apply", selection: { agents: ["alpha", "bravo"], console: false }, json: true });
    expect(parseUpdateArgs(["--console", "--channel", "stable"])).toEqual({ action: "apply", channel: "stable", selection: { agents: [], console: true }, json: false });
    expect(parseUpdateArgs(["status", "--json"])).toEqual({ action: "status", json: true });
    expect(parseUpdateArgs(["status", "--channel", "nightly"])).toEqual({ action: "status", channel: "nightly", json: false });
    expect(() => parseUpdateArgs(["status", "--agent", "alpha"])).toThrow(/only to `mono-agent update`/u);
    expect(() => parseUpdateArgs(["--channel", "beta"])).toThrow(/stable or nightly/u);
    expect(() => parseUpdateArgs(["--agent"])).toThrow(/requires a value/u);
    expect(() => parseUpdateArgs(["check"])).toThrow(/now part of `mono-agent update status`/u);
    expect(() => parseUpdateArgs(["apply"])).toThrow(/now `mono-agent update`/u);
    expect(() => parseUpdateArgs(["channel", "stable"])).toThrow(/--channel/u);
    expect(() => parseUpdateArgs(["console-apply", "enable"])).toThrow(/on by default.*allowConsoleApply.*opt out/u);
    expect(() => parseUpdateArgs(["auto-check", "disable"])).toThrow(/autoCheck/u);
    expect(() => parseUpdateArgs(["status", "--path", "/tmp"])).toThrow();
  });

  it("status runs the paced check itself and reports its error separately from the cached status error", async () => {
    const f = fixture();
    const paths = updatePaths(f.home);
    await ensurePrivateUpdatesDirectory(paths);
    const output: string[] = [];
    let code = -1;
    await withUpdateLock(paths.checkLockPath, "Another update check", async () => {
      code = await runUpdateCommand(["status", "--json"], { ...f.env(), checkLockWaitMs: 100 }, (text) => { output.push(text); });
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(output.join("")) as { ok: boolean; checkError: { code: string }; status: { error: unknown } };
    expect(parsed).toMatchObject({ ok: true, checkError: { code: "busy" }, status: { error: null } });
  });

  it("status inside the minimum interval does not fetch again and reports no error", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy();
    const env = f.env({ minCheckIntervalMs: 60_000 });
    expect(await runUpdateCommand(["status"], env, () => undefined)).toBe(0);
    const calls: string[][] = [];
    const output: string[] = [];
    expect(await runUpdateCommand(["status", "--json"], { ...env, git: recordingGit(env.git!, calls) }, (text) => { output.push(text); })).toBe(0);
    expect(calls.some((args) => args.includes("fetch"))).toBe(false);
    expect(JSON.parse(output.join(""))).toMatchObject({ ok: true, checkError: null, status: { lastCheckedAt: expect.any(String) } });
  });

  it("strips terminal controls from human output", async () => {
    const f = fixture();
    const evil = join(f.root, "evil\u001b[2Jdir");
    const packageRoot = join(evil, "node_modules", "@mono-agent", "app");
    mkdirSync(join(packageRoot, "dist"), { recursive: true });
    writeFileSync(join(packageRoot, "package.json"), `${JSON.stringify({ name: "@mono-agent/app", version: "0.27.1" })}\n`);
    const output: string[] = [];
    await runUpdateCommand(["status"], f.env({ packageRoot }), (text) => { output.push(text); });
    expect(output.join("")).toContain("Install: npm package");
    expect(output.join("")).toContain("evildir");
    expect(output.join("")).not.toContain("\u001b");
  });

  it("prints status, selects the channel with --channel and reports usage errors", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    const output: string[] = [];
    const write = (text: string) => { output.push(text); };
    expect(await runUpdateCommand(["status", "--channel", "stable"], f.env(), write)).toBe(0);
    expect(output.join("")).toContain("Update channel: stable.");
    expect(output.join("")).toContain("Console-started updates: Applying from the console requires a managed macOS install.");
    output.length = 0;
    expect(await runUpdateCommand(["status", "--json"], f.env(), write)).toBe(0);
    const parsed = JSON.parse(output.join("")) as { ok: boolean; status: { channel: string }; detail: { checkoutRoot: string } };
    expect(parsed).toMatchObject({ ok: true, status: { channel: "stable" }, detail: { checkoutRoot: f.checkout } });
    output.length = 0;
    expect(await runUpdateCommand(["status", "--channel", "beta", "--json"], f.env(), write)).toBe(2);
    expect(JSON.parse(output.join(""))).toMatchObject({ ok: false, code: "update_usage" });
    output.length = 0;
    expect(await runUpdateCommand(["auto-check", "disable"], f.env(), write)).toBe(2);
    expect(output.join("")).toContain("\"autoCheck\": false");
  });
});

describe("update CLI — apply", () => {
  const plan = (f: UpdateFixture): ApplyPlan => ({
    schema: "mono-agent.update-apply-plan.v1", operationId: "op-0123456789", checkoutPath: f.checkout,
    checkoutIdentity: { root: "1:2", gitDir: "1:3" }, controllerCli: join(f.packageRoot, "dist", "cli.js"), channel: "nightly",
    targetCommit: "c".repeat(40), currentCommit: "c".repeat(40), currentBranch: "main", alreadyBuilt: true,
    tools: { node: "/opt/example/node", pnpm: ["/opt/example/pnpm"], pnpmVersion: "11.18.0", git: "/usr/bin/git" },
    cohort: [{ id: "a", kind: "agent", label: "com.mono-agent.alpha-0123abcd", helperSourceGuard: true }],
    managedElsewhere: [], notRunning: [], selection: { agents: "all", console: true },
  });

  it("already built with every selected running service on target: nothing to do, no updater job", async () => {
    const f = fixture();
    const submit = vi.fn();
    const output: string[] = [];
    const code = await runUpdateCommand([], f.env({ platform: "darwin" }), (text) => { output.push(text); }, {
      reconcile: async () => undefined,
      preflight: async () => ({ kind: "already-built", plan: plan(f), restart: [], onTarget: ["com.mono-agent.alpha-0123abcd"] }),
      submit,
    });
    expect(code).toBe(0);
    expect(submit).not.toHaveBeenCalled();
    expect(output.join("")).toContain("Nothing to do");
  });

  it("passes the selection to the preflight, submits one job and follows it to the terminal outcome", async () => {
    const f = fixture();
    const seen: unknown[] = [];
    const output: string[] = [];
    const code = await runUpdateCommand(["--agent", "alpha", "--console"], f.env({ platform: "darwin" }), (text) => { output.push(text); }, {
      // An ended updater is reconciled before the preflight reads the hold and journal.
      reconcile: async () => { seen.push("reconciled"); },
      probes: () => ({}),
      preflight: async (input) => { seen.push(input.selection); return { kind: "plan", plan: { ...plan(f), alreadyBuilt: false }, restart: ["com.mono-agent.alpha-0123abcd", "com.mono-agent-web"], onTarget: [] }; },
      submit: async () => ({ kind: "submitted", reconciled: false }),
      follow: async () => ({ outcome: { result: "succeeded", at: "2026-12-01T10:00:00.000Z" } }) as unknown as ApplyJournal,
    });
    expect(seen).toEqual(["reconciled", { agents: ["alpha"], console: true }]);
    expect(code).toBe(0);
    expect(output.join("")).toContain("Restart, in order (busy agents are interrupted): alpha, web console");
  });

  it("says which pnpm the build runs, including a private copy the updater will install", async () => {
    for (const [pnpm, text] of [
      [{ source: "install", version: "11.20.0" }, "the updater will install pnpm 11.20.0 privately before the build"],
      [{ source: "private", version: "11.20.0" }, "pnpm 11.20.0, the updater's verified private copy"],
      [{ source: "host", version: "11.21.0" }, "pnpm 11.21.0, installed on this host"],
    ] as const) {
      const f = fixture();
      const output: string[] = [];
      await runUpdateCommand([], f.env({ platform: "darwin" }), (line) => { output.push(line); }, {
        reconcile: async () => undefined,
        probes: () => ({}),
        preflight: async () => ({ kind: "plan", plan: { ...plan(f), alreadyBuilt: false }, pnpm, restart: [], onTarget: [] }),
        submit: async () => ({ kind: "refused", reason: "busy", detail: "busy" }),
      });
      expect(output.join("")).toContain(text);
    }
  });

  it("prints every refusal and changes nothing", async () => {
    const f = fixture();
    const submit = vi.fn();
    const output: string[] = [];
    const code = await runUpdateCommand([], f.env({ platform: "darwin" }), (text) => { output.push(text); }, {
      reconcile: async () => undefined,
      preflight: async () => ({ kind: "refused", refusals: [{ code: "checkout-dirty", message: "The checkout has uncommitted or untracked changes." }] }),
      submit,
    });
    expect(code).toBe(1);
    expect(submit).not.toHaveBeenCalled();
    expect(output.join("")).toContain("Nothing was changed. The update cannot start:");
  });
});
