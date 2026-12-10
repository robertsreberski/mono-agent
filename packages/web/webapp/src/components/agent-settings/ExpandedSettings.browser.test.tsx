import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, expect, it, vi } from "vitest";
import { SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS, parseSettingsV2PreviewInput, parseSettingsV2SaveInput, type SettingsV2Group, type SettingsV2Snapshot, type SettingsV2Field, type SettingsV2Projection, type SettingsV2Row } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { api } from "../../api";
import { CapabilityBrowserPreview } from "../../test/CapabilityBrowserPreview";
import { capabilitySnapshot, capabilityActions } from "../../test/capability-fixtures";
import { fixtureSettings } from "../../test/agent-settings-fixture";
import "../../styles.css";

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
      const closed = element.closest("details:not([open])");
      return (!closed || closed.querySelector(":scope > summary")?.contains(element)) && element.getClientRects().length
        && !element.matches(":disabled") && !element.querySelector(":disabled");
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
        expect(rect.height, name).toBe(26);
        expect(getComputedStyle(element.querySelector("input,select")!).fontSize, name).toBe("16px");
        const select = element.querySelector("select");
        const chevron = element.querySelector(".cap-select-chevron");
        if (select && chevron) expect(chevron.getBoundingClientRect().right, name).toBeLessThanOrEqual(select.getBoundingClientRect().right);
      }
      return { name, slot: element.closest(".cap-v2-cell")?.firstElementChild?.textContent, left: rect.left - dx - extension("left"), right: rect.right + dx + extension("right"),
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
const shot = async (label: string, width: number, color: string, anchor?: Element | null) => {
  // Finish any scheduled focus restoration before positioning the evidence frame.
  if (anchor) {
    await new Promise<void>((done) => requestAnimationFrame(() => done()));
    anchor.scrollIntoView({ block: "start", behavior: "instant" });
  }
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  if (width === 390 && matchMedia("(pointer: coarse)").matches) expectTouchControls();
  if (screenshots && (width === 390) === matchMedia("(pointer: coarse)").matches) await page.screenshot({ path: `${screenshots}/${label}-${width}-${color}.png` });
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
  fireEvent.click(picker);
  fireEvent.click(await screen.findByText("Atlas Mini"));
  await waitFor(() => expect(picker).toHaveTextContent("Atlas Mini"));
  fireEvent.click(await screen.findByText("Atlas Fast", { selector: ".model-selector__item-name" }));
  await waitFor(() => expect(picker).toHaveTextContent("Atlas Fast"));
  fireEvent.keyDown(document.activeElement ?? picker, { key: "Escape" });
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
    expect(title).toHaveFocus();
    expect(getComputedStyle(title).outlineStyle).toBe("solid");
    await take("05-review-tall-844");
  } else {
    const title = dialog.getByRole("heading", { name: "Review 3 changes" });
    expect(title).toHaveFocus();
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
});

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
  fireEvent.click(providers.getByRole("button", { name: "Add provider" }));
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
