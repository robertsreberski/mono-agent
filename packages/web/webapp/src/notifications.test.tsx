import { webcrypto } from "node:crypto";

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserNotificationsSection } from "./components/settings/BrowserSettingsSections";
import { agent, bootstrap, thread } from "./test/fixtures";

const storeMock = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));

vi.mock("./console-store", () => ({
  useConsoleStore: () => storeMock.current,
}));
vi.mock("./api", async (importOriginal) => {
  const original = await importOriginal<typeof import("./api")>();
  return {
    ...original,
    api: {
      thread: vi.fn(),
      pushSubscription: vi.fn(),
      registerPushSubscription: vi.fn(),
      deletePushSubscription: vi.fn(),
      testPushSubscription: vi.fn(),
      acknowledgePushEvent: vi.fn(),
    },
  };
});

import { api, ApiError } from "./api";
import { dismissThreadNotifications, NOTIFICATION_SHOWN_MESSAGE_TYPE } from "./notification-dismissal";
import {
  NOTIFICATIONS_STORAGE_KEY,
  NOTIFICATION_OPEN_CONVERSATION_EVENT,
  PUSH_PENDING_DELETE_STORAGE_KEY,
  PUSH_WORKER_READY_TIMEOUT_MS,
  PUSH_SUBSCRIPTION_ENDPOINT_DIGEST_STORAGE_KEY,
  PUSH_SUBSCRIPTION_ID_STORAGE_KEY,
  NotificationBell,
  NotificationsProvider,
  responseArrivals,
  responseNotification,
} from "./notifications";

const responsePreview = (...args: Parameters<typeof responseNotification>) => responseNotification(...args)?.body;

const source = agent("agent", { label: "Research agent" });
const running = thread("thread", "agent", {
  title: "Investigation",
  runState: { id: "turn-1", status: "running" },
});
const complete = thread("thread", "agent", {
  title: "Investigation",
  runState: { id: "turn-1", status: "complete" },
});

const createStore = (currentThread = running) => ({
  bootstrap: bootstrap([source], [currentThread]),
  // A console the server has answered. See `hasServerSnapshot`: a listing this
  // browser restored from the device is not a baseline for arrivals.
  hasServerSnapshot: true,
  agents: [source],
  threads: [currentThread],
  selectedThread: currentThread,
  conversationVisible: false,
  selectThread: vi.fn(),
});

class FakeNotification {
  static permission: NotificationPermission = "granted";
  static requestPermission = vi.fn(async (): Promise<NotificationPermission> =>
    FakeNotification.permission,
  );
}

const showNotification = vi.fn().mockResolvedValue(undefined);
const getNotifications = vi.fn().mockResolvedValue([]);
const unsubscribe = vi.fn().mockResolvedValue(true);
const browserSubscription = {
  endpoint: "https://push.example.test/send/opaque",
  expirationTime: null,
  options: { userVisibleOnly: true },
  getKey: vi.fn(),
  unsubscribe,
  toJSON: () => ({
    endpoint: "https://push.example.test/send/opaque",
    expirationTime: null,
    keys: { p256dh: "p256dh", auth: "auth" },
  }),
};
const getSubscription = vi.fn().mockResolvedValue(null);
const subscribe = vi.fn().mockResolvedValue(browserSubscription);
const readyRegistration = { getNotifications, showNotification, pushManager: { getSubscription, subscribe } };
const serviceWorker = {
  ready: Promise.resolve(readyRegistration),
  getRegistration: vi.fn().mockResolvedValue(readyRegistration),
  controller: null as null | { postMessage: (message: unknown, ports: readonly unknown[]) => void },
  addEventListener: vi.fn(),
  removeEventListener: vi.fn(),
};

class FakeMessageChannel {
  readonly port1: { onmessage: ((event: { data: unknown }) => void) | null } = { onmessage: null };
  readonly port2 = { reply: (data: unknown) => this.port1.onmessage?.({ data }) };
}

const activeServerSubscription = {
  id: "subscription-1",
  state: "active" as const,
  keyFingerprint: "test-fingerprint",
  createdAt: "2026-08-13T08:00:00.000Z",
  updatedAt: "2026-08-13T08:00:00.000Z",
};

const enablePushSupport = () => {
  vi.stubGlobal("PushManager", class FakePushManager {});
  vi.stubGlobal("MessageChannel", FakeMessageChannel);
  serviceWorker.controller = {
    postMessage: (_message, ports) => {
      (ports[0] as { reply: (data: unknown) => void }).reply({ version: 2 });
    },
  };
};

const endpointDigest = async (endpoint: string): Promise<string> => {
  const digest = await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/gu, "-")
    .replace(/\//gu, "_")
    .replace(/=+$/gu, "");
};

describe("response notifications", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    showNotification.mockResolvedValue(undefined);
    getNotifications.mockResolvedValue([]);
    getSubscription.mockResolvedValue(null);
    subscribe.mockResolvedValue(browserSubscription);
    unsubscribe.mockResolvedValue(true);
    serviceWorker.getRegistration.mockResolvedValue(readyRegistration);
    serviceWorker.controller = null;
    serviceWorker.ready = Promise.resolve(readyRegistration);
    vi.mocked(api.pushSubscription).mockResolvedValue(activeServerSubscription);
    vi.mocked(api.registerPushSubscription).mockResolvedValue(activeServerSubscription);
    vi.mocked(api.deletePushSubscription).mockResolvedValue(undefined);
    vi.mocked(api.testPushSubscription).mockResolvedValue(activeServerSubscription);
    vi.mocked(api.acknowledgePushEvent).mockResolvedValue(undefined);
    FakeNotification.requestPermission.mockImplementation(async () =>
      FakeNotification.permission,
    );
    FakeNotification.permission = "granted";
    vi.stubGlobal("Notification", FakeNotification);
    vi.stubGlobal("crypto", webcrypto);
    Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: serviceWorker,
    });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    Reflect.deleteProperty(window, "isSecureContext");
    Reflect.deleteProperty(navigator, "serviceWorker");
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
  });

  it("finds only newly completed successful runs", () => {
    const previous = new Map([[running.id, { id: "turn-1", status: "running" as const }]]);

    expect(responseArrivals(previous, [complete])).toEqual([
      { thread: complete, turnId: "turn-1" },
    ]);
    expect(responseArrivals(
      new Map([[complete.id, { id: "turn-1", status: "complete" as const }]]),
      [complete],
    )).toEqual([]);
    expect(responseArrivals(previous, [{
      ...complete,
      runState: { id: "turn-1", status: "failed" },
    }])).toEqual([]);
    const notification = {
      ...complete,
      id: "notification-one",
      trigger: { kind: "cron" as const },
    };
    expect(responseArrivals(new Map(), [notification])).toEqual([
      { thread: notification, turnId: "turn-1" },
    ]);
  });

  it("builds a bounded preview from response text only", () => {
    expect(responsePreview({
      thread: complete,
      messages: [{
        id: "response",
        threadId: complete.id,
        turnId: "turn-1",
        role: "assistant",
        parts: [
          { type: "reasoning", text: "private reasoning" },
          { type: "text", text: `Ready ${"now ".repeat(60)}` },
          { type: "error", message: "not included" },
        ],
        attachments: [],
        createdAt: "2026-07-20T10:00:00.000Z",
        updatedAt: "2026-07-20T10:00:00.000Z",
        status: "complete",
      }],
    }, "turn-1")).toMatch(/^Ready .*…$/u);

    const sanitized = responsePreview({
      thread: complete,
      messages: [{
        id: "safe-response",
        threadId: complete.id,
        turnId: "turn-safe",
        role: "assistant",
        parts: [{
          type: "text",
          text: '# **Ready** [open](https://example.test) {"apiKey":"my-secret-value"} token\u202E: another-secret-value',
        }],
        attachments: [],
        createdAt: "2026-07-20T10:00:00.000Z",
        updatedAt: "2026-07-20T10:00:00.000Z",
        status: "complete",
      }],
    }, "turn-safe");
    expect(sanitized).toContain('Ready open {"apiKey":"[redacted]"} token: [redacted]');
    expect(sanitized).not.toMatch(/https:\/\/|my-secret|another-secret|\u202E|\*\*/u);

    const embeddedSeparator = responsePreview({
      thread: complete,
      messages: [{
        id: "separator-response",
        threadId: complete.id,
        turnId: "turn-separator",
        role: "assistant",
        parts: [{
          type: "text",
          text: 'password: "two words" --token "prefix""secret suffix" --port 5432 Authorization\u200B:\u200BBearer\u200Babcdefghijklmnop Authorization: Bearer abcdefgh\u200Bijklmnop Bearer\u200Babcdefghijklmnop',
        }],
        attachments: [],
        createdAt: "2026-07-20T10:00:00.000Z",
        updatedAt: "2026-07-20T10:00:00.000Z",
        status: "complete",
      }],
    }, "turn-separator");
    expect(embeddedSeparator).toBe('password: "[redacted]" --token [redacted] --port 5432 Authorization:[redacted] Authorization: [redacted] Bearer [redacted]');
    expect(embeddedSeparator).not.toMatch(/two words|prefix|secret suffix|abcdefgh|ijklmnop|qrstuvwx|[\u00ad\u034f\u200b-\u200f\u2060-\u2064\u3164\ufeff\ufff9]/u);

    const formatVariants = responsePreview({
      thread: complete,
      messages: [{
        id: "format-response",
        threadId: complete.id,
        turnId: "turn-format",
        role: "assistant",
        parts: [{
          type: "text",
          text: "Bearer abcdefgh\uFEFFqrstuvwx token abcdefgh\u2060ijklmnop basic abcdefgh\u034Fqrstuvwx Bearer abcdefgh\uFFF9ijklmnop",
        }],
        attachments: [],
        createdAt: "2026-07-20T10:00:00.000Z",
        updatedAt: "2026-07-20T10:00:00.000Z",
        status: "complete",
      }],
    }, "turn-format");
    expect(formatVariants).toBe("Bearer [redacted] token [redacted] basic [redacted] Bearer [redacted]");

    const punctuatedPasswords = responsePreview({
      thread: complete,
      messages: [{
        id: "punctuated-response",
        threadId: complete.id,
        turnId: "turn-punctuated",
        role: "assistant",
        parts: [{
          type: "text",
          text: "password=ab}cd password=ab)cd password=ab]cd password=}leading-secret password=)leading-secret password=]leading-secret password=[redacted]suffix tail",
        }],
        attachments: [],
        createdAt: "2026-07-20T10:00:00.000Z",
        updatedAt: "2026-07-20T10:00:00.000Z",
        status: "complete",
      }],
    }, "turn-punctuated");
    expect(punctuatedPasswords).toBe("password=[redacted] password=[redacted] password=[redacted] password=[redacted] password=[redacted] password=[redacted] password=[redacted] tail");

    const chainedCredentials = responsePreview({
      thread: complete,
      messages: [{
        id: "chained-response",
        threadId: complete.id,
        turnId: "turn-chained",
        role: "assistant",
        parts: [{ type: "text", text: "token: abc,secret: def token: ghi;password: jkl password=ab}token: leaked" }],
        attachments: [],
        createdAt: "2026-07-20T10:00:00.000Z",
        updatedAt: "2026-07-20T10:00:00.000Z",
        status: "complete",
      }],
    }, "turn-chained");
    expect(chainedCredentials).toBe("token: [redacted],secret: [redacted] token: [redacted];password: [redacted] password=[redacted]}token: [redacted]");

    const malformed = responsePreview({
      thread: complete,
      messages: [{
        id: "malformed-response",
        threadId: complete.id,
        turnId: "turn-malformed",
        role: "assistant",
        parts: [{ type: "text", text: `password: "${"\\".repeat(7_000)}` }],
        attachments: [],
        createdAt: "2026-07-20T10:00:00.000Z",
        updatedAt: "2026-07-20T10:00:00.000Z",
        status: "complete",
      }],
    }, "turn-malformed");
    expect(malformed).toBe("password: [redacted]");
  });

  it("shows one service-worker notification when a hidden console receives a response", async () => {
    localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, "1");
    storeMock.current = createStore(running);
    vi.mocked(api.thread).mockResolvedValue({
      thread: complete,
      messages: [{
        id: "response",
        threadId: complete.id,
        turnId: "turn-1",
        role: "assistant",
        parts: [{ type: "text", text: "The investigation is complete." }],
        attachments: [],
        createdAt: "2026-07-20T10:00:00.000Z",
        updatedAt: "2026-07-20T10:00:00.000Z",
        status: "complete",
      }],
    });
    const notificationTree = () => (
      <NotificationsProvider>
        <NotificationBell />
      </NotificationsProvider>
    );
    const view = render(notificationTree());
    expect(screen.getByRole("button", { name: "Disable push notifications" }))
      .toHaveAttribute("aria-pressed", "true");
    await waitFor(() => expect(serviceWorker.addEventListener).toHaveBeenCalled());

    storeMock.current = createStore(complete);
    view.rerender(notificationTree());

    await waitFor(() => expect(api.thread).toHaveBeenCalledWith("thread"));
    await waitFor(() => expect(showNotification).toHaveBeenCalledWith(
      "Investigation",
      expect.objectContaining({
        body: "The investigation is complete.",
        tag: "mono-agent-thread-thread",
        renotify: true,
        icon: "/icon-192.png",
        badge: "/badge-96.png",
        data: expect.objectContaining({ threadId: "thread" }),
      }),
    ));
    expect(showNotification).toHaveBeenCalledTimes(1);
  });

  it("uses the agent logo in the page notification and retains the badge and tag on fallback", async () => {
    localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, "1");
    const logoUrl = `/api/v1/agents/agent/logo/${"d".repeat(64)}`;
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { headers: { "content-type": "image/jpeg" } }));
    vi.stubGlobal("fetch", fetch);
    showNotification.mockRejectedValueOnce(new Error("Logo refused"));
    const withLogo = (current: typeof running) => ({ ...createStore(current), agents: [{ ...source, logoUrl }] });
    storeMock.current = withLogo(running);
    vi.mocked(api.thread).mockResolvedValue({ thread: complete, messages: [{ id: "response", threadId: "thread", turnId: "turn-1", role: "assistant",
      parts: [{ type: "text", text: "The investigation is complete." }], attachments: [], createdAt: "2030-01-02T12:00:00Z", updatedAt: "2030-01-02T12:00:00Z", status: "complete" }] });
    const tree = () => <NotificationsProvider><NotificationBell /></NotificationsProvider>;
    const view = render(tree());
    storeMock.current = withLogo(complete);
    view.rerender(tree());
    const url = new URL(logoUrl, window.location.origin).href;
    await waitFor(() => expect(showNotification).toHaveBeenCalledTimes(2));
    expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ method: "HEAD" }));
    const common = { badge: "/badge-96.png", tag: "mono-agent-thread-thread", renotify: true };
    expect(showNotification).toHaveBeenNthCalledWith(1, "Investigation", expect.objectContaining({ ...common, icon: url }));
    expect(showNotification).toHaveBeenNthCalledWith(2, "Investigation", expect.objectContaining({ ...common, icon: "/icon-192.png" }));
  });

  it("uses the same question formatter and tag when a later reply replaces a page notification", async () => {
    localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, "1");
    const next = { ...complete, runState: { id: "turn-2", status: "complete" as const } };
    storeMock.current = createStore(complete);
    getNotifications.mockResolvedValue([{ data: { turnId: "turn-1" } }]);
    vi.mocked(api.thread).mockResolvedValue({
      thread: next,
      messages: [{
        id: "response", threadId: "thread", turnId: "turn-2", role: "assistant",
        parts: [{ type: "text", text: "The investigation is complete. Who should see the results?" }],
        attachments: [], createdAt: "2026-07-20T10:00:00.000Z", updatedAt: "2026-07-20T10:00:00.000Z", status: "complete",
      }],
    });
    const tree = () => <NotificationsProvider><NotificationBell /></NotificationsProvider>;
    const view = render(tree());
    storeMock.current = createStore(next);
    view.rerender(tree());
    await waitFor(() => expect(showNotification).toHaveBeenCalledWith("❓ Investigation", expect.objectContaining({
      body: "Asks: Who should see the results?", tag: "mono-agent-thread-thread", renotify: true,
    })));
  });

  it("dismisses notifications only for the conversation being read, including late arrivals", async () => {
    const matchesByTag = vi.fn();
    const matchesByData = vi.fn();
    const otherThread = vi.fn();
    getNotifications.mockResolvedValue([
      { tag: "mono-agent-thread-thread", close: matchesByTag },
      { tag: "legacy", data: { threadId: "thread" }, close: matchesByData },
      { tag: "mono-agent-thread-other", data: { threadId: "other" }, close: otherThread },
    ]);
    storeMock.current = createStore(complete);
    const tree = () => <NotificationsProvider><NotificationBell /></NotificationsProvider>;
    const view = render(tree());
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    vi.mocked(document.hasFocus).mockReturnValue(true);
    fireEvent.focus(window);
    expect(getNotifications).not.toHaveBeenCalled(); // selected behind the Dashboard

    vi.mocked(document.hasFocus).mockReturnValue(false);
    storeMock.current = { ...createStore(complete), conversationVisible: true };
    view.rerender(tree());
    expect(getNotifications).not.toHaveBeenCalled(); // visible, but unfocused
    vi.mocked(document.hasFocus).mockReturnValue(true);
    fireEvent.focus(window);
    await waitFor(() => expect(matchesByTag).toHaveBeenCalledTimes(1));
    expect(matchesByData).toHaveBeenCalledTimes(1);
    expect(otherThread).not.toHaveBeenCalled();

    // Deliver to all page message handlers, just as navigator.serviceWorker would.
    const late = new MessageEvent("message", { data: { type: NOTIFICATION_SHOWN_MESSAGE_TYPE, threadId: "thread" } });
    for (const [type, handler] of serviceWorker.addEventListener.mock.calls) if (type === "message") handler(late);
    await waitFor(() => expect(matchesByTag).toHaveBeenCalledTimes(2));
    expect(otherThread).not.toHaveBeenCalled();
  });

  it("dismisses only the matching AskUser notification when an answer is accepted", async () => {
    const ask = vi.fn();
    const reply = vi.fn();
    const other = vi.fn();
    getNotifications.mockResolvedValue([
      { tag: "mono-agent-thread-thread", data: { kind: "input.required" }, close: ask },
      { tag: "mono-agent-thread-thread", data: { kind: "response.ready" }, close: reply },
      { tag: "mono-agent-thread-other", data: { kind: "input.required" }, close: other },
    ]);
    await dismissThreadNotifications("thread", { inputOnly: true });
    expect(ask).toHaveBeenCalledOnce();
    expect(reply).not.toHaveBeenCalled();
    expect(other).not.toHaveBeenCalled();
    vi.stubGlobal("Notification", undefined);
    await expect(dismissThreadNotifications("thread", { inputOnly: true })).resolves.toBeUndefined();
    expect(ask).toHaveBeenCalledOnce();
  });

  it("does not notify when the snapshot behind the device listing failed", async () => {
    // The sequence the `loading` guard missed: open offline, the bootstrap
    // fails (which clears `loading` and leaves the DEVICE listing on screen),
    // the network comes back, a refresh succeeds. Provenance is the question,
    // not whether a request is outstanding -- which is why this one case covers
    // the cold start too: `hasServerSnapshot` is what both turn on, and a
    // second case differing only in `loading` asserted nothing this does not.
    localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, "1");
    storeMock.current = { ...createStore(running), loading: false, hasServerSnapshot: false };
    const notificationTree = () => (
      <NotificationsProvider>
        <NotificationBell />
      </NotificationsProvider>
    );
    const view = render(notificationTree());
    await waitFor(() => expect(serviceWorker.addEventListener).toHaveBeenCalled());

    // The first answer the SERVER gave, carrying a turn that ran while this
    // console was not there to watch it.
    storeMock.current = createStore(complete);
    view.rerender(notificationTree());
    await waitFor(() => expect(screen.getByRole("button")).toBeInTheDocument());

    expect(api.thread).not.toHaveBeenCalled();
    expect(showNotification).not.toHaveBeenCalled();
  });

  it("does not notify for a response that arrives in the focused console", async () => {
    localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, "1");
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    vi.mocked(document.hasFocus).mockReturnValue(true);
    storeMock.current = createStore(running);
    const notificationTree = () => (
      <NotificationsProvider>
        <NotificationBell />
      </NotificationsProvider>
    );
    const view = render(notificationTree());
    await waitFor(() => expect(serviceWorker.addEventListener).toHaveBeenCalled());

    storeMock.current = createStore(complete);
    view.rerender(notificationTree());

    expect(api.thread).not.toHaveBeenCalled();
    expect(showNotification).not.toHaveBeenCalled();
  });

  it("renders in a Safari tab that exposes no Notification global", async () => {
    // iOS and iPadOS give `Notification` only to Home Screen web apps; an
    // ordinary Safari tab has no binding at all, so a bare read throws.
    Reflect.deleteProperty(globalThis, "Notification");
    expect(typeof Notification).toBe("undefined");
    enablePushSupport();
    localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, "1");
    const store = createStore();
    expect(store.bootstrap.push?.keyFingerprint).toBeDefined();
    storeMock.current = store;

    const view = render(
      <NotificationsProvider>
        <NotificationBell />
      </NotificationsProvider>,
    );
    storeMock.current = {
      ...createStore(complete),
      bootstrap: bootstrap([source], [complete]),
      threads: [complete],
    };
    view.rerender(
      <NotificationsProvider>
        <NotificationBell />
      </NotificationsProvider>,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: "Push notifications unavailable" })).toBeDisabled());
    expect(api.pushSubscription).not.toHaveBeenCalled();
    expect(api.thread).not.toHaveBeenCalled();
    expect(showNotification).not.toHaveBeenCalled();
  });

  it("requests permission only from the explicit bell action", async () => {
    FakeNotification.permission = "default";
    storeMock.current = createStore();
    render(
      <NotificationsProvider>
        <NotificationBell />
      </NotificationsProvider>,
    );

    expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
    FakeNotification.requestPermission.mockImplementationOnce(async () => {
      FakeNotification.permission = "granted";
      return "granted";
    });
    fireEvent.click(screen.getByRole("button", { name: "Enable push notifications" }));

    await waitFor(() => expect(localStorage.getItem(NOTIFICATIONS_STORAGE_KEY)).toBe("1"));
    expect(FakeNotification.requestPermission).toHaveBeenCalledOnce();
  });

  it("subscribes and registers only after the explicit bell action, then queues a test", async () => {
    enablePushSupport();
    FakeNotification.permission = "default";
    storeMock.current = createStore();
    render(
      <NotificationsProvider>
        <NotificationBell />
      </NotificationsProvider>,
    );
    FakeNotification.requestPermission.mockImplementationOnce(async () => {
      FakeNotification.permission = "granted";
      return "granted";
    });

    fireEvent.click(screen.getByRole("button", { name: "Enable push notifications" }));

    await waitFor(() => expect(subscribe).toHaveBeenCalledWith(expect.objectContaining({ userVisibleOnly: true })));
    await waitFor(() => expect(api.registerPushSubscription).toHaveBeenCalledWith(browserSubscription, undefined));
    await waitFor(() => expect(api.testPushSubscription).toHaveBeenCalledWith("subscription-1"));
    expect(localStorage.getItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY)).toBe("subscription-1");
    expect(screen.getByRole("button", { name: "Disable push notifications" }))
      .toHaveAttribute("aria-pressed", "true");
  });

  it.each(["bell", "Settings"] as const)("allows opt-out from %s after browser permission is denied", async surface => {
    enablePushSupport();
    FakeNotification.permission = "denied";
    storeMock.current = createStore();
    localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, "1");
    localStorage.setItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY, "subscription-1");
    getSubscription.mockResolvedValue(browserSubscription);
    render(<NotificationsProvider><NotificationBell /><BrowserNotificationsSection /></NotificationsProvider>);
    const setting = screen.getByRole("switch");
    const bell = screen.getByRole("button", { name: "Disable push notifications" });
    expect(setting).toBeChecked();
    expect(bell).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText(/You can still turn notifications off here/)).toBeVisible();
    fireEvent.click(surface === "bell" ? bell : setting);
    await waitFor(() => expect(unsubscribe).toHaveBeenCalledOnce());
    expect(api.deletePushSubscription).toHaveBeenCalledExactlyOnceWith("subscription-1");
    expect(localStorage.getItem(NOTIFICATIONS_STORAGE_KEY)).toBeNull();
    expect(setting).not.toBeChecked();
    expect(setting).toBeDisabled();
    expect(screen.getByRole("button", { name: "Push notifications blocked" })).toBeDisabled();
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
  });

  it.each(["bell", "Settings"] as const)("requests permission from the off-looking %s with a stored opt-in", async surface => {
    FakeNotification.permission = "default";
    storeMock.current = createStore();
    localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, "1");
    localStorage.setItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY, "subscription-1");
    FakeNotification.requestPermission.mockImplementationOnce(async () => {
      FakeNotification.permission = "granted";
      return "granted";
    });
    render(<NotificationsProvider><NotificationBell /><BrowserNotificationsSection /></NotificationsProvider>);
    const setting = screen.getByRole("switch");
    expect(setting).not.toBeChecked();
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
    fireEvent.click(surface === "bell" ? screen.getByRole("button", { name: "Enable push notifications" }) : setting);
    await waitFor(() => expect(setting).toBeChecked());
    expect(FakeNotification.requestPermission).toHaveBeenCalledOnce();
    expect(localStorage.getItem(NOTIFICATIONS_STORAGE_KEY)).toBe("1");
    expect(api.deletePushSubscription).not.toHaveBeenCalled();
  });

  it.each(["bell", "Settings"] as const)("releases the %s action after a worker timeout and permits retry", async (surface) => {
    enablePushSupport();
    serviceWorker.ready = new Promise(() => undefined);
    storeMock.current = createStore();
    const notice = vi.fn();
    const view = render(<NotificationsProvider><NotificationBell /><BrowserNotificationsSection /></NotificationsProvider>);
    const setting = () => screen.getByRole("switch", { name: "Push notifications on this device" });
    try {
      window.addEventListener("mono-agent:notice", notice);
      vi.useFakeTimers();
      fireEvent.click(surface === "bell" ? screen.getByRole("button", { name: "Enable push notifications" }) : setting());
      expect(setting()).toBeDisabled();
      await act(async () => { await vi.advanceTimersByTimeAsync(PUSH_WORKER_READY_TIMEOUT_MS + 20); });
      expect(setting()).toBeEnabled();
      expect(setting()).not.toBeChecked();
      expect(localStorage.getItem(NOTIFICATIONS_STORAGE_KEY)).toBeNull();
      if (surface === "bell") expect(notice).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.objectContaining({ message: expect.stringContaining("service worker isn’t ready") }) }));
      else expect(screen.getByText(/service worker isn’t ready/)).toBeVisible();
      serviceWorker.ready = Promise.resolve(readyRegistration);
      fireEvent.click(surface === "bell" ? screen.getByRole("button", { name: "Enable push notifications" }) : setting());
      vi.useRealTimers();
      await waitFor(() => expect(setting()).toBeChecked());
      await waitFor(() => expect(setting()).toBeEnabled());
      expect(api.registerPushSubscription).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      window.removeEventListener("mono-agent:notice", notice);
      view.unmount();
    }
  });

  it("does not run page fallback after a failed first enable rolled back the opt-in", async () => {
    enablePushSupport();
    storeMock.current = createStore();
    subscribe.mockRejectedValueOnce(new Error("Example subscribe failure"));
    const contents = <NotificationsProvider><BrowserNotificationsSection /></NotificationsProvider>;
    const view = render(contents);
    const setting = screen.getByRole("switch");
    fireEvent.click(setting);
    await screen.findByText(/Push could not be connected\./);
    expect(setting).not.toBeChecked();
    expect(localStorage.getItem(NOTIFICATIONS_STORAGE_KEY)).toBeNull();
    storeMock.current = createStore(complete);
    view.rerender(<NotificationsProvider><BrowserNotificationsSection /></NotificationsProvider>);
    expect(showNotification).not.toHaveBeenCalled();
    expect(api.thread).not.toHaveBeenCalled();
  });

  it("turns opted-in degraded notifications off, bounds cleanup, and offers a separate retry", async () => {
    enablePushSupport();
    storeMock.current = createStore();
    localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, "1");
    localStorage.setItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY, "subscription-1");
    getSubscription.mockResolvedValue(browserSubscription);
    vi.mocked(api.pushSubscription).mockRejectedValueOnce(new ApiError("Example status unavailable", 503));
    const app = () => <NotificationsProvider><NotificationBell /><BrowserNotificationsSection /></NotificationsProvider>;
    const view = render(app());
    const setting = screen.getByRole("switch");
    await screen.findByRole("button", { name: "Reconnect" });
    expect(setting).toBeChecked();
    vi.useFakeTimers();
    try {
      serviceWorker.ready = new Promise(() => undefined);
      fireEvent.click(setting);
      await act(async () => { await vi.advanceTimersByTimeAsync(PUSH_WORKER_READY_TIMEOUT_MS + 20); });
      expect(setting).toBeEnabled();
      expect(setting).not.toBeChecked();
      expect(localStorage.getItem(NOTIFICATIONS_STORAGE_KEY)).toBeNull();
      expect(api.deletePushSubscription).toHaveBeenCalledExactlyOnceWith("subscription-1");
      expect(subscribe).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
      expect(screen.getByText(/browser could not finish disconnecting/)).toBeVisible();
      // A completion arriving after opt-out cannot use the page fallback.
      storeMock.current = createStore(complete);
      view.rerender(<NotificationsProvider><NotificationBell /><BrowserNotificationsSection /></NotificationsProvider>);
      expect(api.thread).not.toHaveBeenCalled();
      expect(showNotification).not.toHaveBeenCalled();
      expect(localStorage.getItem(PUSH_PENDING_DELETE_STORAGE_KEY)).not.toBeNull();
      view.unmount();
      render(app()); // Only local cleanup remains; the server delete already succeeded.
      const retry = screen.getByRole("button", { name: "Retry cleanup" });
      await act(async () => { await vi.advanceTimersByTimeAsync(PUSH_WORKER_READY_TIMEOUT_MS + 20); });
      serviceWorker.ready = Promise.resolve(readyRegistration);
      fireEvent.click(retry);
      vi.useRealTimers();
      await waitFor(() => expect(retry).not.toBeInTheDocument());
      expect(localStorage.getItem(PUSH_PENDING_DELETE_STORAGE_KEY)).toBeNull();
      expect(api.deletePushSubscription).toHaveBeenCalledTimes(1);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    } finally { view.unmount(); vi.useRealTimers(); }
  });

  it("keeps a browser subscription intact when the status request fails transiently", async () => {
    enablePushSupport();
    localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, "1");
    localStorage.setItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY, "subscription-1");
    getSubscription.mockResolvedValue(browserSubscription);
    vi.mocked(api.pushSubscription).mockRejectedValue(new ApiError("temporarily unavailable", 503));
    storeMock.current = createStore();

    render(
      <NotificationsProvider>
        <NotificationBell />
      </NotificationsProvider>,
    );

    await waitFor(() => expect(api.pushSubscription).toHaveBeenCalledWith("subscription-1"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Reconnect push notifications" })).toBeVisible());
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(api.registerPushSubscription).not.toHaveBeenCalled();
    expect(localStorage.getItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY)).toBe("subscription-1");
  });

  it("re-registers an existing browser subscription only after a confirmed 404", async () => {
    enablePushSupport();
    localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, "1");
    localStorage.setItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY, "missing-subscription");
    localStorage.setItem(
      PUSH_SUBSCRIPTION_ENDPOINT_DIGEST_STORAGE_KEY,
      await endpointDigest(browserSubscription.endpoint),
    );
    getSubscription.mockResolvedValue(browserSubscription);
    vi.mocked(api.pushSubscription).mockRejectedValue(new ApiError("not found", 404));
    storeMock.current = createStore();

    render(
      <NotificationsProvider>
        <NotificationBell />
      </NotificationsProvider>,
    );

    await waitFor(() => expect(api.registerPushSubscription).toHaveBeenCalledWith(
      browserSubscription,
      "missing-subscription",
    ));
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(localStorage.getItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY)).toBe("subscription-1");
  });

  it("detects browser subscription rotation and atomically replaces the stale server id", async () => {
    enablePushSupport();
    localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, "1");
    localStorage.setItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY, "subscription-1");
    localStorage.setItem(PUSH_SUBSCRIPTION_ENDPOINT_DIGEST_STORAGE_KEY, "old-endpoint-digest");
    getSubscription.mockResolvedValue(browserSubscription);
    vi.mocked(api.registerPushSubscription).mockResolvedValue({
      ...activeServerSubscription,
      id: "subscription-2",
    });
    storeMock.current = createStore();

    render(
      <NotificationsProvider>
        <NotificationBell />
      </NotificationsProvider>,
    );

    await waitFor(() => expect(api.registerPushSubscription).toHaveBeenCalledWith(
      browserSubscription,
      "subscription-1",
    ));
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(localStorage.getItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY)).toBe("subscription-2");
    expect(localStorage.getItem(PUSH_SUBSCRIPTION_ENDPOINT_DIGEST_STORAGE_KEY))
      .toBe(await endpointDigest(browserSubscription.endpoint));
  });

  it("replaces a browser subscription when its matching server row is expired", async () => {
    enablePushSupport();
    localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, "1");
    localStorage.setItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY, "subscription-1");
    localStorage.setItem(
      PUSH_SUBSCRIPTION_ENDPOINT_DIGEST_STORAGE_KEY,
      await endpointDigest(browserSubscription.endpoint),
    );
    getSubscription.mockResolvedValue(browserSubscription);
    vi.mocked(api.pushSubscription).mockResolvedValue({
      ...activeServerSubscription,
      state: "expired",
    });
    storeMock.current = createStore();

    render(
      <NotificationsProvider>
        <NotificationBell />
      </NotificationsProvider>,
    );

    await waitFor(() => expect(unsubscribe).toHaveBeenCalledOnce());
    await waitFor(() => expect(subscribe).toHaveBeenCalledOnce());
    await waitFor(() => expect(api.registerPushSubscription).toHaveBeenCalledWith(
      browserSubscription,
      "subscription-1",
    ));
  });

  it("restores Retry cleanup after reload when passive server retirement still fails", async () => {
    enablePushSupport();
    storeMock.current = createStore();
    vi.mocked(api.deletePushSubscription).mockRejectedValue(new ApiError("Example cleanup failure", 503));
    localStorage.setItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY, "subscription-1");
    localStorage.setItem(PUSH_PENDING_DELETE_STORAGE_KEY, "subscription-1");
    getSubscription.mockResolvedValueOnce(browserSubscription);
    render(<NotificationsProvider><BrowserNotificationsSection /></NotificationsProvider>);
    const retry = screen.getByRole("button", { name: "Retry cleanup" });
    await waitFor(() => expect(unsubscribe).toHaveBeenCalledOnce());
    expect(localStorage.getItem(PUSH_PENDING_DELETE_STORAGE_KEY)).toBe("subscription-1");
    vi.mocked(api.deletePushSubscription).mockResolvedValue(undefined);
    fireEvent.click(retry);
    await waitFor(() => expect(retry).not.toBeInTheDocument());
    expect(localStorage.getItem(PUSH_PENDING_DELETE_STORAGE_KEY)).toBeNull();
    expect(api.deletePushSubscription).toHaveBeenCalledTimes(2);
  });

  it("retries pending server deletion while notifications remain disabled", async () => {
    enablePushSupport();
    localStorage.setItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY, "subscription-1");
    localStorage.setItem(PUSH_PENDING_DELETE_STORAGE_KEY, "subscription-1");
    storeMock.current = createStore();

    render(
      <NotificationsProvider>
        <BrowserNotificationsSection />
      </NotificationsProvider>,
    );

    const retry = screen.getByRole("button", { name: "Retry cleanup" });
    await waitFor(() => expect(retry).not.toBeInTheDocument());
    expect(localStorage.getItem(PUSH_PENDING_DELETE_STORAGE_KEY)).toBeNull();
    expect(api.deletePushSubscription).toHaveBeenCalledExactlyOnceWith("subscription-1");
    expect(localStorage.getItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY)).toBeNull();
    expect(api.pushSubscription).not.toHaveBeenCalled();
  });

  it("treats an already-deleted pending subscription as completed cleanup", async () => {
    enablePushSupport();
    localStorage.setItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY, "subscription-1");
    localStorage.setItem(PUSH_PENDING_DELETE_STORAGE_KEY, "subscription-1");
    vi.mocked(api.deletePushSubscription).mockRejectedValue(new ApiError("not found", 404));
    storeMock.current = createStore();

    render(
      <NotificationsProvider>
        <NotificationBell />
      </NotificationsProvider>,
    );

    await waitFor(() => expect(localStorage.getItem(PUSH_PENDING_DELETE_STORAGE_KEY)).toBeNull());
    expect(localStorage.getItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY)).toBeNull();
    expect(screen.getByRole("button", { name: "Enable push notifications" })).toBeVisible();
  });

  it("acknowledges a pending push only for the exact focused conversation", async () => {
    enablePushSupport();
    localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, "1");
    localStorage.setItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY, "subscription-1");
    getSubscription.mockResolvedValue(browserSubscription);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    vi.mocked(document.hasFocus).mockReturnValue(true);
    storeMock.current = createStore(complete);
    render(
      <NotificationsProvider>
        <NotificationBell />
      </NotificationsProvider>,
    );
    await waitFor(() => expect(api.pushSubscription).toHaveBeenCalledWith("subscription-1"));

    window.dispatchEvent(new CustomEvent("mono-agent:push-pending", {
      detail: { eventId: "wrong", threadId: "another-thread", ackToken: "a".repeat(32) },
    }));
    expect(api.acknowledgePushEvent).not.toHaveBeenCalled();
    window.dispatchEvent(new CustomEvent("mono-agent:push-pending", {
      detail: { eventId: "event-1", threadId: complete.id, ackToken: "b".repeat(32) },
    }));
    await waitFor(() => expect(api.acknowledgePushEvent).toHaveBeenCalledWith(
      "event-1",
      "subscription-1",
      "b".repeat(32),
    ));
  });

  it("disables the page-derived fallback after a push subscription is confirmed", async () => {
    enablePushSupport();
    localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, "1");
    localStorage.setItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY, "subscription-1");
    getSubscription.mockResolvedValue(browserSubscription);
    storeMock.current = createStore(running);
    const notificationTree = () => (
      <NotificationsProvider>
        <NotificationBell />
      </NotificationsProvider>
    );
    const view = render(notificationTree());
    await waitFor(() => expect(api.pushSubscription).toHaveBeenCalledWith("subscription-1"));
    const expectedDigest = await endpointDigest(browserSubscription.endpoint);
    await waitFor(() => expect(localStorage.getItem(PUSH_SUBSCRIPTION_ENDPOINT_DIGEST_STORAGE_KEY))
      .toBe(expectedDigest));

    storeMock.current = createStore(complete);
    view.rerender(notificationTree());

    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
    expect(api.thread).not.toHaveBeenCalled();
    expect(showNotification).not.toHaveBeenCalled();
  });
  it("does not re-reconcile push when a refresh repeats the same push identity", async () => {
    // Every bootstrap answer is a new object, and the reconcile effect depended
    // on that identity -- so a console watching a running turn re-read the
    // subscription and re-ran the service-worker version handshake on every
    // refresh. Only the three `push` fields can change what reconciliation
    // decides.
    enablePushSupport();
    localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, "1");
    localStorage.setItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY, "subscription-1");
    getSubscription.mockResolvedValue(browserSubscription);
    storeMock.current = createStore(running);
    const notificationTree = () => (
      <NotificationsProvider>
        <NotificationBell />
      </NotificationsProvider>
    );
    const view = render(notificationTree());
    await waitFor(() => expect(api.pushSubscription).toHaveBeenCalledTimes(1));

    // A fresh bootstrap object carrying exactly the same push identity.
    storeMock.current = createStore(complete);
    view.rerender(notificationTree());
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));

    expect(api.pushSubscription).toHaveBeenCalledTimes(1);
  });

  it("selects and opens the conversation when the service worker delivers a notification click", async () => {
    // Warm PWA window: notificationclick focuses this client and posts
    // `mono-agent:select-thread`. Selection alone leaves the chat behind the
    // mobile dashboard, so the provider must also ask the shell to show it.
    window.history.replaceState(null, "", "/");
    const store = createStore(running);
    storeMock.current = store;
    const opened: string[] = [];
    const onOpen = (event: Event) => {
      opened.push((event as CustomEvent<{ threadId?: unknown }>).detail?.threadId as string);
    };
    window.addEventListener(NOTIFICATION_OPEN_CONVERSATION_EVENT, onOpen);
    try {
      render(
        <NotificationsProvider>
          <NotificationBell />
        </NotificationsProvider>,
      );
      await waitFor(() => expect(serviceWorker.addEventListener).toHaveBeenCalled());
      const onMessage = serviceWorker.addEventListener.mock.calls
        .filter(([type]) => type === "message")
        .map(([, handler]) => handler as (event: MessageEvent<unknown>) => void)
        .at(-1);
      expect(onMessage).toBeTypeOf("function");

      onMessage?.({ data: { type: "mono-agent:select-thread", threadId: "target-thread" } } as MessageEvent);

      await waitFor(() => expect(store.selectThread).toHaveBeenCalledWith("target-thread"));
      await waitFor(() => expect(opened).toEqual(["target-thread"]));
    } finally {
      window.removeEventListener(NOTIFICATION_OPEN_CONVERSATION_EVENT, onOpen);
    }
  });

  it("selects and opens the conversation from a cold-start notification deep link", async () => {
    // Cold start: the service worker opened `/?thread=<id>`. Same contract as
    // the warm message -- select the thread and ask the shell to show it --
    // then clean the address so a reload lands on the entrance screen.
    window.history.replaceState(null, "", "/?thread=deep-thread");
    const store = createStore(running);
    storeMock.current = store;
    const opened: string[] = [];
    const onOpen = (event: Event) => {
      opened.push((event as CustomEvent<{ threadId?: unknown }>).detail?.threadId as string);
    };
    window.addEventListener(NOTIFICATION_OPEN_CONVERSATION_EVENT, onOpen);
    try {
      render(
        <NotificationsProvider>
          <NotificationBell />
        </NotificationsProvider>,
      );

      await waitFor(() => expect(store.selectThread).toHaveBeenCalledWith("deep-thread"));
      await waitFor(() => expect(opened).toEqual(["deep-thread"]));
      expect(new URL(window.location.href).searchParams.get("thread")).toBeNull();
    } finally {
      window.removeEventListener(NOTIFICATION_OPEN_CONVERSATION_EVENT, onOpen);
      window.history.replaceState(null, "", "/");
    }
  });

  it("ignores service-worker messages without a notification thread", async () => {
    window.history.replaceState(null, "", "/");
    const store = createStore(running);
    storeMock.current = store;
    const onOpen = vi.fn();
    window.addEventListener(NOTIFICATION_OPEN_CONVERSATION_EVENT, onOpen);
    try {
      render(
        <NotificationsProvider>
          <NotificationBell />
        </NotificationsProvider>,
      );
      await waitFor(() => expect(serviceWorker.addEventListener).toHaveBeenCalled());
      const onMessage = serviceWorker.addEventListener.mock.calls
        .filter(([type]) => type === "message")
        .map(([, handler]) => handler as (event: MessageEvent<unknown>) => void)
        .at(-1);
      expect(onMessage).toBeTypeOf("function");

      onMessage?.({ data: { type: "mono-agent:select-thread" } } as MessageEvent);
      onMessage?.({ data: { type: "something-else", threadId: "target-thread" } } as MessageEvent);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));

      expect(store.selectThread).not.toHaveBeenCalled();
      expect(onOpen).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(NOTIFICATION_OPEN_CONVERSATION_EVENT, onOpen);
    }
  });
});
