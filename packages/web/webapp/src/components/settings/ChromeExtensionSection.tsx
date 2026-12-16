import type { AgentSummary } from "../../types";
import { BrowserAgentCheck, BROWSER_SETUP } from "./BrowserAgentCheck";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { api, ApiError } from "../../api";
import { useSharedChromeStatus } from "../../shared-chrome";
import {
  advice, connectedLabel, connectionGeneration, copyIdentity, fingerprint, loadWay, runningBuild, shortBuild, stableFolder,
  type Advice, type LoadWay, type RunningBuild, type StableFolder,
} from "./chrome-extension-state";

type ExtensionPackage = import("../../../../src/contracts.js").WebBrowserExtensionPackage;
type BrowserStatus = import("../../../../src/contracts.js").WebBrowserStatus;
type TestResult = import("../../../../src/contracts.js").WebBrowserTestResult;
type ConnectedCopy = NonNullable<BrowserStatus["extension"]>;

/** Chrome's extensions page: a web page cannot open it, so it is copied, never linked. */
const EXTENSIONS_PAGE = "chrome://extensions";
/** Several replacements within this window mean two profiles (or two copies) taking turns. */
const CHURN_WINDOW_MS = 60_000;
const CHURN_COUNT = 3;
/** While the console prepares its stable folder, its package is read again this often, this many times (5 minutes). */
export const STABLE_FOLDER_POLL_MS = 2_000;
const STABLE_FOLDER_POLLS = 150;

const PLATFORM_NAME: Readonly<Record<string, string>> = { mac: "Mac", win: "Windows", linux: "Linux", cros: "ChromeOS" };

/**
 * What each permission the build's manifest asks for lets the extension do,
 * in the user's words. A permission without an entry is listed by its own
 * name, so this page can never claim less than the manifest asks for.
 */
const PERMISSION_TEXT: Readonly<Record<string, string>> = {
  tabs: "See and open tabs, so each conversation's tabs stay together.",
  tabGroups: "Make one tab group per conversation, named and coloured after it.",
  debugger: "Let an agent drive the tabs in its own conversation's group. Chrome shows its “started debugging this browser” bar while it does.",
  scripting: "Show the agent's frame, pointer and Take over button in a page, notice when you take over, and let you Pick an element for a message.",
  sidePanel: "Open this console in Chrome's side panel.",
  storage: "Remember this console's address and which group belongs to which conversation.",
  alarms: "Wake up regularly to keep the connection to this console alive.",
};
const PERMISSION_LABEL: Readonly<Record<string, string>> = {
  tabs: "Tabs", tabGroups: "Tab groups", debugger: "Debugger", scripting: "Page scripts", sidePanel: "Side panel", storage: "Storage", alarms: "Alarms",
};
const HOST_PERMISSION_TEXT: Readonly<Record<string, string>> = {
  "<all_urls>": "Asks for every site, so an agent can use the sites its conversation's tabs open; pages Chrome protects, such as chrome:// pages and the Chrome Web Store, stay off limits, and you can narrow it in Chrome. A small script runs in every http and https page: it shows the agent's frame and notices your input only in a conversation's tabs, and picks an element only while the side panel is open, when you Alt/Option-click or press Pick element first.",
};
/** What each optional ability a connected copy announces is for, in the user's words. */
const FEATURE_NAME: Readonly<Record<string, string>> = { focus: "Show tab", probe: "the connection test", share: "Share this tab" };
const featureNames = (features: readonly string[]): string => {
  const names = features.map((feature) => FEATURE_NAME[feature] ?? feature);
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`;
};

const timeOf = (iso: string): string => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
};

/** Recent replacements of one connection by another, counted against this device's clock. */
function useChurn(status: BrowserStatus | null): boolean {
  const [now, setNow] = useState(() => Date.now());
  const recent = (status?.replacedAt ?? []).filter((at) => now - Date.parse(at) < CHURN_WINDOW_MS);
  const churning = recent.length >= CHURN_COUNT;
  useEffect(() => {
    if (!churning) return undefined;
    // Re-check when the oldest counted replacement leaves the window.
    const timer = setTimeout(() => setNow(Date.now()), Math.max(1_000, CHURN_WINDOW_MS - (now - Date.parse(recent[0]!))));
    return () => clearTimeout(timer);
  }, [churning, now, recent]);
  useEffect(() => setNow(Date.now()), [status]);
  return churning;
}

/**
 * This console's extension package as far as it belongs to the current
 * connection: `reading` until the console answered for it (`first` before
 * any answer at all), then `read`, or `failed` with Try again.
 */
type PackageRead =
  | { readonly kind: "reading"; readonly first: boolean }
  | { readonly kind: "failed" }
  | { readonly kind: "read"; readonly pkg: ExtensionPackage };

/**
 * This console's extension package, read again whenever the connection
 * changes (`connectionGeneration`: another copy, a replacement, none) and
 * every 2 s while the stable folder is being prepared (at most 5 minutes per
 * connection, then Check again). The connection the answers belong to
 * advances while rendering, not in an effect, so no render ever pairs a new
 * connection with an earlier answer; an answer to an earlier read is never
 * applied over a later one. A failed read says so, whenever it happens,
 * except a poll of a folder still being prepared, which keeps polling.
 */
function useExtensionPackage(connection: string | undefined): {
  readonly read: PackageRead;
  /** Whether the latest answer (for any connection) said this is the console's computer: the viewer, not the build. */
  readonly local: boolean | undefined;
  readonly stalled: boolean;
  readonly retry: () => void;
} {
  const [seen, setSeen] = useState<{ readonly connection: string | undefined; readonly generation: number }>({ connection, generation: 0 });
  let generation = seen.generation;
  if (connection !== undefined && connection !== seen.connection) {
    // The first connection seen is the one the first read belongs to; every later change starts another generation.
    generation = seen.connection === undefined ? seen.generation : seen.generation + 1;
    setSeen({ connection, generation });
  }
  const [answer, setAnswer] = useState<{ readonly value: ExtensionPackage | "failed"; readonly generation: number } | null>(null);
  const [local, setLocal] = useState<boolean | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);
  const [stalled, setStalled] = useState(false);
  const polls = useRef(0);
  useEffect(() => {
    const controller = new AbortController();
    void Promise.resolve().then(() => api.browserExtensionPackage(controller.signal)).then((value) => {
      if (controller.signal.aborted) return;
      setAnswer({ value, generation });
      setLocal(value.local);
    }, () => {
      if (controller.signal.aborted) return;
      setAnswer((current) => (current !== null && current.generation === generation && current.value !== "failed" && current.value.stableFolder?.status === "pending"
        ? { ...current }
        : { value: "failed", generation }));
    });
    return () => controller.abort();
  }, [attempt, generation]);
  const fresh = answer !== null && answer.generation === generation;
  const pending = fresh && answer.value !== "failed" && answer.value.stableFolder?.status === "pending";
  useEffect(() => {
    if (!pending) {
      polls.current = 0;
      setStalled(false);
      return undefined;
    }
    if (polls.current >= STABLE_FOLDER_POLLS) {
      setStalled(true);
      return undefined;
    }
    const timer = setTimeout(() => {
      polls.current += 1;
      setAttempt((value) => value + 1);
    }, STABLE_FOLDER_POLL_MS);
    return () => clearTimeout(timer);
  }, [pending, answer]);
  const retry = useCallback(() => {
    polls.current = 0;
    setStalled(false);
    setAnswer((current) => (current?.value === "failed" ? null : current));
    setAttempt((value) => value + 1);
  }, []);
  const read: PackageRead = !fresh ? { kind: "reading", first: answer === null }
    : answer.value === "failed" ? { kind: "failed" } : { kind: "read", pkg: answer.value };
  return { read, local, stalled, retry };
}

/** A value to copy, with its own confirmation right next to it (visible on a narrow screen too). */
function CopyField({ value, label }: { readonly value: string; readonly label: string }) {
  const id = useId();
  const [note, setNote] = useState("");
  useEffect(() => {
    if (note === "") return undefined;
    const timer = setTimeout(() => setNote(""), 4_000);
    return () => clearTimeout(timer);
  }, [note]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setNote(`Copied ${label}.`);
    } catch {
      setNote(`Couldn't copy. Select the ${label} and copy it.`);
    }
  };
  return (
    <span className="connect-chrome-copy">
      <code id={id} className="connect-chrome-value">{value}</code>
      <button type="button" className="settings-button" aria-describedby={id} aria-label={`Copy ${label}`} onClick={() => void copy()}>Copy</button>
      <span className="connect-chrome-copied" role="status">{note}</span>
    </span>
  );
}

function Step({ number, title, done, children }: { readonly number: number; readonly title: string; readonly done?: boolean; readonly children: ReactNode }) {
  return (
    <li className={`connect-chrome-step${done === true ? " is-done" : ""}`}>
      <span className="connect-chrome-step-number" aria-hidden="true">{done === true ? "✓" : String(number)}</span>
      <div className="connect-chrome-step-body">
        <h4 className="connect-chrome-step-title">{title}</h4>
        {children}
      </div>
    </li>
  );
}

/** Why a connection test didn't answer, in the user's words; `fix` is how to reload it from where it runs. */
function testErrorText(code: string, fix: ReactNode): ReactNode {
  switch (code) {
    case "browser_extension_outdated":
      return <>This copy of the extension can't run the test. {fix}</>;
    case "browser_test_timeout":
      return <>The extension didn't answer within 3 seconds. Run the test again; if it still doesn't answer, reload it. {fix}</>;
    case "browser_test_busy":
      return "A test is already running.";
    case "browser_extension_reconnected":
      return "Chrome reconnected during the test. Run it again.";
    case "shared_browser_unavailable":
      return "Chrome isn't connected.";
    default:
      return "The test didn't reach the console. Try again.";
  }
}

type TestOutcome = { readonly result: TestResult } | { readonly error: string };

/**
 * The user's connection test: one round trip to the extension now. Only a
 * test of the current connection is shown, from the first render with
 * another one (`generation`: the connection and this console's build), and
 * its request is aborted then. An answer from a copy other than the one
 * this page shows (`identity`) is set aside, not shown as this one's.
 */
function useConnectionTest(identity: string | undefined, generation: string): {
  readonly outcome: TestOutcome | null;
  readonly busy: boolean;
  readonly run: () => void;
} {
  const [state, setState] = useState<{ readonly generation: string; readonly busy: boolean; readonly outcome: TestOutcome | null } | null>(null);
  const request = useRef<AbortController | null>(null);
  // Reset before the new button can be clicked. A passive effect can abort
  // a test already started for this generation.
  useLayoutEffect(() => {
    request.current?.abort();
    request.current = null;
    setState(null);
  }, [generation]);
  useEffect(() => () => request.current?.abort(), []);
  const run = useCallback(() => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const at = generation;
    setState({ generation: at, busy: true, outcome: null });
    const live = (): boolean => request.current === controller && !controller.signal.aborted;
    void api.browserTest(controller.signal).then((answer) => {
      if (!live()) return;
      setState({ generation: at, busy: false, outcome: copyIdentity(answer.extension) === identity ? { result: answer } : { error: "browser_extension_reconnected" } });
    }, (failure: unknown) => {
      if (!live()) return;
      setState({ generation: at, busy: false, outcome: { error: (failure instanceof ApiError ? failure.code : undefined) ?? "unreachable" } });
    }).finally(() => {
      if (request.current === controller) request.current = null;
    });
  }, [identity, generation]);
  const current = state !== null && state.generation === generation ? state : null;
  return { outcome: current?.outcome ?? null, busy: current?.busy ?? false, run };
}

/** The test's answer, compared with the manifest of the build this console ships (known whenever the test is offered). */
function TestResultList({ result, build, fix }: { readonly result: TestResult; readonly build: ExtensionPackage; readonly fix: ReactNode }) {
  const granted = result.permissions;
  const missing = granted === null ? [] : build.permissions.filter((permission) => !granted.includes(permission));
  const site = "Details on its card in chrome://extensions → Site access → On all sites";
  const lacking = build.features.filter((feature) => !result.extension.features.includes(feature));
  return (
    <ul className="connect-chrome-checks" aria-label="Connection test">
      <li className="is-ok">{`The extension answered in ${String(result.roundTripMs)} ms.`}</li>
      <li className={granted !== null && missing.length === 0 ? "is-ok" : "is-warn"}>
        {granted === null ? <>Chrome couldn't report its permissions, so they weren't checked. Run the test again; if this stays, reload it. {fix}</>
          : missing.length === 0 ? `Chrome granted the ${String(build.permissions.length)} permissions its manifest asks for.`
            : <>Chrome hasn't granted: {missing.join(", ")}. Reload the extension and accept its permissions. {fix}</>}
      </li>
      <li className={result.hostAccess === "all" ? "is-ok" : "is-warn"}>
        {result.hostAccess === "all" ? "Chrome granted its access to all sites (pages Chrome protects stay off limits)."
          : result.hostAccess === "some" ? `Its site access is limited to some sites, so agents and Pick work only there. To change it: ${site}.`
            : result.hostAccess === "none" ? `It has no site access, so agents and Pick can't work in pages. To change it: ${site}.`
              : "Chrome couldn't report its site access, so it wasn't checked. Run the test again."}
      </li>
      <li className={lacking.length === 0 ? "is-ok" : "is-warn"}>
        {lacking.length === 0 ? "This copy supports Show tab and Share this tab." : <>This copy doesn't support {featureNames(lacking)}. {fix}</>}
      </li>
    </ul>
  );
}

/** Said before any step that reloads the extension: what may be lost, and that only the user does it. */
const BEFORE_RELOAD = <>Reloading closes Chrome's side panel, and anything not yet sent there (a message, its attachments, design notes) may be lost: send or copy it first. Settings never reloads the extension for you.</>;

/** The way to start the stable folder afresh, never by deleting anything. */
const START_AFRESH = <>To start it afresh, rename the folder <code>~/.mono-agent/extensions</code> (for example to <code>extensions-old</code>), then run <code>mono-agent web restart</code> on the console's computer; the console makes a new stable folder in the same place.</>;

/**
 * How to load this console's build again from where the copy runs, after
 * saving what is unsent: ↻ only where it loads this build (or as before,
 * without a stable folder), never a reload that may load another one.
 */
function reloadFix(way: LoadWay, where: ReactNode): ReactNode {
  const first = "To reload it, send or copy anything not yet sent in Chrome's side panel, then";
  return way === "reload" ? <>{first} press ↻ on its card in <code>chrome://extensions</code>.</>
    : way === "move" ? <>{first} Load unpacked the stable folder {where}.</>
      : <>{first} Load unpacked this console's own build folder {where}.</>;
}

/** The stable folder's state when it isn't ready, in the user's words; `null` when there is nothing to say. */
function stableFolderText(folder: StableFolder, stalled: boolean, check: () => void): ReactNode {
  switch (folder.kind) {
    case "pending":
      return stalled
        ? <>This console is still preparing its stable folder, and this page has stopped checking. <button type="button" className="settings-button" onClick={check}>Check again</button></>
        : <>This console is preparing its stable folder. This page updates by itself when it's ready.</>;
    case "refused":
      return folder.refusal === "retry"
        ? <>This console couldn't update its stable folder when it started (<code>{folder.reason}</code>), for example because an update or a restart was in progress. It tries again the next time the console starts; <code>mono-agent web restart</code> on the console's computer starts it again now.</>
        : folder.refusal === "changed"
          ? <>This console found its stable folder other than it left it (<code>{folder.reason}</code>), so it leaves it as it is: it never overwrites or deletes what it didn't write. {START_AFRESH}</>
          : folder.refusal === "full"
            ? <>The stable folder holds as many builds as it keeps (<code>{folder.reason}</code>), and the console never deletes them by itself. {START_AFRESH}</>
            : <>This console couldn't prepare its stable folder (<code>{folder.reason}</code>).</>;
    case "uncertain":
      return <>This console may have changed its stable folder but couldn't confirm it. It checks again the next time it starts (<code>mono-agent web restart</code> on the console's computer).</>;
    case "inconsistent":
      return <>The stable folder and the build this console offers don't match, so Settings can't tell which build Chrome should run. <code>mono-agent web restart</code> on the console's computer prepares it again.</>;
    default:
      return null;
  }
}

/** What differs between the copy Chrome runs and this console's build, as observed: never an age, never a folder. */
function differences(running: Extract<RunningBuild, { kind: "differs" }>, extension: ConnectedCopy, build: ExtensionPackage): ReactNode {
  const theirs = extension.version;
  const ours = build.version;
  const lacks = running.lacking.length > 0 ? <> It lacks {featureNames(running.lacking)}, which this console's build has.</> : null;
  if (running.running !== null && running.offered !== null && running.running !== running.offered) {
    return <>Chrome runs build <code>{shortBuild(running.running)}</code>{running.sameVersion
      ? <>, with the same version number ({theirs}) as this console's build <code>{shortBuild(running.offered)}</code></>
      : <> (version {theirs}); this console's is <code>{shortBuild(running.offered)}</code> (version {ours})</>}.{lacks}</>;
  }
  if (running.running !== null && running.running === running.offered) {
    // Its fingerprint says this build, what it reports besides doesn't: it isn't shown to be up to date.
    const otherVersion = running.sameVersion ? null : <>version {theirs} (this console's is {ours})</>;
    const missing = running.lacking.length > 0 ? <>lacks {featureNames(running.lacking)}</> : null;
    return <>Chrome's copy reports this console's build <code>{shortBuild(running.running)}</code>, but {otherVersion}{otherVersion !== null && missing !== null ? " and " : null}{missing}, so it doesn't match that build.</>;
  }
  if (running.offered !== null) {
    return <>Chrome runs a copy that reports no build, {running.sameVersion
      ? <>with the same version number ({theirs}) as this console's build <code>{shortBuild(running.offered)}</code></>
      : <>at version {theirs}; this console's build is <code>{shortBuild(running.offered)}</code> (version {ours})</>}.{lacks}</>;
  }
  return running.sameVersion
    ? <>The connected copy has the same version number as this console's ({theirs}), but lacks {featureNames(running.lacking)}.</>
    : <>Chrome runs version {theirs}; this console ships {ours}.{lacks}</>;
}

/** The connected copy compared with this console's, in one line under its summary. */
function summaryNote(running: RunningBuild, next: Advice, extension: ConnectedCopy, build: ExtensionPackage | null): string {
  switch (running.kind) {
    case "matches":
      return "Up to date with this console.";
    case "checking":
      return "Checking which build it runs…";
    case "unknown":
      return running.why === "unverified" ? "The same version as this console's copy; Settings can't confirm which build it runs."
        : running.why === "unreported" ? `The same version as this console's copy, but it doesn't report its build, so Settings can't confirm which one it runs${next.kind === "move" ? " (see below)" : ""}.`
          : "Connected to this console.";
    case "differs": {
      const which = running.running !== null && running.running === running.offered ? "It reports this console's build, but doesn't match it"
        : running.sameVersion ? `The same version as this console's (${extension.version}), but another build`
          : `Version ${extension.version}; this console's is ${build?.version ?? "another"}`;
      const lacks = running.lacking.length > 0 ? ` It lacks ${featureNames(running.lacking)}.` : "";
      const then = next.kind === "move" ? ": move it to the stable folder (see below)."
        : next.kind === "wait" ? ". The stable folder is still being prepared (see below)."
          : next.kind === "unavailable" ? " (see below)."
            : ": reload it (see below).";
      return `${which}${then}${lacks}`;
    }
    default:
      return "Connected to this console.";
  }
}

/**
 * Settings → Console → Chrome extension: connect "mono-agent for Chrome",
 * the extension this console ships, from the stable folder the managed
 * console keeps up to date (or this console's own build folder). Chrome
 * connects only from this computer, so set-up is offered here only; another
 * device sees whether it is connected and what to do on the console's
 * computer. Every state shown comes from the relay or the console's answer
 * for the current connection, never from what the page assumes or an
 * earlier answer, and nothing here reloads the extension.
 */
export function ChromeExtensionSection({ agent, live, supported }: {
  readonly agent: AgentSummary | null; readonly live: boolean; readonly supported: boolean;
}) {
  const id = useId();
  const { status, failed: statusFailed, retry: retryStatus } = useSharedChromeStatus();
  const connected = status?.connected === true && status.extension !== null;
  const extension = connected ? status.extension : null;
  const connection = connectionGeneration(status);
  const { read, local: viewerLocal, stalled, retry: retryPackage } = useExtensionPackage(connection);
  // Only the answer for the current connection decides anything here.
  const build = read.kind === "read" ? read.pkg : null;
  const folder = stableFolder(build);
  const running = runningBuild(status, build, read.kind !== "reading");
  const next = advice(running, folder, extension?.layout);
  const way = loadWay(folder, extension?.layout);
  const churning = useChurn(status);
  const offered = build === null ? null : fingerprint(build.build);
  const test = useConnectionTest(extension === null ? undefined : copyIdentity(extension), JSON.stringify([connection ?? null, offered]));
  // Set-up and the test are offered only where the console positively said: this computer, with a usable build.
  const local = build?.local === true;
  const usable = build !== null && build.local && build.available;
  const remote = build !== null && !build.local;
  const testable = usable && extension !== null && (extension.features ?? []).includes("probe");
  const refused = !connected ? status?.refused : undefined;
  const stateLabel = status === null ? statusFailed ? "Couldn't check" : "Checking…"
    : read.kind === "reading" && (read.first || !connected) && refused === undefined ? "Checking…"
      : connected ? connectedLabel(running, next)
        : refused !== undefined ? "Not connected · reload needed"
          : usable ? "Waiting for Chrome…" : "Not connected";
  const stateClass = status === null ? statusFailed ? "is-warn" : ""
    : connected ? running.kind === "differs" ? "is-warn" : "is-connected"
      : refused !== undefined ? "is-warn" : usable ? "is-waiting" : "";
  /** Where set-up lives, for words that point there. */
  const setupThere = local ? "in the set-up steps below"
    : build?.consoleUrl == null ? "Settings shows on the console's computer"
      : <>Settings shows at <code>{build.consoleUrl}</code> on the console's computer</>;
  /** The stable folder to copy, on this computer only. */
  const stableCopy = local && folder.kind === "ready" && folder.path !== null ? <CopyField value={folder.path} label="the stable folder path" /> : null;
  const folderStatus = stableFolderText(folder, stalled, retryPackage);
  const fix = reloadFix(way, setupThere);

  const summary = extension === null ? null : [
    `mono-agent for Chrome ${extension.version}`,
    `protocol ${String(extension.protocol)}`,
    extension.platform === undefined ? "Chrome" : `Chrome on ${PLATFORM_NAME[extension.platform] ?? extension.platform}`,
    `since ${timeOf(extension.connectedAt)}`,
    ...(fingerprint(extension.build) === null ? [] : [`build ${shortBuild(extension.build!)}`]),
  ].join(" · ");

  const folderTip = build?.hostPlatform === "mac" ? <>In the folder dialog, press <kbd>⌘</kbd> <kbd>⇧</kbd> <kbd>G</kbd>, paste the path and press <kbd>Return</kbd>, then choose <b>Select</b>.</>
    : build?.hostPlatform === "win" ? <>In the folder dialog, paste the path into the address bar at the top, press <kbd>Enter</kbd>, then choose <b>Select Folder</b>.</>
      : build?.hostPlatform === "linux" ? <>In the folder dialog, press <kbd>Ctrl</kbd> <kbd>L</kbd>, paste the path and press <kbd>Enter</kbd>, then choose <b>Select</b>.</>
        : <>In the folder dialog, go to the path above and choose that folder.</>;
  const pinTip = <p className="connect-chrome-tip">Then pin <b>mono-agent for Chrome</b> from the puzzle-piece menu; its icon opens this console in Chrome's side panel.</p>;
  const buildFolder = build?.directory == null ? null : <CopyField value={build.directory} label="the folder path" />;

  /** Step 3: the stable folder when it is ready, this console's own build folder otherwise. */
  const loadStep = build === null || !usable ? null
    : folder.kind === "ready" && folder.path !== null
      ? <Step number={3} title="Load unpacked, and choose the stable folder">
        <p>Choose <b>Load unpacked</b>, then select the folder this console keeps up to date:</p>
        <CopyField value={folder.path} label="the stable folder path" />
        <p className="connect-chrome-tip">{folderTip}</p>
        {pinTip}
        <p className="connect-chrome-tip">You load it once. After each console update, press ↻ on its card in <code>chrome://extensions</code>.</p>
      </Step>
      : folder.kind === "pending"
        ? <Step number={3} title="Load unpacked, and choose the stable folder">
          <p className="connect-chrome-waiting" aria-live="polite">{!stalled && <span className="connect-chrome-spinner" aria-hidden="true" />}<span>{folderStatus}</span></p>
          {buildFolder !== null && <details className="connect-chrome-disclosure connect-chrome-fallback">
            <summary>Use this console's build folder instead</summary>
            <p>Choose <b>Load unpacked</b> and select this console's own build folder. Later console updates may not reach it with ↻; Settings then shows how to move to the stable folder once.</p>
            {buildFolder}
          </details>}
        </Step>
        : <Step number={3} title="Load unpacked, and choose this folder">
          {folderStatus !== null && <p className="connect-chrome-note">{folderStatus}</p>}
          <p>{folderStatus !== null ? <>Until then, choose <b>Load unpacked</b>, then select this console's own build folder:</> : <>Choose <b>Load unpacked</b>, then select the extension folder this console ships with:</>}</p>
          {buildFolder}
          <p className="connect-chrome-tip">{folderTip}</p>
          {pinTip}
          {folderStatus !== null && <p className="connect-chrome-tip">When the stable folder is ready, Settings shows how to move to it once.</p>}
        </Step>;

  const steps = build === null || !usable ? null : (
    <ol className="connect-chrome-steps" aria-label="Connect Chrome on this computer">
      <Step number={1} title="Open Chrome's extensions page">
        <p>Paste this into the address bar of Chrome on this computer. (Pages can't open it for you.)</p>
        <CopyField value={EXTENSIONS_PAGE} label="the extensions page address" />
      </Step>
      <Step number={2} title="Turn on Developer mode">
        <p>The switch is at the top right of the extensions page. It lets Chrome load an extension from a folder.</p>
      </Step>
      {loadStep}
      <Step number={4} title={build.consoleUrl === build.defaultConsoleUrl ? "Nothing to set: the address matches" : build.consoleUrl === null ? "This console's address" : "Tell it this console's address"}>
        {build.consoleUrl === null
          ? <p className="connect-chrome-warning" role="note">This console doesn't listen on this computer's own address (localhost), so the extension can't reach it. The extension connects only to a console listening on <code>127.0.0.1</code> on this computer.</p>
          : build.consoleUrl === build.defaultConsoleUrl
            ? <p>The extension looks for this console at <code>{build.defaultConsoleUrl}</code>, which is where it runs.</p>
            : <>
              <p>The extension looks for <code>{build.defaultConsoleUrl}</code>; this console runs on another port. On its card choose <b>Details</b> → <b>Extension options</b>, enter this address and choose <b>Save</b>:</p>
              <CopyField value={build.consoleUrl} label="the console address" />
            </>}
      </Step>
      <Step number={5} title={connected ? "Connected" : "Wait for Chrome to connect"} done={connected}>
        {connected
          ? <p>{summary}</p>
          : <p className="connect-chrome-waiting" aria-live="polite"><span className="connect-chrome-spinner" aria-hidden="true" />Waiting for Chrome… This updates by itself as soon as the extension connects.</p>}
      </Step>
    </ol>
  );

  /**
   * Moving the copy Chrome runs to the stable folder: once, by hand, after
   * saving what is unsent, then confirmed by its build. Says what was
   * observed (its layout, or no build), never which folder Chrome loaded.
   */
  const move = (needed: boolean): ReactNode => {
    const flat = extension?.layout === "flat";
    const why = needed
      ? flat ? "It runs from a folder laid out like a build folder or the download, not like the stable folder, so ↻ may not load this console's build."
        : "It doesn't say how its folder is laid out, so ↻ may not load this console's build."
      : flat ? "Chrome runs this console's build from a folder laid out like a build folder or the download, so ↻ may not pick up later console updates."
        : "It doesn't report its build, so Settings can't confirm that it runs this console's build.";
    return <>
      <p>{why} Move it to the stable folder once; after that, each update needs only ↻ on its card.</p>
      <ol className="connect-chrome-move">
        <li>Send or copy anything not yet sent in Chrome's side panel (a message, its attachments, design notes): the move reloads the extension and closes the panel, and it may be lost. Settings never does this for you.</li>
        <li>In <code>chrome://extensions</code> choose <b>Load unpacked</b> and select the stable folder{stableCopy !== null ? ":" : <> {setupThere}.</>}{stableCopy}
          {" "}It is the same extension, so its card should then show the stable folder; if it still shows the old one, <b>Remove</b> it and choose <b>Load unpacked</b> again.</li>
        <li>If you removed it, set the console address in its options again (<b>Details</b> → <b>Extension options</b>), and reload pages it was working in.</li>
      </ol>
      <p>This page confirms the build Chrome runs once it reconnects.</p>
    </>;
  };

  const problems: Array<{ key: string; text: ReactNode }> = [];
  if (refused !== undefined) {
    problems.push({ key: "refused", text: <>An extension (version {refused.version}) tried to connect at {timeOf(refused.at)} but speaks protocol {String(refused.protocol)}, and this console speaks protocol 1. Send or copy anything not yet sent in its side panel, then Remove it in <code>chrome://extensions</code> and Load unpacked the folder {setupThere}.</> });
  }
  if (running.kind === "differs" && extension !== null && build !== null) {
    const which = differences(running, extension, build);
    if (next.kind === "reload") {
      problems.push({ key: "reload", text: <>
        <p><b>Reload required.</b> {which}</p>
        <p>{BEFORE_RELOAD} Then press ↻ on the extension's card in <code>chrome://extensions</code>; this page confirms the new build when it reconnects. If it still shows another build afterwards, Load unpacked the stable folder {setupThere}.</p>
      </> });
    } else if (next.kind === "move") {
      problems.push({ key: "move", text: <><p><b>Reload required.</b> {which}</p>{move(true)}</> });
    } else if (next.kind === "wait") {
      problems.push({ key: "wait", text: <>
        <p>{which} Until this console's stable folder is ready, ↻ may not load its build, so this page doesn't suggest it.</p>
        <p>{folderStatus}</p>
      </> });
    } else if (next.kind === "unavailable") {
      problems.push({ key: "unavailable", text: <>
        <p>{which} Settings can't confirm that the stable folder holds this console's build, so ↻ may load another one; this page doesn't suggest it.</p>
        <p>{folderStatus}</p>
        <p>To run this console's build now, send or copy anything not yet sent in Chrome's side panel, then Load unpacked its own build folder {setupThere}; move back to the stable folder once it's ready.</p>
      </> });
    } else {
      problems.push({ key: "reload", text: <>
        <p><b>Reload required.</b> {which}</p>
        <p>{BEFORE_RELOAD} Then press ↻ on its card in <code>chrome://extensions</code>. If Chrome says its folder is missing, or this page still shows another build afterwards, Remove the extension and Load unpacked the folder {setupThere}.</p>
      </> });
    }
  }
  if (churning) {
    problems.push({ key: "churn", text: <>Connections keep replacing each other: the extension is probably loaded in two Chrome profiles, or twice. Keep it in one profile and remove the other copy (send or copy anything not yet sent in its side panel first).</> });
  }
  /** The stable folder's trouble while Chrome runs a build that doesn't differ: no alarm, and Check again stays in reach. */
  const folderAside = connected && running.kind !== "differs"
    && (folder.kind === "refused" || folder.kind === "uncertain" || folder.kind === "inconsistent" || (folder.kind === "pending" && stalled));

  return <>
    <div className="settings-group chrome-extension-group">
      <div className="settings-row">
        <span className="settings-row-copy"><span className="settings-row-title">mono-agent for Chrome</span>
          <span className="settings-row-note">Opens this console in Chrome's side panel and gives each conversation a tab group its agent can use.</span></span>
        <span className={`settings-fact-value connect-chrome-state ${stateClass}`} role="status" aria-live="polite">{stateLabel}</span>
      </div>
      {connected && summary !== null && <div className="settings-row connect-chrome-summary">
        <span className="settings-row-copy"><span className="settings-row-title">{summary}</span>
          <span className="settings-row-note">{summaryNote(running, next, extension!, build)}</span></span>
        {testable && <button type="button" className="settings-button" disabled={test.busy} onClick={test.run}>{test.busy ? "Testing…" : "Test connection"}</button>}
      </div>}
    </div>
    {status === null && statusFailed && <p className="connect-chrome-warning connect-chrome-retry" role="alert">
      Couldn't read whether Chrome is connected. <button type="button" className="settings-button" onClick={retryStatus}>Try again</button>
    </p>}
    {testable && test.outcome !== null && <div className="connect-chrome-test" aria-live="polite">
      {"error" in test.outcome && <p className="connect-chrome-warning" role="alert">{testErrorText(test.outcome.error, fix)}</p>}
      {"result" in test.outcome && build !== null && <TestResultList result={test.outcome.result} build={build} fix={fix} />}
    </div>}
    <BrowserAgentCheck key={JSON.stringify([agent?.sourceId, agent?.generation, agent?.status, agent?.browserCheckInstance,
      viewerLocal, extension?.connectedAt, live, supported])} agent={agent} local={viewerLocal} live={live} supported={supported}
      command={<CopyField value={BROWSER_SETUP} label="the agent setup command" />} />
    {problems.length > 0 && <section className="connect-chrome-problems" aria-labelledby={`${id}-problems`}>
      <h3 className="dashboard-section-label" id={`${id}-problems`}>Needs attention</h3>
      <ul>{problems.map((problem) => <li key={problem.key}>{problem.text}</li>)}</ul>
    </section>}
    {next.kind === "move" && !next.needed && <section className="connect-chrome-recommended" aria-labelledby={`${id}-recommended`}>
      <h3 className="dashboard-section-label" id={`${id}-recommended`}>{running.kind === "unknown" ? "Optional" : "Recommended"}</h3>
      {move(false)}
    </section>}
    {folderAside && <section className="connect-chrome-recommended" aria-labelledby={`${id}-stable`}>
      <h3 className="dashboard-section-label" id={`${id}-stable`}>Stable folder</h3>
      <p>{folderStatus}</p>
      <p>Chrome keeps running its current build meanwhile.</p>
    </section>}
    {read.kind === "failed" && <p className="connect-chrome-warning connect-chrome-retry" role="alert">
      Couldn't read this console's extension build, so set-up isn't shown and Settings can't check the build Chrome runs. <button type="button" className="settings-button" onClick={retryPackage}>Try again</button>
    </p>}
    {build !== null && !build.available && <p className="settings-row-note">This console has no extension build. It comes with the published console; a console run from source includes it after <code>pnpm run build</code>.</p>}
    {remote && <section className="connect-chrome-remote" aria-labelledby={`${id}-remote`}>
      <h3 className="dashboard-section-label" id={`${id}-remote`}>{connected ? "On the console's computer" : "Set up on the console's computer"}</h3>
      {build.consoleUrl === null
        ? <p>{connected ? "Chrome on the console's computer is connected. " : ""}The extension connects only to a console listening on its computer's own address (localhost), and this console doesn't listen there, so set-up can't be finished. The extension needs a console listening on <code>127.0.0.1</code> on its computer.</p>
        : <>
          <p>{connected ? "Chrome on the computer that runs this console is connected. Set-up and the connection test are on that computer:" : "Chrome connects only on the computer that runs this console, through that computer's own address. To set it up, on that computer:"}</p>
          <ol className="connect-chrome-remote-steps">
            <li>Open <code>{build.consoleUrl}</code> in Chrome.</li>
            <li>Go to <b>Settings → Console → Chrome extension</b>.</li>
          </ol>
          <p>{`This page's address doesn't offer set-up, even on that computer.${connected ? "" : " This page shows when Chrome connects."}`}</p>
        </>}
      {!connected && folder.kind !== "none" && folder.kind !== "ready" && folderStatus !== null && <p className="connect-chrome-note">{folderStatus}</p>}
    </section>}
    {steps !== null && (connected
      ? <details className="connect-chrome-disclosure"><summary>Set-up steps</summary>{steps}</details>
      : <section aria-labelledby={`${id}-steps`}>
        <h3 className="dashboard-section-label" id={`${id}-steps`}>Connect Chrome on this computer</h3>
        {steps}
      </section>)}
    {build?.available === true && <details className="connect-chrome-disclosure">
      <summary>What it can do in Chrome</summary>
      <ul className="connect-chrome-permissions">
        {build.permissions.map((permission) => <li key={permission}>
          <span className="connect-chrome-permission"><b>{PERMISSION_LABEL[permission] ?? permission}</b> <code>{permission}</code></span>
          <span>{PERMISSION_TEXT[permission] ?? "Listed in its manifest; this console has no description for it."}</span>
        </li>)}
        {build.hostPermissions.map((host) => <li key={host}>
          <span className="connect-chrome-permission"><b>{host === "<all_urls>" ? "All sites" : "Sites"}</b> <code>{host}</code></span>
          <span>{HOST_PERMISSION_TEXT[host] ?? "Listed in its manifest; this console has no description for it."}</span>
        </li>)}
      </ul>
      <p className="settings-row-note">It connects to the console address in its options, and this console accepts it only from its own computer.</p>
    </details>}
    {usable && <details className="connect-chrome-disclosure">
      <summary>Troubleshooting</summary>
      <p className="settings-row-note">Before any step here that reloads or removes the extension, send or copy anything not yet sent in Chrome's side panel (a message, its attachments, design notes): it may be lost.</p>
      <ul className="connect-chrome-troubleshooting">
        <li><b>It stays on “Waiting for Chrome…”.</b> Check that Chrome is open on this computer, Developer mode is on, and the extension is turned on in <code>chrome://extensions</code>. Then open its options and choose <b>Reconnect</b>.</li>
        <li><b>Its options say it can't reach the console.</b> The address there must be {build.consoleUrl === null ? "an address on this computer" : <code>{build.consoleUrl}</code>}. An address of another device never works: Chrome connects only on the console's own computer.</li>
        <li><b>It connected, then dropped.</b> Chrome may have closed or stopped the extension; open Chrome or choose <b>Reconnect</b> in its options. It reconnects by itself while the console runs.</li>
        <li><b>It still says “reload required” after ↻.</b> Load unpacked the {folder.kind === "ready" ? "stable folder" : "folder"} in the set-up steps; this page then confirms the build Chrome runs.</li>
        <li><b>Chrome says its folder is missing.</b> Chrome can't find the folder it loaded the extension from. Load unpacked the {folder.kind === "ready"
          ? <>stable folder in the set-up steps once; after that, updates need only ↻</>
          : <>folder in the set-up steps</>}. If the old card stays, Remove it and choose Load unpacked again.</li>
        <li><b>Its card shows Errors.</b> {way === "reload"
          ? <>Press ↻ to reload it. If the errors stay, Remove it and Load unpacked the folder in the set-up steps.</>
          : <>Load unpacked the folder in the set-up steps. If the errors stay, Remove it and choose Load unpacked again.</>}</li>
      </ul>
    </details>}
  </>;
}
