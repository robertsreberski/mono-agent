import { useSyncExternalStore } from "react";

/**
 * A new build of the console, staged and waiting for a moment that is not now.
 *
 * The service worker used to register with `autoUpdate`: the moment a deploy
 * landed, Workbox took the waiting worker, claimed the clients and reloaded the
 * page. On the phone this console is installed on, that is a reload in the
 * middle of whatever the operator was reading -- and if a turn was streaming,
 * the transcript on screen went with it.
 *
 * `prompt` mode stages the build and says nothing. Applying it is a decision
 * this module does not make on its own: it reports that one is waiting, and
 * `App` applies it when the document has just come back to the foreground with
 * nothing running, or when the operator taps the toast. The bytes are already
 * downloaded either way, so waiting costs nothing but the wait.
 *
 * Staging only happens if something LOOKS. A browser checks the worker script
 * on a navigation, on registration and roughly once a day -- never because the
 * console process behind an open page was replaced. To the open page a console
 * restart is just a reconnect, and a normal reload is answered by the old
 * worker from its precache, so an open console used to stay on the old build
 * until a hard reload bypassed the worker. This module therefore also asks the
 * registration to look: on a server build change, after a reconnect, when the
 * page comes back to the foreground, and right after the operator updated the
 * console from this page.
 */
export type ServiceWorkerUpdateApplier = (reloadPage?: boolean) => Promise<void>;

/** Exactly the shape of `registerSW` from `virtual:pwa-register`. */
export type ServiceWorkerRegistrar = (options: {
  readonly immediate?: boolean;
  readonly onNeedRefresh?: () => void;
  readonly onRegisteredSW?: (swScriptUrl: string, registration: ServiceWorkerRegistration | undefined) => void;
  readonly onRegisterError?: (error: unknown) => void;
}) => ServiceWorkerUpdateApplier;

/**
 * How a staged build takes over: a waiting service worker, or -- in a browser
 * without one -- a plain reload, which reaches the new shell on its own.
 */
type StagedBuild = "worker" | "reload";
type WorkerAvailability = "pending" | "registered" | "unavailable";

/**
 * Routine checks (foreground, reconnect) at most this often. A check is one
 * request for the worker script, but a phone resumes and reconnects a lot. A
 * trigger inside the window is not dropped: one trailing check runs at its end,
 * so a console restarted moments after the last look is still noticed.
 */
export const SERVICE_WORKER_CHECK_INTERVAL_MS = 30_000;
/**
 * How long after the operator updated the console from this page a newly
 * staged build is still THEIRS -- taken at once rather than offered. Long
 * enough for the replaced console to answer and the new worker to install.
 */
export const OWN_UPDATE_WINDOW_MS = 120_000;

let stagedApplier: ServiceWorkerUpdateApplier | undefined;
let waiting = false;
let staged: StagedBuild = "worker";
let eager = false;
let eagerUntil = 0;
let availability: WorkerAvailability = "pending";
let registration: ServiceWorkerRegistration | undefined;
let trackedWorkers = new WeakSet<ServiceWorker>();
let lastCheckAt = Number.NEGATIVE_INFINITY;
let trailingCheck: ReturnType<typeof setTimeout> | undefined;
let consoleBuild: string | undefined;
let reloading = false;
const reloadDocument = (): void => window.location.reload();
let reloadPage = reloadDocument;
const listeners = new Set<() => void>();

const notify = (): void => {
  for (const listener of [...listeners]) listener();
};

/**
 * One staged build is one piece of news, however many times it is reported:
 * Workbox's own events and this module's watch on the registration both see the
 * same worker, and a second notification would re-render every subscriber for
 * nothing.
 */
const stage = (kind: StagedBuild): void => {
  const ownWindow = Date.now() < eagerUntil;
  if (waiting) {
    if (ownWindow && !eager) {
      eager = true;
      notify();
    }
    return;
  }
  waiting = true;
  staged = kind;
  eager = ownWindow;
  notify();
};

/**
 * Follow a worker until it is installed and waiting behind the current one.
 *
 * Workbox reports an update the browser found long after registration as
 * "external", and stops listening for further ones after the first. A console
 * that stays open across two deploys -- or that finds the new worker already
 * installing when it registers -- would never hear about it, so the
 * registration is watched here as well.
 */
const track = (registered: ServiceWorkerRegistration, worker: ServiceWorker | null): void => {
  if (worker === null || trackedWorkers.has(worker)) return;
  trackedWorkers.add(worker);
  const settle = (): void => {
    // A first install passes through "installed" as the waiting worker too, on
    // its way straight to active: only one with an active worker ahead of it
    // is a new build.
    if (worker.state === "installed" && registered.waiting === worker && registered.active !== null) stage("worker");
  };
  worker.addEventListener("statechange", settle);
  settle();
};

const watchRegistration = (registered: ServiceWorkerRegistration): void => {
  registration = registered;
  availability = "registered";
  registered.addEventListener("updatefound", () => track(registered, registered.installing));
  track(registered, registered.installing);
  track(registered, registered.waiting);
};

const markUnavailable = (): void => {
  if (availability === "registered") return;
  availability = "unavailable";
};

/**
 * Register the worker and hold on to what applies a staged build.
 *
 * `immediate: true` so the worker is registered without waiting for `load`:
 * the console is a single-page shell and the registration is what makes the
 * next cold start free. A browser that refuses service workers outright throws
 * here, and a console that cannot cache its shell still works -- so the failure
 * is contained rather than allowed to take the app entry point down with it.
 *
 * `reload` replaces the document reload this module performs itself (a build
 * staged without a worker, or a worker found outside Workbox's own events);
 * only tests pass it.
 */
export const registerServiceWorkerUpdates = (
  register: ServiceWorkerRegistrar,
  options: { readonly reload?: () => void } = {},
): void => {
  reloadPage = options.reload ?? reloadDocument;
  // Without the API, `registerSW` quietly does nothing at all: no callback ever
  // says so. A registration that does arrive overrides this.
  availability = typeof navigator !== "undefined" && "serviceWorker" in navigator ? "pending" : "unavailable";
  try {
    stagedApplier = register({
      immediate: true,
      onNeedRefresh: () => stage("worker"),
      onRegisteredSW: (_url, registered) => {
        if (registered === undefined) markUnavailable();
        else watchRegistration(registered);
      },
      onRegisterError: (registerError) => {
        markUnavailable();
        console.debug(`[mono-agent] service worker registration failed: ${String(registerError)}`);
      },
    });
  } catch (registerError) {
    // One line, once -- the same treatment the device store gives a browser
    // that will not keep anything. Nothing about the console needs the worker.
    availability = "unavailable";
    console.debug(`[mono-agent] service worker registration refused: ${String(registerError)}`);
  }
};

const runCheck = (registered: ServiceWorkerRegistration): void => {
  lastCheckAt = Date.now();
  if (trailingCheck !== undefined) {
    clearTimeout(trailingCheck);
    trailingCheck = undefined;
  }
  void registered.update()
    .then(() => {
      track(registered, registered.installing);
      track(registered, registered.waiting);
    })
    .catch((checkError: unknown) => {
      // Offline, or the console is mid-restart. The next reconnect looks again.
      console.debug(`[mono-agent] service worker update check failed: ${String(checkError)}`);
    });
};

/**
 * Ask the browser to fetch the worker script and stage a new build if it
 * changed. Routine calls are throttled with one trailing check; `force` is for
 * the moments the server is known to have changed.
 */
export const checkForServiceWorkerUpdate = (options: { readonly force?: boolean } = {}): void => {
  const registered = registration;
  if (registered === undefined) return;
  if (options.force === true) {
    runCheck(registered);
    return;
  }
  // Not skipped while a build is staged: a console replaced twice before the
  // first build was taken must not hand over to the older of the two.
  const wait = lastCheckAt + SERVICE_WORKER_CHECK_INTERVAL_MS - Date.now();
  if (wait <= 0) {
    runCheck(registered);
    return;
  }
  trailingCheck ??= setTimeout(() => {
    trailingCheck = undefined;
    runCheck(registered);
  }, wait);
};

/** What the server reported about its own build. Absent fields stay absent. */
export interface ConsoleBuildIdentity {
  readonly version: string;
  readonly commit?: string;
  readonly sourceState?: string;
  readonly closureId?: string;
  readonly nodeAbi?: string;
}

/** A comparable key for a console build, or `undefined` when none is reported. */
export const consoleBuildKey = (build: ConsoleBuildIdentity | undefined): string | undefined =>
  build === undefined
    ? undefined
    : [build.version, build.commit, build.sourceState, build.closureId, build.nodeAbi].map((part) => part ?? "").join("|");

/**
 * Report the console build a SERVER answer carried. The first one is the
 * baseline; a different one later means the console was replaced under this
 * page, so its worker script is checked at once -- or, with no worker to ask,
 * a plain reload is offered, since a reload is all it takes to reach the new
 * shell.
 */
export const noteConsoleBuild = (build: string | undefined): void => {
  if (build === undefined) return;
  if (consoleBuild === undefined || consoleBuild === build) {
    consoleBuild = build;
    return;
  }
  consoleBuild = build;
  if (availability === "registered") checkForServiceWorkerUpdate({ force: true });
  else if (availability === "unavailable") stage("reload");
  // Still registering: that registration is itself reading the new worker.
};

/**
 * The operator updated the console from this page and it succeeded. A build
 * staged in the next couple of minutes is the one they asked for, so `App`
 * takes it as soon as nothing would be lost, rather than waiting for the page
 * to leave and come back.
 */
export const noteOwnConsoleUpdate = (): void => {
  eagerUntil = Date.now() + OWN_UPDATE_WINDOW_MS;
  if (waiting) {
    if (!eager) {
      eager = true;
      notify();
    }
    return;
  }
  if (availability === "registered") checkForServiceWorkerUpdate({ force: true });
  else if (availability === "unavailable") stage("reload");
};

/** Whether a new build is downloaded and waiting to take over. */
export const serviceWorkerUpdateWaiting = (): boolean => waiting;

/** Whether the waiting build is one the operator just asked for from this page. */
export const serviceWorkerUpdateEager = (): boolean => waiting && eager;

/**
 * `App` read the eager flag and decided -- applied, or deferred because
 * something would be lost. Either way it is spent: a deferred build falls back
 * to the ordinary quiet moments, and is never taken later at a moment nobody
 * chose, such as the end of the turn that deferred it.
 */
export const settleServiceWorkerUpdateEagerness = (): void => {
  eagerUntil = 0;
  if (!eager) return;
  eager = false;
  notify();
};

export const subscribeToServiceWorkerUpdate = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

const reloadOnce = (): void => {
  if (reloading) return;
  reloading = true;
  reloadPage();
};

/**
 * Reload once the waiting worker has taken over. Workbox only arms its own
 * reload when IT reported the build; one this module found on the registration
 * would otherwise activate under a page still running the old code. Either
 * signal will do: `controllerchange` on a controlled page, `activated` on one
 * a hard reload left uncontrolled.
 */
const reloadWhenActivated = (): void => {
  const worker = registration?.waiting;
  if (worker === null || worker === undefined || typeof navigator === "undefined") return;
  navigator.serviceWorker?.addEventListener("controllerchange", reloadOnce, { once: true });
  worker.addEventListener("statechange", () => {
    if (worker.state === "activated") reloadOnce();
  });
};

/**
 * Take the staged build. This reloads the page, so every caller is a place that
 * has decided the operator will not lose anything by it.
 */
export const applyServiceWorkerUpdate = (): void => {
  if (!waiting) return;
  waiting = false;
  eager = false;
  notify();
  if (staged === "reload") {
    reloadOnce();
    return;
  }
  const apply = stagedApplier;
  if (apply === undefined) return;
  reloadWhenActivated();
  void apply(true).catch(() => {
    // The build is STILL staged: nothing about a failed hand-over unstages it,
    // and the page carries on perfectly well on the build it has. Withdrawing
    // the notice as well would leave the operator with a console that had
    // silently stopped offering an update it is still holding, so it comes
    // back and they can ask again.
    if (waiting) return;
    waiting = true;
    notify();
  });
};

export const useServiceWorkerUpdateWaiting = (): boolean =>
  useSyncExternalStore(subscribeToServiceWorkerUpdate, serviceWorkerUpdateWaiting, () => false);

export const useServiceWorkerUpdateEager = (): boolean =>
  useSyncExternalStore(subscribeToServiceWorkerUpdate, serviceWorkerUpdateEager, () => false);

/** Test hook: the module owns document-lifetime state by design. */
export const resetServiceWorkerUpdates = (): void => {
  stagedApplier = undefined;
  waiting = false;
  staged = "worker";
  eager = false;
  eagerUntil = 0;
  availability = "pending";
  registration = undefined;
  trackedWorkers = new WeakSet();
  lastCheckAt = Number.NEGATIVE_INFINITY;
  if (trailingCheck !== undefined) clearTimeout(trailingCheck);
  trailingCheck = undefined;
  consoleBuild = undefined;
  reloading = false;
  reloadPage = reloadDocument;
  listeners.clear();
};
