import { DEFAULT_NOTIFICATION_ICON, notificationAgentIcon } from "./notification-icon";
import { routeWriteState } from "./mobile-history";
import { formatNotification, notificationThreadTag } from "../../src/notification-format";
import { dismissThreadNotifications, isConsoleFocused, NOTIFICATION_SHOWN_MESSAGE_TYPE } from "./notification-dismissal";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { NotificationsContext, useNotifications, type NotificationFeedback, type NotificationPreference } from "./notifications-context";
import { api, ApiError } from "./api";
import { Icon } from "./components/Icon";
import { useConsoleStore } from "./console-store";
import type { PushBootstrap, PushSubscriptionStatus, ThreadDetail, ThreadSummary } from "./types";

export const NOTIFICATIONS_STORAGE_KEY = "mono-agent.web.notifications-enabled";
export const PUSH_SUBSCRIPTION_ID_STORAGE_KEY = "mono-agent.web.push-subscription-id";
export const PUSH_SUBSCRIPTION_ENDPOINT_DIGEST_STORAGE_KEY = "mono-agent.web.push-endpoint-sha256";
export const PUSH_PENDING_DELETE_STORAGE_KEY = "mono-agent.web.push-pending-delete";
// A server subscription ID is a UUID. This marker means only the browser's
// subscription remains to be retired; keep it in the same slot across reloads.
const LOCAL_PUSH_CLEANUP = "local-only";
const NOTIFICATION_MESSAGE_TYPE = "mono-agent:select-thread";
/**
 * Window event a notification deep link dispatches after selecting its thread.
 *
 * The shell owns the phone's one-at-a-time screen and opens the conversation
 * only through the Dashboard's `onNavigate`, so selection alone leaves the
 * chat behind the mobile dashboard. The App listens for this event and pushes
 * the conversation screen; desktop ignores it. Kept as a literal in App.tsx
 * to match the existing cross-file event convention.
 */
export const NOTIFICATION_OPEN_CONVERSATION_EVENT = "mono-agent:open-conversation";
const PUSH_CHANGE_MESSAGE_TYPE = "mono-agent:push-subscription-change";
const PUSH_PENDING_EVENT_TYPE = "mono-agent:push-pending";
const SERVICE_WORKER_VERSION_REQUEST = "mono-agent:notification-sw-version";

interface RunSnapshot {
  readonly id?: string;
  readonly status: ThreadSummary["runState"]["status"];
}

export interface ResponseArrival {
  readonly thread: ThreadSummary;
  readonly turnId: string;
}

interface PendingPushDetail {
  readonly eventId: string;
  readonly threadId: string;
  readonly ackToken: string;
}

const runSnapshots = (threads: readonly ThreadSummary[]): ReadonlyMap<string, RunSnapshot> =>
  new Map(threads.map((thread) => [thread.id, {
    ...(thread.runState.id === undefined ? {} : { id: thread.runState.id }),
    status: thread.runState.status,
  }]));

export const responseArrivals = (
  previous: ReadonlyMap<string, RunSnapshot>,
  threads: readonly ThreadSummary[],
): readonly ResponseArrival[] => threads.flatMap((thread) => {
  const turnId = thread.runState.id;
  if (!turnId || thread.runState.status !== "complete") return [];
  const prior = previous.get(thread.id);
  return prior?.id === turnId && prior.status === "complete"
    ? []
    : [{ thread, turnId }];
});

export const responseNotification = (
  detail: ThreadDetail,
  turnId: string,
  agentLabel?: string,
  multipleAgents = false,
) => {
  const message = [...detail.messages].reverse().find(
    (candidate) =>
      candidate.turnId === turnId &&
      candidate.role === "assistant" &&
      candidate.status === "complete",
  );
  return formatNotification({
    kind: "response.ready",
    threadTitle: detail.thread.title,
    agentLabel,
    multipleAgents,
    triggerKind: detail.thread.trigger?.kind,
    parts: message?.parts ?? [],
  });
};

const pageNotificationsSupported = (): boolean =>
  window.isSecureContext === true &&
  typeof Notification !== "undefined" &&
  "serviceWorker" in navigator;

const pushSupported = (): boolean =>
  pageNotificationsSupported() && "PushManager" in window;

/**
 * Whether the page already holds notification permission.
 *
 * iOS and iPadOS expose the `Notification` global only to Home Screen web
 * apps, so an ordinary Safari tab has no such binding at all and a bare
 * `Notification.permission` read throws a ReferenceError. Every read outside
 * a `pageNotificationsSupported()` guard must go through this helper.
 */
const permissionGranted = (): boolean =>
  typeof Notification !== "undefined" && Notification.permission === "granted";

const browserPermission = (): NotificationPermission | "unsupported" =>
  pageNotificationsSupported() ? Notification.permission : "unsupported";

const wantsNotifications = (): boolean => {
  try { return localStorage.getItem(NOTIFICATIONS_STORAGE_KEY) === "1"; }
  catch { return false; }
};
const hasPendingCleanup = (): boolean => {
  try { return Boolean(localStorage.getItem(PUSH_PENDING_DELETE_STORAGE_KEY)); }
  catch { return false; }
};

export const PUSH_WORKER_READY_TIMEOUT_MS = 4_000;

class WorkerNotReadyError extends Error {}

async function readyServiceWorker(): Promise<ServiceWorkerRegistration> {
  let timeout: number | undefined;
  try {
    return await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<never>((_, reject) => {
        timeout = window.setTimeout(() => reject(new WorkerNotReadyError()), PUSH_WORKER_READY_TIMEOUT_MS);
      }),
    ]);
  } finally { window.clearTimeout(timeout); }
}

const preference = (): NotificationPreference => {
  if (!pageNotificationsSupported()) return "unsupported";
  if (Notification.permission === "denied") return "denied";
  if (Notification.permission === "default") return "prompt";
  return wantsNotifications() ? "enabled" : "disabled";
};

const dispatchNotice = (message: string): void => {
  window.dispatchEvent(new CustomEvent("mono-agent:notice", { detail: { message } }));
};

/**
 * Select the notification's thread AND ask the shell to show it. Selection
 * alone leaves the chat behind the mobile dashboard; the App pushes the
 * conversation screen on this event. Desktop has no pushed screen, so the
 * same dispatch is harmless there.
 */
const openNotificationConversation = (
  selectThread: (threadId: string) => void,
  threadId: string,
): void => {
  selectThread(threadId);
  window.dispatchEvent(new CustomEvent(NOTIFICATION_OPEN_CONVERSATION_EVENT, {
    detail: { threadId },
  }));
};

type PushConnection = "active" | "inactive" | "worker-not-ready";
const testCooldown = "Wait 10 seconds before sending another test notification.";
async function queuePushTest(id: string): Promise<"queued" | "cooldown" | "failed"> {
  try { await api.testPushSubscription(id); return "queued"; }
  catch (error) { return error instanceof ApiError && error.status === 429 ? "cooldown" : "failed"; }
}

export function NotificationsProvider({ children }: { readonly children: ReactNode }) {
  const store = useConsoleStore();
  const [currentPreference, setCurrentPreference] = useState<NotificationPreference>(preference);
  const [pushActive, setPushActive] = useState(false);
  const [optedIn, setOptedIn] = useState(wantsNotifications);
  const [cleanupPending, setCleanupPending] = useState(hasPendingCleanup);
  const [busy, setBusy] = useState(false);
  const pendingAction = useRef(false);
  const previousRuns = useRef<ReadonlyMap<string, RunSnapshot> | null>(null);
  const notifiedTurns = useRef(new Set<string>());
  const handledDeepLink = useRef<string | null>(null);
  const pendingThreadSelection = useRef<string | null>(null);
  const reconciling = useRef<Promise<PushConnection> | null>(null);
  const cleaning = useRef<Promise<void> | null>(null);
  const finishCleanup = useCallback(async () => {
    if (cleaning.current) return cleaning.current;
    const request = finishPendingDeletion();
    cleaning.current = request;
    try { await request; }
    finally {
      cleaning.current = null;
      setCleanupPending(hasPendingCleanup());
    }
  }, []);
  /**
   * The three fields reconciliation actually reads, pulled out of the bootstrap
   * one by one.
   *
   * `reconcile` used to depend on the bootstrap OBJECT, and every refresh
   * answers with a new one -- so a console watching a running turn re-read the
   * server subscription and re-ran the service-worker version handshake on
   * every event, for a push identity that had not moved since the tab opened.
   * Only these three values can change what it decides.
   */
  const push: PushBootstrap | undefined = store.bootstrap?.push;
  const pushApplicationServerKey = push?.applicationServerKey;
  const pushKeyFingerprint = push?.keyFingerprint;
  const pushServiceWorkerVersion = push?.serviceWorkerVersion;

  const reconcile = useCallback((allowCreate: boolean): Promise<PushConnection> => {
    if (reconciling.current) return reconciling.current;
    if (pushApplicationServerKey === undefined || pushKeyFingerprint === undefined || pushServiceWorkerVersion === undefined || !pushSupported()) {
      return Promise.resolve("inactive");
    }
    const pushIdentity: PushBootstrap = {
      applicationServerKey: pushApplicationServerKey,
      keyFingerprint: pushKeyFingerprint,
      serviceWorkerVersion: pushServiceWorkerVersion,
    };
    const request = (async (): Promise<PushConnection> => {
      try {
        await finishCleanup();
        if (!wantsNotifications() || !permissionGranted()) {
          setPushActive(false);
          return "inactive";
        }
        const registration = await readyServiceWorker();
        const controlled = await assertServiceWorkerVersion(pushIdentity);
        if (!controlled || !wantsNotifications() || !permissionGranted()) {
          setPushActive(false);
          if (wantsNotifications()) setCurrentPreference("degraded");
          return "inactive";
        }
        let browserSubscription = await registration.pushManager.getSubscription();
        let subscriptionId = localStorage.getItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY);
        const previousSubscriptionId = subscriptionId ?? undefined;
        let serverSubscription: PushSubscriptionStatus | undefined;
        if (subscriptionId) {
          try {
            serverSubscription = await api.pushSubscription(subscriptionId);
          } catch (error) {
            if (!isNotFound(error)) throw error;
          }
        }
        let endpointDigest = browserSubscription === null
          ? undefined
          : await pushEndpointDigest(browserSubscription.endpoint);
        const storedEndpointDigest = localStorage.getItem(PUSH_SUBSCRIPTION_ENDPOINT_DIGEST_STORAGE_KEY);
        const rotated = browserSubscription !== null
          && storedEndpointDigest !== null
          && endpointDigest !== storedEndpointDigest;
        const keyChanged = serverSubscription !== undefined
          && serverSubscription.keyFingerprint !== pushIdentity.keyFingerprint;
        const currentEndpointInactive = serverSubscription !== undefined
          && serverSubscription.state !== "active"
          && !rotated;
        if (browserSubscription && (keyChanged || currentEndpointInactive)) {
          await browserSubscription.unsubscribe().catch(() => false);
          browserSubscription = null;
          serverSubscription = undefined;
          endpointDigest = undefined;
        }
        if (!browserSubscription && allowCreate && wantsNotifications()) {
          browserSubscription = await registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: applicationServerKey(pushIdentity.applicationServerKey),
          });
          endpointDigest = await pushEndpointDigest(browserSubscription.endpoint);
        }
        const registrationNeeded = browserSubscription !== null && (
          serverSubscription === undefined
          || subscriptionId === null
          || rotated
          || storedEndpointDigest === null
          || serverSubscription.state !== "active"
          || keyChanged
        );
        if (browserSubscription && registrationNeeded && wantsNotifications()) {
          serverSubscription = await api.registerPushSubscription(browserSubscription, previousSubscriptionId);
          subscriptionId = serverSubscription.id;
          localStorage.setItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY, subscriptionId);
        }
        if (browserSubscription && endpointDigest !== undefined) {
          localStorage.setItem(PUSH_SUBSCRIPTION_ENDPOINT_DIGEST_STORAGE_KEY, endpointDigest);
        } else {
          localStorage.removeItem(PUSH_SUBSCRIPTION_ENDPOINT_DIGEST_STORAGE_KEY);
        }
        const configError = serverSubscription?.lastErrorCode === "push_service_401"
          || serverSubscription?.lastErrorCode === "push_service_403";
        const active = wantsNotifications() && permissionGranted() && Boolean(browserSubscription && serverSubscription?.state === "active" && !configError
          && serverSubscription.keyFingerprint === pushIdentity.keyFingerprint);
        setPushActive(active);
        if (wantsNotifications()) setCurrentPreference(active ? "enabled" : "degraded");
        return active ? "active" : "inactive";
      } catch (error) {
        setPushActive(false);
        if (wantsNotifications()) setCurrentPreference("degraded");
        return error instanceof WorkerNotReadyError ? "worker-not-ready" : "inactive";
      }
    })();
    reconciling.current = request;
    void request.finally(() => { if (reconciling.current === request) reconciling.current = null; });
    return request;
  }, [finishCleanup, pushApplicationServerKey, pushKeyFingerprint, pushServiceWorkerVersion]);

  // The bell and Settings are two entry points to the same operation owner.
  const runAction = useCallback(async (action: () => Promise<void>, report: NotificationFeedback) => {
    if (pendingAction.current) return;
    pendingAction.current = true;
    setBusy(true);
    try { await action(); }
    catch { report("Could not change notifications for this browser. Check site permissions and try again."); }
    finally { pendingAction.current = false; setBusy(false); }
  }, []);

  const clearOptIn = useCallback(() => {
    localStorage.removeItem(NOTIFICATIONS_STORAGE_KEY);
    setOptedIn(false);
    setPushActive(false);
  }, []);

  const cleanSubscription = useCallback(async (report: NotificationFeedback) => {
    // Do not race retirement with a previously admitted reconciliation.
    await reconciling.current;
    const id = localStorage.getItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY);
    if (!hasPendingCleanup() && (id || pushSupported())) {
      localStorage.setItem(PUSH_PENDING_DELETE_STORAGE_KEY, id ?? LOCAL_PUSH_CLEANUP);
    }
    setCleanupPending(hasPendingCleanup());
    try { await finishCleanup(); }
    catch {
      report("Notifications are off on this device. The browser could not finish disconnecting. Try the cleanup again.");
    }
  }, [finishCleanup]);

  const connect = useCallback(async (report: NotificationFeedback) => {
    if (!pageNotificationsSupported()) {
      report("Push notifications require a secure browser context.");
      setCurrentPreference("unsupported");
      return;
    }
    const permission = Notification.permission === "granted" ? "granted"
      : Notification.permission === "denied" ? "denied" : await Notification.requestPermission();
    if (permission !== "granted") {
      setPushActive(false);
      setCurrentPreference(permission === "denied" ? "denied" : "prompt");
      if (permission === "denied") report("Notifications are blocked in this browser's site settings.");
      return;
    }
    const wasOptedIn = wantsNotifications();
    // Let an existing passive read finish before starting a user-owned attempt.
    await reconciling.current;
    localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, "1");
    if (!pushSupported()) {
      setPushActive(false);
      setOptedIn(true);
      setCurrentPreference("enabled");
      report("Background push is unavailable here. On iPhone or iPad, add the console to the Home Screen over HTTPS; until then the page must remain open.");
      return;
    }
    const result = await reconcile(true);
    const id = localStorage.getItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY);
    if (result === "active" && id) {
      setOptedIn(true);
      const testResult = await queuePushTest(id);
      if (testResult === "cooldown") report(testCooldown);
      else if (testResult === "failed") report("Push was connected, but the test notification could not be queued.");
      return;
    }
    if (!wasOptedIn) clearOptIn();
    setCurrentPreference(wasOptedIn ? "degraded" : "disabled");
    report(result === "worker-not-ready"
      ? "Push could not be connected because the service worker isn’t ready. Try again, or reload the console."
      : "Push could not be connected. Try again, or reload the console after it finishes updating.");
  }, [clearOptIn, reconcile]);

  const setEnabled = useCallback((enabled: boolean, report: NotificationFeedback = dispatchNotice) => runAction(async () => {
    if (enabled) { await connect(report); return; }
    clearOptIn();
    setCurrentPreference(preference());
    await cleanSubscription(report);
  }, report), [clearOptIn, cleanSubscription, connect, runAction]);
  const reconnect = useCallback((report: NotificationFeedback = dispatchNotice) => runAction(() => connect(report), report), [connect, runAction]);
  const retryCleanup = useCallback((report: NotificationFeedback = dispatchNotice) => runAction(() => cleanSubscription(report), report), [cleanSubscription, runAction]);

  const permission = browserPermission();
  // With an undecided browser prompt, both off-looking controls request
  // permission. Denied permission must not hide a saved opt-in or block off.
  const enabled = optedIn && (permission === "granted" || permission === "denied");
  const canTest = permission === "granted" && optedIn && pushActive;
  const test = useCallback((report: NotificationFeedback = dispatchNotice) => runAction(async () => {
    const id = localStorage.getItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY);
    if (!canTest || !wantsNotifications() || !permissionGranted() || !id) {
      report("Connect background push on this device before sending a test.");
      return;
    }
    const result = await queuePushTest(id);
    report(result === "queued" ? "Test notification queued for this device." : result === "cooldown" ? testCooldown : "The test notification could not be queued. Try again.");
  }, report), [canTest, runAction]);

  useEffect(() => {
    // `reconcile` changes identity only when the push identity does, so this
    // runs when the first bootstrap arrives and then only when the server
    // rotates its key or ships a new service worker.
    if (pushKeyFingerprint === undefined) return;
    void reconcile(permissionGranted());
  }, [pushKeyFingerprint, reconcile]);

  useEffect(() => {
    const syncCleanup = (event: StorageEvent) => {
      if (event.key === PUSH_PENDING_DELETE_STORAGE_KEY || event.key === null) setCleanupPending(hasPendingCleanup());
    };
    window.addEventListener("storage", syncCleanup);
    return () => window.removeEventListener("storage", syncCleanup);
  }, []);

  const visibleThreadId = store.conversationVisible ? store.selectedThread?.id : undefined;
  useEffect(() => {
    if (!visibleThreadId) return;
    let current = true;
    const canDismiss = () => current && isConsoleFocused();
    const dismiss = () => { void dismissThreadNotifications(visibleThreadId, { canDismiss }); };
    const onShown = (event: MessageEvent) => {
      if (event.data?.type === NOTIFICATION_SHOWN_MESSAGE_TYPE && event.data.threadId === visibleThreadId) dismiss();
    };
    // Selection alone does not mean the chat is on screen (for example on a
    // phone's Dashboard). Also recheck when an in-flight push arrives late.
    dismiss();
    window.addEventListener("focus", dismiss);
    document.addEventListener("visibilitychange", dismiss);
    navigator.serviceWorker?.addEventListener("message", onShown);
    return () => {
      current = false;
      window.removeEventListener("focus", dismiss);
      document.removeEventListener("visibilitychange", dismiss);
      navigator.serviceWorker?.removeEventListener("message", onShown);
    };
  }, [visibleThreadId]);

  useEffect(() => {
    const onPending = (event: Event) => {
      if (!pushActive || document.visibilityState !== "visible" || !document.hasFocus()) return;
      const detail = (event as CustomEvent<unknown>).detail;
      if (!isPendingPushDetail(detail) || store.selectedThread?.id !== detail.threadId) return;
      const subscriptionId = localStorage.getItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY);
      if (!subscriptionId) return;
      void api.acknowledgePushEvent(detail.eventId, subscriptionId, detail.ackToken).catch(() => undefined);
    };
    window.addEventListener(PUSH_PENDING_EVENT_TYPE, onPending);
    return () => window.removeEventListener(PUSH_PENDING_EVENT_TYPE, onPending);
  }, [pushActive, store.selectedThread?.id]);

  useEffect(() => {
    const onMessage = (event: MessageEvent<unknown>) => {
      const data = event.data;
      if (typeof data !== "object" || data === null || Array.isArray(data)) return;
      const payload = data as { type?: unknown; threadId?: unknown };
      if (payload.type === PUSH_CHANGE_MESSAGE_TYPE) {
        void reconcile(true);
        return;
      }
      if (payload.type !== NOTIFICATION_MESSAGE_TYPE || typeof payload.threadId !== "string") return;
      pendingThreadSelection.current = payload.threadId;
      openNotificationConversation(store.selectThread, payload.threadId);
      pendingThreadSelection.current = null;
    };
    navigator.serviceWorker?.addEventListener("message", onMessage);
    return () => navigator.serviceWorker?.removeEventListener("message", onMessage);
  }, [reconcile, store]);

  useEffect(() => {
    const threadId = pendingThreadSelection.current;
    if (!threadId) return;
    openNotificationConversation(store.selectThread, threadId);
    pendingThreadSelection.current = null;
  }, [store]);

  useEffect(() => {
    const url = new URL(window.location.href);
    const threadId = url.searchParams.get("thread");
    if (!threadId || handledDeepLink.current === threadId) return;
    handledDeepLink.current = threadId;
    openNotificationConversation(store.selectThread, threadId);
    url.searchParams.delete("thread");
    window.history.replaceState(routeWriteState(window.history.state, url, "replace"), "", url);
  }, [store]);

  // Keep the existing page-derived response path only as a compatibility
  // fallback for browsers that do not yet have a confirmed server subscription.
  useEffect(() => {
    // Only a listing the SERVER answered with is a baseline, and PROVENANCE is
    // the question -- not `loading`, which a failed bootstrap also clears while
    // leaving the device's listing on screen. Treated as a baseline, every turn
    // that finished while the tab was closed reads as an arrival the moment the
    // server's first answer lands: an OS notification for each, and an
    // unconditional whole-conversation read behind it.
    if (!store.bootstrap || !store.hasServerSnapshot) return;
    const nextRuns = runSnapshots(store.bootstrap.threads);
    const previous = previousRuns.current;
    previousRuns.current = nextRuns;
    if (previous === null) return;

    for (const arrival of responseArrivals(previous, store.bootstrap.threads)) {
      if (notifiedTurns.current.has(arrival.turnId)) continue;
      notifiedTurns.current.add(arrival.turnId);
      if (
        pushActive ||
        !optedIn || !wantsNotifications() ||
        !permissionGranted() ||
        isConsoleFocused()
      ) continue;

      const agent = store.agents.find((candidate) => candidate.sourceId === arrival.thread.sourceId);
      void (async () => {
        try {
          const detail = await api.thread(arrival.thread.id);
          const registration = await readyServiceWorker();
          const tag = notificationThreadTag(arrival.thread.id);
          const canNotify = () => wantsNotifications() && permissionGranted() && !isConsoleFocused()
            && previousRuns.current?.get(arrival.thread.id)?.id === arrival.turnId;
          if (!canNotify()) return;
          const existing = await registration.getNotifications({ tag });
          if (existing.some((notification) => notification.data?.turnId === arrival.turnId) || !canNotify()) return;
          const formatted = responseNotification(detail, arrival.turnId, agent?.label, store.agents.length > 1);
          if (!formatted) return;
          const icon = await notificationAgentIcon(agent?.logoUrl);
          if (!canNotify()) return;
          const target = new URL(window.location.href);
          target.searchParams.set("thread", arrival.thread.id);
          const options: NotificationOptions & { readonly renotify: true } = {
            body: formatted.body,
            tag,
            renotify: true,
            icon,
            badge: "/badge-96.png",
            data: { threadId: arrival.thread.id, turnId: arrival.turnId, url: target.href },
          };
          try { await registration.showNotification(formatted.title, options); }
          catch (error) {
            if (icon === DEFAULT_NOTIFICATION_ICON) throw error;
            if (canNotify()) await registration.showNotification(formatted.title, { ...options, icon: DEFAULT_NOTIFICATION_ICON });
          }
        } catch {
          dispatchNotice("The response arrived, but its notification could not be shown.");
        }
      })();
    }
  }, [optedIn, pushActive, store]);

  return (
    <NotificationsContext.Provider value={{ preference: currentPreference, permission, optedIn, enabled, canTest, cleanupPending, busy, setEnabled, reconnect, retryCleanup, test }}>
      {children}
    </NotificationsContext.Provider>
  );
}

export function NotificationBell() {
  const notifications = useNotifications();
  const { enabled, permission, preference, busy, reconnect, setEnabled } = notifications;
  const unavailable = permission === "unsupported";
  const blocked = permission === "denied";
  const degraded = enabled && permission === "granted" && preference === "degraded";
  const label = degraded ? "Reconnect push notifications" : enabled ? "Disable push notifications"
    : blocked ? "Push notifications blocked" : unavailable ? "Push notifications unavailable" : "Enable push notifications";
  return (
    <button
      type="button"
      className={`icon-button header-notifications${enabled ? " is-enabled" : ""}${degraded ? " is-degraded" : ""}`}
      aria-label={label}
      aria-pressed={enabled}
      aria-busy={busy || undefined}
      title={label}
      disabled={busy || (!enabled && (blocked || unavailable))}
      onClick={() => void (degraded ? reconnect() : setEnabled(!enabled))}
    >
      <Icon name={blocked ? "bell-off" : "bell"} size={17} />
    </button>
  );
}

async function assertServiceWorkerVersion(push: PushBootstrap): Promise<boolean> {
  const controller = navigator.serviceWorker.controller;
  if (!controller || typeof MessageChannel === "undefined") return false;
  return await new Promise<boolean>((resolvePromise) => {
    const channel = new MessageChannel();
    const timer = window.setTimeout(() => resolvePromise(false), 1_000);
    channel.port1.onmessage = (event: MessageEvent<unknown>) => {
      window.clearTimeout(timer);
      const data = event.data as { version?: unknown } | null;
      resolvePromise(data?.version === push.serviceWorkerVersion);
    };
    controller.postMessage({ type: SERVICE_WORKER_VERSION_REQUEST }, [channel.port2]);
  });
}

async function finishPendingDeletion(): Promise<void> {
  const pending = localStorage.getItem(PUSH_PENDING_DELETE_STORAGE_KEY);
  if (!pending) return;
  let serverPending = false;
  if (pending !== LOCAL_PUSH_CLEANUP) {
    try { await api.deletePushSubscription(pending); }
    catch (error) { serverPending = !isNotFound(error); }
    if (localStorage.getItem(PUSH_PENDING_DELETE_STORAGE_KEY) !== pending) return;
    if (!serverPending) {
      if (localStorage.getItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY) === pending) {
        localStorage.removeItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY);
      }
      localStorage.setItem(PUSH_PENDING_DELETE_STORAGE_KEY, LOCAL_PUSH_CLEANUP);
    }
  }
  // Retire the browser subscription even when the server could not be reached.
  if (!pushSupported()) throw new Error("Push cleanup is unavailable in this context");
  const registration = await readyServiceWorker();
  const subscription = await registration.pushManager.getSubscription();
  if (subscription && !await subscription.unsubscribe() && await registration.pushManager.getSubscription()) {
    throw new Error("Push cleanup not confirmed");
  }
  if (serverPending) throw new Error("Server push cleanup not confirmed");
  if (localStorage.getItem(PUSH_PENDING_DELETE_STORAGE_KEY) === LOCAL_PUSH_CLEANUP) {
    localStorage.removeItem(PUSH_SUBSCRIPTION_ENDPOINT_DIGEST_STORAGE_KEY);
    localStorage.removeItem(PUSH_PENDING_DELETE_STORAGE_KEY);
  }
}

function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

async function pushEndpointDigest(endpoint: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/gu, "-")
    .replace(/\//gu, "_")
    .replace(/=+$/gu, "");
}

function applicationServerKey(value: string): Uint8Array<ArrayBuffer> {
  const normalized = value.replace(/-/gu, "+").replace(/_/gu, "/");
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function isPendingPushDetail(value: unknown): value is PendingPushDetail {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.eventId === "string"
    && typeof record.threadId === "string"
    && typeof record.ackToken === "string";
}
