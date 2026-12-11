import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyServiceWorkerUpdate,
  checkForServiceWorkerUpdate,
  consoleBuildKey,
  noteConsoleBuild,
  noteOwnConsoleUpdate,
  OWN_UPDATE_WINDOW_MS,
  registerServiceWorkerUpdates,
  resetServiceWorkerUpdates,
  SERVICE_WORKER_CHECK_INTERVAL_MS,
  serviceWorkerUpdateEager,
  serviceWorkerUpdateWaiting,
  settleServiceWorkerUpdateEagerness,
  subscribeToServiceWorkerUpdate,
  type ServiceWorkerUpdateApplier,
} from "./service-worker-update";

afterEach(() => {
  resetServiceWorkerUpdates();
});

describe("service worker updates", () => {
  it("registers immediately and waits to be told a new build is ready", () => {
    const apply = vi.fn(async () => undefined);
    const register = vi.fn(() => apply);

    registerServiceWorkerUpdates(register);

    expect(register).toHaveBeenCalledWith(expect.objectContaining({ immediate: true }));
    expect(serviceWorkerUpdateWaiting()).toBe(false);
    expect(apply).not.toHaveBeenCalled();
  });

  it("never applies a build on its own", () => {
    const apply = vi.fn(async () => undefined);
    const listener = vi.fn();
    const unsubscribe = subscribeToServiceWorkerUpdate(listener);
    let needRefresh = (): void => undefined;
    registerServiceWorkerUpdates((options) => {
      needRefresh = options.onNeedRefresh ?? needRefresh;
      return apply;
    });

    needRefresh();

    expect(serviceWorkerUpdateWaiting()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    // The whole point of `prompt`: the new shell is downloaded and staged, and
    // nothing takes the page from under the operator until something asks.
    expect(apply).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("applies the staged build once, and tells its subscribers it is gone", () => {
    const apply = vi.fn(async () => undefined);
    const listener = vi.fn();
    let needRefresh = (): void => undefined;
    registerServiceWorkerUpdates((options) => {
      needRefresh = options.onNeedRefresh ?? needRefresh;
      return apply;
    });
    needRefresh();
    const unsubscribe = subscribeToServiceWorkerUpdate(listener);

    applyServiceWorkerUpdate();
    applyServiceWorkerUpdate();

    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith(true);
    expect(serviceWorkerUpdateWaiting()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("offers the build again when the hand-over is refused", async () => {
    // A refused `updateSW` does not unstage anything -- the new worker is still
    // waiting -- so withdrawing the notice would leave the operator holding an
    // update the console had quietly stopped mentioning.
    const apply = vi.fn(async () => { throw new Error("The worker refused to activate."); });
    const listener = vi.fn();
    let needRefresh = (): void => undefined;
    registerServiceWorkerUpdates((options) => {
      needRefresh = options.onNeedRefresh ?? needRefresh;
      return apply;
    });
    needRefresh();
    const unsubscribe = subscribeToServiceWorkerUpdate(listener);

    applyServiceWorkerUpdate();
    expect(serviceWorkerUpdateWaiting()).toBe(false);

    await Promise.resolve();
    await Promise.resolve();

    expect(serviceWorkerUpdateWaiting()).toBe(true);
    // Withdrawn, then offered again: both are news.
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("does nothing at all when no build is staged", () => {
    const apply = vi.fn(async () => undefined);
    registerServiceWorkerUpdates(() => apply);

    applyServiceWorkerUpdate();

    expect(apply).not.toHaveBeenCalled();
  });

  it("survives a registration this browser refuses", () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    expect(() => {
      registerServiceWorkerUpdates(() => {
        throw new Error("Service workers are unavailable.");
      });
    }).not.toThrow();
    expect(serviceWorkerUpdateWaiting()).toBe(false);
    expect(debug).toHaveBeenCalledTimes(1);
    debug.mockRestore();
  });

  it("counts one staged build once, however often the worker says so", () => {
    const apply = vi.fn(async () => undefined);
    const listener = vi.fn();
    const unsubscribe = subscribeToServiceWorkerUpdate(listener);
    let needRefresh = (): void => undefined;
    registerServiceWorkerUpdates((options) => {
      needRefresh = options.onNeedRefresh ?? needRefresh;
      return apply;
    });

    needRefresh();
    needRefresh();

    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });
});

/** A service worker the browser moves through its states. */
class FakeWorker extends EventTarget {
  state: ServiceWorkerState = "installing";

  move(state: ServiceWorkerState): void {
    this.state = state;
    this.dispatchEvent(new Event("statechange"));
  }
}

/** A registration whose `update()` the test answers by hand. */
class FakeRegistration extends EventTarget {
  /** The worker answering the page now; `null` before the first install. */
  active: FakeWorker | null = Object.assign(new FakeWorker(), { state: "activated" as ServiceWorkerState });
  installing: FakeWorker | null = null;
  waiting: FakeWorker | null = null;
  readonly update = vi.fn(async () => undefined);

  /** The browser found a changed worker script and starts installing it. */
  find(worker = new FakeWorker()): FakeWorker {
    this.installing = worker;
    this.dispatchEvent(new Event("updatefound"));
    return worker;
  }

  /** The installed worker now waits behind the one controlling the page. */
  install(worker: FakeWorker): void {
    this.installing = null;
    this.waiting = worker;
    worker.move("installed");
  }
}

/** Registers the way `registerSW` does once the browser has a registration. */
const registerWith = (
  registration: FakeRegistration,
  apply: ServiceWorkerUpdateApplier = vi.fn(async () => undefined),
  reload: () => void = vi.fn(),
): void => {
  registerServiceWorkerUpdates((options) => {
    options.onRegisteredSW?.("/sw.js", registration as unknown as ServiceWorkerRegistration);
    return apply;
  }, { reload });
};

describe("service worker update checks", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stages a build found on the registration that Workbox never reported", () => {
    // Workbox calls an update found long after registration "external" and
    // stops listening after the first; a console open across two deploys must
    // still hear about the second.
    const registration = new FakeRegistration();
    registerWith(registration);

    const worker = registration.find();
    expect(serviceWorkerUpdateWaiting()).toBe(false);
    registration.install(worker);

    expect(serviceWorkerUpdateWaiting()).toBe(true);
  });

  it("does not offer the very first install as a new version", () => {
    // A first install passes through "installed" as the waiting worker on its
    // way straight to active; there is no older build to replace.
    const registration = new FakeRegistration();
    registration.active = null;
    registerWith(registration);

    registration.install(registration.find());

    expect(serviceWorkerUpdateWaiting()).toBe(false);
  });

  it("follows a worker that was already installing when the page registered", () => {
    const registration = new FakeRegistration();
    const worker = new FakeWorker();
    registration.installing = worker;
    registerWith(registration);

    registration.install(worker);

    expect(serviceWorkerUpdateWaiting()).toBe(true);
  });

  it("asks the registration to look at once when the server reports a different console build", () => {
    const registration = new FakeRegistration();
    registerWith(registration);

    noteConsoleBuild(consoleBuildKey({ version: "1.0.0", commit: "a".repeat(40) }));
    noteConsoleBuild(consoleBuildKey({ version: "1.0.0", commit: "a".repeat(40) }));
    expect(registration.update).not.toHaveBeenCalled();

    noteConsoleBuild(consoleBuildKey({ version: "1.0.1", commit: "b".repeat(40) }));
    expect(registration.update).toHaveBeenCalledTimes(1);
    // Neither an unknown build nor a repeat of the new one is a change.
    noteConsoleBuild(undefined);
    noteConsoleBuild(consoleBuildKey({ version: "1.0.1", commit: "b".repeat(40) }));
    expect(registration.update).toHaveBeenCalledTimes(1);
  });

  it("throttles routine checks to one look per window, plus one trailing look", () => {
    vi.useFakeTimers();
    const registration = new FakeRegistration();
    registerWith(registration);

    checkForServiceWorkerUpdate();
    expect(registration.update).toHaveBeenCalledTimes(1);

    // A resume is a foreground event AND a reconnect: one look, not two.
    checkForServiceWorkerUpdate();
    checkForServiceWorkerUpdate();
    expect(registration.update).toHaveBeenCalledTimes(1);

    // ...but a console restarted moments after the last look is not missed.
    vi.advanceTimersByTime(SERVICE_WORKER_CHECK_INTERVAL_MS);
    expect(registration.update).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(SERVICE_WORKER_CHECK_INTERVAL_MS * 4);
    expect(registration.update).toHaveBeenCalledTimes(2);
  });

  it("keeps looking while a build is staged, so a second replacement is not missed", () => {
    // Otherwise "Reload now" would hand over to the OLDER of two new builds.
    vi.useFakeTimers();
    const registration = new FakeRegistration();
    registerWith(registration);
    registration.install(registration.find());
    expect(serviceWorkerUpdateWaiting()).toBe(true);

    checkForServiceWorkerUpdate();

    expect(registration.update).toHaveBeenCalledTimes(1);
  });

  it("swallows a check the network refuses", async () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const registration = new FakeRegistration();
    registration.update.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    registerWith(registration);

    checkForServiceWorkerUpdate();
    await vi.waitFor(() => expect(debug).toHaveBeenCalledTimes(1));

    expect(serviceWorkerUpdateWaiting()).toBe(false);
    debug.mockRestore();
  });

  it("offers a plain reload when the console changed under a browser without a worker", () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const reload = vi.fn();
    registerServiceWorkerUpdates(() => {
      throw new Error("Service workers are unavailable.");
    }, { reload });

    noteConsoleBuild("1.0.0|a");
    expect(serviceWorkerUpdateWaiting()).toBe(false);
    noteConsoleBuild("1.0.1|b");
    expect(serviceWorkerUpdateWaiting()).toBe(true);

    applyServiceWorkerUpdate();
    expect(reload).toHaveBeenCalledTimes(1);
    debug.mockRestore();
  });

  it("offers nothing while the worker is still registering", () => {
    // That registration is itself fetching the new worker script.
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: {} });
    try {
      registerServiceWorkerUpdates(() => vi.fn(async () => undefined));

      noteConsoleBuild("1.0.0|a");
      noteConsoleBuild("1.0.1|b");

      expect(serviceWorkerUpdateWaiting()).toBe(false);
    } finally {
      Reflect.deleteProperty(navigator, "serviceWorker");
    }
  });

  it("marks a build staged right after the operator's own update as theirs", () => {
    const registration = new FakeRegistration();
    registerWith(registration);

    noteOwnConsoleUpdate();
    expect(registration.update).toHaveBeenCalledTimes(1);
    registration.install(registration.find());

    expect(serviceWorkerUpdateWaiting()).toBe(true);
    expect(serviceWorkerUpdateEager()).toBe(true);

    // Spent once read: a deferred build waits for the ordinary moments.
    settleServiceWorkerUpdateEagerness();
    expect(serviceWorkerUpdateEager()).toBe(false);
    expect(serviceWorkerUpdateWaiting()).toBe(true);
  });

  it("treats a build staged long after the operator's update as an ordinary one", () => {
    vi.useFakeTimers();
    const registration = new FakeRegistration();
    registerWith(registration);

    noteOwnConsoleUpdate();
    vi.advanceTimersByTime(OWN_UPDATE_WINDOW_MS + 1);
    registration.install(registration.find());

    expect(serviceWorkerUpdateWaiting()).toBe(true);
    expect(serviceWorkerUpdateEager()).toBe(false);
  });

  it("makes an already staged build the operator's own when they update", () => {
    const registration = new FakeRegistration();
    registerWith(registration);
    registration.install(registration.find());
    expect(serviceWorkerUpdateEager()).toBe(false);

    noteOwnConsoleUpdate();

    expect(serviceWorkerUpdateEager()).toBe(true);
  });

  it("reloads once the worker it found takes over", () => {
    // Workbox arms its own reload only for builds IT reported.
    const apply = vi.fn(async () => undefined);
    const reload = vi.fn();
    const registration = new FakeRegistration();
    registerWith(registration, apply, reload);
    const worker = registration.find();
    registration.install(worker);

    applyServiceWorkerUpdate();
    expect(apply).toHaveBeenCalledWith(true);
    expect(reload).not.toHaveBeenCalled();

    worker.move("activating");
    expect(reload).not.toHaveBeenCalled();
    worker.move("activated");
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
