import type { AgentSummary } from "../../types";
import { BrowserAgentCheck, BROWSER_SETUP } from "./BrowserAgentCheck";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";

import { api, ApiError } from "../../api";
import { useSharedChromeStatus } from "../../shared-chrome";
import { advice, connectedLabel, runningBuild, shortBuild, stableFolder, type Advice, type RunningBuild, type StableFolder } from "./chrome-extension-state";

type ExtensionPackage = import("../../../../src/contracts.js").WebBrowserExtensionPackage;
type BrowserStatus = import("../../../../src/contracts.js").WebBrowserStatus;
type TestResult = import("../../../../src/contracts.js").WebBrowserTestResult;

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
 * This console's extension package, read again when the extension's
 * connection changes (another worker, or another console behind this page)
 * and every 2 s while the stable folder is being prepared (at most 5
 * minutes). An answer to an earlier read is never applied over a later one,
 * and `fresh` says whether the answer belongs to the current connection: until
 * it does, nothing is claimed about the build Chrome runs.
 */
function useExtensionPackage(connection: string | undefined): {
  readonly pkg: ExtensionPackage | null | "failed";
  readonly fresh: boolean;
  readonly stalled: boolean;
  readonly retry: () => void;
} {
  const [answer, setAnswer] = useState<{ readonly value: ExtensionPackage | null | "failed"; readonly epoch: number }>({ value: null, epoch: 0 });
  const [epoch, setEpoch] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [stalled, setStalled] = useState(false);
  const lastConnection = useRef<string | undefined>(undefined);
  const polls = useRef(0);
  useEffect(() => {
    if (connection === undefined) return;
    const previous = lastConnection.current;
    lastConnection.current = connection;
    if (previous !== undefined && previous !== connection) setEpoch((value) => value + 1);
  }, [connection]);
  useEffect(() => {
    const controller = new AbortController();
    const at = epoch;
    void Promise.resolve().then(() => api.browserExtensionPackage(controller.signal)).then((value) => {
      if (!controller.signal.aborted) setAnswer({ value, epoch: at });
    }, () => {
      if (controller.signal.aborted) return;
      // A failed re-read keeps what was read, so a poll can follow; a first read says it failed.
      setAnswer((current) => (current.value === null || current.value === "failed" ? { value: "failed", epoch: at } : { ...current }));
    });
    return () => controller.abort();
  }, [attempt, epoch]);
  const pending = answer.value !== null && answer.value !== "failed" && answer.value.stableFolder?.status === "pending";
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
    setAnswer((current) => (current.value === "failed" ? { value: null, epoch: current.epoch } : current));
    setAttempt((value) => value + 1);
  }, []);
  return { pkg: answer.value, fresh: answer.epoch === epoch, stalled, retry };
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

const TEST_ERRORS: Readonly<Record<string, string>> = {
  browser_extension_outdated: "This copy of the extension can't run the test. Reload it: press ↻ on its card in chrome://extensions.",
  browser_test_timeout: "The extension didn't answer within 3 seconds. Reload it in chrome://extensions, or restart Chrome.",
  browser_test_busy: "A test is already running.",
  browser_extension_reconnected: "Chrome reconnected during the test. Run it again.",
  shared_browser_unavailable: "Chrome isn't connected.",
};

/**
 * The user's connection test: one round trip to the extension now. An
 * answer from a connection that has since been replaced is never shown as
 * this one's: the request is aborted when the connection or either build
 * changes (`generation`), and an answer for another connection is set aside.
 */
function useConnectionTest(connectedAt: string | undefined, generation: string): {
  readonly result: TestResult | null;
  readonly error: string | null;
  readonly busy: boolean;
  readonly run: () => void;
} {
  const [result, setResult] = useState<TestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    request.current?.abort();
    request.current = null;
    setResult(null);
    setError(null);
    setBusy(false);
  }, [generation]);
  useEffect(() => () => request.current?.abort(), []);
  const run = useCallback(() => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError(null);
    setResult(null);
    const live = (): boolean => request.current === controller && !controller.signal.aborted;
    void api.browserTest(controller.signal).then((answer) => {
      if (!live()) return;
      if (answer.extension.connectedAt !== connectedAt) setError(TEST_ERRORS.browser_extension_reconnected!);
      else setResult(answer);
    }, (failure: unknown) => {
      if (!live()) return;
      const code = failure instanceof ApiError ? failure.code : undefined;
      setError((code === undefined ? undefined : TEST_ERRORS[code]) ?? "The test didn't reach the console. Try again.");
    }).finally(() => {
      if (request.current !== controller) return;
      request.current = null;
      setBusy(false);
    });
  }, [connectedAt]);
  return { result, error, busy, run };
}

/** The test's answer, compared with the manifest of the build this console ships (known whenever the test is offered). */
function TestResultList({ result, build }: { readonly result: TestResult; readonly build: ExtensionPackage }) {
  const granted = result.permissions;
  const missing = granted === null ? [] : build.permissions.filter((permission) => !granted.includes(permission));
  const site = "Details on its card in chrome://extensions → Site access → On all sites";
  const lacking = build.features.filter((feature) => !result.extension.features.includes(feature));
  return (
    <ul className="connect-chrome-checks" aria-label="Connection test">
      <li className="is-ok">{`The extension answered in ${String(result.roundTripMs)} ms.`}</li>
      <li className={granted !== null && missing.length === 0 ? "is-ok" : "is-warn"}>
        {granted === null ? "Chrome couldn't report its permissions, so they weren't checked. Run the test again; if this stays, reload the extension (↻ on its card)."
          : missing.length === 0 ? `Chrome granted the ${String(build.permissions.length)} permissions its manifest asks for.`
            : `Chrome hasn't granted: ${missing.join(", ")}. Reload the extension and accept its permissions.`}
      </li>
      <li className={result.hostAccess === "all" ? "is-ok" : "is-warn"}>
        {result.hostAccess === "all" ? "Chrome granted its access to all sites (pages Chrome protects stay off limits)."
          : result.hostAccess === "some" ? `Its site access is limited to some sites, so agents and Pick work only there. To change it: ${site}.`
            : result.hostAccess === "none" ? `It has no site access, so agents and Pick can't work in pages. To change it: ${site}.`
              : "Chrome couldn't report its site access, so it wasn't checked. Run the test again."}
      </li>
      <li className={lacking.length === 0 ? "is-ok" : "is-warn"}>
        {lacking.length === 0 ? "This copy supports Show tab and Share this tab." : `This copy doesn't support ${featureNames(lacking)}. Reload it (↻ on its card).`}
      </li>
    </ul>
  );
}

/** Said before any step that reloads the extension: what may be lost, and that only the user does it. */
const BEFORE_RELOAD = <>Reloading closes Chrome's side panel, and anything not yet sent there (a message, its attachments, design notes) may be lost: send or copy it first. Settings never reloads the extension for you.</>;

/** The way to start the stable folder afresh, never by deleting anything. */
const START_AFRESH = <>To start it afresh, rename the folder <code>~/.mono-agent/extensions</code> (for example to <code>extensions-old</code>), then run <code>mono-agent web restart</code> on the console's computer; the console makes a new stable folder in the same place.</>;

/** The stable folder's state when it isn't ready, in the user's words; `null` when there is nothing to say. */
function stableFolderText(folder: StableFolder, stalled: boolean, check: () => void): ReactNode {
  switch (folder.kind) {
    case "pending":
      return stalled
        ? <>This console is still preparing its stable folder. <button type="button" className="settings-button" onClick={check}>Check again</button></>
        : <>This console is preparing its stable folder. This page updates by itself when it's ready.</>;
    case "refused":
      return folder.refusal === "retry"
        ? <>This console couldn't update its stable folder when it started (<code>{folder.reason}</code>), for example because an update or a restart was in progress. It tries again the next time the console starts; <code>mono-agent web restart</code> on the console's computer starts it again now.</>
        : folder.refusal === "changed"
          ? <>Something other than this console changed its stable folder (<code>{folder.reason}</code>), so the console leaves it as it is: it never overwrites or deletes what it didn't write. {START_AFRESH}</>
          : folder.refusal === "full"
            ? <>The stable folder holds as many builds as it keeps (<code>{folder.reason}</code>), and the console never deletes them by itself. {START_AFRESH}</>
            : <>This console couldn't prepare its stable folder (<code>{folder.reason}</code>).</>;
    case "uncertain":
      return <>This console may have changed its stable folder but couldn't confirm it. It checks again the next time it starts (<code>mono-agent web restart</code> on the console's computer).</>;
    case "inconsistent":
      return <>The stable folder doesn't hold the build this console offers, so Settings can't tell which build Chrome should run. <code>mono-agent web restart</code> on the console's computer prepares it again.</>;
    default:
      return null;
  }
}

/** The connected copy compared with this console's, in one line under its summary. */
function summaryNote(running: RunningBuild, next: Advice, extension: NonNullable<BrowserStatus["extension"]>, build: ExtensionPackage | null, lacking: readonly string[]): string {
  if (running.kind === "matches") return "Up to date with this console.";
  if (running.kind === "checking") return "Checking which build it runs…";
  if (running.kind === "unknown") {
    return build === null || !build.available ? "Connected to this console."
      : "The same version as this console's copy; Settings can't confirm which build it runs.";
  }
  if (running.kind !== "differs") return "Connected to this console.";
  const which = running.sameVersion ? `The same version as this console's (${extension.version}), but another build`
    : `Version ${extension.version}; this console's is ${build?.version ?? "another"}`;
  const lacks = lacking.length > 0 ? ` It lacks ${featureNames(lacking)}.` : "";
  const then = next.kind === "move" ? ": move it to the stable folder (see below)."
    : next.kind === "wait" ? ". The stable folder is still being prepared (see below)."
      : next.kind === "unavailable" ? " (see below)."
        : ": reload it (see below).";
  return `${which}${then}${lacks}`;
}

/**
 * Settings → Console → Chrome extension: connect "mono-agent for Chrome",
 * the extension this console ships, from the stable folder the managed
 * console keeps up to date (or this console's own build folder). Chrome
 * connects only from this computer, so set-up is offered here only; another
 * device sees whether it is connected and what to do on the console's
 * computer. Every state shown comes from the relay or the console's package,
 * never from what the page assumes, and nothing here reloads the extension.
 */
export function ChromeExtensionSection({ agent, live, supported }: {
  readonly agent: AgentSummary | null; readonly live: boolean; readonly supported: boolean;
}) {
  const id = useId();
  const { status, failed: statusFailed, retry: retryStatus } = useSharedChromeStatus();
  const connected = status?.connected === true && status.extension !== null;
  const extension = connected ? status.extension : null;
  const connection = status === null ? undefined : extension === null ? "none" : extension.connectedAt;
  const { pkg, fresh, stalled, retry: retryPackage } = useExtensionPackage(connection);
  const build = pkg === null || pkg === "failed" ? null : pkg;
  const folder = stableFolder(build);
  const running = runningBuild(status, build, fresh);
  const next = advice(running, folder, extension?.layout);
  // Abilities this console's copy has and the connected copy lacks.
  const lacking = extension === null || build === null || !build.available ? [] : build.features.filter((feature) => !(extension.features ?? []).includes(feature));
  const churning = useChurn(status);
  const offered = build?.build ?? null;
  const test = useConnectionTest(extension?.connectedAt, JSON.stringify([extension?.connectedAt ?? null, extension?.build ?? null, offered]));
  // Set-up and the test are offered only where the console positively said: this computer, with a usable build.
  const local = build?.local === true;
  const usable = build !== null && build.local && build.available;
  const remote = build !== null && !build.local;
  const testable = usable && extension !== null && (extension.features ?? []).includes("probe");
  const refused = !connected ? status?.refused : undefined;
  const stateLabel = status === null ? statusFailed ? "Couldn't check" : "Checking…"
    : pkg === null ? "Checking…"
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

  const summary = extension === null ? null : [
    `mono-agent for Chrome ${extension.version}`,
    `protocol ${String(extension.protocol)}`,
    extension.platform === undefined ? "Chrome" : `Chrome on ${PLATFORM_NAME[extension.platform] ?? extension.platform}`,
    `since ${timeOf(extension.connectedAt)}`,
    ...(typeof extension.build === "string" && /^[0-9a-f]{64}$/u.test(extension.build) ? [`build ${shortBuild(extension.build)}`] : []),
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
            <p>Choose <b>Load unpacked</b> and select this console's own build folder. A later update replaces it; Settings then shows how to move to the stable folder once.</p>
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

  /** Moving a copy loaded from a build folder to the stable folder: once, by hand. */
  const move = (needed: boolean): ReactNode => <>
    <p>{needed ? "It was loaded from a folder that a console update replaces, so ↻ can't bring it up to date."
      : "Chrome runs this console's build from a folder that the next console update replaces."} Move it to the stable folder once; after that, each update needs only ↻ on its card.</p>
    <ol className="connect-chrome-move">
      <li>Send or copy anything not yet sent in Chrome's side panel (a message, its attachments, design notes): the move reloads the extension and closes the panel, and it may be lost. Settings never does this for you.</li>
      <li>In <code>chrome://extensions</code> choose <b>Load unpacked</b> and select the stable folder{stableCopy !== null ? ":" : <> {setupThere}.</>}{stableCopy}
        {" "}It is the same extension, so its card should then show the stable folder; if it still shows the old one, <b>Remove</b> it and choose <b>Load unpacked</b> again.</li>
      <li>If you removed it, set the console address in its options again (<b>Details</b> → <b>Extension options</b>), and reload pages it was working in.</li>
    </ol>
  </>;

  const problems: Array<{ key: string; text: ReactNode }> = [];
  if (refused !== undefined) {
    problems.push({ key: "refused", text: <>An extension (version {refused.version}) tried to connect at {timeOf(refused.at)} but speaks protocol {String(refused.protocol)}, and this console speaks protocol 1. Remove it in <code>chrome://extensions</code> and Load unpacked the folder {setupThere}.</> });
  }
  if (running.kind === "differs") {
    const which = running.running !== null && running.offered !== null
      ? <>Chrome runs build <code>{shortBuild(running.running)}</code>{running.sameVersion ? <>, with the same version number ({extension!.version}) as this console's build <code>{shortBuild(running.offered)}</code></> : <> (version {extension!.version}); this console's is <code>{shortBuild(running.offered)}</code> (version {build?.version})</>}.</>
      : running.offered !== null
        ? <>Chrome runs an earlier build (version {extension!.version}) that predates build checks; this console's is <code>{shortBuild(running.offered)}</code>{running.sameVersion ? " with the same version number" : <> (version {build?.version})</>}.</>
        : running.sameVersion
          ? <>The connected copy has the same version number as this console's, but is an earlier build{lacking.length > 0 ? <>: it lacks {featureNames(lacking)}</> : ""}.</>
          : <>Chrome runs version {extension!.version}; this console ships {build?.version}{lacking.length > 0 ? <>, and the connected copy lacks {featureNames(lacking)}</> : ""}.</>;
    if (next.kind === "reload") {
      problems.push({ key: "reload", text: <>
        <p><b>Reload required.</b> {which}</p>
        <p>{BEFORE_RELOAD} Then press ↻ on the extension's card in <code>chrome://extensions</code>; this page confirms the new build when it reconnects. If it still says so afterwards, Chrome loads another copy of the folder: Load unpacked the stable folder {setupThere}.</p>
      </> });
    } else if (next.kind === "move") {
      problems.push({ key: "move", text: <><p><b>Reload required.</b> {which}</p>{move(true)}</> });
    } else if (next.kind === "wait") {
      problems.push({ key: "wait", text: <>{which} This console is still preparing its stable folder, so reloading wouldn't load its build yet. This page updates by itself when it's ready.</> });
    } else if (next.kind === "unavailable") {
      problems.push({ key: "unavailable", text: <>
        <p>{which} The stable folder doesn't hold this console's build, so reloading won't help yet.</p>
        <p>{folderStatus}</p>
        <p>To use this console's build before then, Load unpacked its own build folder {setupThere}, and move back to the stable folder once it's ready.</p>
      </> });
    } else {
      problems.push({ key: "reload", text: <>
        <p><b>Reload required.</b> {which}</p>
        <p>{BEFORE_RELOAD} Then press ↻ on its card in <code>chrome://extensions</code>. If Chrome says the folder is missing (an update moved it), or this page still says so afterwards, Remove the extension and Load unpacked the folder {setupThere}.</p>
      </> });
    }
  }
  if (churning) {
    problems.push({ key: "churn", text: <>Connections keep replacing each other: the extension is probably loaded in two Chrome profiles, or twice. Keep it in one profile and remove the other copy.</> });
  }

  return <>
    <div className="settings-group chrome-extension-group">
      <div className="settings-row">
        <span className="settings-row-copy"><span className="settings-row-title">mono-agent for Chrome</span>
          <span className="settings-row-note">Opens this console in Chrome's side panel and gives each conversation a tab group its agent can use.</span></span>
        <span className={`settings-fact-value connect-chrome-state ${stateClass}`} role="status" aria-live="polite">{stateLabel}</span>
      </div>
      {connected && summary !== null && <div className="settings-row connect-chrome-summary">
        <span className="settings-row-copy"><span className="settings-row-title">{summary}</span>
          <span className="settings-row-note">{summaryNote(running, next, extension!, build, lacking)}</span></span>
        {testable && <button type="button" className="settings-button" disabled={test.busy} onClick={test.run}>{test.busy ? "Testing…" : "Test connection"}</button>}
      </div>}
    </div>
    {status === null && statusFailed && <p className="connect-chrome-warning connect-chrome-retry" role="alert">
      Couldn't read whether Chrome is connected. <button type="button" className="settings-button" onClick={retryStatus}>Try again</button>
    </p>}
    {testable && (test.result !== null || test.error !== null) && <div className="connect-chrome-test" aria-live="polite">
      {test.error !== null && <p className="connect-chrome-warning" role="alert">{test.error}</p>}
      {test.result !== null && build !== null && <TestResultList result={test.result} build={build} />}
    </div>}
    <BrowserAgentCheck key={JSON.stringify([agent?.sourceId, agent?.generation, agent?.status, agent?.browserCheckInstance,
      build?.local, extension?.connectedAt, live, supported])} agent={agent} local={build?.local} live={live} supported={supported}
      command={<CopyField value={BROWSER_SETUP} label="the agent setup command" />} />
    {problems.length > 0 && <section className="connect-chrome-problems" aria-labelledby={`${id}-problems`}>
      <h3 className="dashboard-section-label" id={`${id}-problems`}>Needs attention</h3>
      <ul>{problems.map((problem) => <li key={problem.key}>{problem.text}</li>)}</ul>
    </section>}
    {next.kind === "move" && !next.needed && <section className="connect-chrome-recommended" aria-labelledby={`${id}-recommended`}>
      <h3 className="dashboard-section-label" id={`${id}-recommended`}>Recommended</h3>
      {move(false)}
    </section>}
    {connected && running.kind !== "differs" && (folder.kind === "refused" || folder.kind === "uncertain" || folder.kind === "inconsistent")
      && <section className="connect-chrome-recommended" aria-labelledby={`${id}-stable`}>
        <h3 className="dashboard-section-label" id={`${id}-stable`}>Stable folder</h3>
        <p>{folderStatus} Chrome keeps running its current build meanwhile.</p>
      </section>}
    {pkg === "failed" && <p className="connect-chrome-warning connect-chrome-retry" role="alert">
      Couldn't read this console's extension build, so set-up isn't shown. <button type="button" className="settings-button" onClick={retryPackage}>Try again</button>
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
      <ul className="connect-chrome-troubleshooting">
        <li><b>It stays on “Waiting for Chrome…”.</b> Check that Chrome is open on this computer, Developer mode is on, and the extension is turned on in <code>chrome://extensions</code>. Then open its options and choose <b>Reconnect</b>.</li>
        <li><b>Its options say it can't reach the console.</b> The address there must be {build.consoleUrl === null ? "an address on this computer" : <code>{build.consoleUrl}</code>}. An address of another device never works: Chrome connects only on the console's own computer.</li>
        <li><b>It connected, then dropped.</b> Chrome may have closed or stopped the extension; open Chrome or choose <b>Reconnect</b> in its options. It reconnects by itself while the console runs.</li>
        <li><b>It still says “reload required” after ↻.</b> Chrome loads it from another folder. Load unpacked the {folder.kind === "ready" ? "stable folder" : "folder"} in the set-up steps.</li>
        <li><b>“Folder missing” after an update.</b> {folder.kind === "ready"
          ? <>It was loaded from a build folder the update replaced. Load unpacked the stable folder in the set-up steps once; after that, updates need only ↻.</>
          : <>Remove the extension and Load unpacked the folder in the set-up steps again.</>}</li>
        <li><b>Its card shows Errors.</b> Press ↻ to reload it. If the errors stay, Remove it and load the folder again.</li>
      </ul>
    </details>}
  </>;
}
