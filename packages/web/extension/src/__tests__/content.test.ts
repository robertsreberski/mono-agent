// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EXTENSION_BUILD, type OverlayState, type PickState } from "../shared.js";
import { FakeEvent } from "./chrome-fake.js";

/**
 * The content script across builds: it serves only a worker of its own
 * build, keeps restraint for a worker too old to name one, stops for good on
 * another build, and removes everything of its own (and nothing else) once
 * the extension is reloaded or removed.
 */
const OTHER = "0123456789abcdef".repeat(4);
const driving: OverlayState = { owned: true, color: "blue", groupTitle: "mono · Example", driver: "agent", cursor: null, handoff: null };
const armed: PickState = { armed: true, toggle: true };

type Listener = (message: unknown, sender: unknown, respond: (value?: unknown) => void) => boolean;
let onMessage: FakeEvent<Listener>;
let sent: Array<Record<string, unknown>>;
let hello: unknown;
let runtime: { id: string | undefined; sendMessage: (message: Record<string, unknown>) => Promise<unknown>; onMessage: FakeEvent<Listener>; connect: () => never };

type Probe = { state: () => { mode: string; overlay: OverlayState; pick: PickState; shown: string[] } };
const probe = () => (window as unknown as { __monoAgentContent: Probe }).__monoAgentContent.state();
const own = () => document.querySelectorAll("mono-agent-overlay");

async function start(reply: unknown): Promise<void> {
  hello = reply;
  await import("../content.js");
  await vi.advanceTimersByTimeAsync(0);
}

/** A message from the worker; returns the content script's answer, if any. */
function fromWorker(message: Record<string, unknown>): unknown {
  let answer: unknown;
  for (const listener of onMessage.listeners) listener(message, { id: "fake-extension-id" }, (value) => { answer = value; });
  return answer;
}

/** Input the user (not a script) gave the page. */
function trusted<T extends Event>(event: T): T {
  Object.defineProperty(event, "isTrusted", { value: true });
  return event;
}
function click(target: Element): MouseEvent {
  const event = trusted(new MouseEvent("click", { bubbles: true, cancelable: true, composed: true, button: 0 }));
  target.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = "<main><button id='buy'>Buy</button></main>";
  delete (window as unknown as { __monoAgentContent?: unknown }).__monoAgentContent;
  onMessage = new FakeEvent<Listener>();
  sent = [];
  runtime = {
    id: "fake-extension-id",
    sendMessage: async (message) => {
      sent.push(message);
      return message.type === "content.hello" ? hello : undefined;
    },
    onMessage,
    connect: () => { throw new Error("no notes here"); },
  };
  vi.stubGlobal("chrome", { runtime, dom: { openOrClosedShadowRoot: () => null } });
});
afterEach(() => {
  // The page outlives each test's script: retire it the way a reload does, so its listeners go too.
  runtime.id = undefined;
  window.dispatchEvent(trusted(new MouseEvent("mousemove")));
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
  document.body.innerHTML = "";
  for (const element of [...document.querySelectorAll("mono-agent-overlay")]) element.remove();
});

describe("a content script and its worker's build", () => {
  it("names its build in every message and serves a worker of the same build", async () => {
    await start({ build: EXTENSION_BUILD, overlay: driving, pick: armed });
    expect(sent[0]).toEqual({ type: "content.hello", build: EXTENSION_BUILD });
    expect(probe()).toMatchObject({ mode: "live", pick: armed, shown: expect.arrayContaining(["frame", "pill", "hint"]) });
    expect(own()).toHaveLength(1);
    expect(fromWorker({ type: "worker.ping", build: EXTENSION_BUILD })).toEqual({ build: EXTENSION_BUILD, active: true });
    // An armed Pick takes the click away from the page and reports it with this build.
    expect(click(document.querySelector("#buy")!).defaultPrevented).toBe(true);
    expect(sent.at(-1)).toMatchObject({ type: "content.pick", build: EXTENSION_BUILD });
  });

  it("stops for good on a worker of another build, removing only its own element", async () => {
    await start({ build: EXTENSION_BUILD, overlay: driving, pick: armed });
    const pageOwned = document.createElement("mono-agent-overlay");
    document.body.append(pageOwned);
    expect(own()).toHaveLength(2);
    fromWorker({ type: "worker.state", overlay: driving, pick: armed, build: OTHER });
    expect(probe().mode).toBe("refused");
    expect([...own()]).toEqual([pageOwned]);
    // It tells a worker that asks that it no longer protects this page, and does nothing else.
    expect(fromWorker({ type: "worker.ping", build: OTHER })).toEqual({ build: EXTENSION_BUILD, active: false });
    fromWorker({ type: "worker.state", overlay: driving, pick: armed, build: EXTENSION_BUILD });
    expect(probe().mode).toBe("refused");
    const before = sent.length;
    expect(click(document.querySelector("#buy")!).defaultPrevented).toBe(false);
    document.querySelector("#buy")!.dispatchEvent(trusted(new PointerEvent("pointerdown", { bubbles: true })));
    expect(sent.length).toBe(before);
    expect(own()).toHaveLength(1);
  });

  it("stops at a hello answered by another build before showing anything", async () => {
    await start({ build: OTHER, overlay: driving, pick: armed });
    expect(probe()).toMatchObject({ mode: "refused", shown: [] });
    expect(own()).toHaveLength(0);
    expect(click(document.querySelector("#buy")!).defaultPrevented).toBe(false);
  });

  it("keeps the overlay and input reports for a worker too old to name its build, but never picks or marks for it", async () => {
    await start({ overlay: driving, pick: armed });
    expect(probe()).toMatchObject({ mode: "compat", pick: { armed: false, toggle: false }, shown: expect.arrayContaining(["frame", "pill"]) });
    expect(click(document.querySelector("#buy")!).defaultPrevented).toBe(false);
    document.querySelector("#buy")!.dispatchEvent(trusted(new PointerEvent("pointerdown", { bubbles: true })));
    expect(sent.at(-1)).toEqual({ type: "content.user-input", kind: "pointerdown", build: EXTENSION_BUILD });
    fromWorker({ type: "worker.state", overlay: driving, pick: armed });
    expect(probe().pick).toEqual({ armed: false, toggle: false });
    expect(fromWorker({ type: "worker.notes", op: "open", session: "example", expiresAt: Date.now() + 60_000 })).toBeUndefined();
  });

  it("removes everything of its own at its next event after the extension was reloaded, never swallowing it", async () => {
    await start({ build: EXTENSION_BUILD, overlay: driving, pick: armed });
    runtime.id = undefined;
    expect(click(document.querySelector("#buy")!).defaultPrevented).toBe(false);
    expect(probe().mode).toBe("retired");
    expect(own()).toHaveLength(0);
    expect(onMessage.listeners.size).toBe(0);
  });

  it("notices a reload on its own while its overlay shows", async () => {
    await start({ build: EXTENSION_BUILD, overlay: driving, pick: { armed: false, toggle: false } });
    expect(own()).toHaveLength(1);
    runtime.id = undefined;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(probe().mode).toBe("retired");
    expect(own()).toHaveLength(0);
  });

  it("waits for the worker's word when the hello goes unanswered", async () => {
    await start(undefined);
    expect(probe().mode).toBe("live");
    fromWorker({ type: "worker.state", overlay: driving, pick: armed, build: EXTENSION_BUILD });
    expect(probe()).toMatchObject({ mode: "live", pick: armed });
  });
});
