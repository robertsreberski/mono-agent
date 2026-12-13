import { type AppendMessage, useAssistantRuntime } from "@assistant-ui/react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { agent, attachment, bootstrap, thread } from "../test/fixtures";
import type { UploadLimits, WebAttachment } from "../types";
import "../styles.css";

const EXTENSION_ID = "kehghgpcncogfhnhfjcflnclopebgfcj";
const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}`;
const limits: UploadLimits = { maxFileBytes: 1024 * 1024, maxFilesPerTurn: 10, maxTurnBytes: 4 * 1024 * 1024, accept: ["image/png", "text/markdown", "audio/webm"] };

const storeMock = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));

// Observe both runtime entry points without substituting a composer,
// attachment core or queue. Normal thread.append goes through enqueue.
let direct: (message: AppendMessage) => Promise<void>;
vi.mock("@assistant-ui/react", async importOriginal => {
  const actual = await importOriginal<typeof import("@assistant-ui/react")>();
  return { ...actual, useExternalStoreRuntime: (options: Parameters<typeof actual.useExternalStoreRuntime>[0]) => {
    direct = message => Promise.resolve(options.onNew(message));
    return actual.useExternalStoreRuntime(options);
  } };
});
vi.mock("../console-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../console-store")>();
  return { ...actual, useConsoleStore: () => storeMock.current, useUploadLimits: () => limits };
});
vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return { ...actual, api: { createUpload: vi.fn(), deleteUpload: vi.fn(), browserStatus: vi.fn() }, uploadContent: vi.fn() };
});

import { api, uploadContent } from "../api";
import { NotesReceiver } from "../design-notes";
import type { DeliveryResult } from "../../../src/browser-design-notes.js";
import { VoiceComposerScope } from "./VoiceComposer";
import { VoiceRecorder } from "../voice-recorder";
import { FixtureMediaRecorder, installVoiceFixture } from "../test/voice-fixtures";
import { Composer } from "./Composer";
import { SidePanelBridge } from "./SidePanelBridge";
import { WebRuntimeProvider } from "../runtime";
import { resetExtensionBridgeForTests, setSidePanelEmbedForTests } from "../extension-bridge";

let runtime: NonNullable<ReturnType<typeof useAssistantRuntime>>;
function RuntimeProbe() { runtime = useAssistantRuntime()!; return null; }
const alpha = agent("alpha");
const open = thread("thread-one", "alpha", { title: "Fictional checkout page" });

function store(): Record<string, unknown> {
  return {
    bootstrap: { ...bootstrap([alpha], [open]), browserExtension: { ids: [EXTENSION_ID] } },
    agents: [alpha], threads: [open], visibleThreads: [open],
    selectedAgent: alpha, selectedThread: open, detail: null,
    selectedAgentId: alpha.sourceId, selectedThreadId: open.id,
    loading: false, detailLoading: false, selectionLoading: false, selectionError: null,
    error: null, actionError: null, connection: "live", showArchived: false,
    model: "", effort: "", modelOptions: [], effortOptions: [],
    skillRegistry: { status: "ready", items: [], total: 0 },
    selectAgent: vi.fn(), selectThread: vi.fn(), createThread: vi.fn(), sendTurn: vi.fn(),
    sendSubmission: vi.fn().mockResolvedValue(undefined), sendLiveInput: vi.fn(),
    cancelTurn: vi.fn().mockResolvedValue(undefined), setModel: vi.fn(), setEffort: vi.fn(),
  };
}

async function screenshotPng(): Promise<Blob> {
  const canvas = new OffscreenCanvas(24, 12);
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#2f6f4f";
  context.fillRect(0, 0, 24, 12);
  return await canvas.convertToBlob({ type: "image/png" });
}

async function pick(overrides: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return {
    type: "mono-agent/pick", version: 1, id: "pick-1", target: { sourceId: alpha.sourceId, threadId: open.id },
    page: { url: "http://localhost:5173/checkout", title: "Checkout — Example shop" },
    element: { selector: "#pay", html: "<button id=\"pay\">Pay now</button>", text: "Pay now", rect: { x: 10, y: 20, width: 80, height: 30 } },
    screenshot: await screenshotPng(),
    ...overrides,
  };
}

function deliver(data: unknown, { origin = EXTENSION_ORIGIN, source = window.parent as MessageEventSource | null } = {}): void {
  window.dispatchEvent(new MessageEvent("message", { data, origin, source }));
}

const results = () => vi.mocked(window.parent.postMessage).mock.calls
  .flatMap(([data]) => (data as { type?: string }).type === "mono-agent/pick-result" ? [[(data as { id: string }).id, (data as { outcome: string }).outcome]] : []);

const chipNames = () => [...document.querySelectorAll(".composer-attachments .attachment-name")].map((node) => node.textContent);

describe("Chrome side panel picks", () => {
  let uploads: WebAttachment[];
  let parentPost: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    expect(window.parent).not.toBe(window); // the browser runner frames every test document
    resetExtensionBridgeForTests();
    setSidePanelEmbedForTests(true);
    storeMock.current = store();
    uploads = [];
    let next = 0;
    vi.mocked(api.createUpload).mockImplementation(async (file: File) => {
      const value = attachment(`upload-${String(++next)}`, { name: file.name, contentType: file.type, sizeBytes: file.size });
      uploads.push(value);
      return value;
    });
    vi.mocked(uploadContent).mockImplementation(async (value) => ({ ...value, uploaded: true }));
    vi.mocked(api.deleteUpload).mockResolvedValue(undefined);
    parentPost = vi.spyOn(window.parent, "postMessage").mockImplementation(() => undefined);
  });

  afterEach(async () => {
    // Unmount while the upload mocks still answer: unsent attachments are deleted then.
    cleanup();
    await new Promise((resolve) => setTimeout(resolve, 0));
    parentPost.mockRestore();
    setSidePanelEmbedForTests(false);
    resetExtensionBridgeForTests();
    vi.resetAllMocks();
  });

  const app = () => <WebRuntimeProvider><RuntimeProbe /><SidePanelBridge chatVisible /><Composer key={String(storeMock.current?.selectedAgentId)} /></WebRuntimeProvider>;
  const mount = () => render(app());

  async function notesFixture(voice = false) {
    storeMock.current!.detail = { thread: open, messages: [] };
    const view = voice ? render(<WebRuntimeProvider><RuntimeProbe /><VoiceComposerScope><Composer /></VoiceComposerScope></WebRuntimeProvider>) : mount();
    const results: DeliveryResult[] = [];
    const receiver = new NotesReceiver(result => results.push(result));
    const target = { threadId: open.id, sourceId: alpha.sourceId };
    receiver.select({ ...target, token: "one" });
    const identity = { version: 1, type: "mono-agent/design-notes", peer: receiver.peer, contextToken: "one", target,
      attempt: 1, batchId: "123456abcdef", expiresAt: Date.now() + 50_000 };
    const image = await screenshotPng();
    const notes = [{ number: 1, comment: "Review this", missing: false, redactions: 0, url: "https://example.test/",
      element: { selector: "button", text: "Order", html: "", details: null, rect: { x: 1, y: 1, width: 5, height: 5 } }, image, omission: null }];
    const send = (op: string, extra?: object) => receiver.receive({ ...identity, op, ...(op === "stage" ? { notes } : {}), ...extra });
    const result = (outcome: string) => waitFor(() => expect(results.at(-1)?.outcome).toBe(outcome));
    return { receiver, view, results, send, result, target, identity, notes };
  }

  it("publishes a staged pair only on commit; status on return never repeats it", async () => {
    const { send, result, target, receiver, results } = await notesFixture();
    const composer = runtime.thread.composer;
    await composer.addAttachment(new File(["Manual"], "design-notes-123456abcdef.md", { type: "text/markdown" }));
    composer.setText("Existing text");
    composer.setQuote({ messageId: "example", text: "Existing quote" });
    send("stage"); await result("staged");
    expect(composer.getState().attachments).toHaveLength(1);
    send("commit"); await result("attached");
    expect(composer.getState().attachments.map(item => item.id)).toEqual(["upload-1", "upload-2", "upload-3"]);
    expect(composer.getState().text).toBe("Existing text");
    expect(composer.getState().quote?.text).toBe("Existing quote");
    receiver.select(); receiver.select({ ...target, token: "two" });
    results.length = 0; // the original success ACK was lost
    send("status", { currentToken: "two" }); await result("attached");
    await composer.getAttachmentByIndex(1).remove();
    send("status", { currentToken: "two" }); await result("previous");
    expect(api.createUpload).toHaveBeenCalledTimes(3);
    expect(storeMock.current!.sendSubmission).not.toHaveBeenCalled();
  });

  it("expires a private stage and rejects replay even after ledger eviction", async () => {
    const { send, result } = await notesFixture();
    const expiresAt = Date.now() + 1_000;
    send("stage", { expiresAt }); await result("staged");
    await result("cancelled");
    expect(api.deleteUpload).toHaveBeenCalledTimes(2);
    for (let attempt = 2; attempt <= 66; attempt++) send("cancel", { attempt });
    send("stage", { expiresAt }); await result("unknown");
    expect(api.createUpload).toHaveBeenCalledTimes(2);
    expect(chipNames()).toEqual([]);
  });

  it("revokes an old staged commit across a route transition", async () => {
    const { send, result, target, receiver } = await notesFixture();
    send("stage"); await result("staged");
    receiver.select(); receiver.select({ ...target, token: "two" });
    send("commit"); send("commit", { contextToken: "two" });
    send("status", { currentToken: "two" }); await result("cancelled");
    expect(api.deleteUpload).toHaveBeenCalledTimes(2);
    expect(chipNames()).toEqual([]);
  });

  it.each([1, 2])("locks keyboard, assistant send and runtime append at chip %i then rolls back only this batch", async nth => {
    const { send, result } = await notesFixture();
    const composer = runtime.thread.composer;
    await composer.addAttachment(new File(["Manual"], "manual.md", { type: "text/markdown" }));
    composer.setText("Existing text");
    composer.setQuote({ messageId: "example", text: "Existing quote" });
    send("stage"); await result("staged");
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    const real = composer.addAttachment.bind(composer);
    const spy = vi.spyOn(composer, "addAttachment").mockImplementation(async file => {
      await real(file);
      if (++calls === nth) await wait;
    });
    try {
      send("commit");
      await waitFor(() => expect(calls).toBe(nth));
      expect(composer.getState().canSend).toBe(false);
      expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
      const input = screen.getByRole("combobox", { name: "Message" });
      fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
      fireEvent.submit(input.closest("form")!);
      await composer.send();
      const race: AppendMessage = { parentId: null, sourceId: null, role: "user", createdAt: new Date(), runConfig: {}, metadata: { custom: {} },
        content: [{ type: "text", text: "Synthetic queue race" }], attachments: [
          { id: "upload-2", name: "notes.md", type: "document", status: { type: "complete" }, content: [] },
        ] };
      runtime.thread.append(race);
      await direct(race);
      expect(storeMock.current!.sendSubmission).not.toHaveBeenCalled();
      expect(composer.getState().attachments).toHaveLength(nth + 1);
      vi.mocked(api.deleteUpload).mockImplementation(() => new Promise(() => {}));
      send("cancel");
      await result("unknown");
      await waitFor(() => expect(composer.getState().attachments.map(item => item.id)).toEqual(["upload-1"]));
      expect(api.deleteUpload).toHaveBeenCalledTimes(2);
    } finally { release(); spy.mockRestore(); }
    await result("cancelled");
    expect(composer.getState().attachments.map(item => item.id)).toEqual(["upload-1"]);
    expect(composer.getState().text).toBe("Existing text");
    expect(composer.getState().quote?.text).toBe("Existing quote");
    expect(storeMock.current!.sendSubmission).not.toHaveBeenCalled();
  });

  it("can retire partial chips even if upload capability disappears before publication settles", async () => {
    const { send, result, view } = await notesFixture();
    const composer = runtime.thread.composer;
    await composer.addAttachment(new File(["Manual"], "manual.md", { type: "text/markdown" }));
    send("stage"); await result("staged");
    const real = composer.addAttachment.bind(composer);
    const spy = vi.spyOn(composer, "addAttachment").mockImplementationOnce(async file => {
      await real(file);
      storeMock.current!.selectedAgent = { ...alpha, supportsAttachments: false };
      view.rerender(app());
    });
    try { send("commit"); await result("cancelled"); } finally { spy.mockRestore(); }
    expect(composer.getState().attachments.map(item => item.id)).toEqual(["upload-1"]);
    expect(api.deleteUpload).toHaveBeenCalledTimes(2);
    expect(storeMock.current!.sendSubmission).not.toHaveBeenCalled();
  });

  it("blocks a late publication after revocation, with no second upload", async () => {
    const { send, result, receiver } = await notesFixture();
    const composer = runtime.thread.composer;
    send("stage"); await result("staged");
    const real = composer.addAttachment.bind(composer);
    const spy = vi.spyOn(composer, "addAttachment").mockImplementationOnce(async file => {
      receiver.select();
      await real(file);
    });
    try { send("commit"); await result("cancelled"); } finally { spy.mockRestore(); }
    expect(api.createUpload).toHaveBeenCalledTimes(2);
    expect(chipNames()).toEqual([]);
  });

  it("rejects malformed, stale and duplicate envelopes and never reserves invalid pixels", async () => {
    const { send, result, results, notes } = await notesFixture();
    send("stage", { peer: "other" }); send("stage", { contextToken: "stale" }); send("stage", { extra: true });
    send("stage", { attempt: 0 }); send("stage", { version: 2 });
    expect(results).toHaveLength(0);
    const truncated = notes[0]!.image.slice(0, 33, "image/png");
    send("stage", { notes: [{ ...notes[0], image: truncated }] }); await result("invalid");
    send("stage");
    expect(results.map(r => r.outcome)).toEqual(["invalid", "invalid"]);
    expect(api.createUpload).not.toHaveBeenCalled();
  });

  it("requires a fresh challenge and rejects foreign frame, origin and stale route tokens", async () => {
    const { identity, notes, view } = await notesFixture();
    const events = (name: string) => parentPost.mock.calls.map(([message]) => message as Record<string, unknown>).filter(message => message.type === `mono-agent/${name}`);
    const peer = events("ready").at(-1)!.peer;
    const challenge = { type: "mono-agent/design-notes-context", version: 1, challenge: "fresh", peer };
    deliver(challenge, { source: window }); deliver(challenge, { origin: location.origin });
    deliver({ ...challenge, peer: "wrong" });
    expect(events("context").at(-1)!.challenge).toBeUndefined();
    deliver(challenge);
    await waitFor(() => expect(events("context").at(-1)!.challenge).toBe("fresh"));
    const contextToken = events("context").at(-1)!.contextToken;
    const stage = { ...identity, peer, contextToken, op: "stage", notes };
    deliver(stage, { source: window }); deliver(stage, { origin: location.origin });
    storeMock.current!.selectionGeneration = 2;
    view.rerender(app());
    await waitFor(() => expect(events("context").at(-1)!.contextToken).not.toBe(contextToken));
    deliver(stage);
    const refreshed = events("context").at(-1)!.contextToken;
    storeMock.current!.selectedAgent = { ...alpha, generation: "replacement" };
    view.rerender(app());
    await waitFor(() => expect(events("context").at(-1)!.contextToken).not.toBe(refreshed));
    deliver({ ...stage, contextToken: refreshed });
    deliver(challenge); // duplicate challenge must not retire the refreshed context
    deliver({ ...stage, contextToken: events("context").at(-1)!.contextToken, notes: [] });
    await waitFor(() => expect(events("design-notes-result").map(item => item.outcome)).toEqual(["invalid"]));
    expect(api.createUpload).not.toHaveBeenCalled();
  });

  it("separates upload support from sharing, transient availability and read-only receipts", async () => {
    const { identity, notes, view } = await notesFixture();
    const last = (name: string) => parentPost.mock.calls.map(([message]) => message as Record<string, unknown>)
      .filter(message => message.type === `mono-agent/${name}`).at(-1);
    const peer = last("ready")!.peer;
    const update = async (change: object, allowed: boolean) => {
      Object.assign(storeMock.current!, change);
      view.rerender(app());
      await waitFor(() => expect(last("context")).toMatchObject({ shareable: true, chatVisible: true, notesUpload: allowed }));
      return last("context")!.contextToken;
    };
    deliver({ type: "mono-agent/design-notes-context", version: 1, challenge: "fresh", peer });
    const unsupported = await update({ selectedAgent: { ...alpha, supportsAttachments: false } }, false);
    await update({ selectedAgent: alpha, selectedThread: { ...open, canUpload: false } }, false);
    // Temporary disconnect is not a permanent lack of attachment support.
    const contextToken = await update({ selectedThread: open, connection: "offline" }, true);
    await update({ connection: "live" }, true);
    expect(contextToken).not.toEqual(unsupported);
    const attempt = { ...identity, peer, contextToken };
    deliver({ ...attempt, op: "stage", notes });
    await waitFor(() => expect(last("design-notes-result")?.outcome).toBe("staged"));
    deliver({ ...attempt, op: "commit" });
    await waitFor(() => expect(last("design-notes-result")?.outcome).toBe("attached"));
    const currentToken = await update({ selectedThread: { ...open, canUpload: false } }, false);
    expect(contextToken).not.toEqual(currentToken);
    deliver({ ...attempt, op: "status", currentToken });
    await waitFor(() => expect(last("design-notes-result")?.outcome).toBe("previous"));
    expect(api.createUpload).toHaveBeenCalledTimes(2);
    expect(storeMock.current!.sendSubmission).not.toHaveBeenCalled();
  });

  it("revokes the batch when a voice permission request starts, without accessing a microphone", async () => {
    storeMock.current!.conversationVisible = true;
    const { send, result } = await notesFixture(true);
    send("stage"); await result("staged");
    const start = vi.spyOn(VoiceRecorder.prototype, "start").mockResolvedValue(undefined);
    try {
      fireEvent.click(screen.getByRole("button", { name: "Add files and tools" }));
      fireEvent.click(await screen.findByText("Record audio"));
      await waitFor(() => expect(start).toHaveBeenCalledOnce());
      await result("cancelled");
      send("stage", { attempt: 2 }); await result("busy");
      expect(chipNames()).toEqual([]);
    } finally { start.mockRestore(); }
  });

  it("can record into the remaining manual budget during the final notes PUT", async () => {
    const fixture = installVoiceFixture();
    let release!: () => void;
    const stalled = new Promise<void>(resolve => { release = resolve; });
    try {
      storeMock.current!.conversationVisible = true;
      const { send, result } = await notesFixture(true);
      const composer = runtime.thread.composer;
      const manual = new Uint8Array(500_000);
      for (let i = 0; i < 8; i++) {
        await composer.addAttachment(new File([manual], `manual-${i}.md`, { type: "text/markdown" }));
      }
      const ids = composer.getState().attachments.map(chip => chip.id);
      expect(ids).toHaveLength(8);
      vi.mocked(uploadContent).mockImplementation(async upload => {
        if (upload.id === "upload-10") await stalled;
        return { ...upload, uploaded: true };
      });
      send("stage");
      await waitFor(() => expect(uploadContent).toHaveBeenCalledTimes(10));
      // All ten reservations are held, but only eight belong to the draft.
      FixtureMediaRecorder.audioBytes = new Uint8Array(limits.maxTurnBytes - manual.length * 8);
      fireEvent.click(screen.getByRole("button", { name: "Add files and tools" }));
      fireEvent.click(await screen.findByText("Record audio"));
      await result("cancelled");
      fireEvent.click(await screen.findByRole("button", { name: "Stop recording" }));
      await waitFor(() => expect(composer.getState().attachments.at(-1)?.name).toBe("recording.webm"));
      release();
      send("commit"); await result("cancelled");
      expect(composer.getState().attachments.map(chip => chip.id)).toEqual([...ids, "upload-11"]);
      expect(api.deleteUpload).toHaveBeenCalledTimes(2);
      expect(storeMock.current!.sendSubmission).not.toHaveBeenCalled();
    } finally { release(); fixture.restore(); }
  });

  it("offers an explicit panel opt-out while waiting for the console connection", async () => {
    const choose = vi.fn();
    storeMock.current!.browserChoice = { mode: "off", pendingPanel: true, choose };
    storeMock.current!.connection = "reconnecting";
    storeMock.current!.detail = { thread: open, messages: [] };
    mount();
    expect(await screen.findByText("Waiting for the console to check Chrome…")).toBeVisible();
    expect(api.browserStatus).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Continue without Chrome" }));
    expect(choose).toHaveBeenCalledWith("off");
    expect(storeMock.current!.sendSubmission).not.toHaveBeenCalled();
  });

  it("preserves text and cancels staging before an asynchronous browser preflight", async () => {
    storeMock.current!.browserChoice = { mode: "shared", choose: vi.fn() };
    storeMock.current!.selectedAgent = { ...alpha, browserIntentInstance: "instance", browserCheckInstance: "instance" };
    storeMock.current!.bootstrap = { browserExtension: { ids: [EXTENSION_ID], composerSubmissionVersion: 1, agentCheckVersion: 1 } };
    vi.mocked(api.browserStatus).mockResolvedValueOnce({ connected: true,
      extension: { version: "1", protocol: 1, connectedAt: "2030-01-02T00:00:00Z" }, groups: [], handoffs: [] })
      .mockImplementationOnce(() => new Promise(() => {}));
    const { send, result } = await notesFixture();
    runtime.thread.composer.setText("Existing text");
    send("stage"); await result("staged");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(api.browserStatus).toHaveBeenCalledTimes(2));
    await result("cancelled");
    send("stage", { attempt: 2 }); await result("busy");
    expect(runtime.thread.composer.getState().text).toBe("Existing text");
    expect(storeMock.current!.sendSubmission).not.toHaveBeenCalled();
  });

  it("checks retained ids after each yield and won't replace a removed chip", async () => {
    const { send, result } = await notesFixture();
    const composer = runtime.thread.composer;
    send("stage"); await result("staged");
    const real = composer.addAttachment.bind(composer);
    const spy = vi.spyOn(composer, "addAttachment").mockImplementation(async file => {
      await real(file);
      if (composer.getState().attachments.length === 2) await composer.getAttachmentByIndex(0).remove();
    });
    try { send("commit"); await result("failed"); } finally { spy.mockRestore(); }
    expect(api.deleteUpload).toHaveBeenCalledTimes(2);
    expect(composer.getState().attachments).toEqual([]);
  });

  function draft(id: string) {
    const selectedAgent = agent(id);
    storeMock.current = { ...store(), selectedAgent, selectedAgentId: id, selectedThread: null, selectedThreadId: null,
      agents: [selectedAgent], visibleThreads: [], threads: [] };
  }

  it("refuses an older panel's targetless pick even if a different composer becomes available", async () => {
    draft("alpha");
    storeMock.current!.selectionLoading = true;
    const notice = vi.fn();
    window.addEventListener("mono-agent:notice", notice);
    try {
      const view = mount();
      deliver(await pick({ target: undefined }));
      await waitFor(() => expect(results()).toEqual([["pick-1", "failed"]]));
      expect(await screen.findByRole("alert")).toHaveTextContent("Update the Chrome extension");
      expect(notice).not.toHaveBeenCalled();
      draft("beta");
      view.rerender(app());
      expect(chipNames()).toEqual([]);
      expect(api.createUpload).not.toHaveBeenCalled();
    } finally { window.removeEventListener("mono-agent:notice", notice); }
  });

  it("retires successful and deferred picks when the agent switches between new drafts without losing unrelated files", async () => {
    draft("alpha");
    const view = mount();
    const target = { sourceId: "alpha", threadId: null };
    deliver(await pick({ target }));
    await waitFor(() => expect(results()).toEqual([["pick-1", "attached"]]));
    let reject!: (error: Error) => void;
    const deferred = new Promise<WebAttachment>((_, fail) => { reject = fail; });
    vi.mocked(uploadContent).mockImplementationOnce(async (_upload, _file, progress) => {
      progress(0.5);
      return deferred;
    });
    deliver(await pick({ target, id: "pending" }));
    await waitFor(() => expect(uploadContent).toHaveBeenCalledTimes(3));
    draft("beta");
    view.rerender(app());
    await waitFor(() => expect(chipNames()).toEqual([]));
    // Same filename as the previous pick: cleanup must use file identity.
    await act(async () => runtime.thread.composer.addAttachment(new File(["notes"], "picked-element.md", { type: "text/markdown" })));
    reject(new Error("Cancelled upload"));
    await waitFor(() => expect(results().at(-1)).toEqual(["pending", "interrupted"]));
    expect(chipNames()).toEqual(["picked-element.md"]);
    expect(screen.queryByText("Retry upload")).toBeNull();
    expect(storeMock.current!.sendSubmission).not.toHaveBeenCalled();
  });

  it("lets the user retry a failed PUT and send only the new pair through the real composer and adapter", async () => {
    vi.mocked(uploadContent).mockImplementationOnce(async (_upload, _file, progress) => {
      progress(0.5);
      throw new Error("Example PUT failed");
    });
    mount();
    const payload = await pick();
    deliver(payload);
    await waitFor(() => expect(results()).toEqual([["pick-1", "failed"]]));
    expect(chipNames()).toEqual([]);
    deliver(payload);
    await waitFor(() => expect(results().at(-1)).toEqual(["pick-1", "attached"]));
    expect(chipNames()).toEqual(["picked-element-2.md", "picked-element-2.png"]);
    expect(storeMock.current!.sendSubmission).not.toHaveBeenCalled();
    await act(async () => { runtime.thread.composer.setText("Check this layout"); await runtime.thread.composer.send(); });
    await waitFor(() => expect(storeMock.current!.sendSubmission).toHaveBeenCalledWith(
      expect.objectContaining({ attachmentIds: ["upload-2", "upload-3"] }), expect.any(Function),
    ));
  });

  it("announces itself and the open conversation only to the allowed extension origin", async () => {
    mount();
    await waitFor(() => expect(parentPost).toHaveBeenCalledWith({ type: "mono-agent/ready", version: 1, features: ["pick-ack", "pick-details", "pick-target", "design-notes-v1"], peer: expect.any(String) }, EXTENSION_ORIGIN));
    expect(parentPost).toHaveBeenCalledWith({
      type: "mono-agent/context", version: 1, threadId: open.id, sourceId: alpha.sourceId, title: "Fictional checkout page", shareable: true,
    }, EXTENSION_ORIGIN);
    expect(parentPost.mock.calls.every(([, origin]) => origin === EXTENSION_ORIGIN)).toBe(true);
  });

  it("turns a pick from the framing extension into a screenshot and a note in the composer", async () => {
    mount();
    await screen.findByRole("combobox", { name: "Message" });
    deliver(await pick());
    await waitFor(() => expect(chipNames()).toEqual(["picked-element.md", "picked-element.png"]));
    await waitFor(() => expect(uploads.map((upload) => upload.contentType)).toEqual(["text/markdown", "image/png"]));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Message" })));
    const labels = [...document.querySelectorAll(".composer-attachments .attachment-chip")].map((chip) => chip.getAttribute("aria-label"));
    expect(labels).toEqual(["document attachment", "image attachment"]);
  });

  it("attaches a pick made for this conversation and tells the panel only once the uploads finished", async () => {
    mount();
    await screen.findByRole("combobox", { name: "Message" });
    deliver(await pick({ id: "pick-here", target: { sourceId: alpha.sourceId, threadId: open.id } }));
    await waitFor(() => expect(results()).toEqual([["pick-here", "attached"]]));
    expect(chipNames()).toEqual(["picked-element.md", "picked-element.png"]);
    // The same pick delivered again (a retry) is not attached twice: the panel hears it is attached.
    deliver(await pick({ id: "pick-here", target: { sourceId: alpha.sourceId, threadId: open.id } }));
    await waitFor(() => expect(results()).toEqual([["pick-here", "attached"], ["pick-here", "attached"]]));
    expect(chipNames()).toHaveLength(2);
  });

  it("keeps a pick for another conversation waiting instead of attaching it here", async () => {
    mount();
    await screen.findByRole("combobox", { name: "Message" });
    deliver(await pick({ id: "pick-elsewhere", target: { sourceId: alpha.sourceId, threadId: "thread-two" } }));
    await waitFor(() => expect(results()).toEqual([["pick-elsewhere", "waiting"]]));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(chipNames()).toEqual([]);
    expect(api.createUpload).not.toHaveBeenCalled();
  });

  it("reports a failed upload of the note and never attaches its screenshot alone", async () => {
    vi.mocked(uploadContent).mockImplementation(async (value) => {
      if (value.contentType === "text/markdown") throw new Error("The example upload failed.");
      return { ...value, uploaded: true };
    });
    mount();
    await screen.findByRole("combobox", { name: "Message" });
    const notices = vi.fn();
    window.addEventListener("mono-agent:notice", notices);
    try {
      deliver(await pick({ id: "pick-fails", target: { sourceId: alpha.sourceId, threadId: open.id } }));
      await waitFor(() => expect(results()).toEqual([["pick-fails", "failed"]]));
      expect(uploads.map((upload) => upload.contentType)).toEqual(["text/markdown"]);
      expect(screen.queryByRole("alert")).toBeNull();
      expect(notices).not.toHaveBeenCalled();
      await expect(runtime.thread.composer.addAttachment(new File(["Manual"], "picked-element.md", { type: "text/markdown" }))).rejects.toThrow();
      expect(notices).toHaveBeenCalledTimes(1);
    } finally { window.removeEventListener("mono-agent:notice", notices); }
  });

  it("says when the open conversation cannot share a Chrome tab", async () => {
    storeMock.current = { ...store(), selectedThread: { ...open, archivedAt: "2030-01-02T12:00:00.000Z" } };
    mount();
    await waitFor(() => expect(parentPost).toHaveBeenCalledWith(expect.objectContaining({ type: "mono-agent/context", shareable: false }), EXTENSION_ORIGIN));
  });

  it("ignores picks from another origin, another window, or a malformed payload", async () => {
    mount();
    await screen.findByRole("combobox", { name: "Message" });
    deliver(await pick(), { origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop" });
    deliver(await pick(), { origin: window.location.origin });
    deliver(await pick(), { source: window });
    deliver(await pick({ version: 2 }));
    deliver(await pick({ page: { url: "javascript:alert(1)", title: "x" } }));
    deliver(await pick({ screenshot: new Blob(["<svg/>"], { type: "image/svg+xml" }) }));
    deliver("mono-agent/pick");
    // A valid pick afterwards still arrives, so the ones above were dropped, not delayed.
    deliver(await pick({ id: "pick-2", screenshot: undefined, screenshotOmitted: "The tab changed while the screenshot was taken." }));
    await waitFor(() => expect(chipNames()).toEqual(["picked-element.md"]));
    expect(api.createUpload).toHaveBeenCalledTimes(1);
  });

  it("does nothing outside embed mode", async () => {
    setSidePanelEmbedForTests(false);
    mount();
    await screen.findByRole("combobox", { name: "Message" });
    deliver(await pick());
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(chipNames()).toEqual([]);
    expect(parentPost).not.toHaveBeenCalled();
  });
});
