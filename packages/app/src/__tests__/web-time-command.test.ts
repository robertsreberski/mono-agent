import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { WebConsoleTimeReport } from "@mono-agent/web";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runWebCommand } from "../cli/commands/web-command.js";
import { managedWebPaths } from "../service/web/web-maintenance-paths.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const capture = () => { let text = ""; return { write: (chunk: string) => { text += chunk; }, text: () => text }; };
const report: WebConsoleTimeReport = {
  schema: "mono-agent.console-time.v1", computedAt: "2026-11-02T12:00:00.000Z", timeZone: "Europe/Berlin",
  startDate: "2026-11-01", endDate: "2026-11-02", from: "2026-10-31T23:00:00.000Z", to: "2026-11-02T23:00:00.000Z",
  estimate: { idleCapSeconds: 120, slotSeconds: 5, attention: "visible-focused-input" },
  tracking: { state: "on", epoch: "0b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8", since: "2026-11-01T08:15:00.000Z", retentionDays: 90, hasHistory: true, serverTime: "2026-11-02T12:00:00.000Z" },
  retainedFrom: "2026-08-04T12:00:00.000Z", partialRange: false, scope: { kind: "console" },
  totals: { seconds: 5_400, conversationSeconds: 4_200, otherSeconds: 1_200 },
  days: [
    { date: "2026-11-01", start: "2026-10-31T23:00:00.000Z", end: "2026-11-01T23:00:00.000Z", seconds: 1_800, conversationSeconds: 1_200, otherSeconds: 600 },
    { date: "2026-11-02", start: "2026-11-01T23:00:00.000Z", end: "2026-11-02T23:00:00.000Z", seconds: 3_600, conversationSeconds: 3_000, otherSeconds: 600 },
  ],
  agents: [{ sourceId: "atlas", label: "Atlas", seconds: 4_200, unassignedSeconds: 600 }],
  projects: [{ projectId: "project-garden", sourceId: "atlas", name: "Garden plans", seconds: 3_600 }],
  conversations: [{ threadId: "thread-seed", sourceId: "atlas", projectId: "project-garden", title: "Seed order\u001b[2J for Morgan\u202e", archived: false, seconds: 3_600 }],
  devices: [{ deviceId: 2, name: "Kitchen\u001b]0;pwned\u0007 laptop", seconds: 3_000 }, { deviceId: 1, name: "Browser 1", seconds: 3_000 }],
  unattributedDeviceSeconds: 300,
  omitted: { agents: { count: 0, seconds: 0 }, projects: { count: 0, seconds: 0 }, conversations: { count: 2, seconds: 600 }, devices: { count: 0, seconds: 0 } },
};

describe("mono-agent web time", () => {
  it.each(["darwin", "linux"] as const)("reads the report directly on %s, without any service manager, as text or JSON", async (platform) => {
    const home = await mkdtemp(join(tmpdir(), "web-time-"));
    roots.push(home);
    const inspectConsoleTime = vi.fn(async () => report);
    const systemd = new Proxy({}, { get: () => { throw new Error("systemd must not be used"); } });
    const stdout = capture();
    const code = await runWebCommand({ positionals: ["time"], env: {}, date: "2026-11-02", days: 2 },
      { platform, homeDir: home, stdout, stderr: capture(), inspectConsoleTime, timeZone: "Europe/Berlin", systemd: systemd as never });
    expect(code).toBe(0);
    expect(inspectConsoleTime).toHaveBeenCalledWith(expect.objectContaining({
      stateDir: managedWebPaths(home).stateDir, query: { date: "2026-11-02", days: 2, timeZone: "Europe/Berlin" },
    }));
    expect(stdout.text()).toContain("Console time · last 2 days · 2026-11-01 – 2026-11-02 (Europe/Berlin)");
    expect(stdout.text()).toContain("Seed order [2J for Morgan (Atlas)");
    expect(stdout.text()).not.toMatch(/[\u001b\u202e]/u);
    expect(stdout.text()).toContain("10m  2 more");
    // Devices are browser profiles; overlapping use counts on each. Names are plain text in the terminal.
    expect(stdout.text()).toContain("By device (browser profiles; overlapping use counts on each)");
    expect(stdout.text()).toMatch(/50m {2}Kitchen \]0;pwned laptop\n/u);
    expect(stdout.text()).toMatch(/5m {2}Unnamed browsers \(no device key, or beyond 64 devices\)/u);
    expect(stdout.text()).not.toMatch(/[\u0007]/u);
    const json = capture();
    expect(await runWebCommand({ positionals: ["time"], env: {}, json: true }, { platform, homeDir: home, stdout: json, stderr: capture(), inspectConsoleTime, timeZone: "UTC", now: () => Date.parse("2026-11-02T00:30:00Z") })).toBe(0);
    expect(JSON.parse(json.text())).toEqual({ ok: true, action: "time", report });
    expect(inspectConsoleTime).toHaveBeenLastCalledWith(expect.objectContaining({ query: { date: "2026-11-02", days: 1, timeZone: "UTC" } }));
  });

  it("reports an empty off report when no console state exists, using the real read-only inspector", async () => {
    const home = await mkdtemp(join(tmpdir(), "web-time-"));
    roots.push(home);
    const stdout = capture();
    expect(await runWebCommand({ positionals: ["time"], env: {}, json: true }, { platform: "linux", homeDir: home, stdout, stderr: capture(), timeZone: "UTC" })).toBe(0);
    expect(JSON.parse(stdout.text())).toMatchObject({ ok: true, report: { tracking: { state: "off" }, totals: { seconds: 0 } } });
    const text = capture();
    expect(await runWebCommand({ positionals: ["time"], env: {} }, { platform: "darwin", homeDir: home, stdout: text, stderr: capture(), timeZone: "UTC" })).toBe(0);
    expect(text.text()).toContain("Tracking is off. Turn it on in Settings → Console → Time tracking.");
  });

  it("returns structured errors and refuses its flags on other actions", async () => {
    const stdout = capture();
    const failing = vi.fn(async () => { throw Object.assign(new Error("Web state schema 99 is newer than this mono-agent supports; update mono-agent."), { code: "unsupported_storage_schema" }); });
    expect(await runWebCommand({ positionals: ["time"], env: {}, json: true }, { platform: "darwin", homeDir: "/nonexistent", stdout, stderr: capture(), inspectConsoleTime: failing })).toBe(1);
    expect(JSON.parse(stdout.text())).toMatchObject({ ok: false, action: "time", error: { code: "unsupported_storage_schema" } });
    const stderr = capture();
    expect(await runWebCommand({ positionals: ["status"], env: {}, days: 7 }, { platform: "darwin", stdout: capture(), stderr })).toBe(2);
    expect(stderr.text()).toContain("--date and --days are only supported for `mono-agent web time`.");
  });

  it("renders zero time without lists", async () => {
    const empty = { ...report, totals: { seconds: 0, conversationSeconds: 0, otherSeconds: 0 }, tracking: { ...report.tracking, state: "paused" as const } };
    const stdout = capture();
    expect(await runWebCommand({ positionals: ["time"], env: {} }, { platform: "darwin", homeDir: "/nonexistent", stdout, stderr: capture(), inspectConsoleTime: async () => empty, timeZone: "UTC" })).toBe(0);
    expect(stdout.text()).toContain("Tracking paused since 2026-11-01 08:15 UTC");
    expect(stdout.text()).toContain("No active time recorded for this range.");
    expect(stdout.text()).not.toContain("By agent");
  });
});
