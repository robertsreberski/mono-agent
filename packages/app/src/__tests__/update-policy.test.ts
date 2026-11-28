import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as boundedProcess from "../service/update/bounded-process.js";
import { renderHelp, renderHelpTopic } from "../cli/cli-help.js";
import { parseCliArgs } from "../cli/cli-args.js";
import { parseUpdateArgs, runUpdateCommand } from "../cli/commands/update-command.js";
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
    ["status"], ["channel", "stable"], ["console-apply", "disable"], ["auto-check", "disable"],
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
      allowConsoleApply: false,
      apply: { available: false },
    });
    expect(report.status.apply.reasons.map((reason) => reason.code)).toEqual(["apply_unavailable", "console_apply_disabled"]);
    expect(() => lstatSync(join(f.home, ".mono-agent", "updates"))).toThrow();
  });

  it("round-trips channel and console-apply through an owner-private file", async () => {
    const f = fixture();
    const changed = await changeUpdatePolicy(f.env(), { channel: "stable" });
    expect(changed).toMatchObject({ previousChannel: null, enrolled: true });
    expect(lstatSync(join(f.home, ".mono-agent", "updates")).mode & 0o777).toBe(0o700);
    expect(lstatSync(policyPath(f)).mode & 0o777).toBe(0o600);
    const stored = JSON.parse(readFileSync(policyPath(f), "utf8")) as Record<string, unknown>;
    expect(stored).toMatchObject({
      schema: "mono-agent.update-policy.v1",
      sourceKind: "existing-checkout",
      packageRoot: f.packageRoot,
      checkoutPath: f.checkout,
      channel: "stable",
      allowConsoleApply: false,
    });
    expect(typeof parseUpdatePolicy(stored)).toBe("object");

    const enabled = await changeUpdatePolicy(f.env(), { allowConsoleApply: true });
    expect(enabled).toMatchObject({ previousChannel: "stable", enrolled: false, policy: { channel: "stable", allowConsoleApply: true } });
    const status = (await readHostUpdateStatus(f.env())).status;
    expect(status).toMatchObject({ channel: "stable", channelSource: "policy", enrollment: "enrolled", allowConsoleApply: true });
    expect(status.apply).toEqual({
      available: false,
      reasons: [{ code: "apply_unavailable", message: expect.stringContaining("not available") }],
    });
  });

  it("preserves owner overrides and resets console apply when another install re-enrolls", async () => {
    const f = fixture();
    f.writePolicy({
      checkoutPath: "/home/example/src/other-checkout",
      packageRoot: "/home/example/src/other-checkout/packages/app",
      allowConsoleApply: true,
      registry: "https://registry.example.invalid",
    });
    let status = (await readHostUpdateStatus(f.env())).status;
    expect(status).toMatchObject({ enrollment: "mismatch", channelSource: "default", allowConsoleApply: false });
    const outcome = await runHostUpdateCheck(f.env());
    expect(outcome.error).toMatchObject({ code: "policy_install_mismatch" });

    const changed = await changeUpdatePolicy(f.env(), { channel: "nightly" });
    expect(changed.enrolled).toBe(true);
    expect(changed.policy).toMatchObject({
      checkoutPath: f.checkout, allowConsoleApply: false, registry: "https://registry.example.invalid", trustedUpstreams: [f.upstream],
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
    await expect(changeUpdatePolicy(f.env(), { channel: "stable" })).rejects.toThrow(/invalid/u);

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

  it("binds npm enrollment to one canonical install", async () => {
    const f = fixture();
    const npmRoot = (prefix: string): string => {
      const root = join(f.root, prefix, "lib", "node_modules", "@mono-agent", "app");
      mkdirSync(join(root, "dist"), { recursive: true });
      writeFileSync(join(root, "package.json"), `${JSON.stringify({ name: "@mono-agent/app", version: "0.27.1" })}\n`);
      writeFileSync(join(root, "dist", "cli.js"), "");
      return root;
    };
    const first = f.env({ packageRoot: npmRoot("prefix-a") });
    const second = f.env({ packageRoot: npmRoot("prefix-b") });
    await changeUpdatePolicy(first, { allowConsoleApply: true });
    expect((await readHostUpdateStatus(first)).status).toMatchObject({ enrollment: "enrolled", allowConsoleApply: true });
    expect((await readHostUpdateStatus(second)).status).toMatchObject({ enrollment: "mismatch", allowConsoleApply: false });
    const changed = await changeUpdatePolicy(second, { channel: "stable" });
    expect(changed).toMatchObject({ enrolled: true, policy: { sourceKind: "npm-install", packageRoot: second.packageRoot, allowConsoleApply: false } });
    expect((await readHostUpdateStatus(first)).status).toMatchObject({ enrollment: "mismatch", allowConsoleApply: false });
  });

  it("treats a policy without an install binding as a mismatch", async () => {
    const f = fixture();
    f.writePolicy({ packageRoot: undefined, allowConsoleApply: true });
    const status = (await readHostUpdateStatus(f.env())).status;
    expect(status).toMatchObject({ enrollment: "mismatch", allowConsoleApply: false });
    const changed = await changeUpdatePolicy(f.env(), { channel: "nightly" });
    expect(changed.policy).toMatchObject({ packageRoot: f.packageRoot, allowConsoleApply: false });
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
    expect(renderHelp()).toContain("update [status|check|...]");
    const topic = renderHelpTopic("update");
    expect(topic.ok && topic.text).toContain("update channel <stable|nightly>");
    expect(parseCliArgs(["update", "check", "--json"])).toMatchObject({ command: "update", positionals: ["check", "--json"] });
  });

  it("parses subcommands strictly", () => {
    expect(parseUpdateArgs([])).toEqual({ action: "status", json: false });
    expect(parseUpdateArgs(["check", "--json"])).toEqual({ action: "check", json: true });
    expect(parseUpdateArgs(["channel", "stable"])).toEqual({ action: "channel", channel: "stable", json: false });
    expect(parseUpdateArgs(["console-apply", "enable"])).toEqual({ action: "console-apply", enabled: true, json: false });
    expect(parseUpdateArgs(["auto-check", "disable", "--json"])).toEqual({ action: "auto-check", enabled: false, json: true });
    expect(() => parseUpdateArgs(["auto-check", "sometimes"])).toThrow();
    expect(() => parseUpdateArgs(["channel", "beta"])).toThrow();
    expect(() => parseUpdateArgs(["apply"])).toThrow();
    expect(() => parseUpdateArgs(["status", "--path", "/tmp"])).toThrow();
  });

  it("reports the current check's error separately from the cached status error", async () => {
    const f = fixture();
    const paths = updatePaths(f.home);
    await ensurePrivateUpdatesDirectory(paths);
    const output: string[] = [];
    let code = -1;
    await withUpdateLock(paths.checkLockPath, "Another update check", async () => {
      code = await runUpdateCommand(["check", "--json"], { ...f.env(), checkLockWaitMs: 100 }, (text) => { output.push(text); });
    });
    expect(code).toBe(1);
    const parsed = JSON.parse(output.join("")) as { ok: boolean; checkError: { code: string }; status: { error: unknown } };
    expect(parsed).toMatchObject({ ok: false, checkError: { code: "busy" }, status: { error: null } });
  });

  it("reports a check inside the minimum interval as recently_checked with exit 0", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.writePolicy();
    const env = f.env({ minCheckIntervalMs: 60_000 });
    expect(await runUpdateCommand(["check"], env, () => undefined)).toBe(0);
    const output: string[] = [];
    expect(await runUpdateCommand(["check", "--json"], env, (text) => { output.push(text); })).toBe(0);
    const parsed = JSON.parse(output.join("")) as { ok: boolean; checkError: { code: string } };
    expect(parsed).toMatchObject({ ok: true, checkError: { code: "recently_checked" } });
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

  it("toggles background checks in the policy only", async () => {
    const f = fixture();
    const output: string[] = [];
    expect(await runUpdateCommand(["auto-check", "disable"], f.env(), (text) => { output.push(text); })).toBe(0);
    expect(output.join("")).toContain("outbound requests to the trusted git upstream and the npm registry");
    expect((await readHostUpdateStatus(f.env())).status.autoCheck).toBe(false);
    expect(JSON.parse(readFileSync(policyPath(f), "utf8"))).toMatchObject({ autoCheck: false });
    await changeUpdatePolicy(f.env(), { channel: "stable" });
    expect((await readHostUpdateStatus(f.env())).status).toMatchObject({ autoCheck: false, channel: "stable" });
    expect(await runUpdateCommand(["auto-check", "enable", "--json"], f.env(), () => undefined)).toBe(0);
    expect((await readHostUpdateStatus(f.env())).status.autoCheck).toBe(true);
  });

  it("prints status, channel changes and usage errors", async () => {
    const f = fixture();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    const output: string[] = [];
    const write = (text: string) => { output.push(text); };
    expect(await runUpdateCommand(["channel", "stable"], f.env(), write)).toBe(0);
    expect(output.join("")).toContain("Update channel: stable.");
    output.length = 0;
    expect(await runUpdateCommand(["status", "--json"], f.env(), write)).toBe(0);
    const parsed = JSON.parse(output.join("")) as { ok: boolean; status: { channel: string }; detail: { checkoutRoot: string } };
    expect(parsed).toMatchObject({ ok: true, status: { channel: "stable" }, detail: { checkoutRoot: f.checkout } });
    output.length = 0;
    expect(await runUpdateCommand(["status"], f.env(), write)).toBe(0);
    expect(output.join("")).toContain("Target: not checked yet");
    output.length = 0;
    expect(await runUpdateCommand(["channel", "beta", "--json"], f.env(), write)).toBe(2);
    expect(JSON.parse(output.join(""))).toMatchObject({ ok: false, code: "update_usage" });
  });
});
