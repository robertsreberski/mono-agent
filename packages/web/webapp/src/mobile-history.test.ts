import { afterEach, describe, expect, it } from "vitest";
import { mobileHistoryEntry, ownedSettingsEntry, pushMobileHistoryEntry, routeWriteState } from "./mobile-history";
import { consoleHandoffTarget, closeSettingsHistory, parseSettingsParam, pushSettingsEntries, stripSettingsParam } from "./settings-navigation";

describe("settings history ownership", () => {
  afterEach(() => { window.history.replaceState(null, "", "/"); });
  it.each(["browser-data", "browser-notifications"] as const)("admits and preserves the %s deep link as an owned leaf", section => {
    const href = new URL(`/?settings=${section}`, window.location.href).href;
    expect(parseSettingsParam(href)).toBe(section);
    pushSettingsEntries(section);
    expect(ownedSettingsEntry()).toMatchObject({ surface: "settings", section, depth: 1 });
    const nextUrl = "/?thread=fictional";
    const next = routeWriteState(window.history.state, nextUrl, "replace");
    window.history.replaceState(next, "", nextUrl);
    expect(ownedSettingsEntry()).toMatchObject({ surface: "settings", section, depth: 1 });
  });
  it("recognizes only a settings entry at its own absolute URL", () => {
    window.history.replaceState({ anotherOwner: 1 }, "", "/");
    pushSettingsEntries("providers");
    expect(ownedSettingsEntry()).toMatchObject({ surface: "settings", section: "providers", depth: 1, href: window.location.href });
    expect(window.history.state.anotherOwner).toBe(1);
    window.history.replaceState(window.history.state, "", "/other");
    expect(mobileHistoryEntry(window.history.state)).toBeNull();
    expect(ownedSettingsEntry()).toBeNull();
  });
  it("normalizes pushes to conversation markers and updates href on replace without losing other state", () => {
    window.history.replaceState({ other: { value: 1 } }, "", "/");
    pushMobileHistoryEntry({ version: 1, surface: "settings", section: "agent", depth: 2 });
    const replaced = routeWriteState(window.history.state, "/agents/atlas/cron/example", "replace") as Record<string, unknown>;
    expect(replaced.other).toEqual({ value: 1 });
    expect((replaced.monoAgentMobileNavigation as { href: string }).href).toBe(new URL("/agents/atlas/cron/example", window.location.href).href);
    const pushed = routeWriteState(window.history.state, "/agents/atlas/cron/example", "push") as Record<string, unknown>;
    expect(pushed.monoAgentMobileNavigation).toEqual({ version: 1, surface: "conversation", href: new URL("/agents/atlas/cron/example", window.location.href).href });
    expect(pushed.other).toEqual({ value: 1 });
    window.history.replaceState(window.history.state, "", "/other");
    const stale = window.history.state;
    const stalePush = routeWriteState(stale, "/", "push");
    const staleReplace = routeWriteState(stale, "/", "replace");
    expect(stalePush).toEqual({ other: { value: 1 } });
    expect(staleReplace).toEqual({ other: { value: 1 } });
    window.history.replaceState(staleReplace, "", "/");
    expect(ownedSettingsEntry()).toBeNull();
  });
  it("closes only owned entries, and parses the legacy restart link", () => {
    expect(parseSettingsParam("http://localhost/?settings=restart")).toBe("agent");
    expect(parseSettingsParam("http://localhost/?settings=capabilities")).toBe("capabilities");
    expect(consoleHandoffTarget("http://localhost/?agent=garden&settings=capabilities")).toBe("garden");
    expect(consoleHandoffTarget("http://localhost/?agent=%00bad")).toBeNull();
    expect(stripSettingsParam("http://localhost/?thread=fictional&settings=providers")).toBe("http://localhost/?thread=fictional");
    window.history.replaceState(null, "", "/");
    pushSettingsEntries("agent");
    const go = window.history.go;
    const calls: number[] = [];
    window.history.go = ((count: number) => { calls.push(count); }) as typeof window.history.go;
    try {
      closeSettingsHistory();
      window.history.replaceState(window.history.state, "", "/other");
      closeSettingsHistory();
      expect(calls).toEqual([-1]);
    } finally { window.history.go = go; }
  });
});

it("keeps usage settings owned when a route writer replaces the URL", () => {
  const href = window.location.href;
  const state = { monoAgentMobileNavigation: { version: 1, surface: "settings", section: "usage", depth: 1, href } };
  expect(mobileHistoryEntry(state)?.surface).toBe("settings");
  const next = routeWriteState(state, "?thread=fictional", "replace");
  expect((next as { monoAgentMobileNavigation: { href: string } }).monoAgentMobileNavigation.href).toContain("thread=fictional");
});

it.each([
  ["index", null], ["new-conversations", "new-conversations"], ["providers", "providers"], ["usage", "usage"],
  ["agent", "agent"], ["restart", "agent"], ["capabilities", "capabilities"], ["console", "console"], ["updates", "updates"],
  ["unknown", undefined], ["agent-about", undefined], ["console-about", undefined],
])("decodes the external %s link to %s", (parameter, section) => {
  expect(parseSettingsParam(`http://localhost/?settings=${parameter}`)).toBe(section);
});
