import { beforeEach, describe, expect, it } from "vitest";

import { agentAccessFor, agentAccessText, forgetAgentAccess, newerAgentAccess } from "./agent-access";
import { agentEntrySend } from "./browser-choice";
import { threadPresentation } from "./thread-presentation";
import { thread } from "./test/fixtures";

const running = (agentAccess?: object) => thread("chat-one", "desk", { runState: { status: "running", id: "turn-two" }, ...(agentAccess ? { agentAccess } : {}) } as never);

describe("agent access projection", () => {
  beforeEach(() => { forgetAgentAccess(); });

  it("keeps the newest projection of the same turn and never shows another turn or a finished one", () => {
    const active = { turnId: "turn-two", revision: 4, computer: { state: "active" as const, origin: "agent" as const } };
    const stopped = { turnId: "turn-two", revision: 5 };
    expect(newerAgentAccess(active, { ...active, revision: 3, computer: { state: "starting", origin: "agent" } })).toBe(active);
    expect(newerAgentAccess(active, stopped)).toBe(stopped);
    expect(newerAgentAccess(stopped, undefined)).toBe(stopped);
    // Another turn's projection never replaces this one's.
    expect(newerAgentAccess(stopped, { ...active, turnId: "turn-one", revision: 9 })).toBe(stopped);
    expect(agentAccessFor(running(active))).toEqual(active);
    // The Stop's newer answer wins, and a stale snapshot read later cannot bring it back.
    expect(agentAccessFor(running(stopped))).toBeUndefined();
    expect(agentAccessFor(running(active))).toBeUndefined();
    expect(agentAccessFor(running())).toBeUndefined();
    expect(threadPresentation(running(active)).text).toBe("Working…");
    expect(agentAccessFor(running({ ...active, turnId: "turn-one" }))).toBeUndefined();
    expect(agentAccessFor(thread("chat-one", "desk", { agentAccess: active } as never))).toBeUndefined();
    // Another chat keeps its own book.
    expect(agentAccessFor(thread("chat-two", "desk", { runState: { status: "running", id: "turn-two" }, agentAccess: active } as never))).toEqual(active);
  });

  it("distinguishes Chrome, isolated and computer origins", () => {
    expect(agentAccessText({ turnId: "t", revision: 1, chrome: { state: "active", origin: "agent" } })).toBe("Agent using Chrome");
    expect(agentAccessText({ turnId: "t", revision: 1, browser: { state: "starting", origin: "agent" } })).toBe("Agent starting an isolated browser");
    expect(agentAccessText({ turnId: "t", revision: 1, browser: { state: "active", origin: "agent" }, computer: { state: "active", origin: "agent" } }))
      .toBe("Agent using an isolated browser and using this computer");
    expect(threadPresentation(running({ turnId: "turn-two", revision: 2, computer: { state: "active", origin: "agent" } })).text)
      .toBe("Working… · Agent using this computer");
    // A snapshot without a projection never hides a newer one already seen.
    expect(threadPresentation(running()).text).toBe("Working… · Agent using this computer");
    forgetAgentAccess();
    expect(threadPresentation(running()).text).toBe("Working…");
  });

  it("builds a canonical request: browser before computer, nothing when empty", () => {
    expect(agentEntrySend(undefined, undefined)).toBeUndefined();
    expect(JSON.stringify(agentEntrySend("off", "auto"))).toBe('{"browser":"off","computer":"auto"}');
    expect(agentEntrySend(undefined, "off")).toEqual({ computer: "off" });
  });
});
