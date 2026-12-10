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
