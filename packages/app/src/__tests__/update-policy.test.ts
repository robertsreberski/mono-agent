import { chmodSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { renderHelp, renderHelpTopic } from "../cli/cli-help.js";
import { parseCliArgs } from "../cli/cli-args.js";
import { parseUpdateArgs, runUpdateCommand } from "../cli/commands/update-command.js";
import { changeUpdatePolicy, readHostUpdateStatus, runHostUpdateCheck } from "../service/update/host-update.js";
import { parseUpdatePolicy } from "../service/update/policy.js";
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
    f.writePolicy({ checkoutPath: "/home/morgan/src/other-checkout", allowConsoleApply: true, registry: "https://registry.example.invalid" });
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
    expect(() => parseUpdateArgs(["channel", "beta"])).toThrow();
    expect(() => parseUpdateArgs(["apply"])).toThrow();
    expect(() => parseUpdateArgs(["status", "--path", "/tmp"])).toThrow();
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
