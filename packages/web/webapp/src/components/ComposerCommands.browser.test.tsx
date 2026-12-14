import { render, screen, waitFor } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../api";
import { resetComposerDraft } from "../composer-draft";
import { WebRuntimeProvider } from "../runtime";
import { composerEditor, composerValue } from "../test/composer-input";
import { agent, thread, uploadLimits } from "../test/fixtures";
import { ModelChangeNotice, RunSettings } from "./Chat";
import { Composer } from "./Composer";
import "../styles.css";

declare module "@vitest/browser/context" {
  interface BrowserCommands { tapSuggestion(): Promise<void>; tapOutsideComposer(): Promise<void> }
}
const mock = vi.hoisted(() => ({ store: {} as Record<string, unknown> }));
vi.mock("../console-store", async original => ({
  ...await original<typeof import("../console-store")>(), useConsoleStore: () => mock.store, useUploadLimits: () => uploadLimits,
}));
vi.mock("../api", async original => ({
  ...await original<typeof import("../api")>(), api: { compactThread: vi.fn(), threadUsage: vi.fn() },
}));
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
const selected = thread("current", owner.sourceId, { runModel: first, runEffort: "xhigh", runContext1M: true });
const previous = { model: first, effort: "xhigh", context1M: true };
const shots = import.meta.env.VITE_COMMAND_SHOTS;
const touch = matchMedia("(pointer: coarse)").matches;
const width = touch ? 390 : 1280;

function mount(overrides: Record<string, unknown> = {}) {
  const store = {
    connection: "live", selectedAgent: owner, selectedAgentId: owner.sourceId, agents: [owner],
    selectedThread: selected, selectedThreadId: selected.id, threads: [selected, reference], visibleThreads: [selected, reference],
    detail: null, selectionLoading: false, selectionError: null, actionError: null,
    ...previous, effectiveModel: first, effectiveEffort: previous.effort, hasRunOverride: true,
    runOverride: previous, runOverrideRevision: 0, modelOptions: models, effortOptions: ["low", "high", "xhigh"],
    setModel: vi.fn(), setEffort: vi.fn(), setContext1M: vi.fn(), resetRunOverride: vi.fn(), restoreRunOverride: vi.fn(),
    ensureProviderCatalog: vi.fn(), catalogByProvider: {},
    skillRegistry: { status: "ready", items: [{ name: "plan", reference: "$plan", description: "Sketch a plan", availability: "inlined" }], total: 1 },
    resolveThreadReference: (id: string) => id === reference.id ? reference : undefined,
    sendSubmission: vi.fn().mockResolvedValue(undefined), cancelTurn: vi.fn().mockResolvedValue(undefined),
    createThread: vi.fn().mockResolvedValue(undefined), ...overrides,
  };
  mock.store = store;
  const view = () => <WebRuntimeProvider>
    <div data-testid="composer-surround" style={{ minHeight: "100dvh", padding: 12, display: "flex", alignItems: "end" }}>
      <Composer runSettings={RunSettings} notice={<ModelChangeNotice />} />
    </div>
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

it("selects a route inline with Enter or a real tap, retains the prompt, and offers exact Undo", async () => {
  const { input, store, fill, update } = mount();
  async function capture(name: string) {
    if (!shots) return;
    await commands.emulateReducedMotion("reduce");
    for (const scheme of ["light", "dark"] as const) {
      await commands.emulateColorScheme(scheme);
      await waitFor(() => expect(matchMedia(`(prefers-color-scheme: ${scheme})`).matches).toBe(true));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      await page.screenshot({ path: `${shots}/commands-${width}-${name}-${scheme}.png` });
    }
  }
  await fill("Plan a garden\n/");
  const list = await screen.findByRole("listbox", { name: "Commands" });
  expect(list.getBoundingClientRect().top).toBeGreaterThan(0);
  expect(list.getBoundingClientRect().bottom).toBeLessThan(input.getBoundingClientRect().top);
  expect(input).toHaveAttribute("aria-controls", list.id);
  for (const row of screen.getAllByRole("option")) expect(row.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  await capture("list");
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
  if (touch) await commands.tapSuggestion();
  else await userEvent.keyboard("{Enter}");
  expect(store.setModel).toHaveBeenCalledWith(second);
  expect(composerValue(input)).toBe("Plan a garden\n");
  expect(input).toHaveFocus();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(screen.getByRole("button", { name: "Model and reasoning effort" })).toHaveTextContent(/Sonnet/u);
  expect(screen.getByRole("status")).toHaveTextContent("Sonnet · Resets effort and context window");
  await capture("confirmation");
  await userEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(store.restoreRunOverride).toHaveBeenCalledWith(previous);
  await fill("See @plant");
  expect(await screen.findByRole("option", { name: /Planting calendar.*GARDEN/u })).toBeVisible();
  await capture("reference");
  await userEvent.keyboard("{Enter}");
  expect(composerValue(input)).toBe(`See web:${reference.id} `);
  expect(composerEditor(input).getSelection().start).toBe(composerValue(input).length);
  if (!(input instanceof HTMLTextAreaElement)) expect(input.querySelector(".composer-reference")).toHaveTextContent(reference.title);
  update({ selectedThread: { ...selected, runState: { status: "running", id: "turn" } } });
  await fill("/effort hi");
  expect(await screen.findByRole("option", { name: /High/u })).toHaveAttribute("aria-disabled", "true");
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
  expect(await screen.findByText("Not supported by this model")).toBeVisible();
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
  await userEvent.click(await screen.findByRole("menuitem", { name: "Commands" }));
  expect(await screen.findByRole("listbox", { name: "Commands" })).toBeVisible();
  await waitFor(() => expect(input).toHaveFocus());
  await userEvent.keyboard("{Escape}");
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

it.each(["context", "compact"])("reuses the context display for /%s", async command => {
  vi.mocked(api.compactThread).mockResolvedValue({ status: "succeeded", operationId: "summary", trigger: "manual" });
  const { fill, store } = mount();
  await fill(`/${command}`);
  await userEvent.keyboard("{Enter}");
  expect(await screen.findByRole("dialog", { name: "Context usage" })).toBeVisible();
  if (command === "compact") {
    expect(await screen.findByRole("status")).toHaveTextContent("Compacted.");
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
  if (input instanceof HTMLTextAreaElement) {
    // A synthetic clipboard event has no native textarea insertion step.
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "/new");
    input.dispatchEvent(new InputEvent("input", { inputType: "insertFromPaste", bubbles: true }));
  } else input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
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
  if (input instanceof HTMLTextAreaElement) await userEvent.keyboard("{Enter}");
  else input.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertParagraph", bubbles: true, cancelable: true }));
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

it.each(["/effort is all you need", "/model zzzzz"])("does not block a literal %s", async text => {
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
  else input.blur();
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

it.skipIf(import.meta.env.VITE_COMPOSER_INPUT === "textarea").each(["/model son", "@plant"])("never activates %s restored by history", async text => {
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

it.each(["/model son", "@plant"])("does not activate %s restored by redo", async text => {
  const { input, fill, store } = mount();
  if (input instanceof HTMLTextAreaElement) {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new InputEvent("input", { inputType: "historyRedo", bubbles: true }));
    input.focus();
  } else {
    await fill(text);
    await userEvent.keyboard("{Control>}z{Shift>}z{/Shift}{/Control}");
  }
  await waitFor(() => expect(composerValue(input)).toBe(text));
  expect(screen.queryByRole("listbox")).toBeNull();
  await userEvent.keyboard("{Enter}");
  expect(composerValue(input)).toBe(`${text}\n`);
  expect(store.setModel).not.toHaveBeenCalled();
});

// Android readDOMChange synthesizes Enter for the extra native block even
// when the single-block schema cannot parse it into the document.
it.skipIf(import.meta.env.VITE_COMPOSER_INPUT === "textarea" || !navigator.userAgent.includes("Android")).each(["notes", "/model son"])("turns a native block mutation after %s into one break, not a confirmation", async text => {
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
