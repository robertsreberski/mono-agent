import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS, parseSettingsV2PreviewInput, parseSettingsV2SaveInput, type SettingsV2Group, type SettingsV2Snapshot, type SettingsV2Field, type SettingsV2Projection, type SettingsV2FolderStart, type SettingsV2Row } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { api, ApiError } from "../../api";
import { CapabilityBrowserPreview } from "../../test/CapabilityBrowserPreview";
import { capabilitySnapshot, capabilityActions, eligibleCronActions, eligibleCronSnapshot } from "../../test/capability-fixtures";
import { fixtureSettings } from "../../test/agent-settings-fixture";
import "../../styles.css";

declare module "@vitest/browser/context" { interface BrowserCommands { parkPointer(): Promise<void> } }

vi.mock("../../console-store", async () => import("../../test/capability-console-store"));

const baseline = fixtureSettings();
const absoluteDeny = "/fictional-home/atlas/private/**";
const denyDefaults = [".env", ".env.*", ".git/config", ".git/hooks/**"];
const denyWrite = [...denyDefaults, absoluteDeny];
const savedPeers: readonly SettingsV2Row[] = [
  { handle: "5".repeat(64), cells: { alias: "grove", sourceId: "grove" } },
  { handle: "6".repeat(64), cells: { alias: "harbor", sourceId: "harbor" } },
];
const projections: Partial<Record<SettingsV2Field, SettingsV2Projection["saved"]>> = {
  "subagents.enabled": { state: "value", value: true },
  "subagents.definitions": { state: "value", value: [
    { handle: "1".repeat(64), cells: { name: "researcher", description: "Finds reliable references for Atlas.", prompt: { bytes: 42, digest: "b".repeat(12) }, model: "morgan:fast", effort: "low", allowedTools: ["Read", "Grep", "Glob", "WebFetch"] } },
    { handle: "2".repeat(64), cells: { name: "reviewer", description: "Checks the first draft.", promptPath: "prompts/review.md" } },
  ] },
  "subagents.models": { state: "value", value: [{ handle: "3".repeat(64), cells: { name: "quick", model: "grove:fast" } }, { handle: "4".repeat(64), cells: { name: "deep", model: "harbor:deep" } }] },
  peers: { state: "value", value: savedPeers },
  "tools.allowedTools": { state: "value", value: ["Read", "Grep", "Glob", "Bash", "LegacyShell"] },
  "tools.disallowedTools": { state: "value", value: ["Bash", "OldSend"] },
  "sandbox.mode": { state: "value", value: "native" },
  "sandbox.network.mode": { state: "value", value: "allowlist" },
  "sandbox.network.allowlist": { state: "value", value: ["example.com"] },
  "sandbox.readableRoots": { state: "value", value: ["docs"] },
  "sandbox.writableRoots": { state: "value", value: ["output"] },
  "subagents.inline.allowedTools": { state: "value", value: ["Read", "Agent", "TelegramSendFile"] },
  "sandbox.denyWrite": { state: "value", value: denyWrite },
};
function fixture(group: SettingsV2Group): SettingsV2Snapshot {
  return { version: 2, process: baseline.process, revision: baseline.revision, group, undo: "requires-v2-review",
    fields: SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === group).map((id) => ({ id, saved: projections[id] ?? { state: "unset" },
      ...(id === "sandbox.denyWrite" ? { defaultTokens: denyDefaults } : {}),
      ...(id.startsWith("tools.computerUse") ? { unavailable: { code: "desktop-unavailable" as const } }
        : id === "tools.conversationSearch.datedSnippets" ? { unavailable: { code: "needs-bujo" as const, target: "memory" as const } } : {}),
    })),
    knownTools: ["Read", "Grep", "Glob", "Bash", "Exec", "WebFetch", "Agent", "AgentManage", "AskParent", "TelegramSendFile"], callableTools: ["Read", "Grep", "Glob"], toolEvidence: "last-turn",
    peers: ["grove"], mcpServers: [],
    ...(group === "sandbox" ? { sandbox: { configured: "native" as const, effective: "native" as const, network: "allowlist" as const, fallback: "fail-closed" as const, retainedJobs: 0 } } : {}),
  };
}
function expectTouchControls() {
  // Probe the same expanded tree the user sees, not the inner 26px drawn
  // controls. The label is the hit target for wrapped inputs and selects.
  const bounds = Array.from(document.querySelectorAll<HTMLElement>(".cap-v2 :is(label.cap-tap, button, textarea, summary)"))
    .filter((element) => {
      // Chromium can measure a nested summary even when an outer disclosure
      // is closed. Every ancestor must admit the target before testing overlap.
      for (let ancestor = element.parentElement; ancestor !== null; ancestor = ancestor.parentElement) {
        if (ancestor.matches("details:not([open])") && !ancestor.querySelector(":scope > summary")?.contains(element)) return false;
      }
      return element.getClientRects().length && !element.matches(":disabled") && !element.querySelector(":disabled");
    })
    .map((element) => {
      const rect = element.getBoundingClientRect();
      const pseudo = getComputedStyle(element, "::after");
      const generated = pseudo.content !== "none" && pseudo.content !== "normal" && pseudo.display !== "none";
      const centered = generated && pseudo.transform !== "none";
      const extension = (property: string) => generated && !centered ? Math.max(0, -(parseFloat(pseudo.getPropertyValue(property)) || 0)) : 0;

      const dx = centered ? Math.max(0, (parseFloat(pseudo.width) - rect.width) / 2) : 0;
      const dy = centered ? Math.max(0, (parseFloat(pseudo.height) - rect.height) / 2) : 0;
      const name = element.getAttribute("aria-label") || element.textContent?.trim() || (element as HTMLLabelElement).control?.getAttribute("aria-label") || element.className;
      if (element.matches("label.cap-tap:not(.cap-checkbox)") && element.querySelector("input,select")) {
        if (element.closest(".cap-listener-controls, .cap-trigger-folder")) expect(element.querySelector("input,select")!.getBoundingClientRect().height, name).toBe(26);
        else expect(rect.height, name).toBe(26);
        expect(getComputedStyle(element.querySelector("input,select")!).fontSize, name).toBe("16px");
        const select = element.querySelector("select");
        const chevron = element.querySelector(".cap-select-chevron");
        if (select && chevron) expect(chevron.getBoundingClientRect().right, name).toBeLessThanOrEqual(select.getBoundingClientRect().right);
      }
      return { name, node: element.closest(".cap-node")?.id, slot: element.closest(".cap-v2-cell")?.firstElementChild?.textContent, left: rect.left - dx - extension("left"), right: rect.right + dx + extension("right"),
        top: rect.top - dy - extension("top"), bottom: rect.bottom + dy + extension("bottom") };
    });
  expect(bounds.length).toBeGreaterThan(0);
  for (const [i, a] of bounds.entries()) {
    expect(a.bottom - a.top, a.name).toBeGreaterThanOrEqual(44);
    for (const b of bounds.slice(i + 1)) {
      const overlap = Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;
      expect(overlap, `${JSON.stringify(a)} / ${JSON.stringify(b)}`).toBe(false);
    }
  }
}
const screenshots = import.meta.env.VITE_AGENT_SETTINGS_SHOTS as string | undefined;
const shot = async (label: string, width: number, color: string, anchor?: Element | null, touch = true) => {
  // Finish any scheduled focus restoration before positioning the evidence frame.
  if (anchor) {
    await new Promise<void>((done) => requestAnimationFrame(() => done()));
    // scrollIntoView during setup can programmatically scroll overflow:hidden ancestors.
    const screen = anchor.closest(".settings-screen");
    if (screen) screen.scrollTop = 0;
    const scrollport = anchor.closest(".settings-content");
    if (scrollport) scrollport.scrollTop += anchor.getBoundingClientRect().top - scrollport.getBoundingClientRect().top - 8;
    else anchor.scrollIntoView({ block: "nearest", behavior: "instant" });
  }
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  // A frame with every editor control locked has no target to measure.
  if (width === 390 && matchMedia("(pointer: coarse)").matches && touch) expectTouchControls();
  if (screenshots && (width === 390) === matchMedia("(pointer: coarse)").matches) {
    await commands.parkPointer();
    await page.screenshot({ path: `${screenshots}/${label}-${width}-${color}.png` });
  }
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
afterEach(async () => { cleanup(); vi.restoreAllMocks(); await commands.emulateColorScheme(null); await commands.emulateReducedMotion(null); });

/**
 * The scripted scenarios below drive dozens of real interactions each
 * (Playwright clicks and keys, geometry probes, screenshots, review and save)
 * through the full settings shell. Hosted runners measured up to ~11 s for a
 * warm case (and the first case up to ~15 s before the warm-up below), so
 * Vitest's 15 s browser default left almost no margin. This budget only covers
 * the sum of many short steps: each `find*`/`waitFor` stays bounded by the
 * shared 3 s `asyncUtilTimeout`, so a real hang still fails at that wait.
 */
const SCRIPTED_SCENARIO_TIMEOUT_MS = 30_000;

// The first case used to pay the file's one-time browser cost (first style and
// layout pass of the whole settings shell, first model-selector portal) inside
// its own budget. Pay it once here, under the hook's budget, and leave no state.
beforeAll(async () => {
  await commands.prepareCapabilityScreenshots(true);
  await page.viewport(1440, 900);
  await commands.emulateReducedMotion("reduce");
  vi.spyOn(api, "agentSettings").mockResolvedValue(baseline);
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  vi.spyOn(api, "capabilityActions").mockResolvedValue(capabilityActions);
  vi.spyOn(api, "agentSettingsV2").mockImplementation(async (_source, group) => fixture(group));
  vi.spyOn(api, "latestAgentRestart").mockResolvedValue(null);
  try {
    render(<CapabilityBrowserPreview width={1440} editable settingsGroups={["delegation", "tools", "sandbox"]} />);
    await screen.findByText("What Atlas can do and how it is configured.");
    const helpers = show("subagents", "delegation-background");
    fireEvent.click(await helpers.findByRole("button", { name: "researcher" }));
    const picker = helpers.getAllByRole("button", { name: "Model" })[0]!;
    await userEvent.click(picker);
    (await screen.findByRole("combobox", { name: "Search models" })).focus();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(picker).toHaveAttribute("aria-expanded", "false"));
  } finally {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
    await commands.emulateReducedMotion(null);
  }
}, 30_000);

it.each([[1440, "light", 900], [390, "light", 900], [1440, "dark", 900], [390, "light", 844]] as const)("edits real negotiated controls and reviews a composed change at %ipx %s (height %i)", async (width, color, height) => {
  const tall = height === 844;
  const take = (name: string, anchor?: Element | null) => shot(name, width, color, anchor);
  const regular = (name: string, anchor?: Element | null) => tall ? Promise.resolve() : take(name, anchor);
  await commands.prepareCapabilityScreenshots(true);
  await page.viewport(width, height);
  await commands.emulateColorScheme(color);
  await commands.emulateReducedMotion("reduce");

  vi.spyOn(api, "agentSettings").mockResolvedValue(baseline);
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  vi.spyOn(api, "capabilityActions").mockResolvedValue(capabilityActions);
  const groups = vi.spyOn(api, "agentSettingsV2").mockImplementation(async (_source, group) => fixture(group));
  const receipt = "a".repeat(64);
  let reviewed: ReturnType<typeof parseSettingsV2PreviewInput> | undefined;
  const expectedEdits = [
    { kind: "set", field: "tools.allowedTools", value: ["Read", "Grep", "Glob", "Bash", "LegacyShell", "WebFetch"] },
    { kind: "set", field: "sandbox.network.allowlist", value: ["example.com", "api.example.com"] },
    { kind: "set", field: "sandbox.denyWrite", value: [...denyWrite, "future/"] },
    ...(tall ? [{ kind: "rows", field: "peers", rows: [
      ...savedPeers.map(({ handle }) => ({ handle, cells: {} })), { cells: { alias: "birch", sourceId: "grove" } },
    ] }] : []),
  ];
  const review = vi.spyOn(api, "previewAgentSettingsV2").mockImplementation(async (source, raw) => {
    const input = parseSettingsV2PreviewInput(raw);
    expect(source).toBe("atlas");
    expect(input).toMatchObject({ process: baseline.process, revision: baseline.revision, intent: { kind: "edit", basic: [] } });
    if (input.intent.kind !== "edit") throw new Error("Expected the fixture edit.");
    expect(input.intent.edits).toHaveLength(expectedEdits.length);
    expect(input.intent.edits).toEqual(expect.arrayContaining(expectedEdits));
    reviewed = input;
    return {
    version: 2, process: input.process, revision: input.revision, kind: "ready", intent: "edit", expiresAt: new Date(Date.now() + 300_000).toISOString(), receipt,
    effects: [{ code: "tools-expanded" }, { code: "network-expanded" }, ...(tall ? [{ code: "peer-audience" as const }] : [])], issues: [], warnings: [], basicIssues: [], basicChanges: [],
    sandbox: { configured: "native", effective: "unprobed", network: "allowlist", fallback: "fail-closed", retainedJobs: 0 },
    changes: [{ field: "tools.allowedTools", before: projections["tools.allowedTools"]!, after: { state: "value", value: ["Read", "Grep", "Glob", "Bash", "LegacyShell", "WebFetch"] } },
      { field: "sandbox.network.allowlist", before: projections["sandbox.network.allowlist"]!, after: { state: "value", value: ["example.com", "api.example.com"] } },
      { field: "sandbox.denyWrite", before: projections["sandbox.denyWrite"]!, after: { state: "value", value: [...denyWrite, "future"] } },
      ...(tall ? [{ field: "peers" as const, before: projections.peers!, after: { state: "value" as const, value: [
        ...savedPeers, { handle: "7".repeat(64), cells: { alias: "birch", sourceId: "grove" } },
      ] } }] : [])],
    };
  });
  const save = vi.spyOn(api, "saveAgentSettingsV2").mockImplementation(async (source, raw) => {
    const packet = parseSettingsV2SaveInput(raw);
    expect(source).toBe("atlas");
    expect(reviewed?.revision).toBe(baseline.revision);
    expect(packet).toEqual({ version: 2, process: reviewed?.process, receipt, confirmed: true });
    return { version: 2, process: packet.process, kind: "saved", revision: "d".repeat(64), apply: "next-start" };
  });
  vi.spyOn(api, "latestAgentRestart").mockResolvedValue(null);
  render(<CapabilityBrowserPreview width={width} editable settingsGroups={["delegation", "tools", "sandbox"]} />);
  await screen.findByText("What Atlas can do and how it is configured.");
  const helpers = show("subagents", "delegation-background");
  fireEvent.click(await helpers.findByRole("button", { name: "researcher" }));
  const prompt = helpers.getByLabelText("Inline prompt");
  expect(prompt).toHaveValue("");
  fireEvent.change(prompt, { target: { value: "界".repeat(2_736) } });
  expect(prompt).toHaveValue("");
  const picker = helpers.getAllByRole("button", { name: "Model" })[0]!;
  expect(picker).toHaveTextContent("Atlas Fast");
  await userEvent.click(picker);
  await userEvent.click(await screen.findByText("Atlas Mini"));
  await waitFor(() => expect(picker).toHaveTextContent("Atlas Mini"));
  await userEvent.click(await screen.findByText("Atlas Fast", { selector: ".model-selector__item-name" }));
  await waitFor(() => expect(picker).toHaveTextContent("Atlas Fast"));
  // The portal's initial-focus handoff is asynchronous. Dispatch Escape from
  // inside it, not from whichever element happened to be focused this frame.
  const search = await screen.findByRole("combobox", { name: "Search models" });
  search.focus();
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(picker).toHaveAttribute("aria-expanded", "false"));
  expect(helpers.getAllByRole("button", { name: "Model" })[1]).toHaveTextContent("grove:fast");
  expect(helpers.getByRole("checkbox", { name: /Delegation/ })).toBeChecked();
  const limits = helpers.getByText("Limits");
  fireEvent.click(limits);
  expect(helpers.getByRole("combobox", { name: "Helper timeout unit" })).toHaveValue("hours");
  const timeout = helpers.getByLabelText("Helper timeout");
  expect(timeout).toHaveAttribute("placeholder", "4");
  const max = helpers.getByRole("spinbutton", { name: "Concurrent helpers" });
  for (const invalid of ["-1", "1.5"]) {
    fireEvent.change(max, { target: { value: invalid } });
    expect(max).toHaveValue(null);
  }
  fireEvent.change(helpers.getByRole("combobox", { name: "Helper timeout unit" }), { target: { value: "minutes" } });
  expect(timeout).toHaveAttribute("placeholder", "240");
  fireEvent.change(timeout, { target: { value: "2.5" } });
  fireEvent.blur(timeout);
  expect(timeout).toHaveValue("2.5");
  fireEvent.click(helpers.getByRole("button", { name: "Use default for Helper timeout" }));
  expect(timeout).toHaveValue("");
  fireEvent.click(helpers.getByText("Inline helpers", { selector: "summary" }));
  const inline = helpers.getByRole("checkbox", { name: /Inline helpers/ });
  expect(inline).toBePartiallyChecked();
  fireEvent.click(inline);
  expect(inline).toBeChecked();
  fireEvent.click(helpers.getByRole("button", { name: "Use default for Inline helpers" }));
  expect(inline).toBePartiallyChecked();
  const ceiling = within(inline.closest("details")!).getByRole("combobox", { name: "Add a tool" });
  expect(within(ceiling).queryByRole("option", { name: "AgentManage" })).toBeNull();
  expect(within(ceiling).queryByRole("option", { name: "AskParent" })).toBeNull();
  expect(helpers.getByRole("button", { name: "Remove Agent, configured but ineffective" })).toBeVisible();
  expect(helpers.getByRole("button", { name: "Remove TelegramSendFile, configured but ineffective" })).toBeVisible();
  fireEvent.click(helpers.getByText("Inline helpers", { selector: "summary" }));
  fireEvent.click(limits);
  await waitFor(() => expect(screen.queryByText("Atlas Mini")).toBeNull());
  expect(helpers.queryByRole("button", { name: "Move researcher up" })).toBeNull();
  expect(helpers.getByRole("button", { name: "Move deep up" })).toBeEnabled();
  document.getElementById("capability-subagents")?.scrollIntoView({ behavior: "instant", block: "start" });
  await regular("01-profiles-and-models");
  fireEvent.click(helpers.getByRole("button", { name: "researcher" }));
  const modelChoices = helpers.getByRole("region", { name: "Model choices" });
  const contexts = within(modelChoices).getAllByRole("combobox", { name: "Context" });
  expect(getComputedStyle(contexts[0]!).fontWeight).toBe("400");
  expect(Math.abs(contexts[0]!.getBoundingClientRect().left - contexts[1]!.getBoundingClientRect().left)).toBeLessThan(2);
  await regular("01c-model-choices", modelChoices);
  fireEvent.click(helpers.getByRole("button", { name: "Add model choice" }));
  const newModel = helpers.getByRole("button", { name: "Remove New model choice" });
  const newModelRow = newModel.closest(".cap-item-row")!;
  expect(within(newModelRow as HTMLElement).getByText("New model choice")).toBeVisible();
  await regular("01c-model-choices-new", modelChoices);
  fireEvent.click(newModel);
  fireEvent.click(helpers.getByRole("button", { name: "Remove deep" }));
  fireEvent.click(helpers.getByRole("button", { name: "Restore deep" }));
  await waitFor(() => expect(within(modelChoices).getAllByRole("button", { name: "Model" })[1]).toHaveFocus());
  fireEvent.click(helpers.getByRole("button", { name: "Remove reviewer" }));
  fireEvent.click(helpers.getByRole("button", { name: "Add profile" }));
  if (width === 390 && matchMedia("(pointer: coarse)").matches) {
    const name = helpers.getByRole("textbox", { name: /^Name$/ });
    await waitFor(() => expect(name).toHaveFocus());
    name.blur();
    await commands.tapSettingsInputBand();
    expect(name).toHaveFocus();
  }
  helpers.getByRole("button", { name: "Restore reviewer" }).scrollIntoView({ block: "center", behavior: "instant" });
  await regular("08-row-states");
  fireEvent.click(helpers.getByRole("button", { name: "Remove New profile" }));
  fireEvent.click(helpers.getByRole("button", { name: "Restore reviewer" }));
  const peers = show("peers", "delegation-background");
  const offlineReason = await peers.findByText(/Kept as configured/);
  expect(offlineReason).toBeVisible();
  const retainedPeer = peers.getAllByRole("combobox", { name: "Agent" })[1]!;
  expect(retainedPeer).toHaveValue("harbor");
  expect(getComputedStyle(offlineReason).marginBottom).toBe("8px");
  if (width === 1440) expect(Math.abs(retainedPeer.getBoundingClientRect().left - offlineReason.getBoundingClientRect().left)).toBeLessThan(2);
  expect(peers.getByRole("option", { name: "harbor · retained" })).toBeInTheDocument();
  await regular("01b-peers", document.getElementById("capability-peers"));
  fireEvent.click(peers.getByRole("button", { name: "Remove harbor" }));
  fireEvent.click(peers.getByRole("button", { name: "Restore harbor" }));
  await waitFor(() => expect(peers.getAllByRole("combobox", { name: "Agent" })[1]).toHaveFocus());
  fireEvent.click(peers.getByRole("button", { name: "Add peer" }));
  const peerChoice = peers.getAllByRole("combobox", { name: "Agent" })[2]!;
  fireEvent.change(peerChoice, { target: { value: "grove" } });
  expect(peerChoice).toHaveValue("grove");
  await regular("08b-peer-new", document.getElementById("capability-peers"));
  if (tall) fireEvent.change(peers.getByRole("textbox", { name: /^Alias$/ }), { target: { value: "birch" } });
  else fireEvent.click(peers.getByRole("button", { name: "Remove New peer" }));
  const tools = show("built-in-tools", "tools-web");
  expect(await tools.findByText("LegacyShell")).toBeVisible();
  fireEvent.change(tools.getAllByRole("combobox", { name: "Add a tool" })[0]!, { target: { value: "WebFetch" } });
  expect(tools.getByRole("button", { name: "Remove WebFetch" })).toBeVisible();
  await regular("02-tools", document.getElementById("capability-built-in-tools"));
  const sandbox = show("sandbox", "tools-web");
  expect(await sandbox.findByText(/Commands run inside the sandbox/)).toBeVisible();
  fireEvent.change(sandbox.getByRole("combobox", { name: "Protection" }), { target: { value: "off" } });
  expect(sandbox.getByRole("combobox", { name: "Network" })).toBeDisabled();
  expect(sandbox.getAllByText(/Kept, but not applied while Protection is Off/)).toHaveLength(1);
  expect(sandbox.getByText("After restart, commands run directly on the host with Atlas’s own permissions.")).toBeVisible();
  await regular("09-sandbox-off-draft", document.getElementById("capability-sandbox"));
  fireEvent.change(sandbox.getByRole("combobox", { name: "Protection" }), { target: { value: "native" } });
  const host = sandbox.getByRole("textbox", { name: "Add a host" });
  fireEvent.change(host, { target: { value: "api.example.com" } });
  fireEvent.keyDown(host, { key: "Enter" });
  expect(sandbox.getByRole("button", { name: "Remove .git/hooks/**" })).toBeVisible();
  expect(sandbox.getByRole("button", { name: `Remove ${absoluteDeny}` })).toBeVisible();
  const deny = sandbox.getByRole("textbox", { name: "Add a path" });
  fireEvent.change(deny, { target: { value: "界".repeat(171) } });
  expect(deny).toHaveValue("");
  fireEvent.change(deny, { target: { value: "future/" } });
  fireEvent.keyDown(deny, { key: "Enter" });
  await regular("03-sandbox", document.getElementById("capability-sandbox"));
  const desktop = show("desktop-control", "tools-web");
  expect(await desktop.findByRole("combobox", { name: "Desktop driver" })).toBeDisabled();
  expect(desktop.getAllByText(/Not available on this host/)).toHaveLength(1);
  await regular("07-unavailable", document.getElementById("capability-desktop-control"));
  if (tall) {
    screen.getByRole("button", { name: "Review changes" }).focus();
    await userEvent.keyboard("{Enter}");
  } else await page.getByRole("button", { name: "Review changes" }).click();
  const sheet = await screen.findByRole("dialog", { name: tall ? "Review 4 changes" : "Review 3 changes" });
  const dialog = within(sheet);
  expect(await dialog.findByText("What these changes allow")).toBeVisible();
  if (tall) expect(dialog.getByText("Who receives data")).toBeVisible();
  else expect(dialog.queryByText("Who receives data")).toBeNull();
  expect(dialog.getByText("Atlas can call more tools.").tagName).toBe("STRONG");
  expect(dialog.getByText("Commands can reach more of the network.").tagName).toBe("STRONG");
  expect(dialog.getByText("future", { selector: "strong" })).toBeVisible();
  expect(dialog.getByText("Checked when Atlas next starts; this review does not start the sandbox.")).toBeVisible();
  expect(dialog.getByText("WebFetch", { selector: "strong" })).toBeVisible();
  expect(review).toHaveBeenCalledOnce();
  expect(review).toHaveBeenCalledWith("atlas", expect.objectContaining({ intent: expect.objectContaining({ edits: expect.arrayContaining([
    { kind: "set", field: "sandbox.denyWrite", value: [...denyWrite, "future/"] },
    ...(tall ? [{ kind: "rows", field: "peers", rows: expect.arrayContaining([{ cells: { alias: "birch", sourceId: "grove" } }]) }] : []),
  ]) }) }));
  if (tall) {
    const body = sheet.querySelector<HTMLElement>(".cap-review-body")!;
    const forecast = body.querySelector<HTMLElement>(".cap-effective")!;
    const explanation = forecast.querySelector("p")!;
    const followingHeading = forecast.nextElementSibling!.querySelector("h3")!;
    expect(body.scrollHeight).toBeGreaterThan(body.clientHeight);
    expect(forecast.getBoundingClientRect().bottom).toBeGreaterThanOrEqual(explanation.getBoundingClientRect().bottom);
    expect(followingHeading.getBoundingClientRect().top).toBeGreaterThanOrEqual(forecast.getBoundingClientRect().bottom);
    const title = dialog.getByRole("heading", { name: "Review 4 changes" });
    await waitFor(() => expect(title).toHaveFocus());
    expect(getComputedStyle(title).outlineStyle).toBe("solid");
    await take("05-review-tall-844");
  } else {
    const title = dialog.getByRole("heading", { name: "Review 3 changes" });
    await waitFor(() => expect(title).toHaveFocus());
    expect(getComputedStyle(title).outlineStyle).toBe("none");
    await regular("05-review");
  }
  fireEvent.click(dialog.getByRole("button", { name: "Save only" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
  for (const [prefix, effective, configured, retainedJobs, copy] of [
    ["09-sandbox-off", "off", "off", 0, "Commands run directly on the host with Atlas’s own permissions."],
    ["09-sandbox-off-retained", "native", "off", 2, "Retained ProcessJobs protection still applies."],
    ["09-sandbox-blocked", "blocked", "native", 0, "The sandbox can’t start, and Atlas stops a command rather than run it unprotected."],
    ["09-sandbox-unprotected", "unsafe-host-process", "native", 0, "The sandbox can’t start, so commands run directly on the host."],
  ] as const) {
    groups.mockImplementation(async (_source, group) => {
      const state = fixture(group);
      if (group !== "sandbox") return state;
      return { ...state, fields: state.fields.map((field) => field.id === "sandbox.mode" ? { ...field, saved: { state: "value", value: configured } } : field),
        sandbox: { configured, effective, retainedJobs, network: "none", fallback: effective === "unsafe-host-process" ? "unsafe-host-process" : "fail-closed" } };
    });
    fireEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
    const active = show("sandbox", "tools-web");
    expect(await active.findByText(copy)).toBeVisible();
    document.getElementById("capability-sandbox")?.scrollIntoView({ block: "start", behavior: "instant" });
    await regular(prefix);
  }
  groups.mockImplementation(async (_source, group) => {
    if (group === "tools") throw new Error("Synthetic tools inspection failed");
    return fixture(group);
  });
  fireEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
  await waitFor(() => {
    const summary = document.querySelector("#capability-files-history > summary");
    expect(summary).toHaveTextContent("Unavailable");
  });
  expect(document.getElementById("capability-files-history")).toHaveTextContent("Editing is unavailable for this group. Refresh settings or use manual setup.");
}, SCRIPTED_SCENARIO_TIMEOUT_MS);

it.each([[1440, "light"], [1440, "dark"], [390, "light"]] as const)("edits web chains and provider metadata in the real shell at %ipx %s", async (width, color) => {
  await commands.prepareCapabilityScreenshots(true);
  await page.viewport(width, 900);
  await commands.emulateColorScheme(color);
  await commands.emulateReducedMotion("reduce");
  const provider: SettingsV2Row = { handle: "e".repeat(64), cells: { id: "harbor", type: "openai_compat", baseUrl: "https://example.com/v1", trustPublicUrl: true }, credentialBound: true,
    models: [{ handle: "f".repeat(64), cells: { name: "small", "pricing.input_per_million": 0.1, "pricing.output_per_million": 0.1 } },
      { handle: "2".repeat(64), cells: { name: "medium", "pricing.input_per_million": 0.2, "pricing.output_per_million": 0.2 } }] };
  const definitions = [provider, { handle: "9".repeat(64), cells: { id: "grove", type: "lmstudio" }, afterRestart: true }] as const;
  const webOrder = ["searxng", "parallel", "duckduckgo"];
  const b2b: Partial<Record<SettingsV2Field, SettingsV2Projection["saved"]>> = {
    providers: { state: "value", value: definitions },
    "tools.web.search.backend": { state: "value", value: webOrder },
    "tools.web.search.searxng.endpoint": { state: "value", value: "http://127.0.0.1:8888" },
    "tools.web.fetch.provider": { state: "value", value: ["local", "parallel"] },
    "tools.web.fetch.render": { state: "value", value: "never" },
  };
  vi.spyOn(api, "agentSettings").mockResolvedValue(baseline);
  vi.spyOn(api, "agentSettingsV2").mockImplementation(async (_source, group) => ({ ...fixture(group), fields: fixture(group).fields.map((field) => ({ ...field,
    saved: b2b[field.id] ?? field.saved,
    ...((field.id === "tools.web.fetch.browserCommand" || field.id === "tools.web.fetch.render") ? { unavailable: { code: "path-platform-unsupported" as const } } : {}),
  })) }));
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  vi.spyOn(api, "capabilityActions").mockResolvedValue(capabilityActions);
  vi.spyOn(api, "latestAgentRestart").mockResolvedValue(null);
  vi.spyOn(api, "credentials").mockResolvedValue({ version: 1, process: baseline.process, fence: "12345678-1234-4234-8234-123456789012", cards: [
    { id: "parallel-search", available: true, reason: "ready", fields: [{ id: "credential", state: "set" }], configReady: true, configPending: false },
    { id: "parallel-fetch", available: true, reason: "ready", fields: [{ id: "credential", state: "not-set" }], configReady: false, configPending: false },
    { id: "ollama-search", available: false, reason: "endpoint-required", fields: [{ id: "credential", state: "not-set" }], configReady: false, configPending: false },
  ] });
  const receipt = "a".repeat(64);
  const preview = vi.spyOn(api, "previewAgentSettingsV2").mockImplementation(async (source, raw) => {
    const request = parseSettingsV2PreviewInput(raw);
    expect(source).toBe("atlas");
    expect(request).toMatchObject({ process: baseline.process, revision: baseline.revision, intent: { kind: "edit", basic: [] } });
    if (request.intent.kind !== "edit") throw new Error("Expected fictional edit");
    expect(request.intent.edits).toHaveLength(3);
    expect(request.intent.edits).toEqual(expect.arrayContaining([
      { kind: "set", field: "tools.web.search.backend", value: ["parallel", "searxng", "duckduckgo"] },
      { kind: "set", field: "tools.web.fetch.provider", value: ["parallel", "local"] },
      { kind: "rows", field: "providers", rows: [{ handle: provider.handle, cells: {}, models: [
        { handle: provider.models![0]!.handle, cells: { "pricing.input_per_million": 0.3 } }, { handle: provider.models![1]!.handle, cells: {} },
      ] }, { handle: definitions[1].handle, cells: {} }] },
    ]));
    return { ...request, kind: "ready", intent: "edit", receipt, expiresAt: new Date(Date.now() + 300_000).toISOString(),
      warnings: [], basicIssues: [], issues: [], basicChanges: [],
      changes: [{ field: "tools.web.search.backend", before: b2b["tools.web.search.backend"]!, after: { state: "value", value: ["parallel", "searxng", "duckduckgo"] } },
        { field: "tools.web.fetch.provider", before: b2b["tools.web.fetch.provider"]!, after: { state: "value", value: ["parallel", "local"] } },
        { field: "providers", before: b2b.providers!, after: { state: "value", value: [{ ...provider, models: provider.models!.map((row, i) => i === 0 ? { ...row, cells: { ...row.cells, "pricing.input_per_million": 0.3 } } : row) }, definitions[1]] } }],
      effects: [{ code: "search-audience", order: ["parallel", "searxng", "duckduckgo"] }, { code: "fetch-audience", order: ["parallel", "local"] }, { code: "pricing-probe-changed" }],
    };
  });
  const save = vi.spyOn(api, "saveAgentSettingsV2").mockImplementation(async (_source, raw) => {
    expect(parseSettingsV2SaveInput(raw)).toEqual({ version: 2, process: baseline.process, receipt, confirmed: true });
    return { version: 2, process: baseline.process, kind: "saved", revision: "d".repeat(64), apply: "next-start" };
  });
  render(<CapabilityBrowserPreview width={width} editable credentials settingsGroups={["web", "providers"]} />);
  await screen.findByText("What Atlas can do and how it is configured.");
  const search = show("web-search", "tools-web");
  fireEvent.click(await search.findByRole("button", { name: "Move Parallel up" }));
  await waitFor(() => expect(search.getByRole("button", { name: "Move Parallel down" })).toHaveFocus());
  expect(search.getAllByRole("listitem")[0]).toHaveTextContent("Parallel");
  const address = search.getByRole("textbox", { name: "SearXNG address" });
  fireEvent.change(address, { target: { value: "http://127.0.0.1:8888?key=fictional-paste" } }); fireEvent.blur(address);
  expect(address).toHaveValue("http://127.0.0.1:8888");
  expect(search.getByRole("alert")).toHaveTextContent("Address not kept");
  fireEvent.blur(address);
  const keyLink = search.getByText("Parallel search key…", { selector: "summary" });
  expect(await within(keyLink).findByText("Stored")).toBeVisible();
  await shot("04-web-search", width, color, document.getElementById("capability-web-search"));
  fireEvent.click(keyLink);
  const masked = await search.findByLabelText("Parallel search key", { selector: "input" });
  expect(masked).toHaveAttribute("type", "password");
  expect(masked).toHaveValue("");
  fireEvent.click(keyLink);
  const fetchPanel = show("web-fetch", "tools-web");
  fireEvent.click(await fetchPanel.findByRole("button", { name: "Move Local down" }));
  await waitFor(() => expect(fetchPanel.getByRole("button", { name: "Move Local up" })).toHaveFocus());
  expect(fetchPanel.getByRole("textbox", { name: "Browser command" })).toBeDisabled();
  expect(fetchPanel.getByText(/can’t verify path ownership/)).toBeVisible();
  const renderMode = fetchPanel.getByRole("combobox", { name: "Render pages" });
  expect(renderMode).toBeEnabled();
  expect(renderMode).toHaveAccessibleDescription(/Automatic rendering is unavailable on Windows/u);
  expect(fetchPanel.getByText("Automatic rendering is unavailable on Windows.")).toBeVisible();
  expect(fetchPanel.getByRole("option", { name: "When a page needs it" })).toBeDisabled();
  expect(await within(fetchPanel.getByText("Parallel fetch key…", { selector: "summary" })).findByText("Not set")).toBeVisible();
  await shot("04b-web-fetch-unavailable", width, color, document.getElementById("capability-web-fetch"));
  const providers = show("provider-definitions", "identity-models");
  const harbor = await providers.findByRole("button", { name: /^harbor$/ });
  expect(providers.getByText("Locked while a key is bound.", { selector: "strong" })).toBeVisible();
  fireEvent.click(harbor);
  expect(providers.getByText("Locked while a key is bound.", { selector: "strong" })).toBeVisible();
  expect(providers.getByRole("button", { name: "Remove harbor" })).toBeDisabled();
  expect(providers.getByRole("combobox", { name: "Type" })).toBeDisabled();
  expect(providers.getByRole("textbox", { name: "Address" })).toBeDisabled();
  expect(providers.queryByLabelText(/API key/i)).toBeNull();
  expect(providers.getByText("After restart")).toBeVisible();
  await shot("06-provider-definitions", width, color, document.getElementById("capability-provider-definitions"));
  fireEvent.click(providers.getByRole("button", { name: /^harbor$/ }));
  fireEvent.click(providers.getByRole("button", { name: "Remove grove" }));
  const restoreProvider = providers.getByRole("button", { name: "Restore grove" });
  await waitFor(() => expect(restoreProvider).toHaveFocus());
  expect(restoreProvider.closest("li")).toHaveAttribute("data-dirty");
  expect(restoreProvider.getBoundingClientRect().width).toBeGreaterThan(44);
  expect(providers.getByText("Removed")).toBeVisible();
  if (color === "light") await shot("06e-provider-removed", width, color, document.getElementById("capability-provider-definitions"));
  fireEvent.click(restoreProvider);
  await waitFor(() => expect(providers.getByRole("button", { name: /^grove$/ })).toHaveFocus());
  vi.spyOn(api, "detectLocalProviders").mockResolvedValue({ process: baseline.process, revision: baseline.revision, ollama: "empty", lmstudio: "no-response" });
  fireEvent.click(providers.getByRole("button", { name: "Add provider" }));
  fireEvent.click(await providers.findByRole("button", { name: /Ollama Detected/ }));
  expect(providers.queryByRole("textbox", { name: "Address" })).toBeNull();
  expect(providers.queryByText("Set up in terminal")).toBeNull();
  fireEvent.click(providers.getByRole("button", { name: "Remove Ollama" }));
  fireEvent.click(providers.getByRole("button", { name: "Add provider" }));
  fireEvent.click(providers.getByRole("button", { name: /Custom endpoint/ }));
  const newId = providers.getByRole("textbox", { name: "Provider ID" });
  await waitFor(() => expect(newId).toHaveFocus());
  fireEvent.change(newId, { target: { value: "birch" } });
  fireEvent.click(providers.getByText("Set up in terminal", { selector: "summary" }));
  await shot("06b-provider-terminal", width, color, document.getElementById("capability-provider-definitions"));
  fireEvent.click(providers.getByRole("button", { name: "Remove birch" }));
  fireEvent.click(providers.getByRole("button", { name: /^harbor$/ }));
  fireEvent.click(providers.getByRole("button", { name: "Remove medium" }));
  const restoreModel = providers.getByRole("button", { name: "Restore medium" });
  expect(restoreModel.getBoundingClientRect().width).toBeGreaterThan(44);
  fireEvent.click(restoreModel);
  await waitFor(() => expect(providers.getByRole("button", { name: /^medium$/ })).toHaveFocus());
  fireEvent.click(providers.getByRole("button", { name: /^small$/ }));
  const metadata = providers.getByText("Capabilities and pricing", { selector: "summary" });
  fireEvent.click(metadata);
  const price = providers.getByRole("spinbutton", { name: "Input / million" });
  fireEvent.change(price, { target: { value: "0.3" } });
  expect(price).toHaveValue(0.3);
  await shot("06c-provider-model", width, color, price.closest(".cap-v2-cell"));
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  const sheet = await screen.findByRole("dialog");
  await within(sheet).findByText("Search queries go to Parallel first.");
  expect(within(sheet).getByText("Fetch URLs go to Parallel first.")).toBeVisible();
  expect(within(sheet).getByText("Check access may test a different model.")).toBeVisible();
  await shot("05-web-review", width, color);
  fireEvent.click(within(sheet).getByRole("button", { name: "Save only" }));
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
  expect(preview).toHaveBeenCalledOnce();
});

it.each([[1440, "light"], [1440, "dark"], [390, "light"]] as const)("shows unavailable web credentials and price checks at %ipx %s", async (width, color) => {
  await commands.prepareCapabilityScreenshots(true);
  await page.viewport(width, 900);
  await commands.emulateColorScheme(color);
  await commands.emulateReducedMotion("reduce");
  const small = { handle: "1".repeat(64), cells: { name: "small", "pricing.input_per_million": 0.1, "pricing.output_per_million": 0.1 } };
  const medium = { handle: "2".repeat(64), cells: { name: "medium", "pricing.input_per_million": 0.2, "pricing.output_per_million": 0.2 } };
  const provider: SettingsV2Row = { handle: "3".repeat(64), cells: { id: "harbor", type: "openai_compat", baseUrl: "http://127.0.0.1:8080/v1" }, models: [small, medium] };
  vi.spyOn(api, "agentSettings").mockResolvedValue(baseline);
  vi.spyOn(api, "agentSettingsV2").mockImplementation(async (_source, group) => ({ ...fixture(group), fields: fixture(group).fields.map((field) => ({ ...field,
    saved: field.id === "providers" ? { state: "value", value: [provider] }
      : field.id === "tools.web.search.backend" ? { state: "value", value: ["ollama"] } : field.saved,
  })) }));
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  vi.spyOn(api, "capabilityActions").mockResolvedValue(capabilityActions);
  vi.spyOn(api, "latestAgentRestart").mockResolvedValue(null);
  vi.spyOn(api, "credentials").mockResolvedValue({ version: 1, process: baseline.process, fence: "12345678-1234-4234-8234-123456789012", cards: [
    { id: "ollama-search", available: false, reason: "no-reloadable-source", fields: [{ id: "credential", state: "not-set" }], configReady: false, configPending: false },
    { id: "parallel-search", available: false, reason: "no-reloadable-source", fields: [{ id: "credential", state: "not-set" }], configReady: false, configPending: false },
  ] });
  vi.spyOn(api, "previewAgentSettingsV2").mockImplementation(async (_source, raw) => {
    const request = parseSettingsV2PreviewInput(raw);
    expect(request.intent).toMatchObject({ kind: "edit", basic: [], edits: expect.arrayContaining([
      { kind: "set", field: "tools.web.search.ollama.baseUrl", value: "https://ollama.com" },
      { kind: "rows", field: "providers", rows: [{ handle: provider.handle, cells: {}, models: [
        { handle: small.handle, cells: { "pricing.input_per_million": null } }, { handle: medium.handle, cells: {} },
      ] }] },
    ]) });
    return { ...request, kind: "ready", intent: "edit", receipt: "a".repeat(64), expiresAt: new Date(Date.now() + 300_000).toISOString(),
      warnings: [], basicIssues: [], issues: [], basicChanges: [],
      changes: [{ field: "tools.web.search.ollama.baseUrl", before: { state: "unset" }, after: { state: "value", value: "https://ollama.com" } },
        { field: "providers", before: { state: "value", value: [provider] }, after: { state: "value", value: [{ ...provider, models: [
          { handle: small.handle, cells: { name: "small", "pricing.output_per_million": 0.1 } }, medium,
        ] }] } }],
      effects: [{ code: "search-audience", order: ["ollama"] }, { code: "ollama-credential-required", strict: true }, { code: "pricing-probe-unavailable" }],
    };
  });
  render(<CapabilityBrowserPreview width={width} editable credentials settingsGroups={["web", "providers"]} />);
  await screen.findByText("What Atlas can do and how it is configured.");
  const web = show("web-search", "tools-web");
  const keyLink = await web.findByText("Hosted Ollama search key…", { selector: "summary" });
  expect(await within(keyLink).findByText("Unavailable")).toBeVisible();
  expect(within(keyLink).queryByText("Not set")).toBeNull();
  await shot("04c-web-key-unavailable", width, color, document.getElementById("capability-web-search"));
  fireEvent.click(web.getByText(/^Advanced/, { selector: "summary" }));
  const address = web.getByRole("textbox", { name: "Ollama address" });
  fireEvent.change(address, { target: { value: "https://ollama.com" } }); fireEvent.blur(address);
  const providers = show("provider-definitions", "identity-models");
  fireEvent.click(await providers.findByRole("button", { name: /^harbor$/ }));
  fireEvent.click(providers.getByRole("button", { name: /^small$/ }));
  fireEvent.click(providers.getByText("Capabilities and pricing", { selector: "summary" }));
  fireEvent.change(providers.getByRole("spinbutton", { name: "Input / million" }), { target: { value: "" } });
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  const sheet = within(await screen.findByRole("dialog"));
  await sheet.findByText("Web search is unavailable until a key is bound.");
  expect(sheet.getByText("Check access will stop running for this provider.")).toBeVisible();
  expect(sheet.queryByText(/next backend|other backends|may test a different model/i)).toBeNull();
  await shot("05b-web-review-unavailable", width, color);
});

it.each([[1440, "light"], [1440, "dark"], [390, "light"]] as const)("edits Telegram and Slack in the real shell with fictional data at %ipx %s", async (width, color) => {
  await commands.prepareCapabilityScreenshots(true);
  await page.viewport(width, 900);
  await commands.emulateColorScheme(color);
  await commands.emulateReducedMotion("reduce");
  const value = (value: Extract<SettingsV2Projection["saved"], { state: "value" }>["value"]): SettingsV2Projection["saved"] => ({ state: "value", value });
  let pending = false;
  let unreadable = false;
  let verified = false;
  let envOwned = false;
  let envOff = false;
  let clearOnly = false;
  let special: "empty" | "all" | undefined;
  let tokenState: readonly ["stored" | "not-set" | "this-run-only" | "set-elsewhere", "stored" | "not-set" | "this-run-only" | "set-elsewhere"] = ["stored", "not-set"];
  let effectsReview = false;
  let blockedReview = false;
  const settings: Partial<Record<SettingsV2Field, SettingsV2Projection["saved"]>> = {
    "telegram.enabled": value(true), "telegram.allowedChatIds": value(["-100101", "101"]), "telegram.groupMode": value("mention"),
    "telegram.topics": value([{ handle: "1".repeat(64), cells: { chatId: "-100101", topicId: 12, groupMode: "any" } }]),
    "telegram.commands": value([{ handle: "2".repeat(64), cells: { command: "harvest", description: "Summarize the garden log", prompt: { bytes: 42, digest: "b".repeat(12) } } }, { handle: "3".repeat(64), cells: { command: "status", description: "What is running now" } }]),
    "telegram.quietHours.start": value("22:00"), "telegram.quietHours.end": value("07:00"), "telegram.quietHours.timezone": value("Europe/Rome"),
    "telegram.attachments.maxBytes": value(20_000_000), "telegram.attachments.maxUploadBytes": value(50_000_000),
    "telegram.reactions": value(["working", "done"]), "telegram.projects.enabled": value(true),
    "slack.enabled": value(false), "slack.allowedChannelIds": value(["CGROVE01", "CHARBOR02"]), "slack.threadContext.enabled": value(true),
    "slack.shortcuts": value([{ handle: "4".repeat(64), cells: { callbackId: "summarize", ackText: "Working", threadReply: true, prompt: { bytes: 42, digest: "b".repeat(12) } } }]),
    "slack.homeTab.enabled": value(true), "slack.homeTab.headerText": value("Atlas · garden desk"),
    "slack.homeTab.buttons": value([{ handle: "5".repeat(64), cells: { actionId: "daily", label: "Daily brief", channelId: "CGROVE01" } }, { handle: "6".repeat(64), cells: { actionId: "open", label: "Open tasks", channelId: "CHARBOR02" } }]),
  };
  vi.spyOn(api, "agentSettings").mockResolvedValue(baseline);
  vi.spyOn(api, "agentSettingsV2").mockImplementation(async (_source, group) => ({ ...fixture(group), fields: fixture(group).fields.map((field) => ({ ...field,
    saved: field.id === "slack.enabled" && envOwned ? value(!envOff) : field.id === "telegram.allowedChatIds" && special === "empty" ? value([]) : field.id === "telegram.allowAllChats" && special === "all" ? value(true) : settings[field.id] ?? field.saved,
    ...(field.id === "slack.enabled" && envOwned ? { environment: "MONO_AGENT_SLACK_ENABLED", unavailable: { code: "environment" as const } } : {}),
    ...(field.id === "slack.enabled" && !envOwned && (pending || tokenState[1] !== "stored") ? { unavailable: { code: pending ? unreadable ? "credential-fence-unreadable" as const : verified ? "setup-unfinished" as const : "save-not-confirmed" as const : "needs-both-tokens" as const } } : {}),
    ...(field.id === "telegram.groupMode" ? { environment: "MONO_AGENT_TELEGRAM_GROUP_MODE", unavailable: { code: "environment" as const } } : {}),
  })), channelSetup: group === "slack" ? { bot: clearOnly ? "not-set" : tokenState[0], app: envOwned && !clearOnly ? "stored" : tokenState[1],
    ...(envOwned ? { confirmStoredTokens: !clearOnly, ...(clearOnly || envOff ? { clearWithoutConfig: true as const } : {}) } : {}),
    ...(pending ? { activation: { code: unreadable ? "credential-fence-unreadable" as const : verified ? "setup-unfinished" as const : "save-not-confirmed" as const, target: "credential-setup" as const } } : tokenState[1] !== "stored" ? { activation: { code: "needs-both-tokens" as const, target: "app" as const } } : {}) } : { bot: "stored" } }));
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  vi.spyOn(api, "capabilityActions").mockResolvedValue(capabilityActions);
  vi.spyOn(api, "latestAgentRestart").mockResolvedValue(null);
  vi.spyOn(api, "managedSettingsStatus").mockResolvedValue(null);
  vi.spyOn(api, "managedSettingsEligibility").mockResolvedValue({ available: true });
  vi.spyOn(api, "credentials").mockImplementation(async () => ({ version: 1, process: baseline.process, fence: "12345678-1234-4234-8234-123456789012", cards: [
    { id: "telegram", available: true, reason: "ready", fields: [{ id: "bot", state: "set" }], configReady: true, configPending: false },
    { id: "slack", available: true, reason: "ready", fields: [{ id: "bot", state: "set" }, { id: "app", state: "not-set" }], configReady: false, configPending: pending },
  ] }));
  const preview = vi.spyOn(api, "previewAgentSettingsV2").mockImplementation(async (_source, raw) => {
    const request = parseSettingsV2PreviewInput(raw);
    expect(request.groups).toEqual(["telegram", "slack"]);
    if (request.intent.kind === "credential-reconcile") return { version: 2, process: request.process, revision: request.revision, intent: "credential-reconcile", kind: "ready", receipt: "a".repeat(64), expiresAt: new Date(Date.now() + 300_000).toISOString(),
      changes: [], basicChanges: [], warnings: [], basicIssues: [], effects: [], issues: [], restartUnavailable: "credential-setup-unfinished", restartChannel: "slack",
      ...(envOwned && request.intent.choice === "keep-disabled" && (clearOnly || envOff) ? { clearWithoutConfig: true as const } : {}) };
    if (request.intent.kind !== "edit") throw new Error("Expected fictional channel edits");
    if (blockedReview) return { version: 2, process: request.process, revision: request.revision, intent: "edit", kind: "blocked", changes: [], basicChanges: [], warnings: [], basicIssues: [], effects: [], issues: [{ code: "needs-audience", field: "telegram.allowedChatIds" }] };
    if (effectsReview) return { version: 2, process: request.process, revision: request.revision, intent: "edit", kind: "ready", receipt: "a".repeat(64), expiresAt: new Date(Date.now() + 300_000).toISOString(), warnings: [], basicIssues: [], issues: [], basicChanges: [],
      changes: [
        { field: "slack.enabled", before: value(false), after: value(true) },
        { field: "slack.threadContext.maxMessages", before: value(10), after: value(20) },
        { field: "telegram.commands", before: settings["telegram.commands"]!, after: value([{ handle: "7".repeat(64), cells: { command: "garden", description: "Check the garden log" } }]) },
        { field: "telegram.attachments.maxUploadBytes", before: value(50_000_000), after: value(60_000_000) },
        { field: "telegram.quietHours.start", before: value("22:00"), after: value("23:00") },
        { field: "telegram.groupMode", before: value("mention"), after: value("any") },
        { field: "telegram.sendTools.scope", before: { state: "unset" }, after: value("producing-conversation") },
      ], effects: [{ code: "channel-activation", channel: "slack", before: "Off", after: "On", count: 2 },
        { code: "channel-context-changed", channel: "slack", before: "10", after: "20" },
        { code: "interaction-starts-run", channel: "telegram", names: ["/garden"], count: 1 },
        { code: "group-trigger-changed", channel: "telegram" }, { code: "send-scope", channel: "telegram" },
        { code: "attachment-budget-changed", channel: "telegram", before: "20 MB / 50 MB", after: "20 MB / 60 MB" }],
    };
    return { version: 2, process: request.process, revision: request.revision, intent: "edit", kind: "ready", receipt: "a".repeat(64), expiresAt: new Date(Date.now() + 300_000).toISOString(),
      warnings: [], basicIssues: [], issues: [], basicChanges: [],
      changes: [{ field: "telegram.allowAllChats", before: { state: "unset" }, after: value(true) }, { field: "slack.allowedChannelIds", before: settings["slack.allowedChannelIds"]!, after: value(["CHARBOR02", "CGROVE01"]) }],
      effects: [{ code: "channel-allow-all", channel: "telegram", count: 2 }, { code: "channel-audience-changed", channel: "slack", label: "default channel", before: "CGROVE01", after: "CHARBOR02" }],
      ...(pending ? { restartUnavailable: "credential-setup-unfinished", restartChannel: "slack" } : {}),
    };
  });
  render(<CapabilityBrowserPreview width={width} editable credentials managed synthetic settingsGroups={["telegram", "slack"]} />);
  await screen.findByText("What Atlas can do and how it is configured.");
  const parent = "channels-automation";
  let telegram = show("telegram", parent);
  await telegram.findByRole("combobox", { name: "Allowed chats" });
  const bot = telegram.getByText("Bot token…", { selector: "summary" });
  expect(bot).toHaveTextContent("Stored");
  fireEvent.click(bot);
  const password = await telegram.findByLabelText("Bot token", { selector: "input" });
  expect(password).toHaveAttribute("type", "password");
  expect(telegram.queryByText("Allowed chat IDs", { selector: "label" })).toBeNull();
  await shot("01d-open-key-row", width, color, bot);
  fireEvent.click(bot);
  fireEvent.click(telegram.getByRole("button", { name: "/harvest" }));
  expect(telegram.getByLabelText("Prompt")).toHaveValue("");
  await shot("01-telegram", width, color, document.getElementById("capability-telegram"));
  fireEvent.change(telegram.getByRole("combobox", { name: "Allowed chats" }), { target: { value: "all" } });
  expect(telegram.getByText("Anyone who finds the bot can talk to Atlas.")).toBeVisible();
  expect(telegram.getByRole("textbox", { name: "Chat ID" })).toHaveValue("-100101");
  if (width === 390) {
    for (const compactWidth of [390, 700]) {
      await page.viewport(compactWidth, 900);
      for (const text of ["Chat ID", "Topic", "Answer mode"]) {
        const label = telegram.getByText(text, { selector: ".cap-topic-list label" });
        expect(label).toBeVisible();
        expect(getComputedStyle(label).clipPath).toBe("none");
        expect(getComputedStyle(label.parentElement!).borderTopWidth).toBe("0px");
      }
    }
    await page.viewport(width, 900);
  }
  await shot("01b-allowed-chats", width, color, document.getElementById("agent-setting-telegram.allowedChatIds"));
  for (const name of ["Reactions and quiet hours", "Files and projects", "Advanced"]) fireEvent.click(telegram.getByText(name, { selector: "summary", exact: false }));
  await shot("01c-telegram-disclosures", width, color, telegram.getByText("Reactions and quiet hours", { selector: "summary", exact: false }));
  expect(telegram.getByRole("combobox", { name: "In groups, answer" })).toBeDisabled();
  await shot("07-terminal-and-environment", width, color, telegram.getByText("API server"));
  let slack = show("slack", parent);
  await slack.findByRole("combobox", { name: "Allowed channels" });
  expect(document.getElementById("agent-setting-slack.enabled-input")).toBeDisabled();
  expect(slack.getByText("Needs both tokens.", { selector: "strong" })).toBeVisible();
  expect(slack.getByText("App token…", { selector: "summary" })).toHaveTextContent("Not set");
  await shot("02-slack", width, color, document.getElementById("capability-slack"));
  fireEvent.change(slack.getByRole("combobox", { name: "Default channel" }), { target: { value: "CHARBOR02" } });
  fireEvent.click(slack.getByRole("button", { name: "summarize" }));
  fireEvent.click(slack.getByText("Advanced", { selector: "summary", exact: false }));
  await shot("02c-slack-shortcuts-and-home", width, color, document.getElementById("agent-setting-slack.shortcuts"));
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  let sheet = await screen.findByRole("dialog");
  expect(await within(sheet).findByText("Slack shortcuts post to a different default channel.")).toBeVisible();
  expect(within(sheet).getByText("Default channel", { selector: ".cap-change > div" })).toBeVisible();
  expect(within(sheet).getByText("All chats", { selector: "strong" })).toBeVisible();
  expect(within(sheet).getByText("Listed chats (2)")).toBeVisible();
  await shot("06-review", width, color);
  fireEvent.click(within(sheet).getByRole("button", { name: "Back to edits" }));
  pending = true;
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  sheet = await screen.findByRole("dialog");
  expect(await within(sheet).findByText(/Restart isn’t offered while Slack token setup is unfinished/u)).toBeVisible();
  expect(within(sheet).queryByRole("button", { name: "Save & restart" })).toBeNull();
  await shot("06c-pending-review", width, color);
  fireEvent.click(within(sheet).getByRole("button", { name: "Back to edits" }));
  // Refresh uses the same shell and same revision; only the fictional credential state changes.
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Discard changes" }));
  fireEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
  await slack.findByRole("button", { name: "Finish setup" });
  expect(slack.getByText("App token…", { selector: "summary" })).toHaveTextContent("Not confirmed");
  await shot("02b-slack-token-state", width, color, document.getElementById("capability-slack"));
  fireEvent.click(slack.getByRole("button", { name: "Finish setup" }));
  sheet = await screen.findByRole("dialog");
  await within(sheet).findByRole("button", { name: "Confirm setup" });
  await shot("06d-finish-token-setup", width, color);
  fireEvent.click(within(sheet).getByRole("button", { name: "Back to edits" }));
  verified = true;
  fireEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
  expect(await slack.findByText("Token setup is unfinished.", { selector: "strong" })).toBeVisible();
  await shot("02e-verified-token-setup", width, color, document.getElementById("capability-slack"));
  verified = false;
  envOwned = true;
  fireEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
  const confirmTokens = await slack.findByRole("button", { name: "Confirm stored tokens" });
  expect(document.getElementById("agent-setting-slack.enabled-input")).toBeChecked();
  expect(slack.getByText("Environment", { exact: true })).toBeVisible();
  await shot("02e-confirm-stored-token-card", width, color, document.getElementById("capability-slack"));
  fireEvent.click(confirmTokens);
  sheet = await screen.findByRole("dialog");
  expect(await within(sheet).findByRole("button", { name: "Confirm tokens" })).toBeVisible();
  expect(within(sheet).getByText(/leaves config and tokens unchanged/u)).toBeVisible();
  await shot("06e-confirm-stored-tokens", width, color);
  fireEvent.click(within(sheet).getByRole("button", { name: "Back to edits" }));
  clearOnly = true;
  fireEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
  const clearHold = await slack.findByRole("button", { name: "Clear setup hold" });
  expect(slack.getByText("Slack stays On without both tokens. The next start will fail.")).toBeVisible();
  expect(slack.getByText(/store both tokens in Capabilities/u)).toBeVisible();
  expect(slack.getByText("MONO_AGENT_SLACK_ENABLED=false")).toBeVisible();
  expect(slack.queryByRole("button", { name: "Confirm stored tokens" })).toBeNull();
  await shot("02g-clear-setup-hold", width, color, document.getElementById("capability-slack"));
  fireEvent.click(clearHold);
  sheet = await screen.findByRole("dialog", { name: "Clear token setup hold" });
  expect(await within(sheet).findByRole("button", { name: "Clear hold" })).toBeEnabled();
  expect(within(sheet).getByText(/Activation is set by the environment and will not change/u)).toBeVisible();
  expect(within(sheet).getByText("Slack stays On without both tokens. The next start will fail.")).toBeVisible();
  expect(within(sheet).getByText(/store both tokens in Capabilities/u)).toBeVisible();
  expect(within(sheet).getByText("MONO_AGENT_SLACK_ENABLED=false")).toBeVisible();
  expect(within(sheet).queryByText(/Check in the agent folder/u)).toBeNull();
  await shot("06h-clear-setup-hold", width, color);
  fireEvent.click(within(sheet).getByRole("button", { name: "Back to edits" }));
  envOff = true;
  fireEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
  await slack.findByRole("button", { name: "Keep disabled" });
  expect(slack.queryByText("MONO_AGENT_SLACK_ENABLED=false")).toBeNull();
  expect(slack.queryByText(/The next start will fail/u)).toBeNull();
  clearOnly = false;
  fireEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
  await slack.findByRole("button", { name: "Confirm stored tokens" });
  fireEvent.click(slack.getByRole("button", { name: "Keep disabled" }));
  sheet = await screen.findByRole("dialog", { name: "Clear token setup hold" });
  expect(within(sheet).getByText(/Check in the agent folder/u)).toBeVisible();
  expect(within(sheet).queryByText(/The next start will fail/u)).toBeNull();
  fireEvent.click(within(sheet).getByRole("button", { name: "Back to edits" }));
  envOff = false;
  expect(preview).toHaveBeenCalledTimes(6);
  const restartLink = screen.queryByRole("button", { name: "Restart & status" });
  if (restartLink) {
    fireEvent.click(restartLink);
    expect(await screen.findByText(/Restart isn’t offered while Slack token setup is unfinished/u)).toBeVisible();
    await shot("07b-restart-refusal", width, color);
    fireEvent.click(screen.getByRole("button", { name: /^Capabilities\b/u }));
    telegram = show("telegram", parent);
    slack = show("slack", parent);
  }
  const refresh = () => fireEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
  unreadable = true; envOwned = false;
  refresh();
  const command = await slack.findByText("mono-agent reconcile-credentials --config <path-to-config> --card slack");
  expect(within(command.closest(".cap-channel-terminal")! as HTMLElement).getByText("Terminal")).toBeVisible();
  for (const name of ["Finish setup", "Keep disabled", "Confirm stored tokens"]) expect(slack.queryByRole("button", { name })).toBeNull();
  await shot("02f-unreadable-fence", width, color, document.getElementById("capability-slack"));
  pending = false;
  for (const [variant, states, badge] of [
    ["neither-stored", ["not-set", "not-set"], "Not set"],
    ["both-stored", ["stored", "stored"], "Stored"],
    ["terminal-managed", ["set-elsewhere", "this-run-only"], "This run only"],
  ] as const) {
    tokenState = states;
    refresh();
    await waitFor(() => expect(slack.getByText("App token…", { selector: "summary" })).toHaveTextContent(badge));
    await shot(`02d-slack-${variant}`, width, color, document.getElementById("capability-slack"));
  }
  for (const audience of ["empty", "all"] as const) {
    special = audience;
    fireEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
    await telegram.findByText(audience === "empty" ? "An empty list lets no one in; it never means everyone." : "Anyone who finds the bot can talk to Atlas.");
    await shot(`01e-saved-${audience}`, width, color, document.getElementById("capability-telegram"));
  }
  fireEvent.change(telegram.getByRole("combobox", { name: "Allowed chats" }), { target: { value: "listed" } });
  effectsReview = true;
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  sheet = await screen.findByRole("dialog");
  await within(sheet).findByText("60 MB", { selector: "strong" });
  expect(within(sheet).getByText("23:00")).toBeVisible();
  expect(within(sheet).getByRole("heading", { name: "Review 7 changes" })).toBeVisible();
  expect(within(sheet).getByText("Larger Telegram uploads are accepted.")).toBeVisible();
  expect(within(sheet).getByText("Atlas answers every Telegram group message.")).toBeVisible();
  expect(within(sheet).getByText("Only to the conversation that asked", { selector: "strong" })).toBeVisible();
  await shot("06f-channel-effects", width, color);
  fireEvent.click(within(sheet).getByRole("button", { name: "Back to edits" }));
  blockedReview = true;
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  sheet = await screen.findByRole("dialog");
  expect(await within(sheet).findByText(/Choose who can talk to the agent/u)).toBeVisible();
  await shot("06g-blocked-review", width, color);
}, SCRIPTED_SCENARIO_TIMEOUT_MS);

it.each([[1440, "light"], [1440, "dark"], [390, "light"]] as const)("listener B3b1 settings and Review in the real shell at %ipx %s", async (width, color) => {
  await commands.prepareCapabilityScreenshots(true);
  await page.viewport(width, 900);
  await commands.emulateColorScheme(color);
  await commands.emulateReducedMotion("reduce");
  vi.spyOn(api, "agentSettings").mockResolvedValue(baseline);
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  vi.spyOn(api, "capabilityActions").mockResolvedValue(capabilityActions);
  const local = { enabled: true, host: "127.0.0.1", port: 0, allowNonLoopback: false, bearerRequired: false };
  const webhook = { ...local, defaultMode: "sync" as const, retentionMs: 300000, maxStoredRequests: 100, maxRunMs: 1200000, maxAttachmentBytes: 20971520 };
  let stored = false;
  let effect: "unknown" | "refused" | "bind-failed" | "process-only" = "unknown";
  const exposed = () => effect === "refused" || effect === "process-only";
  vi.spyOn(api, "agentSettingsV2").mockImplementation(async (_source, group) => {
    const base = fixture(group);
    if (group === "webhook") return { ...base, fields: base.fields.map((field) => field.id === "webhook.enabled" ? { ...field, saved: { state: "value", value: false } } : field), listener: { saved: { ...webhook, enabled: false, bearerRequired: stored }, loaded: webhook,
      bearer: stored ? "stored" : "not-set", durableBearer: stored, inEffect: { state: "listening", port: 49213, address: "127.0.0.1",
        start: "12345678-1234-1234-1234-123456789012", loopback: true, bearerRequired: false } } };
    if (group !== "openai-api") throw new Error("Unnegotiated group");
    const apiIntent = { ...local, basePath: "/v1", modelId: "atlas" };
    const savedApi = exposed() ? { ...apiIntent, host: "192.0.2.10", port: 8787, allowNonLoopback: true } : { ...apiIntent, host: "localhost" };
    const inEffect = !stored ? { state: "not-bound" as const, reason: "off" as const } : effect === "refused" ? { state: effect, reason: "bearer-required" as const }
      : effect === "process-only" ? { state: "listening" as const, start: "12345678-1234-1234-1234-123456789012", address: "192.0.2.10", port: 8787, loopback: false, bearerRequired: true }
      : effect === "bind-failed" ? { state: "not-bound" as const, reason: "bind-failed" as const } : { state: "unknown" as const };
    return { ...base, fields: base.fields.map((field) => field.id === "openaiApi.basePath" ? { ...field, environment: "MONO_AGENT_OPENAI_API_BASE_PATH", unavailable: { code: "environment" }, saved: { state: "value", value: "/v1" } }
      : field.id === "openaiApi.enabled" ? { ...field, saved: { state: "value", value: true } }
      : field.id === "openaiApi.modelId" ? { ...field, saved: { state: "value", value: "atlas" } }
      : field.id === "openaiApi.host" ? { ...field, saved: { state: "value", value: savedApi.host } }
      : field.id === "openaiApi.port" && exposed() ? { ...field, saved: { state: "value", value: 8787 } }
      : field.id === "openaiApi.allowNonLoopback" && exposed() ? { ...field, saved: { state: "value", value: true } } : field),
      listener: { saved: savedApi, loaded: effect === "refused" ? savedApi : { ...apiIntent, enabled: false }, inEffect, bearer: effect === "process-only" ? "this-run-only" : "not-set", durableBearer: false } };
  });
  vi.spyOn(api, "credentials").mockImplementation(async () => ({ version: 1, fence: "12345678-1234-1234-1234-123456789012", process: baseline.process,
    cards: (["webhook", "openai-api"] as const).map((id) => ({ id, available: true, configReady: true, configPending: false, reason: "ready", fields: [{ id: "bearer", state: id === "webhook" && stored ? "set" : "not-set" }] })) }));
  vi.spyOn(api, "saveCredentials").mockImplementation(async (_source, request) => {
    expect(request).toMatchObject({ card: "webhook", mode: "tokens-only", fields: { bearer: "synthetic-browser-bearer" } });
    stored = true;
    return { card: "webhook", process: baseline.process, outcome: "saved" };
  });
  vi.spyOn(api, "previewAgentSettingsV2").mockImplementation(async (_source, raw) => {
    const request = parseSettingsV2PreviewInput(raw);
    expect(request.groups).toEqual(["webhook", "openai-api"]);
    expect(request.intent).toMatchObject({ kind: "edit", edits: expect.arrayContaining([
      { kind: "set", field: "webhook.host", value: "192.0.2.10" }, { kind: "set", field: "webhook.allowNonLoopback", value: true },
      { kind: "set", field: "webhook.enabled", value: true }, { kind: "set", field: "webhook.port", value: 8787 },
      { kind: "set", field: "webhook.retentionMs", value: 600000 }, { kind: "set", field: "webhook.maxStoredRequests", value: 60 },
      { kind: "set", field: "webhook.maxAttachmentBytes", value: 30000000 },
    ]) });
    if (request.intent.kind !== "edit") throw new Error("Expected fictional listener edits");
    const changes = request.intent.edits.flatMap((edit) => edit.kind === "set" ? [{ field: edit.field,
      before: edit.field === "webhook.enabled" ? { state: "value" as const, value: false } : { state: "unset" as const },
      after: { state: "value" as const, value: edit.value } }] : []);
    return { version: 2, process: request.process, revision: request.revision, intent: "edit", kind: "ready", expiresAt: new Date(Date.now() + 300000).toISOString(), receipt: "a".repeat(64),
      changes, warnings: [], basicIssues: [], basicChanges: [], issues: [],
      effects: [{ code: "channel-activation", channel: "webhook", before: "Off", after: "On" }, { code: "listener-exposure-changed", channel: "webhook", address: "192.0.2.10", port: 8787, before: "Not exposed", after: "Other machines" },
        { code: "listener-auth-changed", channel: "webhook", address: "192.0.2.10", port: 8787, before: "Not enforced", after: "Required" },
        { code: "attachment-budget-changed", channel: "webhook", mb: 30, before: "20.97152 MB", after: "30 MB" },
        { code: "channel-retention-changed", channel: "webhook", retention: { beforeMs: 300000, afterMs: 600000, beforeCount: 100, afterCount: 60 } }],
    };
  });
  render(<CapabilityBrowserPreview width={width} editable credentials settingsGroups={["webhook", "openai-api"]} synthetic />);
  expect(screen.getByText("Synthetic settings fixture")).toBeVisible();
  await screen.findByText("What Atlas can do and how it is configured.");
  const apiAnchor = document.querySelector("#capability-openai-api");
  const apiScope = show("openai-api", "channels-automation");
  expect(await apiScope.findByText("Not bound", { exact: true })).toBeVisible();
  expect(apiScope.getByText("Saved on. It opens when Atlas next starts.")).toBeVisible();
  expect(apiScope.getByText("localhost. Nothing outside this machine can connect.")).toBeVisible();
  await shot("b3b1-not-bound", width, color, apiAnchor);
  const webhookScope = show("webhook", "channels-automation");
  const anchor = document.querySelector("#capability-webhook");
  const address = await webhookScope.findByLabelText("Address", { exact: true });
  expect(webhookScope.getByText("Listening on 127.0.0.1:49213")).toBeVisible();
  expect(webhookScope.getByLabelText("Port", { exact: true })).toHaveValue("automatic");
  fireEvent.change(address, { target: { value: "other" } });
  fireEvent.change(webhookScope.getByLabelText("Numeric address"), { target: { value: "192.0.2.10" } });
  expect(webhookScope.getByRole("checkbox", { name: "Allow other machines to connect" })).toBeDisabled();
  expect(webhookScope.getByText("Needs a client bearer first.")).toBeVisible();
  expect(webhookScope.getByText("Listening on 127.0.0.1:49213")).toBeVisible();
  expect(webhookScope.getByText("Not set", { exact: true })).toHaveAttribute("data-warning", "true");
  await shot("b3b1-bearer-locked", width, color, width === 390 ? document.getElementById("agent-setting-webhook.allowNonLoopback") : anchor);
  fireEvent.click(webhookScope.getByRole("button", { name: "Go to Client bearer" }));
  const bearer = document.getElementById("channel-webhook-bearer")!;
  expect(bearer).toHaveFocus();
  bearer.click();
  const bearerInput = await webhookScope.findByLabelText("Client bearer", { exact: true });
  expect(bearerInput).toHaveAttribute("type", "password");
  fireEvent.change(bearerInput, { target: { value: "synthetic-browser-bearer" } });
  fireEvent.click(webhookScope.getByRole("button", { name: "Store bearer" }));
  await waitFor(() => expect(webhookScope.getByRole("checkbox", { name: "Allow other machines to connect" })).toBeEnabled());
  expect(webhookScope.getByText("Saved settings differ from the running listener.")).toBeVisible();
  if ((bearer.parentElement as HTMLDetailsElement).open) bearer.click();
  fireEvent.click(webhookScope.getByRole("checkbox", { name: "Webhook Off" }));
  fireEvent.click(webhookScope.getByRole("checkbox", { name: "Allow other machines to connect" }));
  fireEvent.change(webhookScope.getByLabelText("Port", { exact: true }), { target: { value: "fixed" } });
  fireEvent.change(webhookScope.getByLabelText("Fixed port"), { target: { value: "8787" } });
  await shot("b3b1-listeners", width, color, anchor);
  show("openai-api", "channels-automation");
  expect(apiScope.getByLabelText("Path", { exact: true })).toBeDisabled();
  expect(apiScope.getByText("Environment", { exact: true })).toBeVisible();
  expect(apiScope.getByText("Unknown", { exact: true })).toBeVisible();
  await shot("b3b1-unknown", width, color, document.querySelector("#capability-openai-api"));
  effect = "refused";
  fireEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
  if (!apiScope.queryByText("Refused", { exact: true })) await waitFor(() => expect(apiScope.getByText("Refused", { exact: true })).toBeVisible());
  expect(apiScope.getByText("Atlas did not open it: another address is set, and no bearer is stored.")).toBeVisible();
  expect(apiScope.getByText("No bearer is stored.")).toBeVisible();
  const permission = apiScope.getByRole("checkbox", { name: "Allow other machines to connect" });
  expect(permission).toBeEnabled();
  expect(permission).toBeChecked();
  await shot("b3b1-refused", width, color, apiAnchor);
  fireEvent.click(permission);
  expect(permission).not.toBeChecked();
  expect(permission).toBeDisabled();
  fireEvent.click(within(document.getElementById("agent-setting-openaiApi.allowNonLoopback")!).getByRole("button", { name: "Revert" }));
  effect = "bind-failed";
  fireEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
  expect(await apiScope.findByText("The listener could not bind. Check the address and port in the owner terminal.")).toBeVisible();
  await shot("b3b1-bind-failed", width, color, apiAnchor);
  effect = "process-only";
  fireEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
  expect(await apiScope.findByText("This bearer is only in the running process. The next start needs it in the agent folder or the environment it starts with.")).toBeVisible();
  expect(apiScope.getByText("This run only", { exact: true })).toBeVisible();
  await shot("b3b1-this-run-only", width, color, apiAnchor);
  const advanced = webhookScope.getByText("Defaults and limits", { exact: true });
  fireEvent.click(advanced);
  fireEvent.change(webhookScope.getByLabelText("Keep request statuses", { exact: true }), { target: { value: "10" } });
  fireEvent.change(webhookScope.getByLabelText("Stored requests", { exact: true }), { target: { value: "60" } });
  fireEvent.change(webhookScope.getByLabelText("Largest attachment", { exact: true }), { target: { value: "30" } });
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  const sheet = await screen.findByRole("dialog");
  expect(within(sheet).getByText("Other machines can reach the Webhook listener.")).toBeVisible();
  expect(within(sheet).getByText("Request statuses are kept longer.")).toBeVisible();
  expect(sheet).toHaveTextContent("30 MB");
  expect(sheet).toHaveTextContent("10 minutes instead of 5 minutes");
  expect(sheet).toHaveTextContent("192.0.2.10, port 8787");
  await shot("b3b1-review", width, color);
}, 45_000);

it.each([[1440, "light"], [1440, "dark"], [390, "light"]] as const)("Scheduled jobs B3b2a rows, sources, pause state, destinations and Review in the real shell at %ipx %s", async (width, color) => {
  await commands.prepareCapabilityScreenshots(true);
  await page.viewport(width, 900);
  await commands.emulateColorScheme(color);
  await commands.emulateReducedMotion("reduce");
  vi.spyOn(api, "agentSettings").mockResolvedValue(baseline);
  // A real eligible guided action and a live Automations link, over valid jobs.
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(eligibleCronSnapshot);
  vi.spyOn(api, "capabilityActions").mockResolvedValue(eligibleCronActions);
  const chat = "telegram:-1001234500011";
  const prompt = { bytes: 212, digest: "c".repeat(12) };
  const jobs: readonly SettingsV2Row[] = [
    { handle: "7".repeat(64), preflight: true, cells: { id: "morning-brief", enabled: true, expression: "0 7 * * 1-5", timezone: "Europe/Rome", prompt, notify: true, model: "harbor:deep" } },
    // Saved with spaces the adapter trims: Automations' pause for "seed-order" still applies.
    { handle: "8".repeat(64), cells: { id: " seed-order ", enabled: true, expression: "0 10 1 * *", timezone: "UTC", prompt, notify: true, notifyConversationId: chat } },
    { handle: "9".repeat(64), cells: { id: "harbor-digest", enabled: false, expression: "0 9 * * 1", timezone: "UTC", prompt } },
  ];
  const folder = [{ source: "folder" as const, id: "weekly-digest", file: "cron/weekly-digest.md", expression: "0 9 * * 1", timezone: "UTC", enabled: true },
    { source: "folder" as const, id: "tool-check", file: "cron/tool-check.md", expression: "*/30 * * * *", timezone: "UTC", enabled: false }];
  // A long path in this shell's folder: the row stays one line, the path ends in an ellipsis.
  const longShellFile = "shell-jobs/nightly-greenhouse-irrigation-and-seed-inventory-check-for-every-bed.md";
  let runOnlyPartial = false;
  let mode: "mixed" | "unknown" | "environment" | "legacy" | "run-only" | "shell-environment" | "shell-legacy" | "shell-list" | "oversized" | "partial" | "folder-unavailable" | "invalid" = "mixed";
  vi.spyOn(api, "agentSettingsV2").mockImplementation(async (_source, group) => {
    if (group !== "cron") throw new Error("Unnegotiated group");
    const base = fixture(group);
    const environment = mode === "environment" || mode === "run-only";
    const legacyList = mode === "legacy" || mode === "shell-environment" || mode === "shell-legacy";
    const field = mode === "invalid" ? { id: "cron.jobs" as const, saved: { state: "invalid" as const } } : mode === "oversized" ? { id: "cron.jobs" as const, saved: { state: "oversized" as const, count: 33 }, unavailable: { code: "collection-too-large" as const } }
      : legacyList ? { id: "cron.jobs" as const, saved: { state: "unset" as const }, unavailable: { code: "cron-legacy" as const } }
      : { id: "cron.jobs" as const, saved: { state: "value" as const, value: environment ? jobs.slice(0, 1) : jobs },
        ...(environment ? { environment: "MONO_AGENT_CRON_JOBS_JSON", unavailable: { code: "environment" as const } } : {}) };
    return { ...base, fields: [field], cron: {
      list: environment ? "environment" : legacyList ? "legacy" : "config",
      rows: [...(mode === "environment" ? [{ source: "environment" as const, id: "backup-check", expression: "15 2 * * *", timezone: "UTC", enabled: true },
        { source: "environment" as const, id: "seed-order", expression: "0 10 1 * *", timezone: "UTC", enabled: true }] : []),
        // The two starts' environment lists differ: each winning list is shown, this shell's marked.
        ...(mode === "run-only" ? [{ source: "environment" as const, id: "backup-check", expression: "15 2 * * *", timezone: "UTC", enabled: true },
          { source: "environment" as const, id: "harbor-sweep", expression: "45 3 * * *", timezone: "UTC", enabled: true, runOnly: true as const }] : []),
        ...(legacyList ? [{ source: "legacy" as const, id: "default", expression: "0 7 * * *", timezone: "UTC", enabled: true, preflight: true as const }] : []),
        // The next managed start keeps the older single-job settings; this shell's own list differs.
        ...(mode === "shell-environment" ? [{ source: "environment" as const, id: "harbor-sweep", expression: "45 3 * * *", timezone: "UTC", enabled: true, runOnly: true as const }] : []),
        ...(mode === "shell-legacy" ? [{ source: "legacy" as const, id: "default", expression: "0 8 * * *", timezone: "UTC", enabled: true, runOnly: true as const }] : []),
        // Only this shell has an environment list: the next managed start keeps the config list.
        ...(mode === "shell-list" ? [{ source: "environment" as const, id: "harbor-sweep", expression: "45 3 * * *", timezone: "UTC", enabled: true, runOnly: true as const }] : []),
        ...folder.slice(0, mode === "mixed" || mode === "unknown" || mode === "run-only" || mode === "shell-list" ? 2 : 1),
        // This shell binds another folder: each start's jobs are shown, the shell's This run only.
        ...(mode === "run-only" ? folder.map((row, i) => ({ ...row, file: i === 0 ? row.file.replace("cron/", "shell-jobs/") : longShellFile, runOnly: true as const })) : [])],
      control: mode === "unknown" ? { state: "unknown" } : { state: "known", paused: ["seed-order"], resumed: [] },
      destinations: [{ value: chat, label: "Telegram · -1001234500011" }, { value: "slack:C0HARBOR01", label: "Slack · C0HARBOR01" }, { value: "web:new", label: "New web conversation" }],
      inherited: { value: chat, label: "Telegram · -1001234500011" },
      ...(mode === "partial" ? { partial: true as const } : mode === "folder-unavailable" ? { folder: "unavailable" as const } : {}),
      ...(runOnlyPartial ? { runOnlyPartial: true as const } : {}),
      ...(mode === "run-only" ? { runOnly: ["list", "folder"] as const } : mode === "shell-environment" || mode === "shell-legacy" || mode === "shell-list" ? { runOnly: ["list"] as const } : {}),
    } };
  });
  const preview = vi.spyOn(api, "previewAgentSettingsV2").mockImplementation(async (_source, raw) => {
    const request = parseSettingsV2PreviewInput(raw);
    expect(request.groups).toEqual(["cron"]);
    if (request.intent.kind !== "edit") throw new Error("Expected fictional job edits");
    const edit = request.intent.edits.find(({ field }) => field === "cron.jobs");
    const header = { version: 2 as const, process: request.process, revision: request.revision, intent: "edit" as const, kind: "ready" as const, expiresAt: new Date(Date.now() + 300000).toISOString(), receipt: "a".repeat(64),
      warnings: [], basicIssues: [], basicChanges: [], issues: [] };
    if (mode === "unknown") {
      expect(edit).toEqual({ field: "cron.jobs", kind: "rows", rows: [{ handle: jobs[0]!.handle, cells: {} }, { handle: jobs[1]!.handle, cells: {} }, { handle: jobs[2]!.handle, cells: { enabled: true, expression: "0 10 * * 1" } }] });
      return { ...header, changes: [{ field: "cron.jobs", before: { state: "value", value: jobs }, after: { state: "value", value: [jobs[0]!, jobs[1]!, { ...jobs[2]!, cells: { ...jobs[2]!.cells, enabled: true, expression: "0 10 * * 1" } }] } }],
        effects: [
          { code: "trigger-schedule-changed", channel: "cron", count: 1, schedules: [{ name: "harbor-digest", before: { expression: "0 9 * * 1", timezone: "UTC" }, after: { expression: "0 10 * * 1", timezone: "UTC" } }], pauseUnknown: true },
          { code: "interaction-starts-run", channel: "cron", count: 1, names: ["harbor-digest"], pauseUnknown: true },
          { code: "trigger-volume-changed", channel: "cron", volume: { before: 2, after: 3 }, pauseUnknown: true },
        ] };
    }
    expect(edit).toEqual({ field: "cron.jobs", kind: "rows", rows: [{ handle: jobs[0]!.handle, cells: { expression: "30 6 * * 1-5", notifyConversationId: chat } },
      { handle: jobs[1]!.handle, cells: {} }, { handle: jobs[2]!.handle, cells: { enabled: true, expression: "0 10 * * 1", notify: true, notifyConversationId: "slack:C0HARBOR01" } }] });
    const after = [{ ...jobs[0]!, cells: { ...jobs[0]!.cells, expression: "30 6 * * 1-5", notifyConversationId: chat } }, jobs[1]!,
      { ...jobs[2]!, cells: { ...jobs[2]!.cells, enabled: true, expression: "0 10 * * 1", notify: true, notifyConversationId: "slack:C0HARBOR01" } }];
    return { ...header, changes: [{ field: "cron.jobs", before: { state: "value", value: jobs }, after: { state: "value", value: after } }],
      effects: [
        { code: "trigger-schedule-changed", channel: "cron", count: 1, schedules: [{ name: "morning-brief", before: { expression: "0 7 * * 1-5", timezone: "Europe/Rome" }, after: { expression: "30 6 * * 1-5", timezone: "Europe/Rome" } }] },
        { code: "interaction-starts-run", channel: "cron", count: 1, names: ["harbor-digest"] },
        { code: "notification-destination-changed", channel: "cron", count: 2, targets: [
          { name: "morning-brief", before: { kind: "inherited" }, after: { kind: "chosen", label: "Telegram · -1001234500011" } },
          { name: "harbor-digest", before: { kind: "off" }, after: { kind: "chosen", label: "Slack · C0HARBOR01" } }] },
        { code: "trigger-volume-changed", channel: "cron", volume: { before: 1, after: 2 } },
      ] };
  });
  render(<CapabilityBrowserPreview width={width} editable credentials settingsGroups={["cron"]} synthetic automations />);
  expect(screen.getByText("Synthetic settings fixture")).toBeVisible();
  await screen.findByText("What Atlas can do and how it is configured.");
  const scope = show("cron", "channels-automation");
  const anchor = document.querySelector("#capability-cron");
  await scope.findByRole("button", { name: "morning-brief" });
  expect(scope.getAllByText("CONFIG")).toHaveLength(3);
  expect(scope.getAllByText("FOLDER")).toHaveLength(2);
  // Folder rows: name, file with its folder, schedule and time zone; locked.
  expect(scope.getByText("cron/weekly-digest.md")).toBeVisible();
  expect(scope.getByText("cron/weekly-digest.md").closest(".cap-item-summary")).toHaveTextContent("cron/weekly-digest.md · 0 9 * * 1 · UTC");
  expect(scope.getByText("Paused in Automations")).toBeVisible();
  expect(scope.getByText("Run now and pause")).toBeVisible();
  expect(await scope.findByRole("button", { name: "Enable cron controls…" })).toBeEnabled();
  // The guided action states its own reason, never the generic review line.
  expect(scope.getByText("Run now and pause").closest(".cap-field")).toHaveTextContent("Off. Turning it on lets Automations run a job now or pause one. Jobs and schedules stay as they are.");
  expect(scope.queryByText("Review the owned settings before saving.")).toBeNull();
  expect(scope.getByRole("button", { name: "Open Automations" })).toBeVisible();
  expect(scope.getAllByText(/Automations\./u).filter((node) => node.classList.contains("settings-row-note"))).toHaveLength(1);
  expect(scope.queryByText(/Prepare valid cron jobs first/u)).toBeNull();
  expect(scope.queryByText(/node |check-harvest/u)).toBeNull();
  await shot("b3b2a-jobs", width, color, anchor);
  fireEvent.click(scope.getByRole("button", { name: "morning-brief" }));
  expect(scope.getByText("Fixed after the first save. To rename it, remove this job and add a new one.")).toBeVisible();
  expect(scope.getByText("A check runs before this job.")).toBeVisible();
  expect(scope.getByRole("button", { name: "Model" })).toHaveTextContent("Harbor Deep");
  // "Use Atlas's model" sits at the start of its cell, never centred across it.
  const own = scope.getByRole("button", { name: "Use Atlas’s model" }).getBoundingClientRect();
  expect(Math.abs(own.left - scope.getByRole("button", { name: "Model" }).getBoundingClientRect().left)).toBeLessThan(1);
  expect(own.width).toBeLessThan(scope.getByRole("button", { name: "Model" }).closest(".cap-v2-cell")!.getBoundingClientRect().width / 2);
  expect(scope.getByText("Model", { selector: "label" })).toBeVisible();
  const destination = scope.getByLabelText("Send the result to");
  expect(destination).toHaveValue("inherited");
  expect(within(destination).getByRole("option", { name: "Inherited · Telegram −1001234500011" })).toBeTruthy();
  expect(scope.getByText("Inherited, not pinned.")).toBeVisible();
  await shot("b3b2a-destination-inherited", width, color, destination.closest(".cap-v2-cell"));
  fireEvent.change(scope.getByLabelText("Schedule, five fields"), { target: { value: "30 6 * * 1-5" } });
  await shot("b3b2a-job-open", width, color, document.getElementById(`${scope.getByRole("button", { name: "morning-brief" }).id.replace(/-open$/u, "-row")}`));
  fireEvent.click(scope.getByText("Advanced"));
  expect(scope.getByLabelText("Longest run")).toBeVisible();
  expect(scope.getByLabelText("Failure notices")).toBeVisible();
  await shot("b3b2a-advanced", width, color, scope.getByLabelText("Conversation").closest(".cap-v2-cell"));
  fireEvent.change(destination, { target: { value: "off" } });
  expect(within(destination).getByRole("option", { name: /Inherited/u })).toBeTruthy();
  await shot("b3b2a-destination-off", width, color, destination.closest(".cap-v2-cell"));
  fireEvent.change(destination, { target: { value: chat } });
  expect(scope.getByText("Only chats and channels Atlas is allowed to message are listed. Nothing is sent to test it.")).toBeVisible();
  await shot("b3b2a-destination-chosen", width, color, destination.closest(".cap-v2-cell"));
  fireEvent.click(scope.getByRole("button", { name: "morning-brief" }));
  fireEvent.click(scope.getByRole("button", { name: "seed-order" }));
  expect(scope.getByText("Paused from Automations.")).toBeVisible();
  // Unset means the agent's own model, and a job without a check says nothing here runs one.
  expect(scope.getByRole("button", { name: "Model" })).toHaveTextContent("Atlas’s model");
  expect(scope.getByText(/A check can be added in the agent folder; nothing here runs one\./u)).toBeVisible();
  // Inherited is offered only while it is the saved value.
  expect(within(scope.getByLabelText("Send the result to")).queryByRole("option", { name: /Inherited/u })).toBeNull();
  expect(scope.getByRole("checkbox", { name: "Scheduled On" })).toBeChecked();
  await shot("b3b2a-paused", width, color, scope.getByText("Paused from Automations.").closest(".cap-item"));
  fireEvent.click(scope.getByRole("button", { name: "seed-order" }));
  fireEvent.click(scope.getByRole("button", { name: "harbor-digest" }));
  fireEvent.click(scope.getByRole("checkbox", { name: "Scheduled Off" }));
  fireEvent.change(scope.getAllByLabelText("Schedule, five fields").at(-1)!, { target: { value: "0 10 * * 1" } });
  fireEvent.change(scope.getAllByLabelText("Send the result to").at(-1)!, { target: { value: "slack:C0HARBOR01" } });
  fireEvent.click(scope.getByRole("button", { name: "harbor-digest" }));
  // Remove moves focus to Restore; Restore returns it to the row.
  fireEvent.click(scope.getByRole("button", { name: "Remove seed-order" }));
  await waitFor(() => expect(scope.getByRole("button", { name: "Restore seed-order" })).toHaveFocus());
  expect(scope.getByText("Its pause stays recorded in Automations for this ID. A job added later with the same ID starts paused.")).toBeVisible();
  (document.activeElement as HTMLElement | null)?.blur();
  await shot("b3b2a-removed", width, color, scope.getByText("Its pause stays recorded in Automations for this ID. A job added later with the same ID starts paused.").closest(".cap-item"));
  fireEvent.click(scope.getByRole("button", { name: "Restore seed-order" }));
  await waitFor(() => expect(scope.getByRole("button", { name: "seed-order" })).toHaveFocus());
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  const sheet = await screen.findByRole("dialog");
  expect(await within(sheet).findByText("A scheduled job runs at a different time.")).toBeVisible();
  expect(sheet).toHaveTextContent("morning-brief: 30 6 * * 1-5 instead of 0 7 * * 1-5, Europe/Rome.");
  expect(sheet).toHaveTextContent("morning-brief: Telegram −1001234500011, instead of the inherited destination. harbor-digest: Slack C0HARBOR01.");
  expect(sheet).toHaveTextContent("2 enabled instead of 1.");
  expect(sheet).toHaveTextContent("Nothing is sent, opened or run to check these settings: no test message, no listener, no job.");
  expect(sheet.textContent).not.toContain(prompt.digest);
  await shot("b3b2a-review", width, color);
  // Automations paused a job after Review: Save names that, refreshes the state in place and keeps the edits.
  const reads = vi.mocked(api.agentSettingsV2).mock.calls.length;
  const save = vi.spyOn(api, "saveAgentSettingsV2").mockRejectedValueOnce(new ApiError("Fixture result", 409, "agent_settings_automations_changed"));
  await userEvent.click(within(sheet).getByRole("button", { name: "Save only" }));
  expect(await within(sheet).findByText("Automations changed this job’s pause after Review.")).toBeVisible();
  expect(sheet).toHaveTextContent("Review again to see the current state. Nothing was saved; your edits are kept.");
  await waitFor(() => expect(vi.mocked(api.agentSettingsV2).mock.calls.length).toBeGreaterThan(reads));
  expect(save).toHaveBeenCalledTimes(1);
  await userEvent.click(within(sheet).getByRole("button", { name: "Review again" }));
  expect(await within(sheet).findByText("A scheduled job runs at a different time.")).toBeVisible();
  expect(within(sheet).getByRole("button", { name: "Save only" })).toBeEnabled();
  fireEvent.click(within(sheet).getByRole("button", { name: "Back to edits" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  fireEvent.click(await screen.findByRole("button", { name: "Discard changes" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  for (const [next, label] of [["unknown", "b3b2a-pause-unknown"], ["environment", "b3b2a-environment"], ["run-only", "b3b2a-run-only"], ["shell-list", "b3b2a-shell-list"], ["legacy", "b3b2a-legacy"]] as const) {
    mode = next;
    fireEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
    if (next === "unknown") {
      await waitFor(() => expect(scope.getAllByText("Pause state unknown").length).toBeGreaterThan(0));
      // The configured value stays beside the unknown state.
      expect(scope.getAllByText("Off · Pause state unknown")).toHaveLength(2);
      fireEvent.click(scope.getByRole("button", { name: "seed-order" }));
      expect(scope.getByText(/could not read Automations’ state/u)).toBeVisible();
    }
    if (next === "environment") {
      await waitFor(() => expect(scope.getByText("The job list is set by the environment.")).toBeVisible());
      expect(scope.getAllByText("ENVIRONMENT")).toHaveLength(2);
      expect(scope.getAllByText(/not used/u)).toHaveLength(2);
      expect(scope.getByText("The job list is set by the environment.").parentElement).toHaveTextContent("The job written there is kept but not used.");
      // The struck-through config row loads in no start: it is not counted.
      expect(scope.getByRole("region", { name: "Jobs" }).querySelector(":scope > header strong")).toHaveTextContent(/^Jobs 3$/u);
      expect(scope.getByRole("button", { name: "Add job" })).toBeDisabled();
      expect(scope.queryByRole("button", { name: /Remove/u })).toBeNull();
    }
    if (next === "run-only") {
      await waitFor(() => expect(scope.getByText("Job list: this run only.")).toBeVisible());
      expect(scope.getByText("Folder binding: this run only.")).toBeVisible();
      expect(scope.getByText("Job list: this run only.").parentElement).toHaveTextContent("This process’s own value. The next managed start reads the saved environment instead");
      expect(scope.getByText("Two starts read different jobs.").parentElement).toHaveTextContent("Rows marked This run only are what a start from this shell uses; the other rows are what the next managed start uses.");
      expect(scope.getAllByText("THIS RUN ONLY")).toHaveLength(3);
      // The count is the jobs the next managed start loads (not the struck-through config row); this shell's differ.
      expect(scope.getByRole("region", { name: "Jobs" }).querySelector(":scope > header strong")).toHaveTextContent(/^Jobs 3 · 3 more in this run only$/u);
      expect(scope.getByText("harbor-sweep").closest(".cap-item-row")).toHaveTextContent("THIS RUN ONLY");
      expect(scope.getByText("backup-check").closest(".cap-item-row")).not.toHaveTextContent("THIS RUN ONLY");
      expect(scope.getByText("shell-jobs/weekly-digest.md").closest(".cap-item-summary")).toHaveTextContent("THIS RUN ONLY");
      expect(scope.getByText("cron/weekly-digest.md").closest(".cap-item-summary")).not.toHaveTextContent("THIS RUN ONLY");
      // Every locked row keeps one line beside its two chips and stays inside its own row.
      const long = scope.getByText(longShellFile);
      expect(long).toHaveAttribute("title", longShellFile);
      expect(long.closest(".cap-item-summary")).toHaveTextContent(`${longShellFile} · */30 * * * * · UTC`);
      expect(long.scrollWidth).toBeGreaterThan(long.clientWidth);
      expect(getComputedStyle(long).textOverflow).toBe("ellipsis");
      const items = [...long.closest(".cap-cron-list")!.querySelectorAll<HTMLElement>(":scope li")];
      expect(items.filter((item) => item.dataset.source !== undefined)).toHaveLength(6);
      for (const [index, item] of items.entries()) {
        const next = items[index + 1];
        if (next !== undefined) expect(item.getBoundingClientRect().bottom).toBeLessThanOrEqual(next.getBoundingClientRect().top + 0.5);
        if (item.dataset.source === undefined) continue;
        const summary = item.querySelector<HTMLElement>(".cap-item-summary")!;
        const line = parseFloat(getComputedStyle(summary.querySelector(".cap-cron-when")!).lineHeight) || 18;
        expect(summary.getBoundingClientRect().height, item.textContent ?? "").toBeLessThan(line * 1.8);
        const box = item.getBoundingClientRect();
        for (const part of summary.querySelectorAll<HTMLElement>(".cap-source-chip, .cap-cron-file, .cap-cron-when")) {
          const rect = part.getBoundingClientRect();
          expect(rect.top, part.textContent ?? "").toBeGreaterThanOrEqual(box.top - 0.5);
          expect(rect.bottom, part.textContent ?? "").toBeLessThanOrEqual(box.bottom + 0.5);
        }
      }
      expect(scope.getByRole("button", { name: "Add job" })).toBeDisabled();
    }
    if (next === "shell-list") {
      // The next managed start loads the config rows: shown as normal CONFIG rows, counted and editable.
      await waitFor(() => expect(scope.getByText("Job list: this run only.")).toBeVisible());
      expect(scope.getByText("Job list: this run only.").parentElement).toHaveTextContent("A start from this shell uses the job list from MONO_AGENT_CRON_JOBS_JSON instead.");
      expect(scope.queryByText("The job list is set by the environment.")).toBeNull();
      const jobs = scope.getByRole("region", { name: "Jobs" });
      expect(jobs.querySelectorAll("s")).toHaveLength(0);
      expect(jobs.textContent).not.toMatch(/not used/u);
      expect(within(jobs).getAllByText("CONFIG")).toHaveLength(3);
      expect(jobs.querySelector(":scope > header strong")).toHaveTextContent(/^Jobs 5 · 1 more in this run only$/u);
      expect(scope.getAllByText("THIS RUN ONLY")).toHaveLength(1);
      expect(scope.getByText("harbor-sweep").closest(".cap-item-row")).toHaveTextContent("ENVIRONMENT");
      expect(scope.getByText("harbor-sweep").closest(".cap-item-row")).toHaveTextContent("THIS RUN ONLY");
      expect(scope.getByRole("button", { name: "Add job" })).toBeEnabled();
      expect(scope.getByRole("button", { name: "morning-brief" })).toBeEnabled();
    }
    if (next === "legacy") {
      await waitFor(() => expect(scope.getByText("LEGACY")).toBeVisible());
      expect(scope.getByRole("button", { name: "Add job" })).toBeDisabled();
      expect(scope.getByText("This job comes from the older single-job settings.")).toBeVisible();
      expect(scope.getByRole("button", { name: "Add job" })).toHaveAccessibleDescription(/older single-job settings/u);
      expect(scope.getAllByText("A check runs before this job.")[0]!.tagName).toBe("STRONG");
    }
    // The environment, run-only and older-fields frames lock every editor control: nothing to measure there.
    await shot(label, width, color, anchor, next === "unknown" || next === "shell-list");
    if (next === "unknown") {
      fireEvent.click(scope.getByRole("button", { name: "seed-order" }));
      fireEvent.click(scope.getByRole("button", { name: "harbor-digest" }));
      fireEvent.click(scope.getByRole("checkbox", { name: "Scheduled Off" }));
      fireEvent.change(scope.getAllByLabelText("Schedule, five fields").at(-1)!, { target: { value: "0 10 * * 1" } });
      await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
      const unknown = await screen.findByRole("dialog");
      expect(await within(unknown).findByText("A scheduled job may start work.")).toBeVisible();
      // A schedule is a configured change too, never a claim that the job runs.
      expect(within(unknown).getByText("harbor-digest is set to run at a different time.")).toBeVisible();
      expect(unknown).toHaveTextContent("harbor-digest: 0 10 * * 1 instead of 0 9 * * 1, UTC. Pause state unknown.");
      expect(unknown).toHaveTextContent("3 jobs set to run instead of 2. Pause state unknown, so Automations may still hold some.");
      expect(unknown.textContent).not.toMatch(/enabled instead of|can start work|runs at a different/u);
      await shot("b3b2a-review-unknown", width, color);
      fireEvent.click(within(unknown).getByRole("button", { name: "Back to edits" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      fireEvent.click(await screen.findByRole("button", { name: "Discard changes" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    }
  }
  // This shell's own list is named by its kind, whichever start's list labels the group; each older-settings row keeps its own reason.
  for (const next of ["shell-environment", "shell-legacy"] as const) {
    mode = next;
    fireEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
    await waitFor(() => expect(scope.getByText(next === "shell-environment" ? "Job list: this run only." : "Older single-job settings: this run only.")).toBeVisible());
    expect(scope.queryByText(next === "shell-environment" ? "Older single-job settings: this run only." : "Job list: this run only.")).toBeNull();
    expect(scope.getAllByText("THIS RUN ONLY")).toHaveLength(1);
    expect(scope.getByRole("button", { name: "Add job" })).toBeDisabled();
    expect(scope.getByRole("button", { name: "Add job" })).toHaveAccessibleDescription(/older single-job settings/u);
    const reasons = scope.getAllByText("This job comes from the older single-job settings.").map((node) => node.closest("p")!.id);
    expect(reasons).toHaveLength(next === "shell-legacy" ? 2 : 1);
    expect(new Set(reasons).size).toBe(reasons.length);
  }
  // The count follows the managed list past the editor's row limit, and is not shown when it can't be verified.
  mode = "oversized";
  fireEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
  await waitFor(() => expect(scope.getByText(/33 entries retained\./u)).toBeVisible());
  expect(scope.getByRole("region", { name: "Jobs" }).querySelector(":scope > header strong")).toHaveTextContent(/^Jobs 34$/u);
  mode = "partial";
  fireEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
  await waitFor(() => expect(scope.getByRole("region", { name: "Jobs" }).querySelector(":scope > header strong")).toHaveTextContent(/^Jobs$/u));
  expect(scope.getByRole("region", { name: "Jobs" }).querySelector(":scope > header small")).toBeNull();
  mode = "folder-unavailable";
  fireEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
  await waitFor(() => expect(scope.getByText("Folder jobs could not be read.")).toBeVisible());
  expect(scope.getByRole("region", { name: "Jobs" }).querySelector(":scope > header strong")).toHaveTextContent(/^Jobs$/u);
  // This shell loads a list not shown as run-only: the managed count stays, the run-only figure goes.
  mode = "run-only"; runOnlyPartial = true;
  fireEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
  await waitFor(() => expect(scope.getByRole("region", { name: "Jobs" }).querySelector(":scope > header strong")).toHaveTextContent(/^Jobs 3$/u));
  expect(scope.getAllByText("THIS RUN ONLY")).toHaveLength(3);
  runOnlyPartial = false;
  // A config list the console can't read is not counted as empty.
  mode = "invalid";
  fireEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
  await waitFor(() => expect(scope.queryByText("Folder jobs could not be read.")).toBeNull());
  expect(scope.getByRole("region", { name: "Jobs" }).querySelector(":scope > header strong")).toHaveTextContent(/^Jobs$/u);
  // A drafted job is not a loaded one: the count stays the saved, verified total until Save.
  mode = "mixed";
  fireEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
  await waitFor(() => expect(scope.getByRole("region", { name: "Jobs" }).querySelector(":scope > header strong")).toHaveTextContent(/^Jobs 5$/u));
  fireEvent.click(scope.getByRole("button", { name: "Add job" }));
  await waitFor(() => expect(scope.getAllByText("New job").length).toBeGreaterThan(0));
  expect(scope.getByRole("region", { name: "Jobs" }).querySelector(":scope > header strong")).toHaveTextContent(/^Jobs 5$/u);
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  fireEvent.click(await screen.findByRole("button", { name: "Discard changes" }));
  expect(preview).toHaveBeenCalledTimes(3);
}, 60_000);

/** Every row's text stays inside its own row: a clipped path ends in an ellipsis, never past the edge. */
function expectRowsContained(list: HTMLElement) {
  for (const item of list.querySelectorAll<HTMLElement>(":scope li")) {
    const edge = item.getBoundingClientRect().right + 0.5;
    const walker = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      if (!node.textContent?.trim()) continue;
      const parent = node.parentElement!;
      const clipped = parent.closest<HTMLElement>("code, .cap-cron-file");
      const style = clipped === null ? undefined : getComputedStyle(clipped);
      const range = document.createRange();
      range.selectNodeContents(node);
      const right = style?.textOverflow === "ellipsis" && style.overflow === "hidden" ? clipped!.getBoundingClientRect().right : range.getBoundingClientRect().right;
      expect(right, `${node.textContent} in ${item.textContent}`).toBeLessThanOrEqual(edge);
    }
  }
}

it.each([[1440, "light"], [1440, "dark"], [390, "light"]] as const)("Webhook endpoints B3b2b rows, sources, the built-in endpoint, destinations and Review in the real shell at %ipx %s", async (width, color) => {
  await commands.prepareCapabilityScreenshots(true);
  await page.viewport(width, 900);
  await commands.emulateColorScheme(color);
  await commands.emulateReducedMotion("reduce");
  vi.spyOn(api, "agentSettings").mockResolvedValue(baseline);
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  vi.spyOn(api, "capabilityActions").mockResolvedValue(capabilityActions);
  const chat = "telegram:-1001234500011";
  const prompt = { bytes: 212, digest: "d".repeat(12) };
  const longPath = "/hooks/harbor-intake-eu-west";
  const endpoints: readonly SettingsV2Row[] = [
    { handle: "a".repeat(64), cells: { name: "harbor-intake", path: "/hooks/harbor", enabled: true, prompt, notify: true, model: "harbor:deep" } },
    { handle: "b".repeat(64), cells: { name: "grove-alerts", path: "/hooks/grove", enabled: false, mode: "async", notify: true, notifyConversationId: chat } },
    { handle: "c".repeat(64), pattern: true, cells: { name: "atlas-orders", path: "/orders/:id", enabled: true } },
    { handle: "f".repeat(64), cells: { name: "harbor-eu", path: longPath, enabled: true, notify: true } },
  ];
  const folder = [{ source: "folder" as const, name: "seed-relay", path: "/hooks/seed", enabled: true, mode: "sync" as const, file: "webhook/seed-relay.md" },
    { source: "folder" as const, name: "greenhouse-status", path: "/status/greenhouse/*rest", enabled: true, mode: "async" as const, file: "webhook/greenhouse-status.md", pattern: true as const }];
  const tide = { source: "folder" as const, name: "tide-relay", path: "/hooks/tide", enabled: true, mode: "sync" as const, file: "webhook/tide-relay.md" };
  let mode: "mixed" | "single" | "single-off" | "builtin" | "shell-builtin" | "environment" | "environment-off" | "legacy" = "mixed";
  let changedFolder = false;
  vi.spyOn(api, "agentSettingsV2").mockImplementation(async (_source, group) => {
    const base = fixture(group);
    // The listener is on, as saved and as loaded, except in the listener-off frames.
    const on = !mode.endsWith("-off");
    const listener = { enabled: on, host: "127.0.0.1", port: 0, allowNonLoopback: false, bearerRequired: false, defaultMode: "sync" as const, retentionMs: 300000, maxStoredRequests: 100, maxRunMs: 1200000, maxAttachmentBytes: 20971520 };
    if (group === "webhook") return { ...base, fields: base.fields.map((field) => field.id === "webhook.enabled" ? { ...field, saved: { state: "value" as const, value: on } } : field),
      listener: { saved: listener, loaded: listener, bearer: "not-set", durableBearer: false,
        inEffect: on ? { state: "listening" as const, port: 49213, address: "127.0.0.1", start: "12345678-1234-1234-1234-123456789012", loopback: true, bearerRequired: false } : { state: "not-bound" as const } } };
    if (group !== "webhook-endpoints") throw new Error("Unnegotiated group");
    const environment = mode.startsWith("environment"), legacy = mode === "legacy" || mode === "shell-builtin", single = mode.startsWith("single");
    const field = legacy || mode === "builtin" ? { id: "webhook.endpoints" as const, saved: { state: "unset" as const }, ...(legacy ? { unavailable: { code: "endpoint-legacy" as const } } : {}) }
      : { id: "webhook.endpoints" as const, saved: { state: "value" as const, value: single || environment ? endpoints.slice(0, 1) : endpoints },
        ...(environment ? { environment: "MONO_AGENT_WEBHOOK_ENDPOINTS_JSON", unavailable: { code: "environment" as const } } : {}) };
    return { ...base, fields: [field], endpoints: {
      list: environment ? "environment" : legacy ? "legacy" : mode === "builtin" ? "none" : "config", defaultMode: "sync",
      rows: [...(environment ? [{ source: "environment" as const, name: "atlas-relay", path: "/hooks/atlas", enabled: true, mode: "sync" as const }] : []),
        ...(legacy ? [{ source: "legacy" as const, name: "default", path: "/hooks/legacy", enabled: true, mode: "sync" as const }] : []),
        ...(mode === "mixed" || environment ? [...folder, ...(changedFolder ? [tide] : [])] : []),
        // Nothing defines an endpoint for the next managed start; this shell binds a folder that does.
        ...(mode === "builtin" ? [{ ...folder[0]!, file: "shell-hooks/seed-relay.md", runOnly: true as const }, { source: "builtin" as const, name: "default", path: "/webhook/invoke", enabled: true, mode: "sync" as const }] : []),
        // The next managed start loads the older single-endpoint values; this shell clears them and loads the built-in endpoint.
        ...(mode === "shell-builtin" ? [{ source: "builtin" as const, name: "default", path: "/webhook/invoke", enabled: true, mode: "sync" as const, runOnly: true as const }] : [])],
      destinations: [{ value: chat, label: "Telegram · -1001234500011" }, { value: "slack:C0HARBOR01", label: "Slack · C0HARBOR01" }, { value: "web:new", label: "New web conversation" }],
      inherited: { value: chat, label: "Telegram · -1001234500011" }, ...(mode === "builtin" ? { runOnly: ["folder"] as const } : mode === "shell-builtin" ? { runOnly: ["list"] as const } : {}),
    } };
  });
  vi.spyOn(api, "previewAgentSettingsV2").mockImplementation(async (_source, raw) => {
    const request = parseSettingsV2PreviewInput(raw);
    expect(request.groups).toEqual(["webhook", "webhook-endpoints"]);
    if (request.intent.kind !== "edit") throw new Error("Expected fictional endpoint edits");
    const edit = request.intent.edits.find(({ field }) => field === "webhook.endpoints");
    expect(edit).toEqual({ field: "webhook.endpoints", kind: "rows", rows: [{ handle: endpoints[0]!.handle, cells: { path: "/hooks/harbor-v2", mode: "async", notifyConversationId: chat } },
      { handle: endpoints[1]!.handle, cells: { enabled: true } }, { handle: endpoints[2]!.handle, cells: {} }, { handle: endpoints[3]!.handle, cells: {} }, { cells: { name: "atlas-relay", path: "/hooks/atlas" } }] });
    const after = [{ ...endpoints[0]!, cells: { ...endpoints[0]!.cells, path: "/hooks/harbor-v2", mode: "async", notifyConversationId: chat } },
      { ...endpoints[1]!, cells: { ...endpoints[1]!.cells, enabled: true } }, endpoints[2]!, endpoints[3]!, { handle: "e".repeat(64), cells: { name: "atlas-relay", path: "/hooks/atlas" } }];
    // Accepting before: harbor-intake, atlas-orders, harbor-eu and both folder endpoints; grove-alerts and atlas-relay join.
    return { version: 2, process: request.process, revision: request.revision, intent: "edit", kind: "ready", expiresAt: new Date(Date.now() + 300000).toISOString(), receipt: "a".repeat(64),
      warnings: [], basicIssues: [], basicChanges: [], issues: [], changes: [{ field: "webhook.endpoints", before: { state: "value", value: endpoints }, after: { state: "value", value: after } }],
      effects: [
        { code: "interaction-starts-run", channel: "webhook-endpoints", count: 2, names: ["atlas-relay", "grove-alerts"] },
        { code: "endpoint-path-changed", channel: "webhook-endpoints", count: 1, paths: [{ name: "harbor-intake", before: "/hooks/harbor", after: "/hooks/harbor-v2" }] },
        { code: "endpoint-mode-changed", channel: "webhook-endpoints", count: 1, modes: [{ name: "harbor-intake", before: "sync", after: "async" }] },
        { code: "notification-destination-changed", channel: "webhook-endpoints", count: 1, targets: [{ name: "harbor-intake", before: { kind: "inherited" }, after: { kind: "chosen", label: "Telegram · -1001234500011" } }] },
        { code: "trigger-volume-changed", channel: "webhook-endpoints", volume: { before: 5, after: 7 } },
      ] };
  });
  render(<CapabilityBrowserPreview width={width} editable credentials settingsGroups={["webhook", "webhook-endpoints"]} synthetic />);
  expect(screen.getByText("Synthetic settings fixture")).toBeVisible();
  await screen.findByText("What Atlas can do and how it is configured.");
  const scope = show("webhook", "channels-automation");
  const list = () => scope.getByRole("region", { name: "Endpoints" });
  await scope.findByRole("button", { name: "harbor-intake" });
  // The listener is on in every source of the frame: saved, loaded and in effect.
  expect(scope.getByRole("checkbox", { name: /^Webhook On/u })).toBeChecked();
  expect(within(list()).getAllByText("CONFIG")).toHaveLength(4);
  expect(within(list()).getAllByText("FOLDER")).toHaveLength(2);
  expect(list().querySelector(":scope > header strong")).toHaveTextContent(/^Endpoints 6$/u);
  expect(list().querySelector(":scope > header")).toHaveTextContent("Each path starts a run. Two endpoints can’t share a name or a path.");
  expect(scope.queryByText("Set in the agent folder.", { exact: false })).toBeNull();
  // Folder rows: name, path and answer, then the file; locked. Below 1050px the file takes its own line.
  const seedFile = scope.getByText("webhook/seed-relay.md");
  expect(seedFile.closest(".cap-item-summary")).toHaveTextContent("/hooks/seed · While the caller waits · webhook/seed-relay.md");
  const seedPath = within(seedFile.closest(".cap-item-summary") as HTMLElement).getByText("/hooks/seed");
  if (width === 390) {
    expect(seedFile.getBoundingClientRect().top).toBeGreaterThanOrEqual(seedPath.getBoundingClientRect().bottom - 1);
    // On its own line every file name is whole: each folder row says which file to edit.
    for (const file of list().querySelectorAll<HTMLElement>(".cap-cron-file")) expect(file.scrollWidth, file.textContent ?? "").toBeLessThanOrEqual(file.clientWidth);
  }
  else expect(Math.abs(seedFile.getBoundingClientRect().top - seedPath.getBoundingClientRect().top)).toBeLessThan(2);
  // A long path gives way with an ellipsis, its full text in the title; the answer and result stay whole.
  const long = within(list()).getByText(longPath);
  expect(long).toHaveAttribute("title", longPath);
  expect(getComputedStyle(long).textOverflow).toBe("ellipsis");
  // On the phone the answer moves to the next line whole, leaving the path its full line.
  if (width === 390) {
    expect(long.scrollWidth).toBeLessThanOrEqual(long.clientWidth);
    expect(long.nextElementSibling!.getBoundingClientRect().top).toBeGreaterThanOrEqual(long.getBoundingClientRect().bottom - 1);
  }
  expect(long.closest(".cap-item-summary")).toHaveTextContent(`${longPath} · While the caller waits · result inherited`);
  // An editable config row keeps its chip and facts on one line.
  const harborFacts = within(list()).getByText("/hooks/harbor");
  const harborChip = within(harborFacts.closest(".cap-item-summary") as HTMLElement).getByText("CONFIG");
  expect(harborFacts.getBoundingClientRect().top).toBeLessThan(harborChip.getBoundingClientRect().bottom);
  expect(harborFacts.getBoundingClientRect().bottom).toBeGreaterThan(harborChip.getBoundingClientRect().top);
  expectRowsContained(list());
  // A saved route pattern is locked with its reason and its answer; it has no Remove.
  expect(scope.getAllByText("This path is a route pattern.")).toHaveLength(2);
  expect(within(list()).getByText("/orders/:id").closest(".cap-item-summary")).toHaveTextContent("/orders/:id · While the caller waits");
  expect(scope.queryByRole("button", { name: "Remove atlas-orders" })).toBeNull();
  expect(scope.queryByRole("button", { name: "atlas-orders" })).toBeNull();
  expect(scope.getByText("grove-alerts").closest(".cap-item-row") ?? scope.getByRole("button", { name: "grove-alerts" }).closest(".cap-item-row")).toHaveTextContent("Off");
  expect(scope.queryByText(/Sort the Harbor|prompt text/u)).toBeNull();
  await shot("b3b2b-endpoints", width, color, list());
  if (width === 390) await shot("b3b2b-long-path", width, color, long.closest(".cap-item"));
  // The pattern frame centres the locked pattern rows in a shorter window.
  await page.viewport(width, 560);
  await shot("b3b2b-pattern", width, color, scope.getAllByText("This path is a route pattern.")[0]!.closest(".cap-item"));
  await page.viewport(width, 900);
  fireEvent.click(scope.getByRole("button", { name: "harbor-intake" }));
  const row = () => within(document.getElementById(scope.getByRole("button", { name: "harbor-intake" }).id.replace(/-open$/u, "-row"))!);
  expect(row().getByText("Fixed after the first save. To rename it, remove this endpoint and add a new one.")).toBeVisible();
  expect(row().getByRole("checkbox", { name: "Accepting requests On" })).toBeChecked();
  expect(row().getByLabelText("Answer")).toHaveValue("");
  expect(within(row().getByLabelText("Answer")).getByRole("option", { name: "Default · While the caller waits" })).toBeTruthy();
  expect(row().getByRole("button", { name: "Model" })).toHaveTextContent("Harbor Deep");
  const destination = row().getByLabelText("Send the result to");
  expect(destination).toHaveValue("inherited");
  expect(within(destination).getByRole("option", { name: "Inherited · Telegram −1001234500011" })).toBeTruthy();
  expect(row().getByText("Inherited, not pinned.").parentElement).toHaveTextContent("Atlas sends to the request’s own conversation when it can, otherwise to the only chat it is allowed to message. Choose a destination to pin it.");
  await shot("b3b2b-destination-inherited", width, color, destination.closest(".cap-v2-cell"));
  fireEvent.change(row().getByLabelText("Path"), { target: { value: "/hooks/harbor-v2" } });
  fireEvent.change(row().getByLabelText("Answer"), { target: { value: "async" } });
  expect(row().getByText("The caller gets a request ID at once and looks up the answer later.")).toBeVisible();
  fireEvent.click(row().getByText("Advanced"));
  expect(row().getByLabelText("Longest run")).toBeVisible();
  expect(row().getByText("Empty uses the listener’s Longest run. Zero disables the run limit.")).toBeVisible();
  await shot("b3b2b-endpoint-open", width, color, document.getElementById(scope.getByRole("button", { name: "harbor-intake" }).id.replace(/-open$/u, "-row")));
  fireEvent.change(destination, { target: { value: "off" } });
  expect(within(destination).getByRole("option", { name: /Inherited/u })).toBeTruthy();
  await shot("b3b2b-destination-off", width, color, destination.closest(".cap-v2-cell"));
  fireEvent.change(destination, { target: { value: chat } });
  expect(row().getByText("Only chats and channels Atlas is allowed to message are listed. Nothing is sent to test it.")).toBeVisible();
  await shot("b3b2b-destination-chosen", width, color, destination.closest(".cap-v2-cell"));
  fireEvent.click(scope.getByRole("button", { name: "harbor-intake" }));
  // Inherited is offered only while it is the saved value.
  fireEvent.click(scope.getByRole("button", { name: "grove-alerts" }));
  const grove = within(document.getElementById(scope.getByRole("button", { name: "grove-alerts" }).id.replace(/-open$/u, "-row"))!);
  expect(within(grove.getByLabelText("Send the result to")).queryByRole("option", { name: /Inherited/u })).toBeNull();
  fireEvent.click(grove.getByRole("checkbox", { name: "Accepting requests Off" }));
  fireEvent.click(scope.getByRole("button", { name: "grove-alerts" }));
  // Add moves focus to the new name; the name is free text until saved.
  fireEvent.click(scope.getByRole("button", { name: "Add endpoint" }));
  const name = await waitFor(() => { const input = scope.getByPlaceholderText("harbor-intake"); expect(input).toHaveFocus(); return input; });
  fireEvent.change(name, { target: { value: "atlas-relay" } });
  fireEvent.change(scope.getAllByLabelText("Path").at(-1)!, { target: { value: "/hooks/atlas" } });
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  const sheet = await screen.findByRole("dialog");
  expect(await within(sheet).findByText("harbor-intake accepts requests at a different path.")).toBeVisible();
  expect(sheet).toHaveTextContent("/hooks/harbor-v2 instead of /hooks/harbor. This endpoint no longer answers at the old path.");
  expect(within(sheet).getByText("harbor-intake answers later.").parentElement).toHaveTextContent("The caller gets a request ID and looks the answer up, instead of waiting for it.");
  expect(sheet).toHaveTextContent("New Webhook endpoints can start work. atlas-relay, grove-alerts.");
  expect(sheet).toHaveTextContent("harbor-intake results go to a chosen destination. Telegram −1001234500011, instead of the inherited destination.");
  expect(sheet).toHaveTextContent("More Webhook endpoints accept requests. 7 accepting instead of 5.");
  expect(sheet).toHaveTextContent("Path: /hooks/harbor→/hooks/harbor-v2");
  expect(sheet).toHaveTextContent("Answer: The listener’s default→Later");
  expect(within(sheet).getByText("atlas-relay").parentElement).toHaveTextContent("atlas-relay · Added /hooks/atlas · While the caller waits · result off · no prompt");
  // The arrow travels with the new value: never the last thing on a line.
  for (const line of sheet.querySelectorAll<HTMLElement>(".cap-diff-line")) {
    const arrow = [...line.querySelectorAll("span[aria-hidden]")].find((node) => node.textContent === "→");
    if (arrow) expect(Math.abs(arrow.getBoundingClientRect().top - arrow.nextElementSibling!.getBoundingClientRect().top), line.textContent ?? "").toBeLessThan(4);
  }
  expect(sheet).toHaveTextContent("Nothing is sent, opened or run to check these settings: no test message, no listener, no job.");
  expect(sheet.textContent).not.toContain(prompt.digest);
  await shot("b3b2b-review", width, color);
  // A folder member changed after Review: Save is refused, and Refresh shows the current folder in place, keeping the edits.
  const save = vi.spyOn(api, "saveAgentSettingsV2").mockRejectedValueOnce(new ApiError("Fixture result", 409, "agent_settings_conflict"));
  await userEvent.click(within(sheet).getByRole("button", { name: "Save only" }));
  expect(await within(sheet).findByText("This review is out of date.")).toBeVisible();
  changedFolder = true;
  await userEvent.click(within(sheet).getByRole("button", { name: "Refresh settings" }));
  await waitFor(() => expect(within(list()).getByText("webhook/tide-relay.md")).toBeVisible());
  expect(save).toHaveBeenCalledTimes(1);
  expect(within(list()).getByText("New")).toBeVisible();
  expect(scope.getAllByLabelText("Path").length + within(list()).getAllByText("CONFIG").length).toBeGreaterThan(0);
  expect(within(list()).getByRole("button", { name: "atlas-relay" })).toBeVisible();
  changedFolder = false;
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  fireEvent.click(await screen.findByRole("button", { name: "Discard changes" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  for (const next of ["single", "single-off", "builtin", "shell-builtin", "environment", "environment-off", "legacy"] as const) {
    mode = next;
    fireEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
    if (next === "single" || next === "single-off") {
      await waitFor(() => expect(within(list()).getAllByText("CONFIG")).toHaveLength(1));
      await waitFor(() => expect(scope.getByRole("checkbox", { name: /^Webhook O/u })).toHaveAccessibleName(next === "single" ? /^Webhook On/u : /^Webhook Off/u));
      // Removing the last endpoint says what follows; Remove moves focus to Restore.
      fireEvent.click(scope.getByRole("button", { name: "Remove harbor-intake" }));
      await waitFor(() => expect(scope.getByRole("button", { name: "Restore harbor-intake" })).toHaveFocus());
      const note = scope.getByText("Removing the last endpoint brings back the built-in one.").parentElement!;
      expect(note).toHaveTextContent(next === "single" ? "/webhook/invoke will accept requests again." : "/webhook/invoke will accept requests once the Webhook listener is on.");
      // The note starts at the list edge.
      expect(Math.abs(note.getBoundingClientRect().left - note.closest("li")!.getBoundingClientRect().left)).toBeLessThan(1);
      (document.activeElement as HTMLElement | null)?.blur();
      if (next === "single") await shot("b3b2b-removed-last", width, color, note.closest(".cap-item"));
      fireEvent.click(scope.getByRole("button", { name: "Restore harbor-intake" }));
      await waitFor(() => expect(scope.getByRole("button", { name: "harbor-intake" })).toHaveFocus());
      continue;
    }
    if (next === "builtin") {
      await waitFor(() => expect(scope.getByText("BUILT IN")).toBeVisible());
      expect(scope.getByText("Used by the next managed start, while no endpoint is defined.").parentElement).toHaveTextContent("This run loads seed-relay instead. Adding one replaces it.");
      expect(scope.getByText("shell-hooks/seed-relay.md").closest(".cap-item-summary")).toHaveTextContent("THIS RUN ONLY");
      expect(scope.getByText("Folder binding: this run only.")).toBeVisible();
      // The managed start loads the built-in endpoint only; this shell's folder endpoint replaces it.
      expect(list().querySelector(":scope > header strong")).toHaveTextContent(/^Endpoints 1 · this run loads 1 other instead$/u);
      // The built-in endpoint is replaced here: no terminal marker on its row.
      expect(scope.getByText("BUILT IN").closest(".cap-item-row")!.querySelector(".cap-item-actions")).toBeEmptyDOMElement();
      expect(scope.getByRole("button", { name: "Add endpoint" })).toBeEnabled();
      expectRowsContained(list());
    }
    if (next === "shell-builtin") {
      await waitFor(() => expect(scope.getByText("Used by this run, while no endpoint is defined.")).toBeVisible());
      expect(scope.getByText("Used by this run, while no endpoint is defined.").parentElement).toHaveTextContent("The next managed start loads the older single-endpoint settings instead.");
      expect(scope.getByText("BUILT IN").closest(".cap-item-summary")).toHaveTextContent("THIS RUN ONLY");
      expect(scope.getByText("Endpoint list: this run only.")).toBeVisible();
      expect(list().querySelector(":scope > header strong")).toHaveTextContent(/^Endpoints 1 · this run loads 1 other instead$/u);
      expect(scope.getByRole("button", { name: "Add endpoint" })).toBeDisabled();
    }
    if (next === "environment" || next === "environment-off") {
      await waitFor(() => expect(scope.getByText("The endpoint list is set by the environment.")).toBeVisible());
      await waitFor(() => expect(scope.getByText("The endpoint list is set by the environment.").parentElement).toHaveTextContent(next === "environment" ? "Folder endpoints still accept requests." : "Folder endpoints are still loaded."));
      expect(scope.getByText("The endpoint list is set by the environment.").parentElement).toHaveTextContent("The endpoint written there is kept but not used.");
      expect(within(list()).getAllByText("ENVIRONMENT")).toHaveLength(1);
      expect(scope.getAllByText(/not used/u).length).toBeGreaterThan(0);
      expect(scope.getByRole("button", { name: "Add endpoint" })).toBeDisabled();
      expect(scope.queryByRole("button", { name: /Remove/u })).toBeNull();
      if (next === "environment-off") continue;
    }
    if (next === "legacy") {
      await waitFor(() => expect(scope.getByText("LEGACY")).toBeVisible());
      expect(scope.getByRole("button", { name: "Add endpoint" })).toBeDisabled();
      expect(scope.getByRole("button", { name: "Add endpoint" })).toHaveAccessibleDescription(/older single-endpoint settings/u);
    }
    await shot(`b3b2b-${next}`, width, color, list(), next === "builtin");
  }
}, SCRIPTED_SCENARIO_TIMEOUT_MS);

it.each([[1440, "light"], [1440, "dark"], [390, "light"], [390, "dark"]] as const)("B3c1 trigger folder bindings and Review at %ipx %s", async (width, color) => {
  await commands.prepareCapabilityScreenshots(true);
  await page.viewport(width, 900);
  await commands.emulateColorScheme(color);
  await commands.emulateReducedMotion("reduce");
  vi.spyOn(api, "agentSettings").mockResolvedValue(baseline);
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(eligibleCronSnapshot);
  vi.spyOn(api, "capabilityActions").mockResolvedValue(eligibleCronActions);
  vi.spyOn(api, "latestAgentRestart").mockResolvedValue(null);
  type Mode = "default" | "alternate-default" | "named" | "unsafe" | "env" | "env-unsafe" | "shell" | "oversized" | "host" | "outside" | "saved";
  let mode: Mode = "default";
  const cronPath = "automation/harbor-jobs", nextCron = "automation/grove-jobs", nextEndpoint = "automation/grove-endpoints";
  const missing = { source: "default", state: "missing" } as const;
  const env = { source: "environment", environment: "MONO_AGENT_CRON_DIR", state: "found", count: 2 } as const;
  const host = { source: "host", state: "found", count: 2 } as const;
  const text = (value: string) => ({ state: "value" as const, value });
  vi.spyOn(api, "agentSettingsV2").mockImplementation(async (_source, group) => {
    const base = fixture(group);
    const managed: SettingsV2FolderStart = mode === "alternate-default" ? missing : mode === "default" ? { source: "default", state: "found", count: 2 }
      : mode === "unsafe" ? { source: "config", state: "unsafe" } : mode === "env" ? env
        : mode === "env-unsafe" ? { source: "environment", environment: env.environment, state: "unsafe" }
          : mode === "host" ? host : mode === "oversized" ? { source: "config", state: "oversized" } : { source: "config", state: "found", count: 2 };
    if (group === "cron") {
      const makeRow = (id: string, dir: string) => ({ source: "folder" as const, id, expression: "0 9 * * 1", timezone: "UTC", enabled: true, file: `${dir}/${id}.md` });
      const dir = mode === "default" ? "cron" : mode === "saved" ? nextCron : cronPath;
      const rows = managed.state === "found" ? [makeRow(mode === "saved" ? "grove" : "harbor", dir), makeRow("atlas", dir)] : [];
      return { ...base, cron: { list: "none", rows: [...rows, ...(mode === "shell" ? [{ ...makeRow("tide", "shell-jobs"), runOnly: true as const }] : [])],
        ...(mode === "shell" ? { runOnly: ["folder" as const] } : {}),
        ...(managed.state === "unsafe" || managed.state === "oversized" ? { partial: true as const, folder: "unavailable" as const } : {}),
        destinations: "unknown", control: { state: "known", paused: [], resumed: [] } } };
    }
    if (group === "webhook") return { ...base, fields: base.fields.map((field) => field.id === "webhook.enabled" ? { ...field, saved: { state: "value" as const, value: true } } : field) };
    if (group === "webhook-endpoints") return { ...base, endpoints: { list: "none", defaultMode: "sync", rows: mode === "alternate-default" || mode === "saved"
      ? [{ source: "folder", name: "grove-inlet", path: "/hooks/grove", enabled: true, mode: "sync", file: `${mode === "saved" ? nextEndpoint : "webhook"}/grove-inlet.md` }]
      : [{ source: "builtin", name: "default", path: "/webhook/invoke", enabled: true, mode: "sync" }], destinations: "unknown" } };
    if (group !== "trigger-folders") return base;
    const cronSaved = mode === "default" || mode === "alternate-default" ? { state: "unset" as const }
      : text(mode === "outside" ? "/fictional-home/grove/jobs" : mode === "saved" ? nextCron : cronPath);
    return { ...base, fields: [
      { id: "cron.dir", saved: cronSaved, folderBinding: { managed,
        ...(mode === "unsafe" || mode === "outside" ? { kept: true as const } : {}), ...(mode === "outside" ? { outside: true as const } : {}),
        ...(mode === "shell" ? { shell: { ...env, count: 1 } } : {}) },
        ...(mode === "env" || mode === "env-unsafe" || mode === "host" ? { unavailable: { code: "environment" as const } }
          : mode === "oversized" ? { unavailable: { code: "collection-too-large" as const } } : {}) },
      { id: "webhook.dir", saved: mode === "saved" ? text(nextEndpoint) : { state: "unset" }, folderBinding: { managed: mode === "saved"
        ? { source: "config", state: "found", count: 1 } : mode === "alternate-default" ? { source: "default", state: "found", count: 1 } : missing } },
    ] };
  });
  const preview = vi.spyOn(api, "previewAgentSettingsV2").mockImplementation(async (_source, raw) => {
    const request = parseSettingsV2PreviewInput(raw);
    expect(request.groups).toContain("trigger-folders");
    const base = { ...baseline, version: 2 as const, intent: "edit" as const, basicChanges: [], basicIssues: [], warnings: [] };
    expect(request.intent.kind).toBe("edit");
    const edits = request.intent.kind === "edit" ? request.intent.edits : [];
    if (edits.some((edit) => edit.kind === "set" && edit.value === "missing")) {
      return { ...base, kind: "blocked", changes: [], effects: [], issues: [{ code: "trigger-folder-rejected", field: "cron.dir", start: "managed", reason: "unsafe-folder" }] };
    }
    const ready = { ...base, kind: "ready" as const, issues: [], receipt: "b".repeat(64), expiresAt: new Date(Date.now() + 60_000).toISOString() };
    if (mode === "saved") {
      expect(edits).toEqual([{ field: "webhook.dir", kind: "unset" }]);
      return { ...ready, changes: [{ field: "webhook.dir", before: text(nextEndpoint), after: { state: "unset" } }], effects: [
        { code: "folder-endpoints-stopped", channel: "webhook-endpoints", start: "managed", count: 1, names: ["grove-inlet"] },
        { code: "builtin-endpoint-changed", channel: "webhook-endpoints", start: "managed", builtin: "returns" },
      ] };
    }
    expect(edits).toEqual([{ field: "cron.dir", kind: "set", value: nextCron }, { field: "webhook.dir", kind: "set", value: nextEndpoint }]);
    return { ...ready, changes: [
      { field: "cron.dir", before: text(cronPath), after: text(nextCron) },
      { field: "webhook.dir", before: { state: "unset" }, after: text(nextEndpoint) },
    ], effects: [
      { code: "folder-jobs-added", channel: "cron", start: "managed", count: 1, names: ["grove"] },
      { code: "folder-jobs-removed", channel: "cron", start: "managed", count: 1, names: ["harbor"] },
      { code: "preflight-armed", channel: "cron", start: "managed", count: 2, names: ["grove", "atlas"] },
      { code: "interaction-starts-run", channel: "webhook-endpoints", start: "managed", count: 1, names: ["grove-inlet"] },
      { code: "builtin-endpoint-changed", channel: "webhook-endpoints", start: "managed", builtin: "replaced" },
    ] };
  });
  const save = vi.spyOn(api, "saveAgentSettingsV2").mockImplementation(async (_source, raw) => {
    const packet = parseSettingsV2SaveInput(raw);
    mode = "saved";
    return { version: 2, process: packet.process, kind: "saved", revision: baseline.revision, apply: "next-start" };
  });
  render(<CapabilityBrowserPreview width={width} editable settingsGroups={["cron", "webhook", "webhook-endpoints"]} synthetic />);
  await screen.findByText("What Atlas can do and how it is configured.");
  await waitFor(() => expect(document.getElementById("capability-cron")).not.toBeNull());
  const cron = show("cron", "channels-automation");
  const input = await cron.findByRole("textbox", { name: "Jobs folder" });
  const row = input.closest(".cap-trigger-folder")!;
  const take = async (label: string, anchor: Element) => {
    expect(anchor.scrollWidth).toBeLessThanOrEqual(anchor.clientWidth);
    if (width === 390 && matchMedia("(pointer: coarse)").matches) {
      const box = anchor.querySelector("input")!;
      expect(box.getBoundingClientRect().height).toBe(26);
      expect(box.closest(".cap-tap")!.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      expect(box.getBoundingClientRect().width).toBeCloseTo(box.closest(".cap-tap")!.parentElement!.getBoundingClientRect().width, 0);
    } else if (width === 1440 && !matchMedia("(pointer: coarse)").matches) {
      expect(anchor.querySelector("input")!.getBoundingClientRect().width).toBe(300);
    }
    await shot(`b3c1-${label}`, width, color, anchor);
  };
  expect(row).toHaveTextContent("Inside Atlas's agent folder. 2 job files found. The files are written and edited there.");
  expect(cron.getByRole("region", { name: "Jobs" }).querySelector("header > strong")).toHaveTextContent("Jobs 2");
  await take("default-found", row);
  const close = (name: string) => (document.querySelector(`#capability-${name} > summary`) as HTMLElement).click();
  close("cron");
  const endpoints = show("webhook", "channels-automation");
  const endpointInput = await endpoints.findByRole("textbox", { name: "Endpoints folder" });
  const endpointRow = endpointInput.closest(".cap-trigger-folder")!;
  expect(endpointRow).toHaveTextContent("No webhook/ folder yet, so there are no folder endpoints.");
  expect(endpoints.getByText("BUILT IN")).toBeVisible();
  await take("default-missing", endpointRow);
  const refresh = (next: Mode) => {
    mode = next;
    const button = screen.getByRole("button", { name: "Refresh capability status" });
    button.focus({ preventScroll: true });
    fireEvent.click(button);
  };
  refresh("alternate-default");
  await waitFor(() => expect(endpointRow).toHaveTextContent("Inside Atlas's agent folder. 1 endpoint file found. The files are written and edited there."));
  await take("endpoint-found", endpointRow);
  close("webhook");
  show("cron", "channels-automation");
  expect(row).toHaveTextContent("No cron/ folder yet, so there are no folder jobs.");
  await take("cron-missing", row);
  refresh("named");
  await waitFor(() => expect(input).toHaveValue(cronPath));
  expect(input).not.toHaveAttribute("readonly");
  await take("named", row);
  fireEvent.click(within(row as HTMLElement).getByRole("button", { name: "Use default for Jobs folder" }));
  expect(row).toHaveTextContent("Default");
  expect(row).toHaveTextContent("The next start uses cron/.");
  await take("clear-draft", row);
  fireEvent.click(within(row as HTMLElement).getByRole("button", { name: "Revert" }));
  refresh("unsafe");
  await waitFor(() => expect(input).toHaveAttribute("aria-invalid", "true"));
  expect(row).toHaveTextContent("Folder not found, or not safe to read. Create it in the agent folder first; nothing is created from here.");
  expect(input).toHaveAttribute("readonly");
  await take("unsafe", row);
  fireEvent.click(within(row as HTMLElement).getByRole("button", { name: "Replace" }));
  await waitFor(() => expect(input).toHaveFocus());
  expect(input).not.toHaveAttribute("readonly");
  await take("replace", row);
  fireEvent.click(within(row as HTMLElement).getByRole("button", { name: "Revert" }));
  refresh("outside");
  await waitFor(() => expect(row).toHaveTextContent("It points outside Atlas's agent folder."));
  await take("kept-outside", row);
  refresh("oversized");
  await waitFor(() => expect(row).toHaveTextContent("Folder is too large to review."));
  await take("oversized", row);
  refresh("env");
  await waitFor(() => expect(input).toHaveAttribute("data-overridden", "true"));
  expect(input).toHaveAttribute("readonly");
  expect(row).toHaveTextContent("Set by the environment. MONO_AGENT_CRON_DIR wins over the config file. Change it in the owner terminal.");
  await take("environment", row);
  refresh("env-unsafe");
  await waitFor(() => expect(row).toHaveTextContent("The folder it names was not found, or is not safe to read. Fix it in the owner terminal."));
  expect(input).not.toHaveAttribute("aria-invalid");
  await take("environment-unsafe", row);
  refresh("host");
  await waitFor(() => expect(row).toHaveTextContent("Set by the host. It wins over the config file and the environment."));
  await take("host-override", row);
  refresh("shell");
  await waitFor(() => expect(row).toHaveTextContent("This run only. The environment names another folder for this run"));
  expect(input).not.toHaveAttribute("readonly");
  expect(row.querySelector("s")).toHaveTextContent(cronPath);
  expect(cron.queryByText("Folder binding: this run only.")).toBeNull();
  await take("this-run-only", row);
  fireEvent.change(input, { target: { value: "missing" } });
  expect(row).toHaveAttribute("data-dirty");
  await take("dirty", row);
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  const blocked = await screen.findByRole("dialog");
  expect(await within(blocked).findByText("Folder not found, or not safe to read. Create it in the agent folder first; nothing is created from here.")).toBeVisible();
  expect(within(blocked).queryByRole("button", { name: "Save only" })).toBeNull();
  await shot("b3c1-blocked-review", width, color);
  fireEvent.click(within(blocked).getByRole("button", { name: "Jobs folder" }));
  await waitFor(() => expect(input).toHaveFocus());
  expect(input).toHaveAttribute("aria-invalid", "true");
  fireEvent.change(input, { target: { value: nextCron } });
  show("webhook", "channels-automation");
  fireEvent.change(endpointInput, { target: { value: nextEndpoint } });
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByText("Folder jobs have a check before running.")).toBeVisible();
  expect(within(dialog).getByText("A folder job starts loading.")).toBeVisible();
  expect(within(dialog).getByText("A folder job stops loading.")).toBeVisible();
  expect(within(dialog).getByText("The built-in endpoint stops accepting requests.").parentElement).toHaveTextContent("/webhook/invoke is replaced by the endpoints in the new folder.");
  await shot("b3c1-review", width, color);
  fireEvent.click(within(dialog).getByRole("button", { name: "Save only" }));
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
  const endpointsAfter = show("webhook", "channels-automation");
  await endpointsAfter.findByText("grove-inlet");
  fireEvent.click(endpointsAfter.getByRole("button", { name: "Use default for Endpoints folder" }));
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  const inverse = await screen.findByRole("dialog");
  expect(within(inverse).getByText("The built-in endpoint accepts requests again.")).toBeVisible();
  expect(within(inverse).getByText("A Webhook endpoint stops accepting requests.")).toBeVisible();
  expect(preview).toHaveBeenCalledTimes(3);
  await shot("b3c1-review-returning", width, color);
}, SCRIPTED_SCENARIO_TIMEOUT_MS);
