import { expect, it, vi } from "vitest";
import { runRestoreSettings } from "../cli/commands/cli-restore-settings-command.js";
import { parseCliArgs } from "../cli/cli-args.js";
import type { createManagedSettingsController } from "../service/launchd/managed-settings-controller.js";

function fixture() {
  const controller = {
    previewOwnerRestore: vi.fn<ReturnType<typeof createManagedSettingsController>["previewOwnerRestore"]>(),
    restoreForOwner: vi.fn(async (): Promise<import("@mono-agent/web").SettingsRecovery> => ({ status: "available" })),
  };
  controller.previewOwnerRestore.mockResolvedValue({ id: "save-fixture", sourceId: "source-fixture", configPath: "/fictional/owner's config.json", review: {
    status: "ready", version: 2, effects: [], receipt: "fictional-recovery-receipt", savedAt: "2026-03-01T10:00:00.000Z", expiresAt: "2026-03-01T10:05:00.000Z",
  } });
  const terminal = { platform: "darwin" as const, interactive: true, output: vi.fn(), error: vi.fn(), confirm: vi.fn(async () => "restore"), controller: vi.fn(() => controller) };
  return { terminal, controller };
}

it("requires a Mac and TTY and never previews or writes otherwise", async () => {
  const f = fixture();
  expect(await runRestoreSettings("fixture.json", { ...f.terminal, interactive: false })).toBe(1);
  expect(await runRestoreSettings("fixture.json", { ...f.terminal, platform: "linux" })).toBe(1);
  expect(f.terminal.controller).not.toHaveBeenCalled();
  expect(f.terminal.error).toHaveBeenCalledWith(expect.stringContaining("requires the owner terminal"));
});

it("requires the exact confirmation and reports a specific guarded refusal", async () => {
  const f = fixture();
  f.terminal.confirm.mockResolvedValueOnce("yes");
  expect(await runRestoreSettings("fixture.json", f.terminal)).toBe(1);
  expect(f.terminal.confirm).toHaveBeenCalledWith("Type restore to confirm: ");
  expect(f.controller.restoreForOwner).not.toHaveBeenCalled();
  f.controller.previewOwnerRestore.mockResolvedValueOnce({ id: "fixture", sourceId: "fixture", configPath: "/fictional/config.json", review: { status: "unavailable", reason: "backup_changed" } });
  expect(await runRestoreSettings("fixture.json", f.terminal)).toBe(1);
  expect(f.terminal.error).toHaveBeenCalledWith("The backup changed after the save. Nothing was changed.\n");
  f.controller.restoreForOwner.mockResolvedValueOnce({ status: "unavailable", reason: "config_changed" });
  expect(await runRestoreSettings("fixture.json", f.terminal)).toBe(1);
  expect(f.terminal.error).toHaveBeenCalledWith("The config file no longer matches the saved revision. No start was requested.\n");
  f.controller.restoreForOwner.mockResolvedValueOnce({ status: "unavailable", reason: "restore_not_done" });
  expect(await runRestoreSettings("fixture.json", f.terminal)).toBe(1);
  expect(f.terminal.error).toHaveBeenCalledWith("The config file was not replaced. Review again before restoring. No start was requested.\n");
});

it("directs the owner to the CLI path that actually starts a stopped managed job", async () => {
  const f = fixture();
  expect(await runRestoreSettings("fixture.json", f.terminal)).toBe(0);
  expect(f.controller.restoreForOwner).toHaveBeenCalledExactlyOnceWith("source-fixture", "save-fixture", expect.any(String), "fictional-recovery-receipt");
  expect(f.terminal.output).toHaveBeenCalledWith(`Restored · Start not requested. Run: mono-agent start --config '/fictional/owner'"'"'s config.json'\n`);
  expect(parseCliArgs(["start", "--config", "fixture.json"])).toMatchObject({ command: "start", configPath: "fixture.json", foreground: false });
});

it("parses the guarded recovery command's explicit config path", () => {
  expect(parseCliArgs(["restore-settings", "--config", "/fictional/owner config.json"])).toMatchObject({
    command: "restore-settings", configPath: "/fictional/owner config.json",
  });
});


it("prints versioned effects before asking for terminal confirmation", async () => {
  const f = fixture();
  f.controller.previewOwnerRestore.mockResolvedValueOnce({ id: "save-fixture", sourceId: "source-fixture", configPath: "/fictional/config.json", review: {
    status: "ready", version: 2, effects: [{ code: "sandbox-weakened" }, { code: "search-audience", order: ["ollama"] }, { code: "fetch-audience", order: ["parallel", "local"] }, { code: "ollama-credential-required", strict: true }, { code: "pricing-probe-unavailable" }], receipt: "fictional-preview", savedAt: "2026-03-01T10:00:00.000Z", expiresAt: "2026-03-01T10:05:00.000Z",
  } });
  f.terminal.confirm.mockImplementationOnce(async () => {
    expect(f.terminal.output).toHaveBeenCalledWith("What undoing allows:\n");
    expect(f.terminal.output).toHaveBeenCalledWith(expect.stringContaining("less protection"));
    expect(f.terminal.output).toHaveBeenCalledWith(expect.stringContaining("Order: Ollama"));
    expect(f.terminal.output).toHaveBeenCalledWith(expect.stringContaining("Order: Parallel → Local"));
    expect(f.terminal.output).toHaveBeenCalledWith(expect.stringContaining("Web search is unavailable until a key is bound"));
    expect(f.terminal.output).toHaveBeenCalledWith(expect.stringContaining("Check access won’t run"));
    expect(f.controller.restoreForOwner).not.toHaveBeenCalled();
    return "restore";
  });
  expect(await runRestoreSettings("fixture.json", f.terminal)).toBe(0);
  expect(f.controller.restoreForOwner).toHaveBeenCalledOnce();
});

it.each([
  { code: "webhook-run-limit-changed", channel: "webhook", runLimit: { beforeMs: 1200000, afterMs: 0 }, display: "20 min → No limit." },
  { code: "telegram-poll-watchdog-changed", channel: "telegram", pollWatchdog: { beforeMs: 120000, afterMs: 0 }, display: "2 min → Off." },
] as const)("prints $display for $code before owner confirmation", async ({ display, ...effect }) => {
  const f = fixture();
  f.controller.previewOwnerRestore.mockResolvedValueOnce({ id: "save-fixture", sourceId: "source-fixture", configPath: "/fictional/config.json", review: {
    status: "ready", version: 2, effects: [effect],
    receipt: "fictional-preview", savedAt: "2026-03-01T10:00:00.000Z", expiresAt: "2026-03-01T10:05:00.000Z",
  } });
  f.terminal.confirm.mockResolvedValueOnce("cancel");
  expect(await runRestoreSettings("fixture.json", f.terminal)).toBe(1);
  expect(f.terminal.output).toHaveBeenCalledWith(expect.stringContaining(display));
  const effectIndex = f.terminal.output.mock.calls.findIndex(([message]) => message.includes(display));
  expect(f.terminal.output.mock.invocationCallOrder[effectIndex]).toBeLessThan(f.terminal.confirm.mock.invocationCallOrder[0]!);
  expect(f.controller.restoreForOwner).not.toHaveBeenCalled();
});

it("prints Helpers-scoped background effects with their shared scope", async () => {
  const f = fixture();
  f.controller.previewOwnerRestore.mockResolvedValueOnce({ id: "save-fixture", sourceId: "source-fixture", configPath: "/fictional/config.json", review: {
    status: "ready", version: 2, effects: [{ code: "background-enabled", channel: "helpers" }, { code: "background-unprotected-state", channel: "helpers" }],
    receipt: "fictional-preview", savedAt: "2026-03-01T10:00:00.000Z", expiresAt: "2026-03-01T10:05:00.000Z",
  } });
  f.terminal.confirm.mockResolvedValueOnce("cancel");
  expect(await runRestoreSettings("fixture.json", f.terminal)).toBe(1);
  expect(f.terminal.output).toHaveBeenCalledWith(expect.stringContaining("keep running after a reply"));
  expect(f.terminal.output).toHaveBeenCalledWith(expect.stringContaining("UNSAFE trusted-host setting"));
  expect(f.terminal.output).toHaveBeenCalledWith(expect.stringContaining("Background work."));
});

it("prints Scheduled jobs effects with named per-job values and no prompt or command text", async () => {
  const f = fixture();
  const schedule = (name: string, before: string, after: string) => ({ name, before: { expression: before, timezone: "Europe/Rome" }, after: { expression: after, timezone: "UTC" } });
  f.controller.previewOwnerRestore.mockResolvedValueOnce({ id: "save-fixture", sourceId: "source-fixture", configPath: "/fictional/config.json", review: {
    status: "ready", version: 2, effects: [
      { code: "trigger-schedule-changed", channel: "cron", count: 5, schedules: [schedule("morning-brief", "30 6 * * 1-5", "0 7 * * 1-5"),
        schedule("harbor-digest", "0 9 * * 1", "0 10 * * 1"), schedule("seed-order", "0 10 1 * *", "0 11 1 * *")] },
      { code: "cron-override-retained", channel: "cron", count: 1, names: ["seed-order"], override: "paused" },
      { code: "notification-destination-changed", channel: "cron", count: 2, targets: [
        { name: "morning-brief", before: { kind: "chosen", label: "Telegram · -1001234500011" }, after: { kind: "inherited" } },
        { name: "harbor-digest", after: { kind: "off" } }] },
      { code: "trigger-route-changed", channel: "cron", count: 1, routes: [{ name: "morning-brief", before: {}, after: { model: "openai-codex:gpt-6.1-terra", effort: "high" } }] },
      { code: "trigger-volume-changed", channel: "cron", volume: { before: 2, after: 3 } },
      { code: "interaction-starts-run", channel: "cron", count: 1, names: ["seed-order"] },
    ],
    receipt: "fictional-preview", savedAt: "2026-03-01T10:00:00.000Z", expiresAt: "2026-03-01T10:05:00.000Z",
  } });
  f.terminal.confirm.mockResolvedValueOnce("cancel");
  expect(await runRestoreSettings("fixture.json", f.terminal)).toBe(1);
  const printed = f.terminal.output.mock.calls.map(([message]) => message).join("");
  expect(printed).toContain("Scheduled jobs. morning-brief: 30 6 * * 1-5 (Europe/Rome) → 0 7 * * 1-5 (UTC). harbor-digest: 0 9 * * 1 (Europe/Rome) → 0 10 * * 1 (UTC). seed-order: 0 10 1 * * (Europe/Rome) → 0 11 1 * * (UTC). And 2 more.");
  expect(printed).toContain("seed-order. Paused in Automations. Nothing here clears it.");
  expect(printed).toContain("morning-brief: Telegram · -1001234500011 → Inherited. harbor-digest: Off.");
  expect(printed).toContain("morning-brief: the agent's model → openai-codex:gpt-6.1-terra, high effort.");
  expect(printed).toContain("Enabled jobs: 2 → 3.");
  expect(printed).toContain("- A scheduled job can start work. Scheduled jobs. seed-order.");
  expect(printed).not.toMatch(/commands, shortcuts/u);
  expect(printed).not.toMatch(/folders?\)/u);
});

it("prints Webhook endpoints effects with named paths, answers and destinations and no prompt text", async () => {
  const f = fixture();
  f.controller.previewOwnerRestore.mockResolvedValueOnce({ id: "save-fixture", sourceId: "source-fixture", configPath: "/fictional/config.json", review: {
    status: "ready", version: 2, effects: [
      { code: "builtin-endpoint-changed", channel: "webhook-endpoints", builtin: "returns" },
      { code: "endpoint-path-changed", channel: "webhook-endpoints", count: 4, paths: [{ name: "harbor-intake", before: "/hooks/harbor-v2", after: "/hooks/harbor" }] },
      { code: "endpoint-mode-changed", channel: "webhook-endpoints", count: 1, modes: [{ name: "harbor-intake", before: "async", after: "sync" }] },
      { code: "notification-destination-changed", channel: "webhook-endpoints", count: 1, targets: [{ name: "harbor-intake", before: { kind: "off" }, after: { kind: "inherited" } }] },
      { code: "trigger-volume-changed", channel: "webhook-endpoints", volume: { before: 2, after: 1 } },
      { code: "interaction-starts-run", channel: "webhook-endpoints", count: 1, names: ["grove-alerts"] },
    ],
    receipt: "fictional-preview", savedAt: "2026-03-01T10:00:00.000Z", expiresAt: "2026-03-01T10:05:00.000Z",
  } });
  f.terminal.confirm.mockResolvedValueOnce("cancel");
  expect(await runRestoreSettings("fixture.json", f.terminal)).toBe(1);
  const printed = f.terminal.output.mock.calls.map(([message]) => message).join("");
  expect(printed).toContain("- The built-in Webhook endpoint accepts requests again. Webhook endpoints. /webhook/invoke accepts requests again.");
  expect(printed).toContain("Webhook endpoints. harbor-intake: /hooks/harbor-v2 → /hooks/harbor. And 3 more.");
  expect(printed).toContain("harbor-intake: later → while the caller waits.");
  expect(printed).toContain("harbor-intake: Off → Inherited.");
  expect(printed).toContain("Accepting endpoints: 2 → 1.");
  expect(printed).toContain("- A Webhook endpoint can start work. Webhook endpoints. grove-alerts.");
  expect(printed).not.toMatch(/scheduled job|Pause state/iu);
});

it("qualifies Scheduled jobs counts and checks when the pause state is unknown", async () => {
  const f = fixture();
  f.controller.previewOwnerRestore.mockResolvedValueOnce({ id: "save-fixture", sourceId: "source-fixture", configPath: "/fictional/config.json", review: {
    status: "ready", version: 2, effects: [
      { code: "preflight-armed", channel: "cron", count: 1, names: ["seed-order"], pauseUnknown: true },
      { code: "trigger-volume-changed", channel: "cron", volume: { before: 1, after: 2 }, pauseUnknown: true },
      { code: "trigger-schedule-changed", channel: "cron", count: 1, schedules: [{ name: "morning-brief", before: { expression: "0 7 * * 1-5", timezone: "Europe/Rome" }, after: { expression: "30 6 * * 1-5", timezone: "Europe/Rome" } }], pauseUnknown: true },
      { code: "notification-destination-changed", channel: "cron", count: 1, targets: [{ name: "morning-brief", before: { kind: "off" }, after: { kind: "chosen", label: "Telegram · -1001234500011" } }], pauseUnknown: true },
      { code: "trigger-route-changed", channel: "cron", count: 1, routes: [{ name: "morning-brief", after: { model: "openai-codex:gpt-6.1-sol" } }], pauseUnknown: true },
    ],
    receipt: "fictional-preview", savedAt: "2026-03-01T10:00:00.000Z", expiresAt: "2026-03-01T10:05:00.000Z",
  } });
  f.terminal.confirm.mockResolvedValueOnce("cancel");
  expect(await runRestoreSettings("fixture.json", f.terminal)).toBe(1);
  const printed = f.terminal.output.mock.calls.map(([message]) => message).join("");
  expect(printed).toContain("- A job with a check may run. Scheduled jobs. seed-order. Pause state unknown.");
  expect(printed).toContain("Jobs set to run: 1 → 2. Pause state unknown, so Automations may still hold some.");
  expect(printed).not.toContain("Enabled jobs");
  // Schedules, destinations and models are configured changes, never a claim that the job runs.
  expect(printed).toContain("- A scheduled job is set to run at a different time. Scheduled jobs. morning-brief: 0 7 * * 1-5 (Europe/Rome) → 30 6 * * 1-5 (Europe/Rome). Pause state unknown.");
  expect(printed).toContain("- Scheduled job results are set to go to a different destination. Scheduled jobs. morning-brief: Off → Telegram · -1001234500011. Pause state unknown.");
  expect(printed).toContain("- A scheduled job is set to use a different model. Scheduled jobs. morning-brief: openai-codex:gpt-6.1-sol. Pause state unknown.");
});
