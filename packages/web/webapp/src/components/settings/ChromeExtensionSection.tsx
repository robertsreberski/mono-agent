import type { AgentSummary } from "../../types";
import { BrowserAgentCheck, BROWSER_SETUP } from "./BrowserAgentCheck";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";

import { api, ApiError } from "../../api";
import { useSharedChromeStatus } from "../../shared-chrome";

type ExtensionPackage = import("../../../../src/contracts.js").WebBrowserExtensionPackage;
type BrowserStatus = import("../../../../src/contracts.js").WebBrowserStatus;
type TestResult = import("../../../../src/contracts.js").WebBrowserTestResult;

/** Chrome's extensions page: a web page cannot open it, so it is copied, never linked. */
const EXTENSIONS_PAGE = "chrome://extensions";
/** Several replacements within this window mean two profiles (or two copies) taking turns. */
const CHURN_WINDOW_MS = 60_000;
const CHURN_COUNT = 3;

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

function compareVersions(left: string, right: string): number {
  const parts = (value: string) => value.split(/[.+-]/u).slice(0, 3).map((part) => Number.parseInt(part, 10) || 0);
  const [a, b] = [parts(left), parts(right)];
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

const timeOf = (iso: string): string => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
};

/** How the connected extension compares with the build this console offers. */
type Compatibility = "current" | "older" | "newer" | "unknown";

function compatibility(status: BrowserStatus | null, pkg: ExtensionPackage | null): Compatibility {
  if (status?.extension == null || pkg?.version == null) return "unknown";
  const order = compareVersions(status.extension.version, pkg.version);
  return order === 0 ? "current" : order < 0 ? "older" : "newer";
}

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
 * this one's: the request is aborted when the connection changes, and an
 * answer for another connection is set aside.
 */
function useConnectionTest(connectedAt: string | undefined): {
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
  }, [connectedAt]);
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

/**
 * Settings → Console → Chrome extension: connect "mono-agent for Chrome",
 * the extension this console ships, from its own folder. Chrome connects
 * only from this computer, so set-up is offered here only; another device
 * sees whether it is connected. Every state shown comes from the relay or
 * the build, never from what the page assumes.
 */
export function ChromeExtensionSection({ agent, live, supported }: {
  readonly agent: AgentSummary | null; readonly live: boolean; readonly supported: boolean;
}) {
  const id = useId();
  const { status, failed: statusFailed, retry: retryStatus } = useSharedChromeStatus();
  const [pkg, setPkg] = useState<ExtensionPackage | null | "failed">(null);
  const [pkgAttempt, setPkgAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void Promise.resolve().then(() => api.browserExtensionPackage(controller.signal))
      .then(setPkg, () => { if (!controller.signal.aborted) setPkg("failed"); });
    return () => controller.abort();
  }, [pkgAttempt]);
  const build = pkg === null || pkg === "failed" ? null : pkg;
  const connected = status?.connected === true && status.extension !== null;
  const extension = connected ? status.extension : null;
  const compat = compatibility(status, build);
  // Abilities this console's copy has and the connected copy lacks: an older
  // build even when the version number matches (versions only change on release).
  const lacking = extension === null || build === null || !build.available ? [] : build.features.filter((feature) => !(extension.features ?? []).includes(feature));
  const churning = useChurn(status);
  const test = useConnectionTest(extension?.connectedAt);
  // Set-up and the test are offered only where the console positively said: this computer, with a usable build.
  const local = build?.local === true;
  const usable = build !== null && build.local && build.available;
  const remote = build !== null && !build.local;
  const testable = usable && extension !== null && (extension.features ?? []).includes("probe");
  const refused = !connected ? status?.refused : undefined;
  const stateLabel = status === null ? statusFailed ? "Couldn't check" : "Checking…"
    : pkg === null ? "Checking…"
      : connected ? compat === "older" ? "Connected · update" : lacking.length > 0 ? "Connected · reload needed" : "Connected"
        : refused !== undefined ? "Not connected · reload needed"
          : usable ? "Waiting for Chrome…" : "Not connected";
  const stateClass = status === null ? statusFailed ? "is-warn" : ""
    : connected ? compat === "older" || lacking.length > 0 ? "is-warn" : "is-connected"
      : refused !== undefined ? "is-warn" : usable ? "is-waiting" : "";
  /** Where set-up lives, for words that point there. */
  const setupThere = local ? "in the set-up steps below"
    : build?.consoleUrl == null ? "Settings shows on the console's computer"
      : <>Settings shows at <code>{build.consoleUrl}</code> on the console's computer</>;

  const summary = extension === null ? null : [
    `mono-agent for Chrome ${extension.version}`,
    `protocol ${String(extension.protocol)}`,
    extension.platform === undefined ? "Chrome" : `Chrome on ${PLATFORM_NAME[extension.platform] ?? extension.platform}`,
    `since ${timeOf(extension.connectedAt)}`,
  ].join(" · ");

  const folderTip = build?.hostPlatform === "mac" ? <>In the folder dialog, press <kbd>⌘</kbd> <kbd>⇧</kbd> <kbd>G</kbd>, paste the path and press <kbd>Return</kbd>, then choose <b>Select</b>.</>
    : build?.hostPlatform === "win" ? <>In the folder dialog, paste the path into the address bar at the top, press <kbd>Enter</kbd>, then choose <b>Select Folder</b>.</>
      : build?.hostPlatform === "linux" ? <>In the folder dialog, press <kbd>Ctrl</kbd> <kbd>L</kbd>, paste the path and press <kbd>Enter</kbd>, then choose <b>Select</b>.</>
        : <>In the folder dialog, go to the path above and choose that folder.</>;

  const steps = build === null || !usable ? null : (
    <ol className="connect-chrome-steps" aria-label="Connect Chrome on this computer">
      <Step number={1} title="Open Chrome's extensions page">
        <p>Paste this into the address bar of Chrome on this computer. (Pages can't open it for you.)</p>
        <CopyField value={EXTENSIONS_PAGE} label="the extensions page address" />
      </Step>
      <Step number={2} title="Turn on Developer mode">
        <p>The switch is at the top right of the extensions page. It lets Chrome load an extension from a folder.</p>
      </Step>
      <Step number={3} title="Load unpacked, and choose this folder">
        <p>Choose <b>Load unpacked</b>, then select the extension folder this console ships with:</p>
        {build.directory !== null && <CopyField value={build.directory} label="the folder path" />}
        <p className="connect-chrome-tip">{folderTip}</p>
        <p className="connect-chrome-tip">Then pin <b>mono-agent for Chrome</b> from the puzzle-piece menu; its icon opens this console in Chrome's side panel.</p>
      </Step>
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

  const problems: Array<{ key: string; text: ReactNode }> = [];
  if (refused !== undefined) {
    problems.push({ key: "refused", text: <>An extension (version {refused.version}) tried to connect at {timeOf(refused.at)} but speaks protocol {String(refused.protocol)}, and this console speaks protocol 1. Remove it in <code>chrome://extensions</code> and Load unpacked the folder {setupThere}.</> });
  }
  if (connected && compat === "older") {
    problems.push({ key: "older", text: <>Chrome runs version {extension!.version}; this console ships {build!.version}. Press ↻ on the extension's card in <code>chrome://extensions</code>. If Chrome says the folder is missing (an update moved it), Remove the extension and Load unpacked the folder {setupThere}.</> });
  } else if (lacking.length > 0) {
    problems.push({ key: "features", text: <>
      The connected copy {compat === "current" ? "has the same version number as this console's, but is an earlier build" : "is an earlier build than this console's"}: it lacks {featureNames(lacking)}.
      Press ↻ on its card in <code>chrome://extensions</code>. If this page still says so afterwards, Chrome loads it from another folder: Remove it and Load unpacked the folder {setupThere}.
    </> });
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
          <span className="settings-row-note">{compat === "older" ? `Older than the version this console ships (${build!.version}).`
            : lacking.length > 0 ? `Lacks ${featureNames(lacking)}: reload it (see below).`
              : compat === "current" ? "Up to date with this console."
                : compat === "newer" ? `Newer than this console's copy (${build!.version}); it works while both speak protocol ${String(extension!.protocol)}.`
                  : "Connected to this console."}</span></span>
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
    {pkg === "failed" && <p className="connect-chrome-warning connect-chrome-retry" role="alert">
      Couldn't read this console's extension build, so set-up isn't shown. <button type="button" className="settings-button" onClick={() => { setPkg(null); setPkgAttempt((value) => value + 1); }}>Try again</button>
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
        <li><b>“Folder missing” after an update.</b> Remove the extension and Load unpacked the folder in the set-up steps again.</li>
        <li><b>Its card shows Errors.</b> Press ↻ to reload it. If the errors stay, Remove it and load the folder again.</li>
      </ul>
    </details>}
  </>;
}
