import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page } from "@vitest/browser/context";
import { afterEach, expect, it, vi } from "vitest";
import { SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS, type SettingsV2Group, type SettingsV2Snapshot, type SettingsV2Field, type SettingsV2Projection } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { api } from "../../api";
import { agent } from "../../test/fixtures";
import { capabilitySnapshot, capabilityActions } from "../../test/capability-fixtures";
import { fixtureSettings } from "../../test/agent-settings-fixture";
import { CapabilitiesSection } from "./CapabilitiesSection";
import "../../styles.css";

const baseline = fixtureSettings();
const projections: Partial<Record<SettingsV2Field, SettingsV2Projection["saved"]>> = {
  "subagents.enabled": { state: "value", value: true },
  "subagents.definitions": { state: "value", value: [
    { handle: "1".repeat(64), cells: { name: "researcher", description: "Finds reliable references for Atlas.", prompt: { bytes: 42, digest: "b".repeat(12) }, model: "grove:fast", effort: "low", allowedTools: ["Read", "Grep", "Glob", "WebFetch"] } },
    { handle: "2".repeat(64), cells: { name: "reviewer", description: "Checks the first draft.", promptPath: "prompts/review.md" } },
  ] },
  "subagents.models": { state: "value", value: [{ handle: "3".repeat(64), cells: { name: "quick", model: "grove:fast" } }, { handle: "4".repeat(64), cells: { name: "deep", model: "harbor:deep" } }] },
  peers: { state: "value", value: [{ handle: "5".repeat(64), cells: { alias: "grove", sourceId: "grove" } }, { handle: "6".repeat(64), cells: { alias: "harbor", sourceId: "harbor" } }] },
  "tools.allowedTools": { state: "value", value: ["Read", "Grep", "Glob", "Bash", "LegacyShell"] },
  "tools.disallowedTools": { state: "value", value: ["Bash", "OldSend"] },
  "sandbox.mode": { state: "value", value: "native" },
  "sandbox.network.mode": { state: "value", value: "allowlist" },
  "sandbox.network.allowlist": { state: "value", value: ["example.com"] },
  "sandbox.readableRoots": { state: "value", value: ["docs"] },
  "sandbox.writableRoots": { state: "value", value: ["output"] },
  "sandbox.denyWrite": { state: "value", value: ["docs/approved.md"] },
};
function fixture(group: SettingsV2Group): SettingsV2Snapshot {
  return { version: 2, process: baseline.process, revision: baseline.revision, group, undo: "requires-v2-review",
    fields: SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === group).map((id) => ({ id, saved: projections[id] ?? { state: "unset" },
      ...(id.startsWith("tools.computerUse") ? { unavailable: { code: "desktop-unavailable" as const } }
        : id === "tools.conversationSearch.datedSnippets" ? { unavailable: { code: "needs-bujo" as const, target: "memory" as const } } : {}),
    })),
    knownTools: ["Read", "Grep", "Glob", "Bash", "Exec", "WebFetch", "Agent", "AgentManage"], callableTools: ["Read", "Grep", "Glob"], toolEvidence: "last-turn",
    peers: ["grove"], mcpServers: [],
    ...(group === "sandbox" ? { sandbox: { configured: "native" as const, effective: "native" as const, network: "allowlist" as const, fallback: "fail-closed" as const, retainedJobs: 2 } } : {}),
  };
}
const screenshots = import.meta.env.VITE_AGENT_SETTINGS_SHOTS as string | undefined;
const shot = async (label: string, width: number, color: string) => {
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  if (screenshots) await page.screenshot({ path: `${screenshots}/${label}-${width}-${color}.png` });
};
function toggle(kind: "group" | "node", name: string) {
  const id = `capability-${kind === "group" ? "group-" : ""}${name}`;
  const details = document.getElementById(id) as HTMLDetailsElement;
  if (!details.open) details.querySelector<HTMLElement>(":scope > summary")!.click();
  return details;
}
const show = (name: string, parent: string) => {
  toggle("group", parent);
  const row = toggle("node", name);
  row.scrollIntoView({ block: "start", behavior: "instant" });
  return within(row);
};
afterEach(async () => { cleanup(); vi.restoreAllMocks(); await commands.emulateColorScheme(null); });

it.each([[1440, "light"], [390, "light"], [1440, "dark"]] as const)("edits real negotiated controls and reviews a composed change at %ipx %s", async (width, color) => {
  await commands.prepareCapabilityScreenshots(true);
  await page.viewport(width, 900);
  await commands.emulateColorScheme(color);
  vi.spyOn(api, "agentSettings").mockResolvedValue(baseline);
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  vi.spyOn(api, "capabilityActions").mockResolvedValue(capabilityActions);
  vi.spyOn(api, "agentSettingsV2").mockImplementation(async (_source, group) => fixture(group));
  const review = vi.spyOn(api, "previewAgentSettingsV2").mockImplementation(async (_source, input) => ({
    version: 2, process: input.process, revision: input.revision, kind: "ready", intent: "edit", expiresAt: new Date(Date.now() + 300_000).toISOString(), receipt: "a".repeat(64),
    effects: [{ code: "tools-expanded" }, { code: "network-expanded" }, { code: "peer-audience" }, { code: "delegation-model-changed" }], issues: [], warnings: [], basicIssues: [], basicChanges: [],
    sandbox: { configured: "native", effective: "unprobed", network: "allowlist", fallback: "fail-closed", retainedJobs: 2 },
    changes: [{ field: "tools.allowedTools", before: projections["tools.allowedTools"]!, after: { state: "value", value: ["Read", "Grep", "Glob", "Bash", "LegacyShell", "WebFetch"] } },
      { field: "sandbox.network.allowlist", before: projections["sandbox.network.allowlist"]!, after: { state: "value", value: ["example.com", "api.example.com"] } }],
  }));
  const save = vi.spyOn(api, "saveAgentSettingsV2").mockResolvedValue({ version: 2, process: baseline.process, kind: "saved", revision: "d".repeat(64), apply: "next-start" });
  render(<main className="agent-settings-screen" style={{ maxWidth: 1050, margin: "0 auto", padding: width === 390 ? 8 : 24, height: "100dvh", overflowY: "auto" }}>
    <h1>Atlas · Capabilities</h1><CapabilitiesSection agent={agent("atlas", { label: "Atlas", supportsCapabilitySetup: true, supportsCapabilityActions: true, agentSettingsVersion: 1, agentSettingsV2Groups: ["delegation", "tools", "sandbox"] })} />
  </main>);
  await screen.findByText("What Atlas can do and how it is configured.");
  const helpers = show("subagents", "delegation-background");
  fireEvent.click(await helpers.findByRole("button", { name: "researcher" }));
  expect(helpers.getByLabelText("Inline prompt")).toHaveValue("");
  expect(helpers.queryByRole("button", { name: "Move researcher up" })).toBeNull();
  expect(helpers.getByRole("button", { name: "Move deep up" })).toBeEnabled();
  document.getElementById("capability-subagents")?.scrollIntoView({ behavior: "instant", block: "start" });
  await shot("01-profiles-and-models", width, color);
  const peers = show("peers", "delegation-background");
  expect(await peers.findByText(/Offline\. Kept as configured/)).toBeVisible();
  await shot("01b-peers", width, color);
  const tools = show("built-in-tools", "tools-web");
  expect(await tools.findByText("LegacyShell")).toBeVisible();
  fireEvent.change(tools.getAllByRole("combobox", { name: "Add a tool" })[0]!, { target: { value: "WebFetch" } });
  expect(tools.getByRole("button", { name: "Remove WebFetch" })).toBeVisible();
  await shot("02-tools", width, color);
  const sandbox = show("sandbox", "tools-web");
  expect(await sandbox.findByText(/Retained ProcessJobs protection still applies/)).toBeVisible();
  fireEvent.change(sandbox.getByRole("combobox", { name: "Protection" }), { target: { value: "off" } });
  expect(sandbox.getByRole("combobox", { name: "Network" })).toBeDisabled();
  expect(sandbox.getAllByText(/Kept, but not applied while Protection is Off/)).toHaveLength(5);
  fireEvent.change(sandbox.getByRole("combobox", { name: "Protection" }), { target: { value: "native" } });
  const host = sandbox.getByRole("textbox", { name: "Add a host" });
  fireEvent.change(host, { target: { value: "api.example.com" } });
  fireEvent.keyDown(host, { key: "Enter" });
  await shot("03-sandbox", width, color);
  const desktop = show("desktop-control", "tools-web");
  expect(await desktop.findByRole("combobox", { name: "Desktop driver" })).toBeDisabled();
  expect(desktop.getAllByText(/Not available on this host/)).toHaveLength(2);
  await shot("07-unavailable", width, color);
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  const dialog = within(await screen.findByRole("dialog", { name: "Review 2 changes" }));
  expect(await dialog.findByText("What these changes allow")).toBeVisible();
  expect(dialog.getByText("Who receives data")).toBeVisible();
  expect(review).toHaveBeenCalledOnce();
  await shot("05-review", width, color);
  fireEvent.click(dialog.getByRole("button", { name: "Save only" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
});
