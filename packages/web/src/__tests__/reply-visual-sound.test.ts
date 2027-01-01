import { createContext, runInContext, type Context } from "node:vm";
import { describe, expect, it } from "vitest";

import { VISUAL_FRAME_JS } from "../reply-visual-kit.js";

/**
 * The frame script's sound logic, run in a small stand-in for a browser: an
 * AudioContext and a media element that only record what is done to them.
 */

type State = "suspended" | "running" | "closed";

function browser({ audioSession = true, audioFails = false } = {}) {
  const log: string[] = [];
  const activation = { isActive: false };
  const listeners = new Map<string, (() => void)[]>();
  const timers = new Map<number, () => void>();
  let nextTimer = 1;

  class FakeBaseAudioContext extends EventTarget {
    #state: State = "suspended";
    get state(): State { return this.#state; }
    protected set(next: State): void {
      this.#state = next;
      this.dispatchEvent(new Event("statechange"));
    }
  }
  class FakeAudioContext extends FakeBaseAudioContext {
    readonly options: unknown;
    constructor(options?: { readonly sampleRate?: number }) {
      super();
      if (options?.sampleRate === -1) throw new RangeError("The sample rate is not supported.");
      this.options = options;
      log.push("construct");
    }
    resume(): Promise<void> {
      log.push("resume");
      if (this.state !== "closed") this.set("running");
      return Promise.resolve();
    }
    suspend(): Promise<void> { this.set("suspended"); return Promise.resolve(); }
    close(): Promise<void> { this.set("closed"); return Promise.resolve(); }
  }
  class FakeOfflineAudioContext extends FakeBaseAudioContext {
    resume(): Promise<void> { return Promise.resolve(); }
  }
  class FakeMedia extends EventTarget {
    #paused = true;
    src = "";
    loop = false;
    get paused(): boolean { return this.#paused; }
    play(): Promise<void> {
      log.push(`play ${this.src.slice(0, 21)}${this.loop ? " loop" : ""}`);
      this.#paused = false;
      return Promise.resolve();
    }
    pause(): void {
      log.push("pause");
      this.#paused = true;
    }
  }
  const created: FakeMedia[] = [];
  class FakeAudio extends FakeMedia {
    constructor(src: string) {
      super();
      if (audioFails) throw new Error("No media here.");
      this.src = src;
      created.push(this);
    }
  }

  const sandbox: Record<string, unknown> = {
    document: {
      currentScript: null,
      documentElement: { dataset: {}, style: {} },
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    parent: { postMessage: () => undefined },
    innerWidth: 390,
    innerHeight: 600,
    addEventListener: (type: string, listener: () => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    MutationObserver: class { observe(): void {} },
    setTimeout: (callback: () => void) => {
      const id = nextTimer++;
      timers.set(id, callback);
      return id;
    },
    clearTimeout: (id: number) => { timers.delete(id); },
    btoa,
    navigator: { ...(audioSession ? { audioSession: { type: "auto" } } : {}), userActivation: activation },
    EventTarget,
    Event,
    HTMLMediaElement: FakeMedia,
    Audio: FakeAudio,
    AudioContext: FakeAudioContext,
    webkitAudioContext: FakeAudioContext,
    OfflineAudioContext: FakeOfflineAudioContext,
  };
  const context: Context = createContext(sandbox);
  runInContext("globalThis.window = globalThis;", context);
  runInContext(VISUAL_FRAME_JS, context);

  const run = (code: string): unknown => runInContext(code, context);
  return {
    log,
    created,
    listeners,
    run,
    FakeAudioContext,
    FakeOfflineAudioContext,
    /** One tap: the capture listeners first, then the page's handler, inside the activation. */
    tap(code = ""): unknown {
      activation.isActive = true;
      try {
        for (const type of ["pointerup", "touchend", "click"]) for (const listener of listeners.get(type) ?? []) listener();
        return code === "" ? undefined : run(code);
      } finally {
        activation.isActive = false;
      }
    },
    /** What happens once every pending timer has run. */
    later(): void {
      const due = [...timers.values()];
      timers.clear();
      for (const callback of due) callback();
    },
  };
}

const QUIET = "play data:audio/wav;base64 loop";

describe("sound of a visual in silent mode", () => {
  it("changes nothing where there is no navigator.audioSession", () => {
    const page = browser({ audioSession: false });
    expect(page.run("AudioContext")).toBe(page.FakeAudioContext);
    expect(page.run("webkitAudioContext")).toBe(page.FakeAudioContext);
    expect(page.FakeAudioContext.prototype.resume.name).toBe("resume");
    expect(Object.hasOwn(page.FakeAudioContext.prototype, "constructor")).toBe(true);
    expect(page.FakeAudioContext.prototype.constructor).toBe(page.FakeAudioContext);
    page.tap("const context = new AudioContext(); context.resume();");
    expect(page.created).toHaveLength(0);
    expect(page.log).toEqual(["construct", "resume"]);
  });

  it("starts a silent looping element in the tap, before the context is made and resumed", () => {
    const page = browser();
    page.tap("globalThis.bell = new AudioContext(); bell.resume();");
    expect(page.log).toEqual([QUIET, "construct", "resume"]);
    expect(page.created).toHaveLength(1);
    expect(page.created[0]!.src).toMatch(/^data:audio\/wav;base64,UklGRmQfAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YUAfAAC/u);
    expect(atob(page.created[0]!.src.split(",")[1]!)).toHaveLength(44 + 8000);
    // The same tap again, while it plays: one element, one play.
    page.tap("bell.resume();");
    expect(page.log.filter((entry) => entry === QUIET)).toHaveLength(1);
  });

  it("keeps instanceof, options, subclasses, the constructor and webkitAudioContext", () => {
    const page = browser();
    const result = page.tap(`
      class Bell extends AudioContext { ring() { return "ding"; } }
      const bell = new Bell({ sampleRate: 48000 });
      const plain = new webkitAudioContext();
      ({
        bell: bell instanceof Bell && bell instanceof AudioContext && bell.ring() === "ding",
        options: bell.options.sampleRate,
        constructor: plain.constructor === AudioContext && new AudioContext().constructor === webkitAudioContext,
        name: AudioContext.name,
        length: AudioContext.length,
        type: typeof AudioContext,
      })
    `);
    expect(result).toEqual({ bell: true, options: 48000, constructor: true, name: "FakeAudioContext", length: page.FakeAudioContext.length, type: "function" });
    expect(page.run("AudioContext === webkitAudioContext")).toBe(true);
    expect(page.log[0]).toBe(QUIET);
  });

  it("waits for a tap: a context made on load starts it only when resumed in one", () => {
    const page = browser();
    page.run("globalThis.bell = new AudioContext(); bell.resume();");
    expect(page.created).toHaveLength(0);
    page.run("bell.suspend();");
    page.tap("bell.resume();");
    expect(page.log).toEqual(["construct", "resume", QUIET, "resume"]);
  });

  it("pauses once no context of the page runs, and not before", () => {
    const page = browser();
    page.tap("globalThis.one = new AudioContext(); one.resume(); globalThis.two = new AudioContext(); two.resume();");
    page.run("one.close();");
    page.later();
    expect(page.created[0]!.paused).toBe(false);
    page.run("two.suspend();");
    expect(page.created[0]!.paused).toBe(true);
    expect(page.log.at(-1)).toBe("pause");
    // Resumed in a later tap: it plays again.
    page.tap("two.resume();");
    expect(page.created[0]!.paused).toBe(false);
    page.run("two.close();");
    expect(page.created[0]!.paused).toBe(true);
  });

  it("pauses after a while when the context never started", () => {
    const page = browser();
    page.tap("new AudioContext();");
    expect(page.created[0]!.paused).toBe(false);
    page.later();
    expect(page.created[0]!.paused).toBe(true);
  });

  it("keeps playing for a page that leaves its context running", () => {
    const page = browser();
    page.tap("new AudioContext().resume();");
    page.later();
    expect(page.created[0]!.paused).toBe(false);
  });

  it("starts it again on a later tap when the system paused it while a context runs", () => {
    const page = browser();
    page.tap("globalThis.bell = new AudioContext(); bell.resume();");
    // An interruption pauses the element, not the context.
    page.created[0]!.pause();
    page.tap();
    expect(page.created[0]!.paused).toBe(false);
    expect(page.log.filter((entry) => entry === QUIET)).toHaveLength(2);
    page.created[0]!.pause();
    // No context running: a tap leaves it alone.
    page.run("bell.close();");
    page.later();
    page.tap();
    expect(page.created[0]!.paused).toBe(true);
  });

  it("keeps it while a context is still starting, whatever fails or closes meanwhile", () => {
    const page = browser();
    page.tap(`
      globalThis.slow = new AudioContext();
      const brief = new AudioContext(); brief.resume(); brief.close();
      try { new AudioContext({ sampleRate: -1 }); } catch {}
    `);
    expect(page.created[0]!.paused).toBe(false);
    page.run("slow.resume();");
    page.later();
    expect(page.created[0]!.paused).toBe(false);
  });

  it("finds out by itself when the page keeps its events from us", () => {
    const page = browser();
    page.run("globalThis.bell = new AudioContext(); bell.dispatchEvent = () => true;");
    page.tap("bell.resume();");
    page.later();
    expect(page.created[0]!.paused).toBe(false);
    page.run("bell.close();");
    page.later();
    expect(page.created[0]!.paused).toBe(true);
    // Closed for good: a resume, which fails, starts nothing.
    page.tap("bell.resume();");
    expect(page.created[0]!.paused).toBe(true);
  });

  it("comes back by itself when the system interrupted the page's sound and lets it run again", () => {
    const page = browser();
    page.tap("globalThis.bell = new AudioContext(); bell.resume();");
    page.run("bell.suspend();");
    expect(page.created[0]!.paused).toBe(true);
    page.run("bell.resume();");
    expect(page.created[0]!.paused).toBe(false);
  });

  it("works for a page that uses the name Reflect for something else", () => {
    const page = browser();
    expect(page.tap("const Reflect = {}; const bell = new AudioContext(); bell.resume(); bell.state")).toBe("running");
  });

  it("never touches audio for a page without sound", () => {
    const page = browser();
    page.tap("document.title = 'no sound';");
    page.tap();
    expect(page.created).toHaveLength(0);
    expect(page.log).toEqual([]);
    expect(page.listeners.has("click")).toBe(false);
  });

  it("leaves OfflineAudioContext alone", () => {
    const page = browser();
    expect(page.run("OfflineAudioContext")).toBe(page.FakeOfflineAudioContext);
    page.tap("new OfflineAudioContext().resume();");
    expect(page.created).toHaveLength(0);
  });

  it("throws what the page would have seen, and nothing of its own", () => {
    const page = browser();
    const thrown = page.tap("try { new AudioContext({ sampleRate: -1 }); } catch (error) { globalThis.failure = error; } failure");
    expect(thrown).toBeInstanceOf(RangeError);
    expect((thrown as Error).message).toBe("The sample rate is not supported.");
    // The quiet element, started for it, is paused again.
    expect(page.created[0]!.paused).toBe(true);
    // A resume on something that is not a context, or a call without new, fails as before.
    expect(page.tap("try { AudioContext.prototype.resume.call({}); 'none' } catch (error) { error.constructor.name }")).toBe("TypeError");
    expect(page.tap("try { AudioContext(); 'none' } catch (error) { error.constructor.name }")).toBe("TypeError");

    const broken = browser({ audioFails: true });
    expect(broken.tap("const bell = new AudioContext(); bell.resume(); bell.state")).toBe("running");
    expect(broken.created).toHaveLength(0);
  });
});
