import { useAssistantRuntime } from "@assistant-ui/react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, uploadContent } from "../api";
import { resetComposerDraft } from "../composer-draft";
import { WebRuntimeProvider } from "../runtime";
import { composerEditor, composerValue } from "../test/composer-input";
import { agent, attachment, project, thread, uploadLimits } from "../test/fixtures";
import type { TagColor } from "../types";
import { installVoiceFixture } from "../test/voice-fixtures";
import { installVisualViewport } from "../visual-viewport";
import { Chat, ModelChangeNotice, RunSettings } from "./Chat";
import { Composer } from "./Composer";
import "../styles.css";

declare module "@vitest/browser/context" {
  interface BrowserCommands {
    scrollTranscript(): Promise<void>;
    tapSuggestion(): Promise<void>;
    tapOutsideComposer(): Promise<void>;
    tapComposerTool(target: "trigger" | "commands"): Promise<void>;
  }
}
const mock = vi.hoisted(() => ({ store: {} as Record<string, unknown> }));
vi.mock("../console-store", async original => ({
  ...await original<typeof import("../console-store")>(), useConsoleStore: () => mock.store, useUploadLimits: () => uploadLimits,
}));
vi.mock("../api", async original => ({
  ...await original<typeof import("../api")>(), api: { wakeSchedule: vi.fn(), saveWakeSchedule: vi.fn(), compactThread: vi.fn(), threadUsage: vi.fn(), createUpload: vi.fn(), deleteUpload: vi.fn() },
  uploadContent: vi.fn(),
}));
// Exercise the selector contract's disabled state even though the ordinary
// conversation shortlist doesn't currently return unavailable rows.
vi.mock("./model-catalog", async original => {
  const actual = await original<typeof import("./model-catalog")>();
  const buildSelectorModels: typeof actual.buildSelectorModels = options => actual.buildSelectorModels(options)
    .map(row => row.id === "sample:retired" ? { ...row, unavailableReason: "No longer offered by this provider" } : row);
  return { ...actual, buildSelectorModels };
});
let runtime: NonNullable<ReturnType<typeof useAssistantRuntime>>;
function RuntimeProbe() { runtime = useAssistantRuntime()!; return null; }
const first = "sample:atlas";
const second = "sample:sonnet";
const reference = thread("aaaaaaaa-0000-4000-8000-111111111111", "garden", { title: "Planting calendar" });
const models = [first, second];
const owner = agent("garden", {
  models, defaultModel: first, defaultEffort: "low", supportsManualCompaction: true,
  modelOptions: {
    [first]: { label: "Atlas", reasoning: true, effortLevels: ["low", "high", "xhigh"], supportsContext1M: true },
    [second]: { label: "Sonnet", reasoning: true, effortLevels: ["low", "high"] },
  },
});
const selected = thread("current", owner.sourceId, { title: "Garden plan", runModel: first, runEffort: "xhigh", runContext1M: true });
const previous = { model: first, effort: "xhigh", context1M: true };
const shots = import.meta.env.VITE_COMMAND_SHOTS;
const shotStates = import.meta.env.VITE_COMMAND_SHOT_STATES?.split(",");
const touch = matchMedia("(pointer: coarse)").matches;
const width = touch ? 390 : 1280;

function mount(overrides: Record<string, unknown> = {}, chat = false) {
  const store = {
    connection: "live", selectedAgent: owner, selectedAgentId: owner.sourceId, agents: [owner],
    selectedThread: selected, selectedThreadId: selected.id, threads: [selected, reference], visibleThreads: [selected, reference],
    conversationVisible: true, selectionGeneration: 1, bootstrap: { voice: { enabled: true } },
    loadProjects: vi.fn().mockResolvedValue(undefined), projectsByAgent: { garden: [project("spring", "garden", { name: "Spring planting" }), project("pond", "garden", { name: "Pond restoration" })] },
    renameThread: vi.fn().mockResolvedValue(undefined), setThreadProject: vi.fn().mockResolvedValue(undefined),
    detail: null, selectionLoading: false, selectionError: null, actionError: null,
    ...previous, effectiveModel: first, effectiveEffort: previous.effort, hasRunOverride: true,
    runOverride: previous, runOverrideRevision: 0, modelOptions: models, effortOptions: ["low", "high", "xhigh"],
    setModel: vi.fn(), setEffort: vi.fn(), setContext1M: vi.fn(), resetRunOverride: vi.fn(), restoreRunOverride: vi.fn(),
    ensureProviderCatalog: vi.fn(), catalogByProvider: {},
    skillRegistry: { status: "ready", items: [{ name: "plan", reference: "$plan", description: "Sketch a plan", availability: "inlined" }], total: 1 },
    selectThread: vi.fn(),
    resolveThreadReference: (id: string) => id === reference.id ? reference : undefined,
    sendSubmission: vi.fn().mockResolvedValue(undefined), cancelTurn: vi.fn().mockResolvedValue(undefined),
    createThread: vi.fn().mockResolvedValue(undefined), ...overrides,
  };
  mock.store = store;
  const view = () => <WebRuntimeProvider>
    <RuntimeProbe />
    {chat ? <div className="app-shell" style={{ display: "flex", flexDirection: "column" }}><Chat onBack={() => undefined} /></div>
      : <div data-testid="composer-surround" style={{ minHeight: "100dvh", padding: 12, display: "flex", alignItems: "end" }}>
      <Composer runSettings={RunSettings} notice={<ModelChangeNotice />} />
    </div>}
  </WebRuntimeProvider>;
  const { rerender } = render(view());
  const update = (patch: Record<string, unknown>) => {
    mock.store = { ...mock.store, ...patch };
    rerender(view());
  };
  store.setModel.mockImplementation((model: string) => update({ model, effectiveModel: model, runOverrideRevision: 1, effort: "", context1M: undefined }));
  store.setEffort.mockImplementation((effort: string) => update({ effort, runOverrideRevision: 1 }));
  const input = screen.getByRole("combobox", { name: "Message" });
  return { store, input, update, fill: (text: string) => page.getByRole("combobox", { name: "Message" }).fill(text) };
}

beforeEach(async () => {
  resetComposerDraft();
  await page.viewport(width, touch ? 844 : 800);
});
afterEach(async () => {
  vi.clearAllMocks();
  if (shots) { await commands.emulateColorScheme(null); await commands.emulateReducedMotion(null); }
});

async function capture(name: string) {
  if (!shots || (shotStates && !shotStates.includes(name))) return;
  await commands.emulateReducedMotion("reduce");
  for (const scheme of ["light", "dark"] as const) {
    await commands.emulateColorScheme(scheme);
    await waitFor(() => expect(matchMedia(`(prefers-color-scheme: ${scheme})`).matches).toBe(true));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await page.screenshot({ path: `${shots}/commands-${width}-${name}-${scheme}.png` });
  }
}

it.skipIf(!touch)("keeps several commands visible when the keyboard pans before the shell moves", async () => {
  const viewport = Object.assign(new EventTarget(), { height: 420, offsetTop: 0, scale: 1 });
  vi.stubGlobal("visualViewport", viewport);
  const dispose = installVisualViewport();
  // Allow the shell's animation frame and the resulting ResizeObserver delivery.
  const settled = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  try {
    const { input, fill } = mount({}, true);
    const shell = input.closest(".app-shell")!;
    await settled();
    expect(shell.getBoundingClientRect().height).toBe(420);
    await fill("/");
    const list = await screen.findByRole("listbox", { name: "Commands" });
    await settled();
    // The composer moves without resizing. No second resize follows the pan.
    viewport.offsetTop = 320;
    viewport.dispatchEvent(new Event("resize"));
    expect(shell.getBoundingClientRect().top).toBe(0);
    await settled();
    expect(shell.getBoundingClientRect().top).toBe(320);
    const bounds = list.getBoundingClientRect();
    expect(bounds.height).toBeGreaterThanOrEqual(3 * 49);
    expect(bounds.top).toBeGreaterThan(input.closest(".thread-viewport")!.getBoundingClientRect().top);
    expect(within(list).getAllByRole("option").filter(row => {
      const box = row.getBoundingClientRect();
      return box.top >= bounds.top && box.bottom <= bounds.bottom;
    }).length).toBeGreaterThanOrEqual(3);
    viewport.offsetTop = 0;
    viewport.dispatchEvent(new Event("scroll"));
    await settled();
    expect(shell.getBoundingClientRect().top).toBe(0);
    expect(list.getBoundingClientRect().height).toBeCloseTo(bounds.height);
    await capture("keyboard");
    viewport.height = 500;
    viewport.dispatchEvent(new Event("resize"));
    await waitFor(() => expect(list.getBoundingClientRect().height).toBeGreaterThan(bounds.height));
  } finally {
    dispose();
    vi.unstubAllGlobals();
  }
});

it("selects a route inline with Enter or a real tap, retains the prompt, and offers exact Undo", async () => {
  const { input, store, fill, update } = mount();
  const status = screen.getByRole("status");
  expect(status).toBeEmptyDOMElement();
  await fill("Plan a garden\n/");
  const list = await screen.findByRole("listbox", { name: "Commands" });
  expect(list.getBoundingClientRect().top).toBeGreaterThan(0);
  expect(list.getBoundingClientRect().bottom).toBeLessThan(input.getBoundingClientRect().top);
  expect(input).toHaveAttribute("aria-controls", list.id);
  for (const row of screen.getAllByRole("option")) expect(row.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
  expect(screen.getByRole("option", { name: /Reference conversation/u })).toHaveTextContent("/reference");
  await capture("list");
  // Model the available height above a raised keyboard, not an OS keyboard.
  const surround = screen.getByTestId("composer-surround");
  surround.style.minHeight = "440px";
  surround.style.setProperty("--app-viewport-height", "440px");
  await waitFor(() => expect(list).toHaveAttribute("data-overflow-end", "true"));
  expect(list.getBoundingClientRect().top).toBeGreaterThan(0);
  await capture("list-reduced-height");
  list.scrollTop = list.scrollHeight;
  await waitFor(() => expect(list).toHaveAttribute("data-overflow-end", "false"));
  list.scrollTop = 0;
  surround.style.minHeight = "100dvh";
  surround.style.removeProperty("--app-viewport-height");
  await waitFor(() => expect(list).toHaveAttribute("data-overflow-end", "true"));
  store.ensureProviderCatalog.mockClear();
  await userEvent.keyboard("model{Enter}son");
  const option = await screen.findByRole("option", { name: /Sonnet/u });
  expect(option).toHaveTextContent("Resets effort and context window");
  expect(store.ensureProviderCatalog).toHaveBeenCalledTimes(1);
  expect(input).toHaveAttribute("aria-activedescendant", option.id);
  expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  expect(store.setModel).not.toHaveBeenCalled();
  await capture("model");
  if (shots) {
    for (const theme of ["ocean", "plum", "terracotta"]) {
      document.documentElement.dataset.consoleTheme = theme;
      try { await capture(`model-${theme}`); }
      finally { delete document.documentElement.dataset.consoleTheme; }
    }
  }
  if (touch) await commands.tapSuggestion();
  else await userEvent.keyboard("{Enter}");
  expect(store.setModel).toHaveBeenCalledWith(second);
  expect(composerValue(input)).toBe("Plan a garden");
  expect(input).toHaveFocus();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(screen.getByRole("button", { name: "Model and reasoning effort" })).toHaveTextContent(/Sonnet/u);
  expect(status).toBeInTheDocument();
  expect(status).toHaveTextContent("Model: Sonnet · effort and context window reset");
  await capture("confirmation");
  const undo = screen.getByRole("button", { name: "Undo" });
  expect(undo.getBoundingClientRect().height).toBe(touch ? 44 : 28);
  // A tinted note of its own, above the field and no taller than before.
  const note = status.closest(".composer-route-feedback")!;
  expect(getComputedStyle(note).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
  expect(note.getBoundingClientRect().height).toBe(28);
  expect(note.getBoundingClientRect().bottom).toBeLessThanOrEqual(input.getBoundingClientRect().top);
  if (shots) {
    await userEvent.hover(undo);
    await capture("undo-hover");
    await commands.parkPointer();
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    expect(undo).toHaveFocus();
    await capture("undo-focus");
  }
  await userEvent.click(undo);
  expect(store.restoreRunOverride).toHaveBeenCalledWith(previous);
  expect(input).toHaveFocus();
  await fill("See @plant");
  expect(await screen.findByRole("option", { name: /Planting calendar.*GARDEN/u })).toBeVisible();
  await capture("reference");
  await userEvent.keyboard("{Enter}");
  expect(composerValue(input)).toBe(`See web:${reference.id} `);
  expect(composerEditor(input).getSelection().start).toBe(composerValue(input).length);
  expect(input.querySelector(".composer-reference")).toHaveTextContent(reference.title);
  update({ selectedThread: { ...selected, runState: { status: "running", id: "turn" } } });
  await fill("/effort hi");
  expect(await screen.findByRole("option", { name: /High/u })).toHaveAttribute("aria-disabled", "true");
  expect(screen.getByText("Available after this response")).toHaveClass("composer-trigger-notice");
  expect(screen.getByRole("option")).toHaveTextContent("Sonnet");
  await capture("effort-disabled");
  await userEvent.keyboard("{Enter}");
  expect(store.setEffort).not.toHaveBeenCalled();
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it("keeps the active model through a catalog refresh and backs out before mobile navigation", async () => {
  const { fill, input, store, update } = mount();
  await fill("/model son");
  await screen.findByRole("option", { name: /Sonnet/u });
  update({ catalogByProvider: { sample: { status: "loaded", models: [{ id: "son", name: "Son", provider: "sample" }] } } });
  expect(screen.getByRole("option", { name: /Sonnet/u })).toHaveAttribute("aria-selected", "true");
  const navigation = vi.fn();
  window.addEventListener("keydown", navigation);
  try { await userEvent.keyboard("{Escape}"); expect(screen.queryByRole("listbox")).toBeNull(); }
  finally { window.removeEventListener("keydown", navigation); }
  expect(navigation).not.toHaveBeenCalled();
  expect(store.setModel).not.toHaveBeenCalled();
  expect(composerValue(input)).toBe("/model son");
  await fill("/path");
  await userEvent.keyboard("{Escape}{Control>}{Enter}{/Control}");
  await waitFor(() => expect(store.sendSubmission).toHaveBeenCalledWith(expect.objectContaining({ text: "/path" }), expect.any(Function)));
});

it("does not substitute unsupported reasoning and uses the selected model’s exact ladder", async () => {
  const { store, fill } = mount();
  await fill("/effort maximum");
  expect(await screen.findByText("No effort level matches “maximum”")).toBeVisible();
  await userEvent.keyboard("{Enter}");
  expect(store.setEffort).not.toHaveBeenCalled();
  await fill("/effort hi");
  if (touch) await commands.tapSuggestion();
  else await userEvent.keyboard("{Enter}");
  expect(store.setEffort).toHaveBeenCalledWith("high");
  expect(screen.getByRole("status")).toHaveTextContent("Effort: High");
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it("opens commands from tools and routes window, reset, new and stop without a submission", async () => {
  const { input, fill, store, update } = mount();
  await userEvent.click(screen.getByRole("button", { name: "Add files and tools" }));
  const command = await screen.findByRole("menuitem", { name: "Commands" });
  expect(screen.queryByRole("separator")).toBeNull();
  await capture("tools");
  await userEvent.click(command);
  expect(await screen.findByRole("listbox", { name: "Commands" })).toBeVisible();
  await waitFor(() => expect(input).toHaveFocus());
  expect(composerValue(input)).toBe("/");
  await userEvent.keyboard("model son");
  expect(screen.getByRole("option")).toHaveTextContent("Sonnet");
  await userEvent.keyboard("{Escape}");
  await fill("");
  await fill("/window st");
  await userEvent.keyboard("{Enter}");
  expect(store.setContext1M).toHaveBeenCalledWith(false);
  await fill("/reset");
  await userEvent.keyboard("{Enter}");
  expect(store.resetRunOverride).toHaveBeenCalledOnce();
  update({ creatingThread: true });
  await fill("/new");
  expect(screen.getByRole("option", { name: /New conversation/u })).toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Enter}");
  expect(store.createThread).not.toHaveBeenCalled();
  expect(composerValue(input)).toBe("/new");
  update({ creatingThread: false });
  await userEvent.keyboard("{Enter}");
  expect(store.createThread).toHaveBeenCalledOnce();
  update({ selectedThread: { ...selected, runState: { id: "busy", status: "running" } } });
  await fill("/model son");
  await userEvent.keyboard("{Enter}");
  expect(store.setModel).not.toHaveBeenCalled();
  await fill("/stop");
  await userEvent.keyboard("{Enter}");
  expect(store.cancelTurn).toHaveBeenCalledWith("user-stop");
  expect(composerValue(input)).toBe("");
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it.each(["co", "con", "cont", "conte", "contex", "context", "compact"])("reuses the context display for /%s", async command => {
  vi.mocked(api.compactThread).mockResolvedValue({ status: "succeeded", operationId: "summary", trigger: "manual" });
  const { fill, store } = mount();
  await fill(`/${command}`);
  await userEvent.keyboard("{Enter}");
  const dialog = await screen.findByRole("dialog", { name: "Context usage" });
  expect(dialog).toBeVisible();
  if (command === "compact") {
    expect(await within(dialog).findByRole("status")).toHaveTextContent("Compacted.");
    expect(api.compactThread).toHaveBeenCalledExactlyOnceWith(selected.id);
  } else expect(api.compactThread).not.toHaveBeenCalled();
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it("inserts local references and skills and opens Browse from /skill", async () => {
  const { input, fill, store } = mount();
  await fill("/reference");
  await userEvent.keyboard("{Enter}calendar{Enter}");
  expect(composerValue(input)).toBe(`web:${reference.id} `);
  await fill("Use $pl");
  await userEvent.keyboard("{Enter}");
  expect(composerValue(input)).toBe("Use $plan ");
  await fill("/skill");
  await userEvent.keyboard("{Enter}");
  expect(await screen.findByRole("dialog", { name: "Skills" })).toBeVisible();
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it("does not execute pasted, restored or programmatic commands", async () => {
  const { input, store } = mount();
  input.focus();
  composerEditor(input).setText("/new");
  await waitFor(() => expect(composerValue(input)).toBe("/new"));
  await userEvent.keyboard("{Enter}notes");
  composerEditor(input).setSelection({ start: 4, end: 4 });
  await userEvent.keyboard("{Enter}");
  expect(store.createThread).not.toHaveBeenCalled();
  const data = new DataTransfer();
  data.setData("text/plain", "/new");
  input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  await waitFor(() => expect(composerValue(input)).toContain("/new"));
  expect(screen.queryByRole("listbox")).toBeNull();
  await userEvent.keyboard("{Enter}");
  expect(store.createThread).not.toHaveBeenCalled();
  const editor = composerEditor(input);
  editor.replaceRange({ start: 0, end: editor.text.length }, "/new");
  await userEvent.keyboard("{Enter}");
  expect(store.createThread).not.toHaveBeenCalled();
  expect(store.sendSubmission).not.toHaveBeenCalled();
});


it.skipIf(!navigator.userAgent.includes("Chrome"))("does not confirm a command during Chromium IME composition", async () => {
  const { input, store, fill } = mount();
  await fill("/ne");
  await screen.findByRole("listbox");
  await commands.composeMessage("w", false);
  await waitFor(() => expect(composerEditor(input).composing).toBe(true));
  expect(screen.queryByRole("listbox")).toBeNull();
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await commands.composeMessage("w", true);
  expect(store.createThread).not.toHaveBeenCalled();
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it("retains both sides of the caret and invalidates Undo on another route change", async () => {
  const { input, store, fill, update } = mount();
  await fill("Draft\n next line");
  composerEditor(input).setSelection({ start: 6, end: 6 });
  await userEvent.keyboard("/model son{Enter}");
  expect(store.setModel).toHaveBeenCalledWith(second);
  expect(composerValue(input)).toBe("Draft\n next line");
  expect(composerEditor(input).getSelection()).toMatchObject({ start: 6, end: 6 });
  expect(screen.getByRole("button", { name: "Undo" })).toBeVisible();
  update({ runOverrideRevision: 2, effort: "low" });
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
});

it("invalidates Undo on externally updated overrides without a local write", async () => {
  const { fill, update } = mount();
  await fill("/effort hi");
  await userEvent.keyboard("{Enter}");
  expect(screen.getByRole("button", { name: "Undo" })).toBeVisible();
  update({ runOverride: { ...previous, effort: "low" }, effort: "low" });
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
});

it("handles software-keyboard Enter and skips disabled actions", async () => {
  const { input, store, fill } = mount({ selectedThread: { ...selected, runState: { id: "busy", status: "running" } } });
  await fill("/");
  const highlighted = () => document.getElementById(input.getAttribute("aria-activedescendant")!);
  expect(highlighted()).toHaveTextContent("Context usage");
  await userEvent.keyboard("{ArrowDown}");
  expect(highlighted()).toHaveTextContent("Stop response");
  input.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertParagraph", bubbles: true, cancelable: true }));
  expect(store.cancelTurn).toHaveBeenCalledExactlyOnceWith("user-stop");
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it("leaves short @ prose literal and ends a conversation query at whitespace", async () => {
  const meeting = thread("10abcdee-0000-4000-8000-111111111111", "garden", { title: "Meeting notes" });
  const { fill, input, store } = mount({ threads: [selected, meeting] });
  await fill("cc @me");
  expect(screen.getByRole("option", { name: /Meeting notes/u })).toHaveAttribute("aria-selected", "false");
  await userEvent.keyboard("{Enter}");
  expect(composerValue(input)).toBe("cc @me\n");
  await fill("ping @alice");
  await userEvent.keyboard(" ");
  expect(screen.queryByRole("listbox")).toBeNull();
  await userEvent.keyboard("and bob");
  expect(screen.queryByRole("listbox")).toBeNull();
  await fill("meet @10");
  expect(screen.queryByRole("option")).toBeNull();
  await userEvent.keyboard("{Enter}");
  expect(composerValue(input)).toBe("meet @10\n");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await waitFor(() => expect(store.sendSubmission).toHaveBeenCalledWith(expect.objectContaining({ text: "meet @10" }), expect.any(Function)));
});

it("requires a deliberate pick for weak @ and slash matches", async () => {
  const { fill, input, store } = mount();
  await fill("@calendar");
  expect(screen.getByRole("option")).toHaveAttribute("aria-selected", "false");
  await userEvent.keyboard("{ArrowDown}{Enter}");
  expect(composerValue(input)).toBe(`web:${reference.id} `);
  await fill("/no");
  expect(screen.getByRole("option", { name: /New conversation/u })).toHaveAttribute("aria-selected", "false");
  await userEvent.keyboard("{Enter}");
  expect(store.createThread).not.toHaveBeenCalled();
  expect(composerValue(input)).toBe("/no\n");
  await fill("/zzzzz");
  expect(screen.queryByRole("listbox")).toBeNull();
});

it.each(["/effort is all you need", "/model zzzzz is prose"])("does not block a literal %s", async text => {
  const { input, fill, store } = mount();
  await fill(text);
  expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
  await userEvent.keyboard("{Enter}");
  expect(composerValue(input)).toBe(`${text}\n`);
  await fill(text);
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await waitFor(() => expect(store.sendSubmission).toHaveBeenCalledWith(expect.objectContaining({ text }), expect.any(Function)));
  expect(store.setEffort).not.toHaveBeenCalled();
  expect(store.setModel).not.toHaveBeenCalled();
});

it("keeps dismissal through typing until the slash is removed, including outside taps", async () => {
  const { input, fill, store } = mount();
  await fill("/model son");
  expect(screen.getByRole("listbox")).toBeVisible();
  if (touch) await commands.tapOutsideComposer();
  else fireEvent.pointerDown(screen.getByTestId("composer-surround"));
  await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  input.focus();
  composerEditor(input).setSelection({ start: 10, end: 10 });
  await userEvent.keyboard("n");
  expect(screen.queryByRole("listbox")).toBeNull();
  await fill("");
  await fill("/model s");
  expect(screen.getByRole("listbox")).toBeVisible();
  await userEvent.keyboard("{Escape}on{Enter}");
  expect(store.setModel).not.toHaveBeenCalled();
  expect(composerValue(input)).toBe("/model son\n");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await waitFor(() => expect(store.sendSubmission).toHaveBeenCalledWith(expect.objectContaining({ text: "/model son" }), expect.any(Function)));
});

it("accepts with Tab and backs out of an empty argument with Backspace", async () => {
  const { input, fill, store } = mount();
  await fill("/model");
  await userEvent.keyboard("{Tab}");
  expect(screen.getByRole("listbox")).toHaveAccessibleName("Models");
  await userEvent.keyboard("{Backspace}");
  expect(await screen.findByRole("listbox", { name: "Commands" })).toBeVisible();
  await userEvent.keyboard("{Tab}son{Tab}");
  expect(store.setModel).toHaveBeenCalledExactlyOnceWith(second);
  expect(input).toHaveFocus();
});

it("offers commands without an unavailable-attachments warning when uploads are off", async () => {
  mount({ selectedThread: { ...selected, canUpload: false } });
  await userEvent.click(screen.getByRole("button", { name: "Add files and tools" }));
  expect(await screen.findByRole("menuitem", { name: "Commands" })).toBeVisible();
  expect(screen.queryByRole("menuitem", { name: "Upload files" })).toBeNull();
  expect(screen.queryByText("Attachments are unavailable in this conversation.")).toBeNull();
});

it.each(["/model son", "@plant"])("never activates %s restored by history", async text => {
  const { input, fill, store } = mount();
  await fill(text);
  await userEvent.keyboard("{Enter}");
  expect(composerValue(input)).not.toBe(text);
  await userEvent.keyboard("{Control>}z{/Control}");
  expect(composerValue(input)).toBe(text);
  expect(screen.queryByRole("listbox")).toBeNull();
  await userEvent.keyboard("{Enter}");
  expect(composerValue(input)).toBe(`${text}\n`);
  expect(store.setModel).toHaveBeenCalledTimes(text.startsWith("/") ? 1 : 0);
});

it("keeps a pasted command inert through typing and undo, and a programmatic argument too", async () => {
  const access = permissions();
  const { input, fill, store } = mount(access);
  input.focus();
  const data = new DataTransfer();
  data.setData("text/plain", "/computer on");
  input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  await waitFor(() => expect(composerValue(input)).toBe("/computer on"));
  expect(screen.queryByRole("listbox")).toBeNull();
  // Start a new history step, then type and undo it.
  await new Promise(resolve => setTimeout(resolve, 600));
  await userEvent.keyboard("x");
  expect(composerValue(input)).toBe("/computer onx");
  await userEvent.keyboard("{Control>}z{/Control}");
  await waitFor(() => expect(composerValue(input)).toBe("/computer on"));
  expect(screen.queryByRole("listbox")).toBeNull();
  await userEvent.keyboard("{Enter}");
  expect(access.computerChoice.choose).not.toHaveBeenCalled();
  // Any replacement that isn't a clipboard paste leaves an armed command inert.
  await fill("/computer ");
  expect(await screen.findByRole("listbox", { name: "Desktop control" })).toBeVisible();
  const editor = composerEditor(input);
  act(() => { editor.replaceRange({ start: 10, end: 10 }, "on"); });
  await waitFor(() => expect(composerValue(input)).toBe("/computer on"));
  expect(screen.queryByRole("listbox")).toBeNull();
  await userEvent.keyboard("{Enter}");
  expect(access.computerChoice.choose).not.toHaveBeenCalled();
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it("keeps a pasted command inert when it replaces the whole selected command at once", async () => {
  const access = permissions();
  const { input, fill, store } = mount(access);
  await fill("/computer  off");
  expect(await screen.findByRole("listbox", { name: "Desktop control" })).toBeVisible();
  const editor = composerEditor(input);
  const data = new DataTransfer();
  data.setData("text/plain", "/computer on");
  // Select and paste before React renders the new selection.
  act(() => {
    editor.setSelection({ start: 0, end: 14 });
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await waitFor(() => expect(composerValue(input)).toBe("/computer on"));
  expect(screen.queryByRole("listbox")).toBeNull();
  await userEvent.keyboard("{Enter}");
  expect(access.computerChoice.choose).not.toHaveBeenCalled();
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it.each(["/model son", "@plant"])("does not activate %s restored by redo", async text => {
  const { input, fill, store } = mount();
  await fill(text);
  await userEvent.keyboard("{Control>}z{Shift>}z{/Shift}{/Control}");
  await waitFor(() => expect(composerValue(input)).toBe(text));
  expect(screen.queryByRole("listbox")).toBeNull();
  await userEvent.keyboard("{Enter}");
  expect(composerValue(input)).toBe(`${text}\n`);
  expect(store.setModel).not.toHaveBeenCalled();
});

// Android readDOMChange synthesizes Enter for the extra native block even
// when the single-block schema cannot parse it into the document.
it.skipIf(!navigator.userAgent.includes("Android")).each(["notes", "/model son"])("turns a native block mutation after %s into one break, not a confirmation", async text => {
  const { input, fill, store } = mount();
  await fill(text);
  if (text.startsWith("/")) expect(screen.getByRole("listbox")).toBeVisible();
  const options = { bubbles: true, cancelable: true, key: "Enter", keyCode: 13 };
  input.dispatchEvent(new KeyboardEvent("keydown", options));
  const block = document.createElement("div");
  block.append(document.createElement("br"));
  input.append(block);
  document.getSelection()?.collapse(block, 0);
  await waitFor(() => expect(composerValue(input)).toBe(`${text}\n`));
  input.dispatchEvent(new KeyboardEvent("keyup", options));
  expect(composerValue(input)).toBe(`${text}\n`);
  expect(store.setModel).not.toHaveBeenCalled();
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it("filters from a tools slash inserted at the caret without replacing the draft", async () => {
  const { input, fill, store } = mount();
  await fill("North bed");
  composerEditor(input).setSelection({ start: 5, end: 5 });
  await userEvent.click(screen.getByRole("button", { name: "Add files and tools" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Commands" }));
  await screen.findByRole("listbox", { name: "Commands" });
  expect(composerValue(input)).toBe("North/ bed");
  await userEvent.keyboard("effort hi{Enter}");
  expect(store.setEffort).toHaveBeenCalledWith("high");
  expect(composerValue(input)).toBe("North bed");
});

// Typing can arrive before the closing menu's next frame. The editor must own
// focus, after the slash, by the end of the click itself, not when the menu
// unmounts and returns focus.
it("focuses the editor after the tools slash within the Commands click", async () => {
  const { input, fill, store } = mount();
  await fill("North bed");
  composerEditor(input).setSelection({ start: 5, end: 5 });
  if (touch) await commands.tapComposerTool("trigger");
  else await userEvent.click(screen.getByRole("button", { name: "Add files and tools" }));
  const item = await screen.findByRole("menuitem", { name: "Commands" });
  const settled: { focused: Element | null; caret: unknown }[] = [];
  // Window bubble listeners run after React's root listener for the same click.
  const record = () => settled.push({ focused: document.activeElement, caret: composerEditor(input).getSelection() });
  window.addEventListener("click", record);
  try {
    if (touch) await commands.tapComposerTool("commands");
    else await userEvent.click(item);
  } finally {
    window.removeEventListener("click", record);
  }
  expect(settled).toEqual([{ focused: input, caret: expect.objectContaining({ start: 6, end: 6 }) }]);
  await screen.findByRole("listbox", { name: "Commands" });
  await userEvent.keyboard("effort hi{Enter}");
  expect(store.setEffort).toHaveBeenCalledWith("high");
  expect(composerValue(input)).toBe("North bed");
});

it("opens commands from a slash typed mid-sentence and removes only its token", async () => {
  vi.mocked(api.compactThread).mockResolvedValue({ status: "succeeded", operationId: "summary", trigger: "manual" });
  const { input, fill, store } = mount();
  await fill("Please summarise ");
  await userEvent.keyboard("/comp");
  const list = await screen.findByRole("listbox", { name: "Commands" });
  expect(within(list).getByRole("option", { selected: true })).toHaveTextContent("Compact context");
  expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
  await capture("inline-slash");
  await userEvent.keyboard("{Enter}");
  expect(composerValue(input)).toBe("Please summarise ");
  expect(composerEditor(input).getSelection()).toMatchObject({ start: 17, end: 17 });
  expect(await screen.findByRole("dialog", { name: "Context usage" })).toBeVisible();
  await waitFor(() => expect(api.compactThread).toHaveBeenCalledExactlyOnceWith(selected.id));
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it("drills into an inline command's argument and keeps the prose on both sides", async () => {
  const { input, fill, store } = mount();
  await fill("Plan the beds  today");
  composerEditor(input).setSelection({ start: 14, end: 14 });
  await userEvent.keyboard("/mod");
  expect(await screen.findByRole("option", { selected: true })).toHaveTextContent("Choose model");
  await userEvent.keyboard("{Enter}");
  expect(composerValue(input)).toBe("Plan the beds /model  today");
  expect(screen.getByRole("listbox")).toHaveAccessibleName("Models");
  await userEvent.keyboard("son");
  expect(screen.getByRole("option", { selected: true })).toHaveTextContent("Sonnet");
  await userEvent.keyboard("{Enter}");
  expect(store.setModel).toHaveBeenCalledExactlyOnceWith(second);
  expect(composerValue(input)).toBe("Plan the beds  today");
  expect(composerEditor(input).getSelection()).toMatchObject({ start: 14, end: 14 });
  expect(screen.queryByRole("listbox")).toBeNull();
});

it("keeps a dismissed inline slash literal and sends it", async () => {
  const { input, fill, store } = mount();
  await fill("Water the ");
  await userEvent.keyboard("/co");
  expect(await screen.findByRole("listbox", { name: "Commands" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(composerValue(input)).toBe("Water the /co");
  await userEvent.keyboard("mpost");
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await waitFor(() => expect(store.sendSubmission).toHaveBeenCalledWith(expect.objectContaining({ text: "Water the /compost" }), expect.any(Function)));
  expect(api.compactThread).not.toHaveBeenCalled();
});

it("shows nothing for an unmatched inline token and leaves Enter to the editor", async () => {
  const { input, fill, store } = mount();
  await fill("Clear out ");
  await userEvent.keyboard("/tmp");
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
  await userEvent.keyboard("{Enter}");
  expect(composerValue(input)).toBe("Clear out /tmp\n");
  // Editing another line releases the token: returning to “/t” stays quiet.
  const editor = composerEditor(input);
  editor.setSelection({ start: 12, end: 12 });
  await new Promise(resolve => requestAnimationFrame(resolve));
  expect(screen.queryByRole("listbox")).toBeNull();
  editor.setSelection({ start: 15, end: 15 });
  await userEvent.keyboard("{Backspace}{Control>}{Enter}{/Control}");
  await waitFor(() => expect(store.sendSubmission).toHaveBeenCalledWith(expect.objectContaining({ text: "Clear out /tmp" }), expect.any(Function)));
});

it.each([["and", "/or"], ["See https:", "//example.test"], ["Open src", "/a/b"], ["About 1", "/2"], ["Run `ls ", "/comp"]])("does not open commands for %s%s", async (before, typed) => {
  const { fill, store } = mount();
  await fill(before);
  await userEvent.keyboard(typed);
  expect(screen.queryByRole("listbox")).toBeNull();
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await waitFor(() => expect(store.sendSubmission).toHaveBeenCalledWith(expect.objectContaining({ text: before + typed }), expect.any(Function)));
});

it("never arms an inline slash from paste or redo", async () => {
  const { input, fill, store } = mount();
  await fill("Plan beds ");
  const data = new DataTransfer();
  data.setData("text/plain", "/compact");
  input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  await waitFor(() => expect(composerValue(input)).toBe("Plan beds /compact"));
  expect(screen.queryByRole("listbox")).toBeNull();
  await fill("Plan beds ");
  await userEvent.keyboard("/comp");
  expect(await screen.findByRole("listbox")).toBeVisible();
  await userEvent.keyboard("{Control>}z{/Control}");
  await waitFor(() => expect(composerValue(input)).not.toBe("Plan beds /comp"));
  await userEvent.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
  await waitFor(() => expect(composerValue(input)).toBe("Plan beds /comp"));
  expect(screen.queryByRole("listbox")).toBeNull();
  await userEvent.keyboard("{Enter}");
  expect(composerValue(input)).toBe("Plan beds /comp\n");
  expect(api.compactThread).not.toHaveBeenCalled();
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it("lists other conversations by recency, reserving their IDs for tooltips", async () => {
  const current = { ...selected, id: "bbbbbbbb-1111-4000-8000-222222222222" };
  const recent = thread("cccccccc-2222-4000-8000-333333333333", "garden", { title: "Seed catalog", updatedAt: "2027-01-02T10:00:00Z" });
  const { fill } = mount({ selectedThread: current, selectedThreadId: current.id, threads: [reference, current, recent] });
  await fill("@");
  const options = screen.getAllByRole("option");
  expect(options).toHaveLength(2);
  expect(options[0]).toHaveTextContent("Seed catalog");
  expect(options[0]).toHaveTextContent("GARDEN ·");
  expect(options[0]).not.toHaveTextContent(recent.id);
  expect(screen.getByTitle(`web:${recent.id}`)).toBeVisible();
});

it("pauses the remaining Undo time across hover and focus", async () => {
  const { fill, input } = mount();
  await fill("/effort hi");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    fireEvent(input, new InputEvent("beforeinput", { inputType: "insertParagraph", bubbles: true, cancelable: true }));
    const undo = screen.getByRole("button", { name: "Undo" });
    const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
    advance(3000);
    fireEvent.pointerOver(undo, { pointerType: "mouse" });
    advance(9000);
    expect(undo).toBeInTheDocument();
    act(() => undo.focus());
    fireEvent.pointerOut(undo, { pointerType: "mouse" });
    advance(9000);
    expect(undo).toBeInTheDocument();
    act(() => undo.blur());
    advance(4999);
    expect(undo).toBeInTheDocument();
    advance(1);
    expect(undo).not.toBeInTheDocument();
  } finally { vi.useRealTimers(); }
});

it("distinguishes no matches, supported choices, skills and running commands", async () => {
  const { fill, update } = mount();
  await fill("/effort ");
  expect(screen.getByText("Current")).toBeVisible();
  await capture("effort");
  await fill("/effort xyz");
  expect(screen.getByText("No effort level matches “xyz”")).toBeVisible();
  await capture("effort-unsupported");
  await fill("/window ");
  expect(screen.getByRole("listbox")).toHaveAccessibleName("Context window");
  await capture("window");
  await fill("/zzz");
  expect(screen.queryByRole("listbox")).toBeNull();
  await capture("no-command");
  await fill("@zzz");
  expect(screen.getByText("No matching conversations")).toBeVisible();
  await capture("no-conversation");
  await fill("/model zzz");
  expect(screen.getByText("No model matches “zzz”")).toBeVisible();
  await capture("no-model");
  await fill("$");
  expect(screen.getByRole("listbox")).toHaveAccessibleName("Skills");
  await capture("skills");
  update({ selectedThread: { ...selected, runState: { id: "turn", status: "running" } } });
  await fill("/");
  const list = screen.getByRole("listbox");
  expect(screen.getByRole("option", { name: /Stop response/u })).toHaveAttribute("aria-disabled", "false");
  expect(screen.getAllByRole("option")).toHaveLength(17);
  expect(screen.getByText("Available after this response")).toHaveClass("composer-trigger-notice");
  expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
  expect(list).toHaveAttribute("data-overflow-end", "true");
  expect(document.querySelector(".composer-actions .model-selector__model-name")!.clientWidth).toBeGreaterThanOrEqual(28);
  await capture("list-running");
});

it("renders a loading catalog with an unavailable choice and wraps a long confirmation", async () => {
  const label = "Canopy · Extended reasoning for landscape and garden planning";
  const catalog = [
    { id: "canopy", name: label, provider: "sample", providerLabel: "Garden" },
    { id: "retired", name: "Orchard", provider: "sample", providerLabel: "Garden" },
  ];
  const { fill, update } = mount({ catalogByProvider: { sample: { status: "loading", models: catalog } } });
  await fill("/model ");
  expect(screen.getByText("Loading models…")).toBeVisible();
  expect(screen.getByText("Current")).toBeVisible();
  expect(screen.getByRole("option", { name: /Orchard/u })).toHaveAttribute("aria-disabled", "true");
  await capture("model-catalog");
  await fill("/model canopy");
  await userEvent.keyboard("{Enter}");
  expect(screen.getByRole("status")).toHaveTextContent(label);
  await capture("confirmation-long");
  update({ modelOptions: [second] });
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  await capture("confirmation-no-undo");
});

it("anchors Open above staged content and the confirmation", async () => {
  vi.mocked(api.deleteUpload).mockResolvedValue(undefined);
  vi.mocked(api.createUpload).mockResolvedValue(attachment("garden", { name: "Beds.md", contentType: "text/markdown" }));
  vi.mocked(uploadContent).mockImplementation(async value => ({ ...value, uploaded: true }));
  const { input, fill } = mount();
  const composer = runtime.thread.composer;
  await act(async () => {
    await composer.addAttachment(new File(["Plan"], "Beds.md", { type: "text/markdown" }));
    composer.setQuote({ messageId: "garden", text: "Leave room for herbs by the path." });
  });
  await fill(`See web:${reference.id}\n/effort high`);
  await userEvent.keyboard("{Enter}");
  await userEvent.click(await within(input).findByText(reference.title));
  const open = await screen.findByRole("button", { name: `Open ${reference.title}` });
  const root = input.closest(".composer-root")!;
  expect(open.offsetParent).toBe(root);
  expect(open.getBoundingClientRect().bottom).toBeLessThan(root.getBoundingClientRect().top);
  expect(screen.getByRole("button", { name: "Undo" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Remove quote" })).toBeVisible();
  expect(screen.getByText("Beds.md")).toBeVisible();
  await capture("open-staged");
});

it("truncates a long title and wraps a reference without widening the draft", async () => {
  const title = "Spring and summer planting plan for the northern garden and the courtyard";
  const { input, fill } = mount({ resolveThreadReference: (id: string) => id === reference.id ? { id, title } : undefined });
  await fill(`For the north bed, see web:${reference.id} and web:dddddddd-3333-4000-8000-444444444444.`);
  const chip = await within(input).findByText(title);
  expect(chip.scrollWidth).toBeGreaterThan(chip.clientWidth);
  expect(input.scrollWidth).toBeLessThanOrEqual(input.clientWidth);
  expect(within(input).getByText("Conversation dddddddd")).toBeVisible();
  await capture("wrap");
});

it.each(["/model zzzzz", "/effort xyz", "/window other", "/reference zzz"])("keeps unmatched %s pending until explicitly dismissed", async text => {
  const { fill, input, store } = mount();
  await fill(text);
  const send = screen.getByRole("button", { name: "Send message" });
  expect(send).toBeDisabled();
  await userEvent.keyboard("{Enter}{Control>}{Enter}{/Control}");
  expect(composerValue(input)).toBe(text);
  expect(store.sendSubmission).not.toHaveBeenCalled();
  expect(store.setModel).not.toHaveBeenCalled();
  expect(store.setEffort).not.toHaveBeenCalled();
  await userEvent.keyboard("{Escape}");
  expect(send).toBeEnabled();
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await waitFor(() => expect(store.sendSubmission).toHaveBeenCalledWith(expect.objectContaining({ text }), expect.any(Function)));
});

it.each(["model", "effort", "window"])("opens /%s on Current without changing settings on a second Enter", async command => {
  const { input, fill, store } = mount();
  await fill(`/${command}`);
  await userEvent.keyboard("{Enter}");
  expect(screen.getByRole("option", { selected: true })).toHaveTextContent("Current");
  await userEvent.keyboard("{Enter}");
  expect(composerValue(input)).toBe("");
  expect(store.setModel).not.toHaveBeenCalled();
  expect(store.setEffort).not.toHaveBeenCalled();
  expect(store.setContext1M).not.toHaveBeenCalled();
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it("does not mark a command literal on an app switch or keyboard Done blur", async () => {
  const { input, fill } = mount();
  await fill("/model son");
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  try {
    fireEvent.focusOut(input, { relatedTarget: null });
    expect(screen.getByRole("listbox")).toBeVisible();
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    focus.mockReturnValue(true);
    input.blur();
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  } finally { focus.mockRestore(); }
  input.focus();
  composerEditor(input).setSelection({ start: 10, end: 10 });
  await userEvent.keyboard("net");
  expect(screen.getByRole("option", { selected: true })).toHaveTextContent("Sonnet");
  expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
});

it.each(["Escape", "outside"])("removes only the empty tools slash on %s", async gesture => {
  const { input, fill } = mount();
  await fill("North bed");
  composerEditor(input).setSelection({ start: 5, end: 5 });
  await userEvent.click(screen.getByRole("button", { name: "Add files and tools" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Commands" }));
  await screen.findByRole("listbox");
  await waitFor(() => expect(input).toHaveFocus());
  await waitFor(() => expect(document.querySelector(".attachment-menu")).toBeNull());
  expect(composerValue(input)).toBe("North/ bed");
  if (gesture === "Escape") await userEvent.keyboard("{Escape}");
  else if (touch) await commands.tapOutsideComposer();
  else fireEvent.pointerDown(screen.getByTestId("composer-surround"));
  await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  expect(composerValue(input)).toBe("North bed");
});

it("tracks the actual tools slash after a chip and removes any generated separator", async () => {
  const { input, fill, store } = mount();
  const raw = `web:${reference.id}`;
  await fill(`${raw} `);
  await userEvent.keyboard("{Backspace}");
  await waitFor(() => expect(composerValue(input)).toBe(raw));
  for (const keys of ["{Escape}", "effort hi{Enter}"]) {
    await userEvent.click(screen.getByRole("button", { name: "Add files and tools" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Commands" }));
    await screen.findByRole("listbox", { name: "Commands" });
    await waitFor(() => expect(input).toHaveFocus());
    await waitFor(() => expect(document.querySelector(".attachment-menu")).toBeNull());
    expect(composerValue(input)).toBe(`${raw} /`);
    await userEvent.keyboard(keys);
    expect(composerValue(input)).toBe(raw);
    expect(input.querySelector(".composer-reference")).toHaveTextContent(reference.title);
  }
  expect(store.setEffort).toHaveBeenCalledExactlyOnceWith("high");
});

it("tracks a dismissed slash through edits to an earlier line", async () => {
  const { input, fill } = mount();
  await fill("Plan\n/model son");
  await userEvent.keyboard("{Escape}");
  const editor = composerEditor(input);
  editor.setSelection({ start: 4, end: 4 });
  await userEvent.keyboard(" beds");
  editor.setSelection({ start: editor.text.length, end: editor.text.length });
  await userEvent.keyboard("net");
  expect(composerValue(input)).toBe("Plan beds\n/model sonnet");
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
});

it("rearms a freshly typed slash replacing a dismissed selection at the same offset", async () => {
  const { input, fill } = mount();
  await fill("/model son");
  await userEvent.keyboard("{Escape}");
  composerEditor(input).setSelection({ start: 0, end: 10 });
  await userEvent.keyboard("/model atlas");
  expect(screen.getByRole("listbox")).toHaveAccessibleName("Models");
  expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
});

it("restores keyboard focus to the composer after Undo", async () => {
  const { input, fill, store } = mount();
  await fill("Plan\n/effort high");
  await userEvent.keyboard("{Enter}");
  // WebKit can skip buttons in Tab order depending on platform settings.
  const undo = screen.getByRole("button", { name: "Undo" });
  act(() => undo.focus());
  expect(undo).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(store.restoreRunOverride).toHaveBeenCalledWith(previous);
  expect(input).toHaveFocus();
  await userEvent.keyboard(" beds");
  expect(composerValue(input)).toBe("Plan beds");
});

const desktop = { ...owner, browserIntentInstance: "sample", computerUse: { configured: true } };
function permissions() {
  return {
    selectedAgent: desktop,
    agentEntrySupported: true,
    browserChoice: { neutral: false, choose: vi.fn(), allowAgent: vi.fn() },
    computerChoice: { state: "default", on: false, choose: vi.fn(), reset: vi.fn() },
  };
}

it("keeps a pending choice armed when a transcript touch becomes a scroll", async () => {
  const { fill, store } = mount({}, true);
  await fill("/model son");
  const transcript = document.querySelector<HTMLElement>(".thread-viewport")!;
  if (navigator.userAgent.includes("Android")) {
    transcript.querySelector<HTMLElement>(".message-column")!.style.minHeight = "200vh";
    await waitFor(() => expect(transcript.scrollTop).toBeGreaterThan(0));
    const bottom = transcript.scrollTop;
    await commands.scrollTranscript();
    await waitFor(() => expect(transcript.scrollTop).toBeLessThan(bottom));
  } else {
    const pointer = { pointerType: "touch", pointerId: 7 };
    fireEvent.pointerDown(transcript, pointer);
    fireEvent.pointerMove(transcript, { ...pointer, clientY: 80 });
    fireEvent.pointerCancel(transcript, pointer);
    fireEvent.scroll(transcript);
  }
  expect(screen.getByRole("option", { selected: true })).toHaveTextContent("Sonnet");
  expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
  await userEvent.keyboard("{Enter}");
  expect(store.setModel).toHaveBeenCalledWith(second);
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it("confirms /browser off and auto through Agent access, even during a response", async () => {
  const access = permissions();
  access.browserChoice.neutral = true;
  const { fill, input, store, update } = mount({ ...access, selectedThread: { ...selected, runState: { id: "run", status: "running" } } });
  await fill("/browser");
  await userEvent.keyboard("{Enter}");
  expect(screen.getByRole("listbox", { name: "Browser access" })).toHaveTextContent("Stops the agent's browsing now");
  expect(screen.getByRole("option", { selected: true })).toHaveTextContent("Auto");
  expect(access.browserChoice.choose).not.toHaveBeenCalled();
  expect(screen.getByRole("listbox")).toHaveTextContent("Browser access in this chat · resets when you reload");
  expect(screen.getByRole("listbox")).toHaveTextContent("sign‑ins");
  await capture("browser");
  await userEvent.keyboard("of{Enter}");
  expect(access.browserChoice.choose).toHaveBeenCalledExactlyOnceWith("off");
  expect(composerValue(input)).toBe("");
  update({ browserChoice: { ...access.browserChoice, neutral: false } });
  expect(screen.getByText("Browser access: Off")).toBeVisible();
  await capture("browser-off");
  await fill("/browser off");
  await userEvent.keyboard("{Enter}");
  expect(access.browserChoice.choose).toHaveBeenCalledTimes(2);
  await fill("Plan a garden\n/browser au");
  await userEvent.keyboard("{Enter}");
  expect(composerValue(input)).toBe("Plan a garden");
  expect(access.browserChoice.allowAgent).toHaveBeenCalledOnce();
  expect(access.computerChoice.choose).not.toHaveBeenCalled();
  update({ browserChoice: access.browserChoice });
  expect(screen.getByText("Browser access: Auto")).toBeVisible();
  await capture("browser-auto");
  update({ agentEntrySupported: false });
  await fill("/browser auto");
  await userEvent.keyboard("{Enter}");
  expect(access.browserChoice.allowAgent).toHaveBeenCalledOnce();
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it("previews /computer scope and readiness, preserves blocking and separates Off from Stop", async () => {
  const access = permissions();
  const { input, fill, update, store } = mount(access);
  await fill("/computer ");
  const choices = screen.getByRole("listbox", { name: "Desktop control" });
  expect(choices).toHaveTextContent("Desktop control for new messages · resets when you reload");
  expect(within(choices).getAllByRole("option").map(item => item.querySelector("strong")?.textContent))
    .toEqual(["Auto", "On · Use Computer", "Off"]);
  expect(choices).toHaveTextContent("see and control this desktop");
  await capture("computer");
  await userEvent.keyboard("o{Enter}");
  expect(access.computerChoice.choose).not.toHaveBeenCalled();
  await userEvent.keyboard("n{Enter}");
  expect(access.computerChoice.choose).toHaveBeenCalledExactlyOnceWith(true);
  expect(composerValue(input)).toBe("");
  update({ computerChoice: { ...access.computerChoice, on: true, state: "on" } });
  expect(screen.getByRole("button", { name: /Use Computer — turn off/u })).toBeVisible();
  await capture("computer-on");
  update({ selectedAgent: { ...desktop, computerUse: { configured: false } } });
  await fill("Check the garden");
  expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
  await fill("/computer on");
  expect(screen.getByRole("option")).toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Enter}");
  expect(access.computerChoice.choose).toHaveBeenCalledOnce();
  await fill("/computer off");
  await userEvent.keyboard("{Enter}");
  expect(access.computerChoice.choose).toHaveBeenLastCalledWith(false);
  update({ selectedAgent: desktop, computerChoice: { ...access.computerChoice, state: "off" },
    selectedThread: { ...selected, runState: { status: "running", id: "turn" } },
    agentAccess: () => ({ turnId: "turn", computer: { state: "active", origin: "agent" } }),
  });
  expect(screen.getByText("Desktop control: Off for new messages")).toBeVisible();
  expect(screen.getByText("Agent is using this computer")).toBeVisible();
  await capture("computer-off");
  await fill("/computer au");
  await userEvent.keyboard("{Enter}");
  expect(access.computerChoice.reset).toHaveBeenCalledOnce();
  update({ computerChoice: access.computerChoice, selectedThread: selected, agentAccess: () => undefined });
  expect(screen.getByText("Desktop control: Auto")).toBeVisible();
  await capture("computer-auto");
  update({ selectedAgent: { ...desktop, status: "offline" }, agentEntrySupported: false });
  await fill("/computer on");
  expect(screen.getByRole("option")).toHaveAttribute("aria-disabled", "true");
  expect(screen.getByText("Agent offline")).toBeVisible();
  update({ selectedAgent: owner });
  await fill("/computer");
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(access.browserChoice.allowAgent).not.toHaveBeenCalled();
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it("allows /computer off despite an offline agent and keeps an unmatched value pending", async () => {
  const access = permissions();
  const { fill, input, store } = mount({ ...access, selectedAgent: { ...desktop, status: "offline" } });
  await fill("/computer ");
  expect(screen.getByText("Agent offline")).toBeVisible();
  expect(screen.getByRole("option", { name: /^Off/u })).toHaveAttribute("aria-disabled", "false");
  for (const option of screen.getAllByRole("option", { name: /^(On|Auto)/u })) expect(option).toHaveAttribute("aria-disabled", "true");
  await capture("computer-offline");
  await userEvent.keyboard("xyz");
  expect(screen.getByText("No access option matches “xyz”")).toBeVisible();
  await capture("computer-no-match");
  await userEvent.keyboard("{Enter}");
  expect(composerValue(input)).toBe("/computer xyz");
  expect(access.computerChoice.choose).not.toHaveBeenCalled();
  await fill("/computer off");
  await userEvent.keyboard("{Enter}");
  expect(access.computerChoice.choose).toHaveBeenCalledExactlyOnceWith(false);
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it("starts /voice in the confirming gesture and blocks another capture and picker until cancel", async () => {
  const fixture = installVoiceFixture();
  try {
    const { fill, input, store, update } = mount({ bootstrap: { voice: { enabled: false } } }, true);
    await fill("Plan a garden\n/voice");
    expect(screen.getByRole("option")).toHaveTextContent("Audio transcription is not configured");
    await userEvent.keyboard("{Enter}");
    update({ bootstrap: { voice: { enabled: true } } });
    expect(screen.getByRole("option", { selected: true })).toHaveTextContent("Record audio");
    expect(fixture.getUserMedia).not.toHaveBeenCalled();
    fixture.getUserMedia.mockImplementationOnce(async () => {
      expect(navigator.userActivation.isActive).toBe(true);
      expect(composerValue(input)).toBe("Plan a garden");
      return fixture.stream;
    });
    await capture("voice");
    if (touch) await commands.tapSuggestion(); else await userEvent.keyboard("{Enter}");
    expect(fixture.getUserMedia).toHaveBeenCalledExactlyOnceWith({ audio: true });
    expect(await screen.findByRole("button", { name: "Stop recording" })).toBeVisible();
    expect(composerValue(input)).toBe("Plan a garden");
    await capture("recording");
    for (const command of ["/voice", "/attach"]) {
      await fill(command);
      expect(screen.getByRole("option")).toHaveTextContent("Finish recording first");
      await userEvent.keyboard("{Enter}");
      expect(composerValue(input)).toBe(command);
    }
    expect(fixture.getUserMedia).toHaveBeenCalledOnce();
    await userEvent.click(screen.getByRole("button", { name: "Cancel recording" }));
    expect(store.sendSubmission).not.toHaveBeenCalled();
  } finally { fixture.restore(); }
});

it("opens the native multiple-file picker for /attach and respects the upload guard", async () => {
  const { input, fill, update, store } = mount();
  vi.mocked(api.deleteUpload).mockResolvedValue(undefined);
  vi.mocked(api.createUpload).mockImplementation(async file => attachment(file.name, { name: file.name, contentType: file.type }));
  vi.mocked(uploadContent).mockImplementation(async value => ({ ...value, uploaded: true }));
  const picker = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (this: HTMLInputElement) {
    expect(navigator.userActivation.isActive).toBe(true);
    expect(this.type).toBe("file");
    expect(this.multiple).toBe(true);
    expect(composerValue(input)).toBe("Plan");
    const selected = new DataTransfer();
    for (const name of ["Seeds.md", "Beds.md"]) selected.items.add(new File(["Plan"], name, { type: "text/markdown" }));
    this.files = selected.files;
    this.dispatchEvent(new Event("change"));
  });
  try {
    await fill("Plan\n/attach");
    if (touch) await commands.tapSuggestion(); else await userEvent.keyboard("{Enter}");
    expect(picker).toHaveBeenCalledOnce();
    await waitFor(() => expect(uploadContent).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("Seeds.md")).toBeVisible();
    expect(await screen.findByText("Beds.md")).toBeVisible();
    update({ selectedThread: { ...selected, canUpload: false } });
    await fill("/attach");
    expect(screen.getByRole("option")).toHaveTextContent("Uploads aren't available in this conversation");
    await capture("attach-unavailable");
    await userEvent.keyboard("{Enter}");
    expect(picker).toHaveBeenCalledOnce();
    expect(store.sendSubmission).not.toHaveBeenCalled();
  } finally { picker.mockRestore(); }
});

it("reuses the header for /copy-ref feedback and /rename editing", async () => {
  const { fill, input, store } = mount({}, true);
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  try {
    await fill("/copy-ref");
    await userEvent.keyboard("{Enter}");
    expect(copy).toHaveBeenCalledExactlyOnceWith(`web:${selected.id}`);
    const feedback = await screen.findByText("Reference copied");
    expect(feedback).toHaveAttribute("role", "status");
    expect(feedback.closest(".composer-root")).not.toBeNull();
    const button = screen.getByRole("button", { name: "Copy conversation reference" });
    expect(button).toHaveAttribute("data-feedback", "Copied");
    await capture("copy-ref");
    const fallback = vi.spyOn(document, "execCommand").mockReturnValue(false);
    try {
      copy.mockRejectedValueOnce(new Error("No clipboard"));
      await fill("/copy-ref");
      await userEvent.keyboard("{Enter}");
      const error = await screen.findByText("Couldn't copy the reference");
      expect(error).toHaveClass("composer-route-feedback");
      expect(error).toHaveAttribute("role", "alert");
      expect(error).toHaveAttribute("data-tone", "error");
      expect(getComputedStyle(error).color).toBe(getComputedStyle(button).color);
      expect(button).toHaveAttribute("data-feedback", "Copy failed");
      await capture("copy-ref-failed");
    } finally { fallback.mockRestore(); }
    await fill("/rename");
    await userEvent.keyboard("{Enter}");
    const title = await screen.findByRole("textbox", { name: "Conversation title" });
    expect(title).toHaveFocus();
    await userEvent.fill(title, "Garden layout");
    await userEvent.keyboard("{Enter}");
    expect(store.renameThread).toHaveBeenCalledExactlyOnceWith(selected.id, "Garden layout");
    expect(document.activeElement === input).toBe(!touch);
    await fill("/rename");
    await userEvent.keyboard("{Enter}");
    await userEvent.fill(await screen.findByRole("textbox", { name: "Conversation title" }), "Discard");
    await userEvent.keyboard("{Escape}");
    expect(document.activeElement === input).toBe(!touch);
    expect(store.renameThread).toHaveBeenCalledOnce();
    expect(composerValue(input)).toBe("");
    expect(store.sendSubmission).not.toHaveBeenCalled();
  } finally { copy.mockRestore(); }
});

it.each(["schedule", "wake"])("opens /%s in the thread-bound editor without saving or sending", async command => {
  vi.mocked(api.wakeSchedule).mockResolvedValue({ schedule: null });
  const { fill, input, store, update } = mount({}, true);
  await fill(`Plan\n/${command}`);
  await userEvent.keyboard("{Enter}");
  const dialog = await screen.findByRole("dialog", { name: "Scheduled wake-up" });
  await waitFor(() => expect(dialog.querySelector(".wake-body")).toHaveAttribute("aria-busy", "false"));
  expect(api.wakeSchedule).toHaveBeenCalledExactlyOnceWith(selected.id);
  expect(composerValue(input)).toBe("Plan");
  if (command === "schedule") await capture("schedule");
  update({ selectedThread: reference, selectedThreadId: reference.id });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(api.saveWakeSchedule).not.toHaveBeenCalled();
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it("opens /project with the selected agent’s projects and waits for a deliberate membership choice", async () => {
  const { fill, input, store } = mount({}, true);
  await fill("Plan\n/project");
  await userEvent.keyboard("{Enter}");
  const item = await screen.findByRole("menuitem", { name: "Spring planting" });
  expect(store.loadProjects).toHaveBeenCalledExactlyOnceWith(owner.sourceId);
  expect(store.setThreadProject).not.toHaveBeenCalled();
  expect(composerValue(input)).toBe("Plan");
  await capture("project");
  if (touch) await userEvent.click(item);
  else {
    // The menu takes focus on the frame after it opens. Until then, Home and
    // Enter still belong to the composer, which is not a choice of project.
    await waitFor(() => expect(screen.getByRole("menu").contains(document.activeElement)).toBe(true));
    await userEvent.keyboard("{Home}{Enter}");
  }
  expect(store.setThreadProject).toHaveBeenCalledExactlyOnceWith(selected.id, "spring");
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it.each(["schedule", "project"])("returns from /%s to the draft only on fine pointers", async command => {
  vi.mocked(api.wakeSchedule).mockResolvedValue({ schedule: null });
  const { input, fill, store } = mount({}, true);
  await fill(`Plan\n/${command}`);
  await userEvent.keyboard("{Enter}");
  const role = command === "schedule" ? "dialog" : "menu";
  await screen.findByRole(role);
  await waitFor(() => expect(input).not.toHaveFocus());
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole(role)).toBeNull());
  const target = touch ? screen.getByRole("button", { name: "Conversation actions" }) : input;
  await waitFor(() => expect(target).toHaveFocus());
  if (!touch) {
    await userEvent.keyboard(" again");
    expect(composerValue(input)).toBe("Plan again");
  }
  expect(store.setThreadProject).not.toHaveBeenCalled();
  expect(api.saveWakeSchedule).not.toHaveBeenCalled();
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it("offers project creation with no projects and removal for a member from /project", async () => {
  const { fill, update, store } = mount({ projectsByAgent: {} }, true);
  const create = vi.fn();
  window.addEventListener("mono-agent:project-settings", create);
  try {
    await fill("/project");
    await userEvent.keyboard("{Enter}");
    const add = await screen.findByRole("menuitem", { name: "New project from this chat" });
    const label = within(add).getByText("New project from this chat");
    expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
    expect(screen.getByText("No projects yet")).toBeVisible();
    expect(screen.getByText("Add to project")).toHaveClass("conversation-menu-label");
    expect(screen.queryByText("Remove from project")).toBeNull();
    await capture("project-empty");
    await userEvent.click(add);
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ detail: { mode: "create", sourceId: owner.sourceId, threadId: selected.id } }));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    if (shots) await commands.parkPointer();
    update({ selectedThread: { ...selected, projectId: "spring" }, projectsByAgent: { garden: [project("spring", "garden", { name: "Spring planting" })] } });
    await fill("/project");
    await userEvent.keyboard("{Enter}");
    const remove = await screen.findByRole("menuitem", { name: "Remove from project" });
    expect(screen.getByText("Move to project")).toHaveClass("conversation-menu-label");
    expect(screen.getByRole("separator")).toBeVisible();
    await capture("project-member");
    await userEvent.click(remove);
    expect(store.setThreadProject).toHaveBeenCalledExactlyOnceWith(selected.id, null);
    expect(store.sendSubmission).not.toHaveBeenCalled();
  } finally { window.removeEventListener("mono-agent:project-settings", create); }
});

it("closes the project picker on a switch rather than editing another conversation", async () => {
  const { fill, update, store } = mount({}, true);
  await fill("/project");
  await userEvent.keyboard("{Enter}");
  await screen.findByRole("menuitem", { name: "Spring planting" });
  update({ selectedThread: reference, selectedThreadId: reference.id });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(store.setThreadProject).not.toHaveBeenCalled();
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

const tag = (id: string, name: string, color: TagColor) => ({
  id, name, color, sourceId: owner.sourceId, createdAt: "2026-03-01T09:00:00.000Z", updatedAt: "2026-03-01T09:00:00.000Z", revision: 1,
});
const tags = [tag("garden", "Garden", "green"), tag("errands", "Errands", "amber"), tag("next-week", "Next week", "blue")];
function mountTags(overrides: Record<string, unknown> = {}) {
  const setThreadTag = vi.fn();
  const loadTags = vi.fn().mockResolvedValue(tags);
  const view = mount({ tagsByAgent: { [owner.sourceId]: tags }, loadTags, setThreadTag, ...overrides }, true);
  // Like the store, project the change onto the selected conversation at once.
  setThreadTag.mockImplementation((_: string, tagId: string, checked: boolean) => {
    const current = mock.store.selectedThread as typeof selected;
    const ids = (current.tagIds ?? []).filter(id => id !== tagId);
    view.update({ selectedThread: { ...current, tagIds: checked ? [...ids, tagId] : ids } });
    return Promise.resolve();
  });
  return { ...view, setThreadTag, loadTags };
}
const tagOption = (name: string) => within(screen.getByRole("listbox", { name: "Tags" })).getByRole("option", { name });

it("toggles several tags from /tag, keeping the list open until Escape removes only its token", async () => {
  const { fill, input, store, setThreadTag, loadTags } = mountTags();
  await fill("Plan the beds\n/tag ");
  const list = await screen.findByRole("listbox", { name: "Tags" });
  expect(loadTags).toHaveBeenCalledExactlyOnceWith(owner.sourceId);
  expect(within(list).getAllByRole("option").map(row => [row.textContent, row.getAttribute("aria-checked")])).toEqual([
    ["Garden", "false"], ["Errands", "false"], ["Next week", "false"], ["New tag…Create a tag and add it to this conversation", null],
  ]);
  expect(list.querySelector('[data-tag-color="amber"]')).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
  await userEvent.keyboard("err");
  expect(within(list).getAllByRole("option").map(row => row.textContent)).toEqual(["Errands", "New tag…Create a tag and add it to this conversation"]);
  expect(screen.getByRole("option", { selected: true })).toHaveTextContent("Errands");
  await userEvent.keyboard("{Enter}");
  expect(setThreadTag).toHaveBeenLastCalledWith(selected.id, "errands", true);
  // Still open on the full list, the filter cleared and the toggled row active.
  expect(composerValue(input)).toBe("Plan the beds\n/tag ");
  await waitFor(() => expect(tagOption("Errands")).toHaveAttribute("aria-checked", "true"));
  expect(tagOption("Errands")).toHaveAttribute("aria-selected", "true");
  expect(within(screen.getByRole("listbox")).getAllByRole("option")).toHaveLength(4);
  await userEvent.click(tagOption("Garden"));
  expect(setThreadTag).toHaveBeenLastCalledWith(selected.id, "garden", true);
  await waitFor(() => expect(tagOption("Garden")).toHaveAttribute("aria-checked", "true"));
  expect(tagOption("Garden").querySelector(".composer-trigger-check")).toBeInTheDocument();
  await userEvent.click(tagOption("Errands"));
  expect(setThreadTag).toHaveBeenLastCalledWith(selected.id, "errands", false);
  await waitFor(() => expect(tagOption("Errands")).toHaveAttribute("aria-checked", "false"));
  await capture("tags");
  expect(setThreadTag).toHaveBeenCalledTimes(3);
  expect(loadTags).toHaveBeenCalledOnce();
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(composerValue(input)).toBe("Plan the beds");
  expect(composerEditor(input).getSelection()).toMatchObject({ start: 13, end: 13 });
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it("opens /tag from a slash typed mid-sentence and keeps the prose on both sides", async () => {
  const { fill, input, setThreadTag } = mountTags();
  await fill("Water the  today");
  composerEditor(input).setSelection({ start: 10, end: 10 });
  await userEvent.keyboard("/tags");
  const command = await screen.findByRole("option", { selected: true });
  expect(command).toHaveTextContent(/^Tags/u);
  expect(within(command).getByText("/tags").tagName).toBe("KBD");
  await userEvent.keyboard("{Enter}");
  expect(composerValue(input)).toBe("Water the /tag  today");
  await userEvent.keyboard("gar{Enter}");
  expect(setThreadTag).toHaveBeenCalledExactlyOnceWith(selected.id, "garden", true);
  expect(composerValue(input)).toBe("Water the /tag  today");
  await waitFor(() => expect(tagOption("Garden")).toHaveAttribute("aria-checked", "true"));
  // An outside press is a dismissal too: it removes the command, never the prose.
  await userEvent.click(document.querySelector<HTMLElement>(".thread-viewport")!, { position: { x: 8, y: 8 } });
  await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  expect(composerValue(input)).toBe("Water the  today");
});

it("toggles tags from the tools menu's slash and keeps a failed toggle's list open", async () => {
  const { fill, input, setThreadTag } = mountTags();
  await fill("North bed");
  composerEditor(input).setSelection({ start: 5, end: 5 });
  if (touch) await commands.tapComposerTool("trigger");
  else await userEvent.click(screen.getByRole("button", { name: "Add files and tools" }));
  if (touch) await commands.tapComposerTool("commands");
  else await userEvent.click(await screen.findByRole("menuitem", { name: "Commands" }));
  await screen.findByRole("listbox", { name: "Commands" });
  await userEvent.keyboard("tag{Enter}");
  expect(composerValue(input)).toBe("North/tag  bed");
  // The store reports the failure, as for the header menu; the list stays usable.
  setThreadTag.mockRejectedValueOnce(new Error("Offline"));
  await userEvent.keyboard("{Enter}");
  expect(setThreadTag).toHaveBeenCalledExactlyOnceWith(selected.id, "garden", true);
  expect(tagOption("Garden")).toHaveAttribute("aria-checked", "false");
  await userEvent.keyboard("{Enter}");
  expect(setThreadTag).toHaveBeenLastCalledWith(selected.id, "garden", true);
  await waitFor(() => expect(tagOption("Garden")).toHaveAttribute("aria-checked", "true"));
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(composerValue(input)).toBe("North bed");
});

it("ends /tag with Space on an empty filter so prose continues in place", async () => {
  const { fill, input, setThreadTag } = mountTags();
  await fill("Plan\n/tag ");
  await screen.findByRole("listbox", { name: "Tags" });
  await userEvent.keyboard("{Enter}");
  expect(setThreadTag).toHaveBeenCalledExactlyOnceWith(selected.id, "garden", true);
  await userEvent.keyboard(" ");
  await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  expect(composerValue(input)).toBe("Plan\n");
  await userEvent.keyboard("Weed first");
  expect(composerValue(input)).toBe("Plan\nWeed first");
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(setThreadTag).toHaveBeenCalledOnce();
});

it("opens tag creation from /tag, with or without a matching tag", async () => {
  const { fill, input, setThreadTag, store } = mountTags();
  const create = vi.fn();
  window.addEventListener("mono-agent:tag-settings", create);
  try {
    await fill("Plan\n/tag compost");
    const list = await screen.findByRole("listbox", { name: "Tags" });
    expect(within(list).getByText("No tag matches “compost”")).toBeVisible();
    expect(screen.getByRole("option", { selected: true })).toHaveTextContent("New tag…");
    await userEvent.keyboard("{Enter}");
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ detail: { mode: "create", sourceId: owner.sourceId, threadId: selected.id } }));
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(composerValue(input)).toBe("Plan");
    await fill("/tag ");
    await userEvent.click(await screen.findByRole("option", { name: /New tag…/u }));
    expect(create).toHaveBeenCalledTimes(2);
    expect(composerValue(input)).toBe("");
    expect(setThreadTag).not.toHaveBeenCalled();
    expect(store.sendSubmission).not.toHaveBeenCalled();
  } finally { window.removeEventListener("mono-agent:tag-settings", create); }
});

it("loads tags lazily and explains an empty list", async () => {
  let resolve!: (value: never[]) => void;
  const loadTags = vi.fn(() => new Promise<never[]>(done => { resolve = done; }));
  const { fill } = mountTags({ tagsByAgent: {}, loadTags });
  expect(loadTags).not.toHaveBeenCalled();
  await fill("/tag ");
  const list = await screen.findByRole("listbox", { name: "Tags" });
  expect(within(list).getByText("Loading tags…")).toBeVisible();
  expect(loadTags).toHaveBeenCalledExactlyOnceWith(owner.sourceId);
  await act(async () => resolve([]));
  expect(await within(list).findByText("No tags yet")).toBeVisible();
  expect(within(list).getAllByRole("option").map(row => row.textContent)).toEqual(["New tag…Create a tag and add it to this conversation"]);
});

it("hides /tag without a conversation and disables it while one loads", async () => {
  const { fill, update } = mountTags({ selectedThread: null, selectedThreadId: null });
  await fill("/");
  expect(within(screen.getByRole("listbox", { name: "Commands" })).queryByRole("option", { name: /^Tags/u })).toBeNull();
  await fill("/tag");
  expect(screen.queryByRole("listbox")).toBeNull();
  await fill("/tag ");
  const list = screen.getByRole("listbox", { name: "Tags" });
  expect(within(list).queryAllByRole("option")).toHaveLength(0);
  expect(within(list).getByText("Available after the first message")).toBeVisible();
  // An agent switch the composer hasn't followed yet is not settled.
  update({ selectedThread: selected, selectedThreadId: selected.id, selectedAgentId: "orchard" });
  await fill("/tag");
  const row = await screen.findByRole("option", { name: /^Tags/u });
  expect(row).toHaveAttribute("aria-disabled", "true");
  expect(row).toHaveTextContent("Wait for the conversation to load");
});

it("keeps header commands disabled without a conversation", async () => {
  const { fill, input, store } = mount({ ...permissions(), selectedThread: null, selectedThreadId: null }, true);
  await fill("/");
  const list = screen.getByRole("listbox");
  const notice = within(list).getByText("Available after the first message");
  expect(notice.previousElementSibling).toHaveTextContent("New conversation");
  expect(notice.nextElementSibling).toHaveTextContent("Branch conversation");
  expect(within(list).getAllByRole("option").slice(-5).every(row => row.getAttribute("aria-describedby") === notice.id)).toBe(true);
  await capture("all-new");
  list.scrollTop = list.scrollHeight;
  await waitFor(() => expect(list).toHaveAttribute("data-overflow-start", "true"));
  await capture("all-new-end");
  for (const command of ["/copy-ref", "/rename", "/schedule", "/project", "/fork"]) {
    await fill(command);
    expect(screen.getByRole("option")).toHaveTextContent("Available after the first message");
    await userEvent.keyboard("{Enter}");
    expect(composerValue(input)).toBe(command);
  }
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it("shows the complete command list from tools, with scrolling and running guards", async () => {
  const fixture = installVoiceFixture();
  try {
    const { update, fill, store, input } = mount(permissions(), true);
    if (touch) await commands.tapComposerTool("trigger");
    else await userEvent.click(screen.getByRole("button", { name: "Add files and tools" }));
    const command = await screen.findByRole("menuitem", { name: "Commands" });
    await capture("tools-all");
    if (touch) await commands.tapComposerTool("commands");
    else await userEvent.click(command);
    await waitFor(() => expect(document.querySelector(".attachment-menu")).toBeNull());
    await waitFor(() => expect(input).toHaveFocus());
    for (const running of [false, true]) {
      if (running) {
        // A new run invalidates the old query. Remove the tools slash first:
        // filling "/" over itself may not produce a ProseMirror document edit.
        await userEvent.keyboard("{Escape}");
        await waitFor(() => expect(composerValue(input)).toBe(""));
        expect(screen.queryByRole("listbox")).toBeNull();
        update({ selectedThread: { ...selected, runState: { id: "busy", status: "running" } } });
        await fill("/");
      }
      const list = await screen.findByRole("listbox", { name: "Commands" });
      expect(composerValue(input)).toBe("/");
      expect(within(list).getAllByRole("option")).toHaveLength(running ? 20 : 19);
      expect(list).toHaveAttribute("data-overflow-end", "true");
      expect(list.getBoundingClientRect().top).toBeGreaterThan(0);
      expect(list.querySelectorAll(".composer-trigger-divider")).toHaveLength(running ? 3 : 4);
      expect(list.querySelector(".composer-trigger-notice ~ .composer-trigger-divider")).toBeNull();
      expect(list.querySelector('[data-command-icon="pencil"]')).toBeInTheDocument();
      expect(list.querySelector('[data-command-icon="expand"]')).toBeInTheDocument();
      if (running) {
        expect(screen.getByRole("option", { selected: true })).toHaveTextContent("Context usage");
        expect(within(list).getByText("Available after this response").nextElementSibling).toHaveTextContent("Choose model");
      }
      // The next partial row under the fade should hint at a scroll, not a blank edge.
      const edge = list.getBoundingClientRect().bottom;
      expect(within(list).getAllByRole("option").some(row => {
        const bounds = row.getBoundingClientRect();
        return bounds.top < edge - 10 && bounds.bottom > edge;
      })).toBe(true);
      const name = running ? "all-running" : "all";
      await capture(name);
      list.scrollTop = list.scrollHeight;
      await waitFor(() => expect(list).toHaveAttribute("data-overflow-end", "false"));
      expect(list).toHaveAttribute("data-overflow-start", "true");
      await capture(`${name}-end`);
    }
    expect(store.sendSubmission).not.toHaveBeenCalled();
  } finally { fixture.restore(); }
});

it("keeps pen pans armed until an outside release", async () => {
  const { fill, store } = mount({}, true);
  await fill("/model son");
  const outside = document.querySelector<HTMLElement>(".thread-viewport")!;
  const pen = { pointerType: "pen", pointerId: 9 };
  fireEvent.pointerDown(outside, pen);
  fireEvent.pointerCancel(outside, pen);
  expect(screen.getByRole("option", { selected: true })).toHaveTextContent("Sonnet");
  expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
  fireEvent.pointerDown(outside, pen);
  expect(screen.getByRole("listbox")).toBeVisible();
  fireEvent.pointerUp(outside, pen);
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(store.setModel).not.toHaveBeenCalled();
});

it("moves a single active choice only on mouse movement, then follows keyboard navigation", async () => {
  const { fill, input, store } = mount(permissions(), true);
  await fill("/");
  const list = screen.getByRole("listbox");
  const effort = screen.getByRole("option", { name: /Reasoning effort/u });
  fireEvent.mouseEnter(effort);
  expect(screen.getByRole("option", { selected: true })).toHaveTextContent("Choose model");
  fireEvent.mouseMove(effort, { clientX: 50, clientY: 100, movementY: 10 });
  expect(screen.getByRole("option", { selected: true })).toBe(effort);
  expect(input).toHaveAttribute("aria-activedescendant", effort.id);
  await userEvent.keyboard("{ArrowDown}");
  expect(screen.getByRole("option", { selected: true })).toHaveTextContent("Context window");
  await userEvent.keyboard("{ArrowDown>9/}");
  expect(list).toHaveAttribute("data-overflow-start", "true");
  expect(list).toHaveAttribute("data-overflow-end", "true");
  await userEvent.keyboard("{ArrowUp>4/}");
  expect(screen.getByRole("option", { selected: true }).getBoundingClientRect().top).toBeGreaterThanOrEqual(list.getBoundingClientRect().top + 27);
  fireEvent.mouseMove(effort, { clientX: 51, clientY: 100, movementX: 1 });
  await userEvent.keyboard("{Enter}");
  expect(screen.getByRole("listbox", { name: "Reasoning effort" })).toBeVisible();
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it("keeps the keyboard choice when a stationary mouse reports a move over desktop On", async () => {
  const access = permissions();
  const { fill, input, store } = mount(access);
  await fill("/computer ");
  const on = screen.getByRole("option", { name: /^On/u });
  const off = screen.getByRole("option", { name: /^Off/u });
  await commands.parkPointer();
  let pointer: MouseEventInit | undefined;
  on.addEventListener("mousemove", ({ clientX, clientY }) => { pointer = { clientX, clientY }; }, { once: true });
  await userEvent.hover(on);
  expect(pointer).toBeDefined();
  expect(on).toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{ArrowDown}");
  fireEvent.mouseMove(on, { ...pointer, movementX: 0, movementY: 0 });
  expect(input).toHaveAttribute("aria-activedescendant", off.id);
  await userEvent.keyboard("{Enter}");
  expect(access.computerChoice.choose).toHaveBeenCalledExactlyOnceWith(false);
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it("filters grouped commands without dividers and shows the typed /wake alias", async () => {
  const { fill, store } = mount(permissions(), true);
  for (const query of ["co", "re", "wake"]) {
    await fill(`/${query}`);
    const list = screen.getByRole("listbox");
    expect(list.querySelector(".composer-trigger-divider")).toBeNull();
    const active = within(list).getByRole("option", { selected: true });
    expect(active.querySelector("kbd")).toHaveTextContent(query === "co" ? "/context" : query === "re" ? "/reset" : "/wake");
    await capture(`filter-${query}`);
  }
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it("offers starred presets first in /model and applies one as a single change with Undo", async () => {
  const starredOwner = { ...owner, runPresets: [
    { model: second, effort: "high", context1M: false },
    { model: first, effort: "xhigh", context1M: true },
    { model: "sample:retired-preset", effort: null, context1M: false },
  ] };
  const apply = vi.fn();
  const { fill, input, store, update } = mount({ selectedAgent: starredOwner, agents: [starredOwner],
    applyRunPreset: apply, setAgentRunPreset: vi.fn().mockResolvedValue(undefined) });
  apply.mockImplementation((application: { model: string; effort: string | null; context1M: boolean | null }) => {
    update({ model: application.model, effectiveModel: application.model, effort: application.effort ?? "",
      context1M: application.context1M ?? undefined, runOverrideRevision: 1,
      runOverride: { model: application.model, effort: application.effort ?? "", context1M: application.context1M } });
    return true;
  });
  await fill("Plan beds\n/model ");
  const options = await screen.findAllByRole("option");
  expect(options[0]).toHaveTextContent("Sonnet");
  expect(options[0]).toHaveTextContent("Starred · High · Standard");
  // The authored settings equal the second star, so it reads as current.
  expect(options[1]).toHaveTextContent("Starred · Extra high · 1M");
  expect(options[2]).toHaveTextContent("Couldn't verify model");
  expect(options[2]).toHaveAttribute("aria-disabled", "true");
  // Navigation still starts on the current MODEL row, below the stars.
  const highlighted = () => document.getElementById(input.getAttribute("aria-activedescendant")!);
  expect(highlighted()).not.toHaveTextContent("Starred");
  expect(highlighted()).toHaveTextContent("Atlas");
  await capture("model-starred-presets-synthetic");

  await fill("Plan beds\n/model son");
  const star = await screen.findByRole("option", { name: /Sonnet.*Starred/u });
  expect(input).toHaveAttribute("aria-activedescendant", star.id);
  if (touch) await commands.tapSuggestion();
  else await userEvent.keyboard("{Enter}");
  // One apply with the whole tuple; never the model setter, never a send.
  expect(apply).toHaveBeenCalledExactlyOnceWith({ model: second, effort: "high", context1M: null });
  expect(store.setModel).not.toHaveBeenCalled();
  expect(store.sendSubmission).not.toHaveBeenCalled();
  expect(composerValue(input)).toBe("Plan beds");
  expect(screen.getByRole("status")).toHaveTextContent("Starred: Sonnet · High · Standard");
  await userEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(store.restoreRunOverride).toHaveBeenCalledWith(previous);

  // A disabled star cannot be confirmed by keyboard: Enter and Tab on a
  // query that matches only it apply nothing, set no model and send nothing.
  vi.mocked(store.setModel).mockClear();
  await fill("/model retired");
  expect(await screen.findByRole("option", { name: /retired-preset/u })).toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Enter}");
  await userEvent.keyboard("{Tab}");
  expect(apply).toHaveBeenCalledTimes(1);
  expect(store.setModel).not.toHaveBeenCalled();
  expect(store.sendSubmission).not.toHaveBeenCalled();
  expect(composerValue(input)).toBe("/model retired");
});

const compactionRunning = { status: "running" as const, trigger: "manual" as const, startedAt: "2026-09-28T10:00:00Z" };
const canopy = "sample:canopy";
const canopyRow = { id: "canopy", name: "Canopy", provider: "sample", providerLabel: "Garden", reasoning: true,
  effortLevels: ["low", "high"], supportsContext1M: true as const };

it("blocks star Apply in the picker and /model while a manual compaction runs", async () => {
  const starredOwner = { ...owner, runPresets: [{ model: second, effort: "low", context1M: false }] };
  const apply = vi.fn().mockReturnValue(true);
  const { fill, store } = mount({ selectedAgent: starredOwner, agents: [starredOwner],
    selectedThread: { ...selected, compaction: compactionRunning }, applyRunPreset: apply,
    setAgentRunPreset: vi.fn().mockResolvedValue(undefined) });
  await userEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
  const popup = await screen.findByRole("dialog");
  const button = within(popup).getByRole("button", { name: "Apply Sonnet · Low · Standard" });
  expect(button).toHaveAttribute("aria-disabled", "true");
  expect(button).toHaveAccessibleDescription("Available after compaction");
  fireEvent.click(button);
  expect(screen.getByRole("dialog")).toBe(popup);
  await userEvent.keyboard("{Escape}");
  await fill("/model son");
  expect(await screen.findByRole("option", { name: /Sonnet.*Starred/u })).toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Enter}");
  expect(apply).not.toHaveBeenCalled();
  expect(store.setModel).not.toHaveBeenCalled();
});

it("blocks star Apply while this tab's compaction request is still pending", async () => {
  let finish!: (value: Awaited<ReturnType<typeof api.compactThread>>) => void;
  vi.mocked(api.compactThread).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const starredOwner = { ...owner, runPresets: [{ model: second, effort: "low", context1M: false }] };
  const apply = vi.fn().mockReturnValue(true);
  const { fill } = mount({ selectedAgent: starredOwner, agents: [starredOwner], applyRunPreset: apply,
    setAgentRunPreset: vi.fn().mockResolvedValue(undefined) });
  await fill("/compact");
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(api.compactThread).toHaveBeenCalledTimes(1));
  await userEvent.keyboard("{Escape}");
  await userEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
  const popup = await screen.findByRole("dialog");
  const button = within(popup).getByRole("button", { name: "Apply Sonnet · Low · Standard" });
  expect(button).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(button);
  expect(apply).not.toHaveBeenCalled();
  await act(async () => { finish({ status: "succeeded", operationId: "summary", trigger: "manual" }); });
});

it("waits for a cold catalog before starring a 1M conversation's settings", async () => {
  const setPreset = vi.fn().mockResolvedValue(undefined);
  const thread1M = { ...selected, runModel: canopy, runEffort: "high", runContext1M: true };
  const starredOwner = { ...owner, runPresets: [] };
  const { update } = mount({ selectedAgent: starredOwner, agents: [starredOwner], selectedThread: thread1M,
    model: canopy, effectiveModel: canopy, effort: "high", effectiveEffort: "high", context1M: undefined,
    runOverride: { model: canopy, effort: "high", context1M: true }, applyRunPreset: vi.fn(), setAgentRunPreset: setPreset,
    catalogByProvider: { sample: { status: "loading", models: [] } } });
  await userEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
  const popup = await screen.findByRole("dialog");
  expect(within(popup).getByRole("button", { name: "Star current" })).toBeDisabled();
  expect(within(popup).getByText("Checking this model's details…")).toBeVisible();
  // The page arrives: the window is now known to be 1M, and that is what is starred.
  update({ context1M: true, catalogByProvider: { sample: { status: "loaded", fetchedAt: Date.now(), models: [canopyRow] } } });
  const star = within(popup).getByRole("button", { name: "Star current" });
  await waitFor(() => expect(star).toBeEnabled());
  await userEvent.click(star);
  expect(setPreset).toHaveBeenCalledExactlyOnceWith(owner.sourceId, "star", { model: canopy, effort: "high", context1M: true });
  // Starred now: no header action; the row marked current carries Remove.
  const nowStarred = { ...starredOwner, runPresets: [{ model: canopy, effort: "high", context1M: true }] };
  update({ selectedAgent: nowStarred, agents: [nowStarred] });
  await waitFor(() => expect(within(popup).queryByRole("button", { name: /Star current|Unstar/u })).toBeNull());
  await userEvent.click(within(popup).getByRole("button", { name: "Remove star: Canopy · High · 1M" }));
  expect(setPreset).toHaveBeenLastCalledWith(owner.sourceId, "unstar", { model: canopy, effort: "high", context1M: true });
  expect(setPreset).toHaveBeenCalledTimes(2);
});

it("revalidates an expired catalog star instead of closing the picker or swallowing /model", async () => {
  const fetchedAt = Date.now();
  const star = { model: canopy, effort: "low", context1M: false };
  const starredOwner = { ...owner, runPresets: [star] };
  const apply = vi.fn().mockReturnValue(true);
  const ensure = vi.fn().mockResolvedValue(undefined);
  const { fill, input } = mount({ selectedAgent: starredOwner, agents: [starredOwner], applyRunPreset: apply,
    setAgentRunPreset: vi.fn().mockResolvedValue(undefined), ensureProviderCatalog: ensure,
    catalogByProvider: { sample: { status: "loaded", fetchedAt, models: [canopyRow] } } });
  await fill("/model canopy");
  const option = await screen.findByRole("option", { name: /Canopy.*Starred · Low · Standard/u });
  expect(option).not.toHaveAttribute("aria-disabled", "true");
  const clock = vi.spyOn(Date, "now").mockReturnValue(fetchedAt + 61_000);
  try {
    ensure.mockClear();
    await userEvent.keyboard("{Enter}");
    // Not applied, not swallowed: the command stays typed and listed while
    // the provider's page is fetched again.
    expect(apply).not.toHaveBeenCalled();
    expect(ensure).toHaveBeenCalledWith("sample");
    expect(composerValue(input)).toBe("/model canopy");
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    // The picker stays open on the same refusal.
    await userEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
    const popup = await screen.findByRole("dialog");
    ensure.mockClear();
    await userEvent.click(within(popup).getByRole("button", { name: "Apply Canopy · Low · Standard" }));
    expect(apply).not.toHaveBeenCalled();
    expect(ensure).toHaveBeenCalledWith("sample");
    expect(screen.getByRole("dialog")).toBe(popup);
  } finally {
    clock.mockRestore();
  }
});

it("marks an inherited tuple's star current, removes it from that row, and can still author it", async () => {
  const inheritedStar = { model: first, effort: "low", context1M: false };
  const otherStar = { model: first, effort: "low", context1M: true };
  const setPreset = vi.fn().mockResolvedValue(undefined);
  const apply = vi.fn().mockReturnValue(false);
  const starredOwner = { ...owner, runPresets: [otherStar, inheritedStar] };
  const inheritedThread = { ...selected, runModel: null, runEffort: null, runContext1M: null };
  // Nothing authored: Atlas · Low · Standard all come from the agent.
  mount({ selectedAgent: starredOwner, agents: [starredOwner], selectedThread: inheritedThread,
    model: "", effort: "", context1M: false, effectiveModel: first, effectiveEffort: "low", hasRunOverride: false,
    runOverride: {}, applyRunPreset: apply, setAgentRunPreset: setPreset });
  await userEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
  const popup = await screen.findByRole("dialog");
  // The header is hidden exactly because this row is the current one.
  expect(within(popup).queryByRole("button", { name: /Star current|Unstar/u })).toBeNull();
  const marked = within(popup).getAllByRole("button", { name: /^Apply .*, current$/u });
  expect(marked.map((button) => button.getAttribute("aria-label"))).toEqual(["Apply Atlas · Low · Standard, current"]);
  expect(within(popup).getByRole("button", { name: "Apply Atlas · Low · 1M" })).toBeInTheDocument();
  // Applying an inherited match still writes it explicitly (not a no-op).
  await userEvent.click(marked[0]!);
  expect(apply).toHaveBeenCalledExactlyOnceWith(inheritedStar);
  // Its own Remove is the way to unstar it.
  await userEvent.click(within(popup).getByRole("button", { name: "Remove star: Atlas · Low · Standard" }));
  expect(setPreset).toHaveBeenCalledExactlyOnceWith(owner.sourceId, "unstar", inheritedStar);
});

// A display name unrelated to the id: only the name matches the typed query.
const unrelatedRow = { ...canopyRow, id: "v1" };
for (const [naming, row, model] of [["id-like name", canopyRow, canopy], ["unrelated id", unrelatedRow, "sample:v1"]] as const)
for (const outcome of ["loaded", "error"] as const) {
  it(`keeps a revalidating /model star highlighted, never its plain model row (${naming}, ${outcome})`, async () => {
    const fetchedAt = Date.now();
    const star = { model, effort: "low", context1M: false };
    const starredOwner = { ...owner, runPresets: [star] };
    const apply = vi.fn().mockReturnValue(true);
    const ensure = vi.fn();
    const { fill, input, store, update } = mount({ selectedAgent: starredOwner, agents: [starredOwner], applyRunPreset: apply,
      setAgentRunPreset: vi.fn().mockResolvedValue(undefined), ensureProviderCatalog: ensure,
      catalogByProvider: { sample: { status: "loaded", fetchedAt, models: [row] } } });
    await fill("/model canopy");
    // Stars come first. While unverified a star shows its reason instead of
    // its detail, under the name the held page gave it.
    const starOption = () => screen.getAllByRole("option")[0]!;
    const plain = () => screen.getAllByRole("option")[1]!;
    await waitFor(() => expect(starOption()).toHaveTextContent("Starred · Low · Standard"));
    expect(plain()).not.toHaveTextContent("Starred");
    // The store's real transition: the page is refetched with its rows held.
    ensure.mockImplementation(() => { update({ catalogByProvider: { sample: { status: "loading", models: [row] } } }); });
    const clock = vi.spyOn(Date, "now").mockReturnValue(fetchedAt + 61_000);
    try {
      await userEvent.keyboard("{Enter}");
      expect(ensure).toHaveBeenCalledWith("sample");
      // Checking: the star is disabled but still the highlighted row, and the
      // plain Canopy model beside it is not what Enter or Tab would pick.
      await waitFor(() => expect(starOption()).toHaveAttribute("aria-disabled", "true"));
      expect(starOption()).toHaveTextContent(/^Canopy/u);
      expect(input).toHaveAttribute("aria-activedescendant", starOption().id);
      await userEvent.keyboard("{Enter}");
      await userEvent.keyboard("{Tab}");
      expect(store.setModel).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
      expect(composerValue(input)).toBe("/model canopy");
      expect(screen.getByRole("listbox")).toBeInTheDocument();
      if (outcome === "loaded") {
        update({ catalogByProvider: { sample: { status: "loaded", fetchedAt: Date.now(), models: [row] } } });
        await waitFor(() => expect(starOption()).not.toHaveAttribute("aria-disabled", "true"));
        expect(input).toHaveAttribute("aria-activedescendant", starOption().id);
        await userEvent.keyboard("{Enter}");
        // The tuple, not just the model.
        expect(apply).toHaveBeenCalledExactlyOnceWith(star);
        expect(store.setModel).not.toHaveBeenCalled();
      } else {
        update({ catalogByProvider: { sample: { status: "error", models: [row] } } });
        await waitFor(() => expect(starOption()).toHaveTextContent("Couldn't verify model"));
        await userEvent.keyboard("{Enter}");
        expect(apply).not.toHaveBeenCalled();
        expect(store.setModel).not.toHaveBeenCalled();
        expect(composerValue(input)).toBe("/model canopy");
        // Explicit navigation still reaches the plain model.
        await userEvent.keyboard("{ArrowDown}");
        expect(input).toHaveAttribute("aria-activedescendant", plain().id);
        await userEvent.keyboard("{Enter}");
        expect(store.setModel).toHaveBeenCalledExactlyOnceWith(model);
        expect(apply).not.toHaveBeenCalled();
      }
    } finally {
      clock.mockRestore();
    }
  });
}

it("revalidates and applies a star from a /model typed mid-sentence, keeping the prose and its Undo", async () => {
  const fetchedAt = Date.now();
  // A display name unrelated to the id, so only the held name keeps it listed.
  const row = { ...canopyRow, id: "v1" };
  const star = { model: "sample:v1", effort: "low", context1M: false };
  const starredOwner = { ...owner, runPresets: [star] };
  const ensure = vi.fn();
  const apply = vi.fn();
  const { input, fill, store, update } = mount({ selectedAgent: starredOwner, agents: [starredOwner], applyRunPreset: apply,
    setAgentRunPreset: vi.fn().mockResolvedValue(undefined), ensureProviderCatalog: ensure,
    catalogByProvider: { sample: { status: "loaded", fetchedAt, models: [row] } } });
  apply.mockImplementation(() => { update({ model: "sample:v1", effectiveModel: "sample:v1", effort: "low", runOverrideRevision: 1 }); return true; });
  await fill("Plan the beds  today");
  composerEditor(input).setSelection({ start: 14, end: 14 });
  await userEvent.keyboard("/model canopy");
  const starOption = () => screen.getAllByRole("option")[0]!;
  await waitFor(() => expect(starOption()).toHaveTextContent("Starred · Low · Standard"));
  expect(input).toHaveAttribute("aria-activedescendant", starOption().id);
  ensure.mockImplementation(() => { update({ catalogByProvider: { sample: { status: "loading", models: [row] } } }); });
  const clock = vi.spyOn(Date, "now").mockReturnValue(fetchedAt + 61_000);
  try {
    await userEvent.keyboard("{Enter}");
    // Refused while checked: the inline token stays, the star stays chosen.
    await waitFor(() => expect(starOption()).toHaveAttribute("aria-disabled", "true"));
    expect(starOption()).toHaveTextContent(/^Canopy/u);
    expect(input).toHaveAttribute("aria-activedescendant", starOption().id);
    expect(composerValue(input)).toBe("Plan the beds /model canopy today");
    await userEvent.keyboard("{Enter}");
    expect(apply).not.toHaveBeenCalled();
    expect(store.setModel).not.toHaveBeenCalled();
    update({ catalogByProvider: { sample: { status: "loaded", fetchedAt: Date.now(), models: [row] } } });
    await waitFor(() => expect(starOption()).not.toHaveAttribute("aria-disabled", "true"));
    await userEvent.keyboard("{Enter}");
  } finally {
    clock.mockRestore();
  }
  // The whole tuple, only the typed token removed, and the same Undo.
  expect(apply).toHaveBeenCalledExactlyOnceWith(star);
  expect(store.setModel).not.toHaveBeenCalled();
  expect(composerValue(input)).toBe("Plan the beds  today");
  expect(composerEditor(input).getSelection()).toMatchObject({ start: 14, end: 14 });
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(screen.getByRole("status")).toHaveTextContent("Starred: Canopy · Low · Standard");
  await userEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(store.restoreRunOverride).toHaveBeenCalledExactlyOnceWith(previous);
  expect(store.sendSubmission).not.toHaveBeenCalled();
});

it("applies a star from the picker through the same route feedback and hides stars on an older server", async () => {
  const starredOwner = { ...owner, runPresets: [{ model: second, effort: "low", context1M: false }] };
  const apply = vi.fn();
  const setPreset = vi.fn().mockResolvedValue(undefined);
  const { update } = mount({ selectedAgent: starredOwner, agents: [starredOwner], applyRunPreset: apply, setAgentRunPreset: setPreset });
  apply.mockImplementation(() => { update({ model: second, effectiveModel: second, effort: "low", context1M: undefined, runOverrideRevision: 1 }); return true; });
  await userEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
  const popup = await screen.findByRole("dialog");
  // The current settings (Atlas · Extra high · 1M) are not starred yet.
  await userEvent.click(within(popup).getByRole("button", { name: "Star current" }));
  expect(setPreset).toHaveBeenCalledWith(owner.sourceId, "star", { model: first, effort: "xhigh", context1M: true });
  await userEvent.click(within(popup).getByRole("button", { name: "Apply Sonnet · Low · Standard" }));
  expect(apply).toHaveBeenCalledExactlyOnceWith({ model: second, effort: "low", context1M: null });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.getByRole("status")).toHaveTextContent("Starred: Sonnet · Low · Standard");
  expect(screen.getByRole("button", { name: "Undo" })).toBeVisible();

  // No `runPresets` field: an older server. No stars anywhere, manual controls intact.
  update({ selectedAgent: owner, agents: [owner] });
  await userEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
  const plain = await screen.findByRole("dialog");
  expect(within(plain).queryByRole("region", { name: "Starred" })).toBeNull();
  expect(within(plain).getByRole("combobox", { name: "Search models" })).toBeVisible();
});

it("records no feedback for a refused star, so a later write never inherits its Undo", async () => {
  const starredOwner = { ...owner, runPresets: [{ model: second, effort: "low", context1M: false }] };
  const apply = vi.fn().mockReturnValue(false);
  const { fill, store } = mount({ selectedAgent: starredOwner, agents: [starredOwner], applyRunPreset: apply,
    setAgentRunPreset: vi.fn().mockResolvedValue(undefined) });
  await fill("/model son");
  await screen.findByRole("option", { name: /Sonnet.*Starred/u });
  await userEvent.keyboard("{Enter}");
  expect(apply).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  await fill("/effort hi");
  await userEvent.keyboard("{Enter}");
  expect(store.setEffort).toHaveBeenCalledWith("high");
  expect(screen.getByRole("status")).toHaveTextContent("Effort: High");
  expect(screen.getByRole("status")).not.toHaveTextContent("Starred");
});
