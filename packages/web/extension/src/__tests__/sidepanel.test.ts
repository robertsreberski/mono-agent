// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChromeFake, FakeEvent } from "./chrome-fake.js";
import { DEFAULT_CONSOLE_URL, type WorkerToPanel } from "../shared.js";

const messages = new FakeEvent<(message: WorkerToPanel) => void>();
const disconnect = new FakeEvent<() => void>();
const connect = vi.fn(() => ({ onMessage: messages, onDisconnect: disconnect, postMessage: vi.fn() }));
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
  document.body.innerHTML = ["design-notes", "notes-panel", "status", "earlier-picks", "retry-pick", "pick", "connection", "fallback", "tab-row", "tab-text", "tab-swatch", "tab-action", "retry", "open-options", "open-console", "console"]
    .map((id) => id === "notes-panel" ? `<section id="notes-panel" hidden></section>` : `<button id="${id}"></button>`).join("");
  Object.defineProperty(document.querySelector("#console"), "contentWindow", { value: peer });
  vi.stubGlobal("window", new EventTarget());
  await import("../sidepanel.js");
  await Promise.resolve();
});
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
    const winner = { onMessage: secondMessages, onDisconnect: secondDisconnect, postMessage: vi.fn() };
    connect.mockReturnValueOnce(winner);
    vi.resetModules();
    document.body.innerHTML = document.body.innerHTML;
    Object.defineProperty(document.querySelector("#console"), "contentWindow", { value: peer });
    vi.stubGlobal("window", new EventTarget());
    await import("../sidepanel.js");
    await vi.advanceTimersByTimeAsync(0);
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
    expect(replacement.postMessage).toHaveBeenCalledWith({ type: "panel.hello", windowId: 1 });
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
