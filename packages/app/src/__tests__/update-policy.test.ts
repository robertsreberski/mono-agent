import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
    expect(report.status.apply.reasons.map((reason) => reason.code)).toEqual(["apply_unavailable"]);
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
      reasons: [{ code: "apply_unavailable", message: expect.stringContaining("run `mono-agent update` on the host") }],
    });

    // The documented opt-out: edit the policy file. A later channel change keeps it.
    writeFileSync(policyPath(f), JSON.stringify({ ...stored, allowConsoleApply: false }), { mode: 0o600 });
    status = (await readHostUpdateStatus(f.env())).status;
    expect(status.allowConsoleApply).toBe(false);
    expect(status.apply.reasons.map((reason) => reason.code)).toEqual(["apply_unavailable", "console_apply_disabled"]);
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

  it("preserves owner overrides and never carries another install's console choice over when re-enrolling", async () => {
    const f = fixture();
    f.writePolicy({
      checkoutPath: "/home/example/src/other-checkout",
      packageRoot: "/home/example/src/other-checkout/packages/app",
      allowConsoleApply: false,
      registry: "https://registry.example.invalid",
    });
    let status = (await readHostUpdateStatus(f.env())).status;
    expect(status).toMatchObject({ enrollment: "mismatch", channelSource: "default", allowConsoleApply: false });
    const outcome = await runHostUpdateCheck(f.env());
    expect(outcome.error).toMatchObject({ code: "policy_install_mismatch" });

    const changed = await changeUpdatePolicy(f.env(), { channel: "nightly" });
    expect(changed.enrolled).toBe(true);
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
    await changeUpdatePolicy(first, { allowConsoleApply: false });
    expect((await readHostUpdateStatus(first)).status).toMatchObject({ enrollment: "enrolled", allowConsoleApply: false });
    expect((await readHostUpdateStatus(second)).status).toMatchObject({ enrollment: "mismatch", allowConsoleApply: false });
    const changed = await changeUpdatePolicy(second, { channel: "stable" });
    // The first install's opt-out is not inherited: the second gets the default.
    expect(changed).toMatchObject({ enrolled: true, policy: { sourceKind: "npm-install", packageRoot: second.packageRoot, allowConsoleApply: true } });
    expect((await readHostUpdateStatus(first)).status).toMatchObject({ enrollment: "mismatch", allowConsoleApply: false });
  });

  it("treats a policy without an install binding as a mismatch", async () => {
    const f = fixture();
    f.writePolicy({ packageRoot: undefined, allowConsoleApply: true });
    const status = (await readHostUpdateStatus(f.env())).status;
    expect(status).toMatchObject({ enrollment: "mismatch", allowConsoleApply: false });
    const changed = await changeUpdatePolicy(f.env(), { channel: "nightly" });
    expect(changed.policy).toMatchObject({ packageRoot: f.packageRoot, allowConsoleApply: true });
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
    expect(() => parseUpdateArgs(["console-apply", "enable"])).toThrow(/cannot start updates in this version/u);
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
    // This release ships the CLI only: the status never claims the console can start an update.
    expect(output.join("")).toContain("Console-started updates: not offered by this version\n");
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
