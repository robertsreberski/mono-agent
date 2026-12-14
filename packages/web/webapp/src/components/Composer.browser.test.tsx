import { resetComposerDraft } from "../composer-draft";
import { composerEditor, composerValue } from "../test/composer-input";
import { ConsoleVoiceScope } from "./ConsoleVoiceScope";
import { render, screen, waitFor } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { StartTurnInput } from "../types";
import { installVoiceFixture } from "../test/voice-fixtures";
import { api, uploadContent } from "../api";
import { agent, attachment, thread, uploadLimits } from "../test/fixtures";
import "../styles.css";

declare module "@vitest/browser/context" {
  interface BrowserCommands { composeMessage(text: string, commit: boolean): Promise<void> }
}

const storeMock = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));

vi.mock("../console-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../console-store")>();
  return {
    ...actual,
    useConsoleStore: () => storeMock.current,
    useUploadLimits: () => uploadLimits,
  };
});
vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    api: { createUpload: vi.fn(), deleteUpload: vi.fn() },
    uploadContent: vi.fn(),
  };
});

import { Composer } from "./Composer";
import { ModelChangeNotice, RunSettings } from "./Chat";
import { WebRuntimeProvider } from "../runtime";

type SendSubmission = (
  input: StartTurnInput,
  onThreadResolved?: (threadId: string) => void,
) => Promise<void>;

/**
 * Screenshot evidence is opt-in: `VITE_COMPOSER_HINT_SHOTS=<absolute dir>`
 * captures the composer at each viewport, and CI runs the same assertions
 * without it.
 */
const shotDirectory = import.meta.env.VITE_COMPOSER_HINT_SHOTS as string | undefined;

const capture = async (name: string): Promise<void> => {
  if (shotDirectory === undefined || shotDirectory.length === 0) return;
  await page.screenshot({ path: `${shotDirectory}/${name}.png` });
};

const onlineAgent = agent("agent");
const runningThread = thread("thread", "agent", {
  runState: { id: "turn-running", status: "running" },
});

function store(sendSubmission: SendSubmission): Record<string, unknown> {
  return {
    bootstrap: null,
    agents: [onlineAgent],
    threads: [runningThread],
    visibleThreads: [runningThread],
    selectedAgent: onlineAgent,
    selectedThread: runningThread,
    detail: null,
    selectedAgentId: onlineAgent.sourceId,
    selectedThreadId: runningThread.id,
    loading: false,
    detailLoading: false,
    selectionLoading: false,
    selectionError: null,
    error: null,
    actionError: null,
    connection: "live",
    showArchived: false,
    model: "",
    effort: "",
    modelOptions: [],
    effortOptions: [],
    skillRegistry: { status: "ready", items: [], total: 0 },
    selectAgent: vi.fn(),
    resolveThreadReference: () => undefined,
    selectThread: vi.fn(),
    createThread: vi.fn(),
    renameThread: vi.fn(),
    archiveThread: vi.fn(),
    unarchiveThread: vi.fn(),
    sendTurn: vi.fn(),
    sendSubmission,
    sendLiveInput: vi.fn(),
    cancelTurn: vi.fn().mockResolvedValue(undefined),
    setShowArchived: vi.fn(),
    setModel: vi.fn(),
    setEffort: vi.fn(),
    retry: vi.fn(),
    clearActionError: vi.fn(),
  };
}

/**
 * Screenshot evidence is opt-in: `VITE_MODEL_CHANGE_BANNER_SHOTS=<absolute dir>`
 * captures the composer with the model-change banner visible, and CI runs the
 * same geometry assertions without it.
 */
const bannerShotDirectory = import.meta.env.VITE_MODEL_CHANGE_BANNER_SHOTS as string | undefined;

const captureBanner = async (name: string): Promise<void> => {
  if (bannerShotDirectory === undefined || bannerShotDirectory.length === 0) return;
  await page.screenshot({ path: `${bannerShotDirectory}/${name}.png` });
};

const NOTICE_COPY = "Model changed — the next reply rebuilds this conversation's context from its text history.";

function noticeStore(): Record<string, unknown> {
  const changedFrom = "pi:openai-codex:gpt-5.5";
  const changedTo = "pi:anthropic:claude-sonnet-4.5";
  const base = store(vi.fn<SendSubmission>().mockResolvedValue(undefined));
  const selectedThread = thread("thread", "agent");
  const selectedAgent = agent("agent", {
    models: [changedFrom, changedTo],
    defaultModel: changedFrom,
    defaultEffort: "high",
    modelOptions: {
      [changedFrom]: { label: "GPT-5.5 Codex", reasoning: true, effortLevels: ["low", "high"] },
      [changedTo]: { label: "Claude Sonnet 4.5", reasoning: true, effortLevels: ["low", "high"] },
    },
  });
  return {
    ...base,
    model: changedTo,
    effort: "",
    modelOptions: [changedFrom, changedTo],
    effortOptions: ["low", "high"],
    effectiveModel: changedTo,
    effectiveEffort: "high",
    hasRunOverride: false,
    resetRunOverride: vi.fn(),
    setModel: vi.fn(),
    setEffort: vi.fn(),
    selectedThread,
    selectedThreadId: selectedThread.id,
    threads: [selectedThread],
    visibleThreads: [selectedThread],
    selectedAgent,
    agents: [selectedAgent],
    selectedAgentId: selectedAgent.sourceId,
    detail: {
      thread: selectedThread,
      messages: [{
        id: "assistant-one",
        threadId: selectedThread.id,
        role: "assistant",
        parts: [{ type: "text", text: "done" }],
        attachments: [],
        createdAt: "2026-07-17T10:00:00.000Z",
        updatedAt: "2026-07-17T10:00:00.000Z",
        finishedAt: "2026-07-17T10:00:00.000Z",
        status: "complete",
        attribution: {
          requested: { model: changedFrom, effort: "high" },
          executed: { model: changedFrom, effort: "high" },
          disposition: "requested" as const,
          transitions: [],
          retries: [],
        },
      }],
    },
    catalogByProvider: {},
    ensureProviderCatalog: vi.fn(),
  };
}

describe.each([
  { label: "mobile", width: 390, height: 844 },
  { label: "desktop", width: 1440, height: 900 },
])("model-change banner at the $label viewport", ({ label, width, height }) => {
  it("renders above the input without overlapping the action row", async () => {
    await page.viewport(width, height);
    storeMock.current = noticeStore();
    render(
      <WebRuntimeProvider>
        <div style={{ width: "100vw", minHeight: "160px" }}>
          <Composer runSettings={RunSettings} notice={<ModelChangeNotice />} />
        </div>
      </WebRuntimeProvider>,
    );

    // A textual assertion alone would have passed before this bug too: the old
    // notice rendered the same copy inside the action row. The geometry below
    // is the regression coverage.
    const matches = screen.getAllByText(NOTICE_COPY);
    expect(matches).toHaveLength(1);
    const notice = matches[0] as HTMLElement;
    expect(notice).toBeVisible();
    expect(notice).toHaveAttribute("role", "status");
    expect(notice).toHaveAttribute("aria-live", "polite");
    expect(notice.closest(".composer-actions")).toBeNull();
    expect(notice.closest(".model-controls")).toBeNull();
    expect(document.querySelector(".model-change-notice")).toBeNull();
    const root = notice.closest(".composer-root");
    expect(root).not.toBeNull();

    const noticeBox = notice.getBoundingClientRect();
    const rootBox = (root as Element).getBoundingClientRect();
    const inputRow = document.querySelector(".composer-input-row");
    const actions = document.querySelector(".composer-actions");
    expect(inputRow).not.toBeNull();
    expect(actions).not.toBeNull();
    const inputBox = (inputRow as Element).getBoundingClientRect();
    const actionsBox = (actions as Element).getBoundingClientRect();
    const triggerBox = screen
      .getByRole("button", { name: "Model and reasoning effort" })
      .getBoundingClientRect();

    // The banner sits above the textarea and spans the composer's width.
    expect(noticeBox.bottom).toBeLessThanOrEqual(inputBox.top);
    expect(noticeBox.left).toBeGreaterThanOrEqual(rootBox.left);
    expect(noticeBox.right).toBeLessThanOrEqual(rootBox.right);
    expect(noticeBox.width).toBeGreaterThan(rootBox.width * 0.9);
    // It shares no pixels with the action row or the model trigger beneath it.
    const overlaps = (a: DOMRect, b: DOMRect): boolean =>
      a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    expect(overlaps(noticeBox, actionsBox)).toBe(false);
    expect(overlaps(noticeBox, triggerBox)).toBe(false);
    expect(noticeBox.bottom).toBeLessThanOrEqual(actionsBox.top);
    expect(noticeBox.bottom).toBeLessThanOrEqual(triggerBox.top);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    await captureBanner(`model-change-banner-${label}`);
  });
});

describe.each([[1440, 900, "desktop"], [390, 844, "phone"]])("manual compaction composer at %ipx", (width, height, label) => {
  it("shows the note and blocks new-turn submission without disabling text input", async () => {
    await page.viewport(width, height);
    const send = vi.fn<SendSubmission>().mockResolvedValue(undefined);
    storeMock.current = { ...store(send), selectedThread: thread("thread", "agent", {
      compaction: { status: "running", trigger: "manual", startedAt: "2026-09-28T10:00:00Z" },
    }) };
    render(<WebRuntimeProvider><Composer /></WebRuntimeProvider>);
    expect(screen.getByText("Compacting context — you can send when it finishes.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    const input = screen.getByRole("combobox", { name: "Message" });
    expect(input).not.toBeDisabled();
    await userEvent.fill(input, "A fictional follow-up");
    await userEvent.type(input, "{Control>}{Enter}{/Control}");
    await userEvent.type(input, "{Control>}{Shift>}{Enter}{/Shift}{/Control}");
    expect(send).not.toHaveBeenCalled();
    const shots = import.meta.env.VITE_CONTEXT_FOLLOWUP_SHOTS as string | undefined;
    if (shots) await page.screenshot({ path: `${shots}/composer-compacting-${label}.png` });
    expect(send).not.toHaveBeenCalled();
  });
});

beforeEach(() => {
  vi.clearAllMocks();
  resetComposerDraft();
  localStorage.clear();
  document.body.style.margin = "0";
});

describe.each([
  { label: "desktop", width: 1_440, height: 900 },
  { label: "mobile", width: 390, height: 844 },
  { label: "narrow mobile", width: 360, height: 800 },
])("single composer submission at the $label viewport", ({ label, width, height }) => {
  it("keeps one Send action and submits through the server-authoritative path", async () => {
    await page.viewport(width, height);
    const sendSubmission = vi.fn<SendSubmission>().mockResolvedValue(undefined);
    storeMock.current = store(sendSubmission);
    render(
      <WebRuntimeProvider>
        <div style={{ width: "100vw", minHeight: "160px" }}>
          <Composer />
        </div>
      </WebRuntimeProvider>,
    );

    expect(screen.queryByRole("button", { name: "Steer this message" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Send message" })).toHaveLength(1);
    const input = screen.getByRole("combobox", { name: "Message" });
    await userEvent.fill(input, "Use the authoritative state");
    await userEvent.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => expect(sendSubmission).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Use the authoritative state" }),
      expect.any(Function),
    ));
    // No keyboard-shortcut line on any layout: with no status to show, the hint
    // row collapses instead of spending composer height on a reminder.
    expect(screen.queryByText(/to send/u)).not.toBeInTheDocument();
    expect(document.querySelector(".composer-hint")?.getBoundingClientRect().height ?? -1)
      .toBe(0);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    await capture(`composer-${label.replace(/\s+/gu, "-")}`);
  });
});


describe.each([
  ["MacIntel", "Meta"],
  ["Win32", "Control"],
])("fixed Enter behavior on %s", (platform, modifier) => {
  it("preserves newlines, sends, steers, and ignores Escape", async () => {
    await page.viewport(1440, 900);
    const platformSpy = vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    try {
      const send = vi.fn<SendSubmission>().mockResolvedValue(undefined);
      storeMock.current = store(send);
      render(<WebRuntimeProvider><Composer /></WebRuntimeProvider>);
      const input = screen.getByRole("combobox", { name: "Message" });
      const submit = vi.spyOn(input.closest("form")!, "requestSubmit");
      await userEvent.fill(input, "first");
      await userEvent.keyboard("{Escape}");
      expect(storeMock.current.cancelTurn).not.toHaveBeenCalled();
      await userEvent.keyboard("{Enter}");
      expect(send).not.toHaveBeenCalled();
      expect(composerValue(input)).toBe("first\n");
      await userEvent.keyboard("second");
      await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
      expect(send).not.toHaveBeenCalled();
      expect(composerValue(input)).toBe("first\nsecond\n");
      await userEvent.keyboard("third");
      await userEvent.keyboard(`{${modifier}>}{Enter}{/${modifier}}`);
      await waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ text: "first\nsecond\nthird" }), expect.any(Function)));
      expect(send).toHaveBeenCalledTimes(1);
      expect(submit).toHaveBeenCalledTimes(1);
      send.mockClear();
      await userEvent.fill(input, "steer");
      await userEvent.keyboard(`{${modifier}>}{Shift>}{Enter}{/Shift}{/${modifier}}`);
      await waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ text: "steer" }), expect.any(Function)));
      expect(send).toHaveBeenCalledTimes(1);
      expect(submit).toHaveBeenCalledTimes(2);
      submit.mockRestore();
      await userEvent.click(screen.getByRole("button", { name: "Stop response" }));
      expect(storeMock.current.cancelTurn).toHaveBeenCalledWith("user-stop");
    } finally { platformSpy.mockRestore(); }
  });
});

it("dismisses slash suggestions without stopping the run or removing literal text", async () => {
  const send = vi.fn<SendSubmission>();
  storeMock.current = store(send);
  render(<WebRuntimeProvider><Composer /></WebRuntimeProvider>);
  const input = screen.getByRole("combobox", { name: "Message" });
  await userEvent.fill(input, "/stop");
  expect(await screen.findByRole("option", { name: /Stop response/u })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("listbox", { name: "Commands" })).toBeNull());
  expect(composerValue(input)).toBe("/stop");
  expect(storeMock.current.cancelTurn).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it.each(["text", "file", "mixed", "file drop"])("handles %s clipboard or drop without duplicating text or uploads", async (kind) => {
  const send = vi.fn<SendSubmission>();
  storeMock.current = store(send);
  vi.mocked(api.createUpload).mockResolvedValue(attachment("notes", { name: "notes.md", contentType: "text/markdown" }));
  vi.mocked(uploadContent).mockImplementation(async upload => ({ ...upload, uploaded: true }));
  vi.mocked(api.deleteUpload).mockResolvedValue(undefined);
  render(<WebRuntimeProvider><Composer /></WebRuntimeProvider>);
  const input = screen.getByRole("combobox", { name: "Message" });
  await userEvent.fill(input, "Keep this");
  const data = new DataTransfer();
  if (kind !== "file") data.setData("text/plain", " draft\nintact");
  if (kind !== "text") data.items.add(new File(["A note"], "notes.md", { type: "text/markdown" }));
  const paste = kind === "file drop"
    ? new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true })
    : new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true });
  input.dispatchEvent(paste);
  if (kind === "text") {
    // Synthetic paste has no browser default. Simulate only its native edit.
    if (!paste.defaultPrevented) document.execCommand("insertText", false, data.getData("text/plain"));
    expect(composerValue(input)).toBe("Keep this draft\nintact");
    expect(api.createUpload).not.toHaveBeenCalled();
  } else {
    // With uploads enabled, even a mixed paste is files ONLY.
    expect(paste.defaultPrevented).toBe(true);
    expect(await screen.findByText("notes.md")).toBeVisible();
    expect(api.createUpload).toHaveBeenCalledTimes(1);
    expect(uploadContent).toHaveBeenCalledTimes(1);
    expect(composerValue(input)).toBe("Keep this");
  }
  expect(send).not.toHaveBeenCalled();
});

describe.each([
  { method: "pointer", width: 390, height: 844 },
  { method: "keyboard", width: 1440, height: 900 },
])("skill browser $method selection", ({ method, width, height }) => {
  it("focuses the composer during selection and keeps the inserted caret after close", async () => {
    await page.viewport(width, height);
    const send = vi.fn<SendSubmission>().mockResolvedValue(undefined);
    storeMock.current = {
      ...store(send),
      skillRegistry: { status: "ready", items: [{
        name: "research", description: "Find primary sources",
        availability: "on-demand", reference: "$research",
      }], total: 1 },
    };
    render(<WebRuntimeProvider><Composer /></WebRuntimeProvider>);
    const input = screen.getByRole("combobox", { name: "Message" });
    const browse = screen.getByRole("button", { name: "Browse skills" });
    await userEvent.fill(input, "Before after");
    composerEditor(input).setSelection({ start: 7, end: 7 });
    input.dispatchEvent(new Event("select", { bubbles: true }));
    await userEvent.click(browse);
    const dialog = await screen.findByRole("dialog", { name: "Skills" });
    expect(dialog).toBeVisible();
    const option = screen.getByRole("option", { name: /\$research, On demand/u });
    let focusedInSelectionEvent = false;
    let focusedEffectivelyInSelectionEvent = false;
    let triggerFocusedAfterSelection = false;
    const nativeFocus = input.focus.bind(input);
    const focus = vi.spyOn(input, "focus").mockImplementation((...args) => {
      const inSelectionEvent = window.event?.type === (method === "pointer" ? "click" : "keydown");
      if (inSelectionEvent) focusedInSelectionEvent = true;
      nativeFocus(...args);
      // The gesture-bound focus must actually land; a later non-gesture focus
      // (e.g. dialog final focus) would not raise the WebKit keyboard.
      if (inSelectionEvent && document.activeElement === input) focusedEffectivelyInSelectionEvent = true;
    });
    const nativeTriggerFocus = browse.focus.bind(browse);
    const triggerFocus = vi.spyOn(browse, "focus").mockImplementation((...args) => {
      triggerFocusedAfterSelection = true;
      nativeTriggerFocus(...args);
    });
    try {
      if (method === "pointer") {
        await userEvent.click(option);
      } else {
        await userEvent.click(screen.getByRole("combobox", { name: "Search skills" }));
        await userEvent.keyboard("{Enter}");
      }
      await waitFor(() => expect(composerValue(input)).toBe("Before $research after"));
      if (method === "pointer") {
        expect(focusedInSelectionEvent).toBe(true);
        expect(focusedEffectivelyInSelectionEvent).toBe(true);
      }
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Skills" })).not.toBeInTheDocument());
      // Base UI's final-focus cleanup runs after close; it must not steal focus
      // back to the trigger even after the controlled textarea's caret update.
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      expect(document.activeElement).toBe(input);
      const caret = "Before $research ".length;
      expect(composerEditor(input).getSelection()).toMatchObject({ start: caret, end: caret });
      expect(triggerFocusedAfterSelection).toBe(false);
      expect(send).not.toHaveBeenCalled();
    } finally {
      focus.mockRestore();
      triggerFocus.mockRestore();
    }
  });
});

it.each(["close button", "Escape"])("returns focus to the book trigger when dismissing skills via %s", async (dismissal) => {
  storeMock.current = store(vi.fn<SendSubmission>().mockResolvedValue(undefined));
  render(<WebRuntimeProvider><Composer /></WebRuntimeProvider>);
  const browse = screen.getByRole("button", { name: "Browse skills" });
  await userEvent.click(browse);
  expect(await screen.findByRole("dialog", { name: "Skills" })).toBeVisible();
  if (dismissal === "Escape") {
    await userEvent.keyboard("{Escape}");
  } else {
    await userEvent.click(screen.getByRole("button", { name: "Close skills" }));
  }
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Skills" })).not.toBeInTheDocument());
  expect(document.activeElement).toBe(browse);
});

describe("voice and existing text drafts", () => {
  let fixture: ReturnType<typeof installVoiceFixture> | undefined;
  afterEach(() => fixture?.restore());
  it("blocks both modified shortcuts while recording", async () => {
    fixture = installVoiceFixture();
    const send = vi.fn<SendSubmission>();
    storeMock.current = { ...store(send), conversationVisible: true, bootstrap: { voice: { enabled: true, maxBytes: 10485760 } }, captureAttachmentSubmission: vi.fn(), selectionGeneration: 0 };
    render(<WebRuntimeProvider><ConsoleVoiceScope><Composer /></ConsoleVoiceScope></WebRuntimeProvider>);
    const input = screen.getByRole("combobox", { name: "Message" });
    await userEvent.fill(input, "Keep this draft");
    await userEvent.click(screen.getByRole("button", { name: "Add files and tools" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Record audio" }));
    await screen.findByRole("button", { name: "Stop recording" });
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    input.focus();
    await userEvent.keyboard("{Control>}{Enter}{Shift>}{Enter}{/Shift}{/Control}");
    expect(composerValue(input)).toBe("Keep this draft");
    expect(send).not.toHaveBeenCalled();
  });
  it("offers Record audio beside a nonempty draft without requesting permission until selected", async () => {
    fixture = installVoiceFixture();
    const send = vi.fn<SendSubmission>();
    storeMock.current = { ...store(send), bootstrap: { voice: { enabled: true, maxBytes: 10485760 } }, captureAttachmentSubmission: vi.fn(), selectionGeneration: 0 };
    render(<WebRuntimeProvider><ConsoleVoiceScope><Composer /></ConsoleVoiceScope></WebRuntimeProvider>);
    const input = screen.getByRole("combobox", { name: "Message" });
    await userEvent.fill(input, "Keep this fictional draft intact.");
    await userEvent.click(screen.getByRole("button", { name: "Add files and tools" }));
    expect(await screen.findByRole("menuitem", { name: "Record audio" })).toHaveAttribute("aria-disabled", "false");
    expect(composerValue(input)).toBe("Keep this fictional draft intact.");
    expect(fixture.getUserMedia).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    await userEvent.keyboard("{Escape}");
    expect(composerValue(input)).toBe("Keep this fictional draft intact.");
  });
});

it("blocks both modified shortcuts during submission review", async () => {
  const send = vi.fn<SendSubmission>();
  storeMock.current = { ...store(send), submissionReview: { current: { status: "checking" } } };
  render(<WebRuntimeProvider><Composer /></WebRuntimeProvider>);
  const input = screen.getByRole("combobox", { name: "Message" });
  await userEvent.fill(input, "Keep this draft");
  expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
  await userEvent.keyboard("{Control>}{Enter}{Shift>}{Enter}{/Shift}{/Control}");
  expect(composerValue(input)).toBe("Keep this draft");
  expect(send).not.toHaveBeenCalled();
});

describe.skipIf(import.meta.env.VITE_COMPOSER_INPUT === "textarea")("inline editor", () => {
  const ref = "web:b767BA48-049c-4107-8a11-22058763d286";
  const dated = `${ref}#2030-04-15`;
  function mount() {
    const send = vi.fn<SendSubmission>().mockResolvedValue(undefined);
    const selectThread = vi.fn();
    storeMock.current = { ...store(send), selectThread };
    const view = render(<WebRuntimeProvider><Composer /></WebRuntimeProvider>);
    const input = screen.getByRole("combobox", { name: "Message" });
    input.focus();
    return { input, view, send, selectThread, editor: composerEditor(input) };
  }

  it.each([
    ["iOS Enter", 13, "insertParagraph"], ["Shift+Enter", 13, "insertLineBreak"],
    ["Android IME", 229, "insertParagraph"],
  ] as const)("inserts exactly one break for %s keydown followed by beforeinput", async (_, keyCode, inputType) => {
    const { input, editor, send } = mount();
    await userEvent.fill(input, "notes");
    const options = { bubbles: true, cancelable: true };
    const key = new KeyboardEvent("keydown", { ...options, key: "Enter", keyCode, shiftKey: inputType === "insertLineBreak" });
    input.dispatchEvent(key);
    expect(key.defaultPrevented).toBe(false);
    expect(editor.text).toBe("notes");
    const before = new InputEvent("beforeinput", { ...options, inputType });
    input.dispatchEvent(before);
    expect(before.defaultPrevented).toBe(true);
    input.dispatchEvent(new KeyboardEvent("keyup", { ...options, key: "Enter", keyCode }));
    expect(editor.text).toBe("notes\n");
    // ProseMirror schedules its iOS keydown fallback 200ms after the press.
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(editor.text).toBe("notes\n");
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["type", "paste"])("keeps an existing chip and separates adjacent text on both sides (%s)", async action => {
    const { input, editor } = mount();
    editor.setText(ref);
    await screen.findByText("Conversation b767ba48");
    for (const pos of [ref.length, 0]) {
      editor.setSelection({ start: pos, end: pos });
      if (action === "type") await userEvent.keyboard("x");
      else {
        const data = new DataTransfer();
        data.setData("text/plain", "x");
        input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
      }
      expect(editor.text).toBe(pos ? `${ref} x` : `x ${ref}`);
      expect(input.querySelector(".composer-reference")).toHaveAttribute("title", ref);
      await userEvent.keyboard("{Control>}z{/Control}");
      expect(editor.text).toBe(ref);
      expect(input.querySelector(".composer-reference")).toHaveAttribute("title", ref);
    }
  });

  it("places the caret after a newly pasted chip's separator and allows deleting it", async () => {
    const { input, editor } = mount();
    const data = new DataTransfer();
    data.setData("text/plain", ref);
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    expect(editor.text).toBe(`${ref} `);
    expect(editor.getSelection().start).toBe(ref.length + 1);
    await userEvent.keyboard("x");
    expect(editor.text).toBe(`${ref} x`);
    await userEvent.keyboard("{Control>}z{/Control}");
    expect(editor.text).toBe(`${ref} `);
    await userEvent.keyboard("{Backspace}");
    expect(editor.text).toBe(ref);
    await userEvent.keyboard("{Backspace}");
    expect(editor.text).toBe("");
  });

  it("navigates, selects, copies and deletes one raw atom, preserving undo/redo", async () => {
    const { input, editor, selectThread } = mount();
    await userEvent.fill(input, `🌿 ${dated}!`);
    const chip = await screen.findByText("Conversation b767ba48");
    expect(chip).toHaveAttribute("title", dated);
    await userEvent.click(chip);
    expect(editor.getSelection()).toMatchObject({ start: 3, end: 3 + dated.length });
    expect(chip).toHaveClass("is-selected");
    expect(selectThread).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /Open Conversation/u })).toBeNull();
    await userEvent.keyboard("{ArrowLeft}");
    expect(editor.getSelection()).toMatchObject({ start: 3, end: 3 });
    await userEvent.keyboard("{ArrowRight}");
    expect(editor.getSelection().start).toBe(3 + dated.length);
    await userEvent.keyboard("{Shift>}{ArrowLeft}{/Shift}");
    expect(editor.getSelection()).toEqual({ start: 3, end: 3 + dated.length, direction: "backward" });
    const transfer = new DataTransfer();
    input.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData: transfer }));
    expect(transfer.getData("text/plain")).toBe(dated);
    expect(transfer.getData("text/html")).toBe("");
    const denied = new DataTransfer();
    vi.spyOn(denied, "setData").mockImplementation(() => { throw new Error("refused"); });
    input.dispatchEvent(new ClipboardEvent("cut", { bubbles: true, cancelable: true, clipboardData: denied }));
    expect(editor.text).toBe(`🌿 ${dated}!`);
    transfer.clearData();
    input.dispatchEvent(new ClipboardEvent("cut", { bubbles: true, cancelable: true, clipboardData: transfer }));
    expect(transfer.getData("text/plain")).toBe(dated);
    expect(editor.text).toBe("🌿 !");
    await userEvent.keyboard("{Control>}z{/Control}");
    expect(editor.text).toBe(`🌿 ${dated}!`);
    await userEvent.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
    expect(editor.text).toBe("🌿 !");
    await userEvent.keyboard("{Control>}z{/Control}");
    editor.setSelection({ start: 3, end: 3 });
    await userEvent.keyboard("{Delete}");
    expect(editor.text).toBe("🌿 !");
    await userEvent.keyboard("{Control>}z{/Control}");
    editor.setSelection({ start: 3 + dated.length, end: 3 + dated.length });
    await userEvent.keyboard("{Backspace}");
    expect(editor.text).toBe("🌿 !");
  });

  it("refreshes a title without rewriting raw text or inserting an undo step", async () => {
    const { input, editor, view, send } = mount();
    await userEvent.fill(input, ref);
    const chip = await screen.findByText("Conversation b767ba48");
    const resolve = vi.fn((id: string) => ({ id, title: "Seed catalogue" }));
    storeMock.current = { ...store(send), resolveThreadReference: resolve };
    view.rerender(<WebRuntimeProvider><Composer /></WebRuntimeProvider>);
    expect(resolve).toHaveBeenCalledWith(ref.slice(4).toLowerCase());
    expect(chip).toHaveTextContent("Seed catalogue");
    expect(editor.text).toBe(`${ref} `);
    await userEvent.keyboard("{Control>}z{/Control}");
    expect(editor.text).toBe("");
  });

  it("coalesces a long draft's deferred recognition and ignores a replaced revision", async () => {
    const { input, editor } = mount();
    const draft = `${"a ".repeat(17000)}${ref}`;
    editor.replaceRange({ start: 0, end: 0 }, draft);
    expect(editor.text).toBe(draft);
    editor.replaceRange({ start: 0, end: draft.length }, "Updated");
    editor.replaceRange({ start: 0, end: 7 }, `${draft}#2030-04-15`);
    await waitFor(() => expect(input.querySelector(".composer-reference")).toHaveAttribute("title", dated));
    await userEvent.keyboard("{Control>}z{/Control}");
    expect(editor.text).toBe("Updated");
  });

  it("keeps a failed send's raw reference alongside newer edits", async () => {
    const { input, editor, send } = mount();
    let reject!: () => void;
    send.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = () => fail(new Error("unavailable")); }));
    await userEvent.fill(input, dated);
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(editor.text).toBe("");
    await userEvent.keyboard("new notes");
    reject();
    await waitFor(() => expect(editor.text).toBe(`${dated}\n\nnew notes`));
    expect(input.querySelector(".composer-reference")).toHaveAttribute("title", dated);
    expect(screen.getByRole("combobox", { name: "Message" })).toBe(input);
  });

  it.each([true, false])("extends a chip with a date, sends raw once and cannot undo a send (auto-space: %s)", async keepSpace => {
    const { input, send, editor } = mount();
    await userEvent.fill(input, ref);
    if (!keepSpace) await userEvent.keyboard("{Backspace}");
    await userEvent.keyboard("#2030-");
    expect(input.querySelector(".composer-reference")).toHaveAttribute("title", ref);
    expect(editor.text).toBe(`${ref} #2030-`);
    await userEvent.keyboard("04-15");
    expect(editor.text).toBe(`${dated} `);
    expect(input.querySelector(".composer-reference")).toHaveAttribute("title", dated);
    await userEvent.keyboard("{Control>}{Shift>}{Enter}{/Shift}{/Control}");
    await waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ text: dated }), expect.any(Function)));
    expect(send).toHaveBeenCalledTimes(1);
    await userEvent.keyboard("{Control>}z{/Control}");
    expect(editor.text).toBe("");
  });

  it.each(["paste", "drop"])("accepts only plain text from HTML %s", async action => {
    const { input, editor } = mount();
    await userEvent.fill(input, "");
    const data = new DataTransfer();
    data.setData("text/html", "<b>Wrong</b>");
    data.setData("text/plain", `Right\n${ref}\n`);
    const init = { bubbles: true, cancelable: true };
    input.dispatchEvent(action === "paste"
      ? new ClipboardEvent(action, { ...init, clipboardData: data })
      : new DragEvent(action, { ...init, dataTransfer: data }));
    expect(editor.text).toBe(`Right\n${ref}\n`);
    expect(input.querySelector("b")).toBeNull();
    expect(input.querySelector(".composer-reference")).toHaveAttribute("title", ref);
  });

  it.skipIf(!navigator.userAgent.includes("Chrome"))("defers recognition and modified Enter during Chromium composition", async () => {
    const { input, editor, send } = mount();
    await userEvent.fill(input, "");
    const submit = vi.spyOn(input.closest("form")!, "requestSubmit");
    await commands.composeMessage(dated, false);
    await waitFor(() => expect(editor.composing).toBe(true));
    expect(input.textContent).toContain(dated);
    expect(input.querySelector(".composer-reference")).toBeNull();
    for (const shiftKey of [true, false]) {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, shiftKey, isComposing: shiftKey, bubbles: true }));
    }
    expect(send).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    await commands.composeMessage(dated, true);
    expect(submit).not.toHaveBeenCalled();
    submit.mockRestore();
    await waitFor(() => expect(input.querySelector(".composer-reference")).toHaveAttribute("title", dated));
    expect(editor.text).toBe(`${dated} `);
    expect(send).not.toHaveBeenCalled();
    await userEvent.keyboard("{Control>}z{/Control}");
    expect(editor.text).toBe("");
  });
});
