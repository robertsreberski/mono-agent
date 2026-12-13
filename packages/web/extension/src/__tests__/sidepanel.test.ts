// @vitest-environment happy-dom
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createChromeFake, EXTENSION_ROOT, FakeEvent } from "./chrome-fake.js";
import { DEFAULT_CONSOLE_URL, EXTENSION_BUILD, type WorkerToPanel } from "../shared.js";

const messages = new FakeEvent<(message: WorkerToPanel) => void>();
const disconnect = new FakeEvent<() => void>();
const connect = vi.fn(() => ({ onMessage: messages, onDisconnect: disconnect, postMessage: vi.fn(), disconnect: vi.fn() }));
const postMessage = vi.fn();
const peer = { postMessage } as unknown as Window;
const status = () => document.querySelector("#status")!.textContent;
const retry = () => document.querySelector<HTMLButtonElement>("#retry-pick")!;
function receive(type: string, extra: Record<string, unknown> = {}) {
  window.dispatchEvent(new MessageEvent("message", {
    origin: new URL(DEFAULT_CONSOLE_URL).origin, source: peer, data: { version: 1, type: `mono-agent/${type}`, ...extra },
  }));
}
const ready = (features: string[] = ["pick-target", "pick-ack"]) => receive("ready", { features });
type Port = { postMessage: ReturnType<typeof vi.fn> };
const helloOf = (port: Port) => port.postMessage.mock.calls.map((call) => call[0] as Record<string, unknown>).find((item) => item.type === "panel.hello");
/** The worker's answer to this connection's hello. */
function welcome(port: Port = connect.mock.results.at(-1)!.value as Port, emitter = messages, overrides: Record<string, unknown> = {}) {
  emitter.emit({ type: "worker.welcome", nonce: helloOf(port)!.nonce as string, build: EXTENSION_BUILD, ...overrides } as WorkerToPanel);
}
const context = (threadId = "one") => receive("context", { sourceId: "example", threadId, title: "Layout" });
const result = (outcome: string) => receive("pick-result", { id: "sample", outcome });
function pick(generation = 1, id = "sample") {
  messages.emit({ type: "worker.pick", pick: {
    id, target: { consoleGeneration: generation, sourceId: "example", threadId: "one", title: "Layout" },
    page: { url: "https://example.org", title: "Example", documentId: "document" },
    element: { selector: "button", html: "<button></button>", text: "", details: null, rect: { x: 0, y: 0, width: 32, height: 24 } },
    screenshot: "data:image/png;base64,AAAA", screenshotError: null, sharedHere: false, redactions: 0,
  } });
}

beforeEach(async () => {
  vi.useFakeTimers();
  const fake = createChromeFake();
  vi.stubGlobal("chrome", { ...fake.chrome, runtime: { ...fake.chrome.runtime, connect } });
  document.body.innerHTML = PANEL_IDS
    .map((id) => id === "notes-panel" || id === "reload" ? `<section id="${id}" hidden></section>` : id === "connection" ? `<span id="connection"><span></span></span>` : `<button id="${id}"></button>`).join("");
  Object.defineProperty(document.querySelector("#console"), "contentWindow", { value: peer });
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("location", { href: panelHref });
  await import("../sidepanel.js");
  await vi.advanceTimersByTimeAsync(0);
  if (handshake) welcome();
});
const PANEL_IDS = ["design-notes", "notes-panel", "status", "earlier-picks", "retry-pick", "pick", "connection", "fallback", "tab-row", "tab-text", "tab-swatch",
  "tab-action", "retry", "open-options", "open-console", "console", "reload", "reload-title", "reload-detail", "reload-retry"];
/** Whether beforeEach completes the worker handshake (the generation tests play it themselves). */
let handshake = true;
let panelHref = `${EXTENSION_ROOT}sidepanel.html`;
afterEach(() => {
  messages.listeners.clear();
  disconnect.listeners.clear();
  connect.mockClear();
  postMessage.mockReset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("side panel pick delivery", () => {
  it("retries a failure only on request, preserving the original id and target", () => {
    ready(); context(); pick(); result("failed");
    expect(status()).toContain("Couldn't add");
    expect(document.querySelector("#status")!.getAttribute("aria-label")).toContain("could not attach");
    context("two"); retry().click();
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(postMessage.mock.calls[1]![0]).toMatchObject({ id: "sample", target: { threadId: "one" } });
    result("waiting"); vi.advanceTimersByTime(11_000);
    expect(status()).toContain("Waiting");
    result("partial");
    expect(status()).toBe("Added without screenshot");
    expect(retry().hidden).toBe(true);
  });
  it("honours late results without blindly replaying or mistaking duplicate or adding for success", () => {
    ready(); context(); pick(); vi.advanceTimersByTime(10_001);
    expect(status()).toContain("Not sure");
    expect(postMessage).toHaveBeenCalledTimes(1);
    retry().click(); result("adding");
    expect(status()).toContain("Adding");
    result("duplicate");
    expect(status()).toContain("Not sure");
    result("attached");
    expect(status()).toBe("Added to message");
    expect(retry().hidden).toBe(true);
  });
  it("ignores a previous generation's ACK, and shows interrupted and expired outcomes", () => {
    ready(); context(); pick(); ready(); context(); result("attached");
    expect(status()).toContain("Not sure");
    expect(postMessage).toHaveBeenCalledTimes(1);
    retry().click(); result("interrupted");
    expect(status()).toContain("Not sure");
    retry().click(); result("waiting"); result("expired");
    expect(status()).toBe("Pick discarded");
    expect(retry().hidden).toBe(true);
  });
  it("reports a failed earlier pick without replacing the current confirmation", () => {
    ready(); context(); pick(); pick(1, "latest");
    result("adding");
    receive("pick-result", { id: "latest", outcome: "attached" });
    result("failed");
    expect(status()).toBe("Added to message");
    expect(document.querySelector("#earlier-picks")!.textContent).toContain("Check earlier picks");
    expect(retry().hidden).toBe(true);
  });
  it("keeps a later failure's retry even when earlier picks time out or succeed", () => {
    ready(); context(); pick(); pick(1, "slow"); pick(1, "latest");
    receive("pick-result", { id: "latest", outcome: "failed" });
    result("attached");
    vi.advanceTimersByTime(10_001);
    expect(status()).toContain("Couldn't add");
    expect(retry().hidden).toBe(false);
    retry().click();
    expect(postMessage.mock.calls.at(-1)?.[0]).toMatchObject({ id: "latest" });
  });
  it("does not give a pick to a console which cannot bind its target", () => {
    ready([]); context(); pick();
    expect(status()).toContain("Update the console");
    expect(postMessage).not.toHaveBeenCalled();
  });
  it("waits for legacy context after ready; never reports success or sends to another conversation", () => {
    ready(["pick-target"]); pick();
    expect(postMessage).not.toHaveBeenCalled();
    context();
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(status()).toBe("Sent to the console");
    ready(["pick-target"]); pick(2); context("two");
    expect(status()).toContain("conversation changed");
    expect(postMessage).toHaveBeenCalledTimes(1);
    ready(["pick-target"]); pick(3); vi.advanceTimersByTime(120_000); context();
    expect(status()).toBe("Pick discarded");
    expect(postMessage).toHaveBeenCalledTimes(1);
  });
});


describe("replacement is permanent for this document", () => {
  it.each([true, false])("reconnects only the surviving winner, older disconnect first: %s", async olderFirst => {
    ready(); context(); pick(); result("failed");
    const olderPick = document.querySelector<HTMLButtonElement>("#pick")!;
    const olderRetry = retry();
    const secondMessages = new FakeEvent<(message: WorkerToPanel) => void>();
    const secondDisconnect = new FakeEvent<() => void>();
    const winner = { onMessage: secondMessages, onDisconnect: secondDisconnect, postMessage: vi.fn(), disconnect: vi.fn() };
    connect.mockReturnValueOnce(winner);
    vi.resetModules();
    document.body.innerHTML = document.body.innerHTML;
    Object.defineProperty(document.querySelector("#console"), "contentWindow", { value: peer });
    vi.stubGlobal("window", new EventTarget());
    await import("../sidepanel.js");
    await vi.advanceTimersByTimeAsync(0);
    welcome(winner, secondMessages);
    messages.emit({ type: "worker.superseded" });
    messages.emit({ type: "worker.target", target: { windowId: 1, tab: null, relay: { connected: true, share: true } } });
    expect(olderPick.disabled).toBe(true);
    expect(olderRetry.hidden).toBe(true);
    olderRetry.click(); pick();
    expect(postMessage).toHaveBeenCalledTimes(1);
    const replacement = { ...winner, postMessage: vi.fn() };
    connect.mockReturnValueOnce(replacement);
    for (const event of olderFirst ? [disconnect, secondDisconnect] : [secondDisconnect, disconnect]) event.emit();
    await vi.advanceTimersByTimeAsync(501);
    expect(connect).toHaveBeenCalledTimes(3);
    expect(replacement.postMessage).toHaveBeenCalledWith({ type: "panel.hello", windowId: 1, build: EXTENSION_BUILD, nonce: expect.any(String) });
    expect(helloOf(replacement)!.nonce).not.toBe(helloOf(winner)!.nonce);
    expect(replacement.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "panel.notes" }));
    expect(document.querySelector<HTMLButtonElement>("#pick")!.disabled).toBe(false);
  });
});


describe("notes peer negotiation", () => {
  it("requires a challenged peer, exact origin, visible route, eligible tab and existing chat", async () => {
    await vi.advanceTimersByTimeAsync(0);
    const entry = document.querySelector<HTMLButtonElement>("#design-notes")!;
    messages.emit({ type: "worker.target", target: { windowId: 1, relay: { connected: false, share: false }, tab: {
      host: "example.test", tabId: 1, title: "Sample", activation: 0, epoch: 0, restricted: null, group: { kind: "none" },
    } } });
    const route = { peer: "console", threadId: "one", sourceId: "example", chatVisible: true, contextToken: "active", title: "Shop", shareable: true };
    ready(); receive("context", route);
    expect(entry.hidden).toBe(true);
    receive("ready", { features: ["design-notes-v1"] });
    expect(postMessage).not.toHaveBeenCalled();
    receive("ready", { features: ["design-notes-v1"], peer: "console" });
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "mono-agent/design-notes-context", peer: "console" }), new URL(DEFAULT_CONSOLE_URL).origin);
    const challenge = postMessage.mock.calls[0]![0].challenge;
    const data = { ...route, challenge, notesUpload: true };
    for (const change of [{ peer: "other" }, { challenge: "stale" }, { chatVisible: false }, { notesUpload: false }, { notesUpload: undefined }, { threadId: null }, { contextToken: "" }]) {
      receive("context", { ...data, ...change });
      expect(entry.hidden).toBe(true);
    }
    window.dispatchEvent(new MessageEvent("message", { source: peer, origin: "https://example.test", data: { version: 1, type: "mono-agent/context", ...data } }));
    expect(entry.hidden).toBe(true);
    receive("context", data);
    expect(entry.hidden).toBe(false);
    entry.click();
    const worker = connect.mock.results[0]!.value;
    const start = worker.postMessage.mock.calls.at(-1)[0];
    expect(start).toMatchObject({ op: "start", context: { notes: { peer: "console", token: "active" } } });
    messages.emit({ type: "worker.notes", requestId: start.requestId, state: "open", grant: "grant", session: "session", expiresAt: Date.now() + 60_000 });
    document.querySelector("#console")!.dispatchEvent(new Event("load"));
    expect(worker.postMessage).toHaveBeenCalledWith(expect.objectContaining({ op: "close", session: "session" }));
    receive("context", data);
    expect(entry.hidden).toBe(true);
    expect(postMessage.mock.calls[1]![0].challenge).not.toBe(challenge);
  });
});


describe("the worker handshake", () => {
  beforeAll(() => { handshake = false; });
  afterAll(() => { handshake = true; });
  const frameSrc = () => (document.querySelector("#console") as unknown as { src?: string }).src ?? "";
  const reload = () => document.querySelector<HTMLElement>("#reload")!;
  const lastPort = () => connect.mock.results.at(-1)!.value as Port & { disconnect: ReturnType<typeof vi.fn> };

  it("frames the console only after a welcome that echoes this connection's nonce and build", async () => {
    const port = lastPort();
    expect(helloOf(port)).toEqual({ type: "panel.hello", windowId: 1, build: EXTENSION_BUILD, nonce: expect.stringMatching(/^[0-9a-f-]{36}$/u) });
    // Nothing else reaches the worker before the welcome.
    expect(port.postMessage).toHaveBeenCalledTimes(1);
    expect(frameSrc()).toBe("");
    messages.emit({ type: "worker.welcome", nonce: "an-older-connection", build: EXTENSION_BUILD });
    expect(frameSrc()).toBe("");
    welcome();
    expect(frameSrc()).toContain("embed=sidepanel");
    expect(reload().hidden).toBe(true);
    expect(port.postMessage).toHaveBeenLastCalledWith({ type: "panel.context", context: null });
  });

  it.each([
    ["a refusal", () => messages.emit({ type: "worker.refused", nonce: helloOf(lastPort())!.nonce as string, reason: "panel_mismatch", build: null }), "Its files changed"],
    ["a welcome naming another build", () => welcome(lastPort(), messages, { build: "0123456789abcdef".repeat(4) }), "Its files changed"],
    ["a worker that talks before the handshake", () => messages.emit({ type: "worker.connection", connection: { consoleUrl: DEFAULT_CONSOLE_URL, status: "connected", detail: null } }), "Its files changed"],
    ["a refusal of this panel's address", () => messages.emit({ type: "worker.refused", nonce: null, reason: "panel_location", build: null }), "own folder"],
  ])("shows how to reload after %s, stops talking to the worker and never frames the console", async (_label, answer, detail) => {
    const port = lastPort();
    answer();
    expect(reload().hidden).toBe(false);
    expect(document.querySelector("#reload-detail")!.textContent).toContain(detail);
    expect(document.querySelector("#reload-detail")!.textContent).toContain("chrome://extensions");
    expect(port.disconnect).toHaveBeenCalled();
    expect(frameSrc()).toBe("");
    expect(document.querySelector<HTMLButtonElement>("#pick")!.disabled).toBe(true);
    expect(document.querySelector("#tab-text")!.textContent).toContain("not shared from this panel");
    // A late welcome on that connection, a console message or a pick changes nothing.
    welcome(port);
    ready(); context(); pick();
    expect(frameSrc()).toBe("");
    expect(postMessage).not.toHaveBeenCalled();
    expect(port.postMessage).toHaveBeenCalledTimes(1);
    // Try again is a new connection with a new nonce, never a reload.
    document.querySelector<HTMLButtonElement>("#reload-retry")!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(helloOf(lastPort())!.nonce).not.toBe(helloOf(port)!.nonce);
    welcome();
    expect(reload().hidden).toBe(true);
    expect(frameSrc()).toContain("embed=sidepanel");
  });

  it("says what to check when no worker takes the connection, retrying a bounded number of times", async () => {
    disconnect.emit();
    expect(reload().hidden).toBe(false);
    expect(document.querySelector("#reload-title")!.textContent).toBe("mono-agent for Chrome isn't answering");
    expect(document.querySelector("#reload-detail")!.textContent).toContain("If Chrome restarted after the console updated");
    for (let attempt = 2; attempt <= 4; attempt += 1) {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(connect).toHaveBeenCalledTimes(attempt);
      disconnect.emit();
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connect).toHaveBeenCalledTimes(4);
    expect(frameSrc()).toBe("");
  });

  it("shows the guidance when the handshake takes too long, and still frames the console on a late welcome", async () => {
    await vi.advanceTimersByTimeAsync(7_999);
    expect(reload().hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(reload().hidden).toBe(false);
    expect(frameSrc()).toBe("");
    welcome();
    expect(reload().hidden).toBe(true);
    expect(frameSrc()).toContain("embed=sidepanel");
  });

  it("unloads the console when the worker refuses it later, and hears nothing from it afterwards", async () => {
    welcome();
    ready(); context(); pick(); result("attached");
    expect(postMessage).toHaveBeenCalledTimes(1);
    messages.emit({ type: "worker.refused", nonce: helloOf(lastPort())!.nonce as string, reason: "worker_stale", build: null });
    expect(frameSrc()).toBe("about:blank");
    expect(reload().hidden).toBe(false);
    ready(); context(); pick();
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it("keeps the console through a worker restart and serves again after the new handshake", async () => {
    welcome();
    const first = lastPort();
    disconnect.emit();
    await vi.advanceTimersByTimeAsync(501);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(reload().hidden).toBe(true);
    expect(frameSrc()).toContain("embed=sidepanel");
    // The old connection's welcome is not this one's.
    welcome(first);
    expect(lastPort().postMessage).toHaveBeenCalledTimes(1);
    welcome();
    expect(lastPort().postMessage).toHaveBeenLastCalledWith({ type: "panel.context", context: null });
  });

  it("tells the user to reopen the panel after the extension was reloaded under it", async () => {
    welcome();
    (chrome.runtime as { id?: string | undefined }).id = undefined;
    disconnect.emit();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(document.querySelector("#reload-title")!.textContent).toBe("mono-agent for Chrome was reloaded");
    expect(document.querySelector<HTMLButtonElement>("#reload-retry")!.hidden).toBe(true);
    expect(frameSrc()).toBe("about:blank");
    expect(connect).toHaveBeenCalledTimes(1);
  });
});

describe("a console kept while the worker is only slow", () => {
  beforeAll(() => { handshake = false; });
  afterAll(() => { handshake = true; });
  const console_ = () => document.querySelector("#console")!;
  const frameSrc = () => (console_() as unknown as { src?: string }).src ?? "";
  const reload = () => document.querySelector<HTMLElement>("#reload")!;
  const lastPort = () => connect.mock.results.at(-1)!.value as Port & { disconnect: ReturnType<typeof vi.fn> };
  const workerMessages = (port: Port) => port.postMessage.mock.calls.map((call) => call[0] as { type: string });

  it("keeps the framed console and its unsent message through a slow recovery, inert, and resumes the same document", async () => {
    welcome();
    ready(); context();
    const framed = frameSrc();
    expect(framed).toContain("embed=sidepanel");
    disconnect.emit();
    // Suspended at once: no clicks, keys or Send reach the console, and the document stays.
    expect(console_().hasAttribute("inert")).toBe(true);
    await vi.advanceTimersByTimeAsync(501);
    const second = lastPort();
    // The console keeps talking (its own state), but nothing reaches the worker before the welcome.
    context("two");
    await vi.advanceTimersByTimeAsync(8_000);
    expect(reload().hidden).toBe(false);
    expect(document.querySelector("#reload-detail")!.textContent).toContain("Your message stays in the console");
    expect(frameSrc()).toBe(framed);
    expect(workerMessages(second).map((message) => message.type)).toEqual(["panel.hello"]);
    welcome(second);
    expect(console_().hasAttribute("inert")).toBe(false);
    expect(reload().hidden).toBe(true);
    expect(frameSrc()).toBe(framed);
    expect(second.postMessage).toHaveBeenLastCalledWith({ type: "panel.context", context: expect.objectContaining({ threadId: "two" }) });
  });

  it("keeps the console when no worker takes the reconnection, retrying a bounded number of times", async () => {
    welcome();
    const framed = frameSrc();
    disconnect.emit();
    await vi.advanceTimersByTimeAsync(501);
    disconnect.emit();
    expect(reload().hidden).toBe(false);
    expect(document.querySelector("#reload-detail")!.textContent).toContain("Your message stays in the console");
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await vi.advanceTimersByTimeAsync(2_000);
      disconnect.emit();
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connect).toHaveBeenCalledTimes(5);
    expect(frameSrc()).toBe(framed);
    expect(console_().hasAttribute("inert")).toBe(true);
  });

  it("frames a new console address only after the next welcome", async () => {
    welcome();
    const framed = frameSrc();
    disconnect.emit();
    await chrome.storage.local.set({ consoleUrl: "http://127.0.0.1:6060" });
    await vi.advanceTimersByTimeAsync(501);
    expect(frameSrc()).toBe(framed);
    expect(console_().hasAttribute("inert")).toBe(true);
    welcome();
    expect(frameSrc()).toContain("http://127.0.0.1:6060/");
    expect(console_().hasAttribute("inert")).toBe(false);
  });

  it("drops picks waiting for the console when it suspends, and never replays them", async () => {
    welcome();
    // The console has not said which conversation it shows yet: the pick waits for it.
    ready();
    pick();
    expect(status()).toBe("Console loading…");
    disconnect.emit();
    expect(status()).toBe("Pick discarded");
    await vi.advanceTimersByTimeAsync(501);
    welcome();
    ready(); context();
    expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "mono-agent/pick" }), expect.anything());
  });

  it("still unloads the console when the worker turns out to be another build", async () => {
    welcome();
    disconnect.emit();
    await vi.advanceTimersByTimeAsync(501);
    messages.emit({ type: "worker.refused", nonce: helloOf(lastPort())!.nonce as string, reason: "panel_mismatch", build: null });
    expect(frameSrc()).toBe("about:blank");
    expect(reload().hidden).toBe(false);
    expect(document.querySelector("#reload-detail")!.textContent).not.toContain("Your message stays");
  });
});

describe("a panel page outside its own folder", () => {
  beforeAll(() => { handshake = false; panelHref = `${EXTENSION_ROOT}b/${"0123456789abcdef".repeat(4)}/sidepanel.html`; });
  afterAll(() => { handshake = true; panelHref = `${EXTENSION_ROOT}sidepanel.html`; });

  it("never connects or frames the console", () => {
    expect(connect).not.toHaveBeenCalled();
    expect(document.querySelector<HTMLElement>("#reload")!.hidden).toBe(false);
    expect(document.querySelector("#reload-detail")!.textContent).toContain("own folder");
    expect((document.querySelector("#console") as unknown as { src?: string }).src ?? "").toBe("");
  });
});
