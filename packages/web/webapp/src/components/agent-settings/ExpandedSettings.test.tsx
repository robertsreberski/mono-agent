import { render, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { SETTINGS_V2_EFFECTS, type SettingsV2EffectCode, type SettingsV2Row } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { ExpandedDiff, ListenerInEffect, SettingsEffects, TelegramWatchdogInEffect } from "./ExpandedSettings";
import type { SettingsCatalog } from "./AgentSettingsField";

const catalog: SettingsCatalog = { options: [], providers: [], labels: new Map(), providerLabels: new Map(), status: "current" };
const row = (name: string, cells: SettingsV2Row["cells"] = {}): SettingsV2Row => ({ handle: name, cells: { name, ...cells } });
const value = <T,>(value: T) => ({ state: "value", value }) as const;

it("has one lead per effect, with the agent name in copy where the recipient matters", () => {
  const codes = Object.keys(SETTINGS_V2_EFFECTS) as SettingsV2EffectCode[];
  render(<SettingsEffects label="Atlas" effects={codes.map((code) => ({ code }))} />);
  const rows = screen.getAllByRole("listitem");
  expect(rows).toHaveLength(codes.length);
  for (const item of rows) expect(item.querySelectorAll("strong")).toHaveLength(1);
  expect(screen.getByText("Atlas can hand text to another agent.").tagName).toBe("STRONG");
  expect(screen.getByText("A peer was added, or now points at a different agent.").tagName).toBe("LI");
});

it("summarizes additions and removals, ordering, and prompt size without duplicating an added row name", () => {
  const quick = row("quick"), deep = row("deep"), digest = "123456789abc";
  render(<>
    <ExpandedDiff catalog={catalog} change={{ field: "tools.allowedTools", before: value(["Read", "Exec"]), after: value(["Read", "WebFetch"]) }} />
    <ExpandedDiff catalog={catalog} change={{ field: "subagents.models", before: value([quick, deep]), after: value([deep, quick]) }} />
    <ExpandedDiff catalog={catalog} change={{ field: "subagents.definitions", before: { state: "unset" }, after: value([row("reviewer", { description: "Fictional helper", prompt: { bytes: 42, digest } })]) }} />
  </>);
  expect(within(screen.getByRole("list")).getByText("WebFetch").tagName).toBe("STRONG");
  expect(within(screen.getByRole("list")).getByText("Exec").tagName).toBe("S");
  expect(screen.queryByText("Read")).toBeNull();
  expect(screen.getByText("quick, deep")).toBeVisible();
  expect(screen.getByText("deep, quick").tagName).toBe("STRONG");
  expect(screen.getByText("reviewer", { selector: "strong" })).toBeVisible();
  expect(screen.getByText(/Prompt written here, 42 bytes/)).toBeVisible();
  expect(screen.queryByText(new RegExp(digest))).toBeNull();
});


it("shows strict web search and unavailable Check access without promising a fallback", () => {
  render(<SettingsEffects label="Atlas" effects={[
    { code: "search-audience", order: ["ollama"] }, { code: "ollama-credential-required", strict: true }, { code: "pricing-probe-unavailable" },
  ]} />);
  expect(screen.getByText("Search queries go to Ollama.")).toBeVisible();
  expect(screen.getByText("Web search is unavailable until a key is bound.")).toBeVisible();
  expect(screen.getByText("Check access will stop running for this provider.")).toBeVisible();
  expect(screen.queryByText(/next backend|other backends|may test a different model/i)).toBeNull();
});

it("names the zero Webhook watchdog No limit in both the Review diff and the effect", () => {
  render(<>
    <ExpandedDiff catalog={catalog} change={{ field: "webhook.maxRunMs", before: { state: "unset" }, after: value(0) }} />
    <SettingsEffects label="Atlas" effects={[{ code: "webhook-run-limit-changed", channel: "webhook", runLimit: { beforeMs: 1200000, afterMs: 0 } }]} />
  </>);
  expect(screen.getByText("20 minutes", { selector: ".cap-before" })).toBeVisible();
  expect(screen.getByText("No limit", { selector: "strong" })).toBeVisible();
  expect(screen.getByText("The default Webhook run limit changes.")).toBeVisible();
  expect(screen.getByText(/No limit instead of 20 minutes/iu)).toBeVisible();
});

it("names the saved zero Webhook limit No limit when a different limit is loaded", () => {
  const loaded = { enabled: true, host: "127.0.0.1", port: 0, allowNonLoopback: false, bearerRequired: false, maxRunMs: 1200000 };
  render(<ListenerInEffect label="Atlas" bindDraft={false} projection={{ bearer: "not-set", durableBearer: false,
    loaded, saved: { ...loaded, maxRunMs: 0 }, inEffect: { state: "listening", address: "127.0.0.1", port: 49213, loopback: true, bearerRequired: false,
      start: "12345678-1234-1234-1234-123456789012" } }} />);
  expect(screen.getByText("Saved settings differ from the running listener.")).toBeVisible();
  expect(screen.getByText(/Longest run: No limit/u)).toBeVisible();
});

it("shows the zero Telegram polling watchdog as Off in Review, its effect and In effect", () => {
  const { rerender } = render(<>
    <ExpandedDiff catalog={catalog} change={{ field: "telegram.pollWatchdogMs", before: { state: "unset" }, after: value(0) }} />
    <SettingsEffects label="Atlas" effects={[{ code: "telegram-poll-watchdog-changed", channel: "telegram", pollWatchdog: { beforeMs: 120000, afterMs: 0 } }]} />
    <TelegramWatchdogInEffect loadedMs={120000} saved={value(0)} />
  </>);
  expect(screen.getByText("2 minutes", { selector: ".cap-before" })).toBeVisible();
  expect(screen.getByText("Off", { selector: "strong" })).toBeVisible();
  expect(screen.getByText(/Off instead of 2 minutes/u)).toBeVisible();
  expect(screen.getByText("Polling watchdog: 2 minutes")).toBeVisible();
  expect(screen.getByText("Saved: Off. Applies after restart.")).toBeVisible();
  rerender(<TelegramWatchdogInEffect loadedMs={0} saved={value(0)} />);
  expect(screen.getByText("Polling watchdog: Off")).toBeVisible();
  expect(screen.queryByText(/Saved:/u)).toBeNull();
});
