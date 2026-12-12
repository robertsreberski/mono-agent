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
  "<all_urls>": "On all sites: an agent can work on whatever site its conversation's tabs open. A small page script runs on every http and https page; it shows the agent's frame and notices your input only in a conversation's tabs, and picks an element only while the side panel is open and you Alt/Option-click.",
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

function CopyField({ value, label, onCopied, mono = true }: { readonly value: string; readonly label: string; readonly onCopied: (text: string) => void; readonly mono?: boolean }) {
  const id = useId();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      onCopied(`Copied ${label}.`);
    } catch {
      onCopied(`Couldn't copy. Select the ${label} and copy it.`);
    }
  };
  return (
    <span className="connect-chrome-copy">
      <code id={id} className={mono ? "connect-chrome-value" : undefined}>{value}</code>
      <button type="button" className="settings-button" aria-describedby={id} aria-label={`Copy ${label}`} onClick={() => void copy()}>Copy</button>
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

function TestResultList({ result, pkg }: { readonly result: TestResult; readonly pkg: ExtensionPackage | null }) {
  const missing = (pkg?.permissions ?? []).filter((permission) => !result.permissions.includes(permission));
  return (
    <ul className="connect-chrome-checks" aria-label="Connection test">
      <li className="is-ok">{`The extension answered in ${String(result.roundTripMs)} ms.`}</li>
      <li className={missing.length === 0 ? "is-ok" : "is-warn"}>
        {missing.length === 0 ? "Chrome granted every permission it asks for." : `Chrome hasn't granted: ${missing.join(", ")}. Reload the extension and accept its permissions.`}
      </li>
      <li className={result.hostAccess === "all" ? "is-ok" : "is-warn"}>
        {result.hostAccess === "all" ? "It can work on all sites."
          : result.hostAccess === "some" ? "Its site access is limited to some sites, so agents and Pick work only there. To change it: Details on its card in chrome://extensions → Site access → On all sites."
            : "It has no site access, so agents and Pick can't work in pages. To change it: Details on its card in chrome://extensions → Site access → On all sites."}
      </li>
      <li className={result.extension.features.includes("focus") ? "is-ok" : "is-warn"}>
        {result.extension.features.includes("focus") ? "Show tab in conversations works." : "Reload the extension to use Show tab in conversations."}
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
export function ChromeExtensionSection() {
  const id = useId();
  const { status } = useSharedChromeStatus();
  const [pkg, setPkg] = useState<ExtensionPackage | null | "failed">(null);
  const [copied, setCopied] = useState("");
  useEffect(() => {
    if (copied === "") return undefined;
    const timer = setTimeout(() => setCopied(""), 4_000);
    return () => clearTimeout(timer);
  }, [copied]);
  useEffect(() => {
    const controller = new AbortController();
    void Promise.resolve().then(() => api.browserExtensionPackage(controller.signal))
      .then(setPkg, () => { if (!controller.signal.aborted) setPkg("failed"); });
    return () => controller.abort();
  }, []);
  const build = pkg === null || pkg === "failed" ? null : pkg;
  const connected = status?.connected === true && status.extension !== null;
  const extension = connected ? status.extension : null;
  const compat = compatibility(status, build);
  const churning = useChurn(status);
  const test = useConnectionTest(extension?.connectedAt);
  const local = build?.local === true;
  const remote = build !== null && !build.local;
  const refused = !connected ? status?.refused : undefined;
  const stateLabel = status === null || pkg === null ? "Checking…"
    : connected ? compat === "older" ? "Connected · update" : "Connected"
      : refused !== undefined ? "Not connected · reload needed"
        : local && build.available ? "Waiting for Chrome…" : "Not connected";
  const stateClass = connected ? compat === "older" ? "is-warn" : "is-connected" : refused !== undefined ? "is-warn" : local && build?.available === true ? "is-waiting" : "";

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

  const steps = build === null || !local || !build.available ? null : (
    <ol className="connect-chrome-steps" aria-label="Connect Chrome on this computer">
      <Step number={1} title="Open Chrome's extensions page">
        <p>Paste this into the address bar of Chrome on this computer. (Pages can't open it for you.)</p>
        <CopyField value={EXTENSIONS_PAGE} label="the extensions page address" onCopied={setCopied} />
      </Step>
      <Step number={2} title="Turn on Developer mode">
        <p>The switch is at the top right of the extensions page. It lets Chrome load an extension from a folder.</p>
      </Step>
      <Step number={3} title="Load unpacked, and choose this folder">
        <p>Choose <b>Load unpacked</b>, then select the extension folder this console ships with:</p>
        {build.directory !== null && <CopyField value={build.directory} label="the folder path" onCopied={setCopied} />}
        <p className="connect-chrome-tip">{folderTip}</p>
        <p className="connect-chrome-tip">Then pin <b>mono-agent for Chrome</b> from the puzzle-piece menu; its icon opens this console in Chrome's side panel.</p>
      </Step>
      <Step number={4} title={build.consoleUrl === build.defaultConsoleUrl ? "Nothing to set: the address matches" : "Tell it this console's address"}>
        {build.consoleUrl === null
          ? <p className="connect-chrome-warning" role="note">This console doesn't listen on this computer's own address, so Chrome can't reach it. Start the console on <code>0.0.0.0</code> or <code>127.0.0.1</code> (the web console's host setting), then reload this page.</p>
          : build.consoleUrl === build.defaultConsoleUrl
            ? <p>The extension looks for this console at <code>{build.defaultConsoleUrl}</code>, which is where it runs.</p>
            : <>
              <p>The extension looks for <code>{build.defaultConsoleUrl}</code>; this console runs on another port. On its card choose <b>Details</b> → <b>Extension options</b>, enter this address and choose <b>Save</b>:</p>
              <CopyField value={build.consoleUrl} label="the console address" onCopied={setCopied} />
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
    problems.push({ key: "refused", text: <>An extension (version {refused.version}) tried to connect at {timeOf(refused.at)} but speaks protocol {String(refused.protocol)}, and this console speaks protocol 1. Remove it in <code>chrome://extensions</code> and Load unpacked the folder {local ? "in the steps below" : "this page shows on the console's computer"}.</> });
  }
  if (connected && compat === "older") {
    problems.push({ key: "older", text: <>Chrome runs version {extension!.version}; this console ships {build!.version}. Press ↻ on the extension's card in <code>chrome://extensions</code>. If Chrome says the folder is missing (an update moved it), Remove the extension and Load unpacked the folder {local ? "in the set-up steps below" : "this page shows on the console's computer"}.</> });
  }
  if (connected && !(extension!.features ?? []).includes("focus")) {
    problems.push({ key: "features", text: <>This copy of the extension predates Show tab and the connection test. Reload it (↻ on its card) to get them.</> });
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
          <span className="settings-row-note">{compat === "current" ? "Up to date with this console."
            : compat === "older" ? `Older than the version this console ships (${build!.version}).`
              : compat === "newer" ? `Newer than this console's copy (${build!.version}); it works while both speak protocol ${String(extension!.protocol)}.`
                : "Connected to this console."}</span></span>
        {!remote && <button type="button" className="settings-button" disabled={test.busy || !(extension!.features ?? []).includes("probe")}
          title={(extension!.features ?? []).includes("probe") ? undefined : "Reload the extension to use the test"} onClick={test.run}>{test.busy ? "Testing…" : "Test connection"}</button>}
      </div>}
    </div>
    {connected && (test.result !== null || test.error !== null) && <div className="connect-chrome-test" aria-live="polite">
      {test.error !== null && <p className="connect-chrome-warning" role="alert">{test.error}</p>}
      {test.result !== null && <TestResultList result={test.result} pkg={build} />}
    </div>}
    {problems.length > 0 && <section className="connect-chrome-problems" aria-labelledby={`${id}-problems`}>
      <h3 className="dashboard-section-label" id={`${id}-problems`}>Needs attention</h3>
      <ul>{problems.map((problem) => <li key={problem.key}>{problem.text}</li>)}</ul>
    </section>}
    {pkg === "failed" && <p className="settings-row-note">Couldn't read this console's extension build. Reload the page to try again.</p>}
    {build !== null && !build.available && <p className="settings-row-note">This console has no extension build. It comes with the published console; a console run from source includes it after <code>pnpm run build</code>.</p>}
    {remote && <section className="connect-chrome-remote" aria-labelledby={`${id}-remote`}>
      <h3 className="dashboard-section-label" id={`${id}-remote`}>{connected ? "On the console's computer" : "Set up on the console's computer"}</h3>
      {connected
        ? <p>Chrome on the computer that runs this console is connected. Set-up and the connection test are in this same Settings page there.</p>
        : <p>Chrome can connect only on the computer that runs this console. Open <b>Settings → Console → Chrome extension</b> there, in Chrome, to connect it. This page shows when it connects.</p>}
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
      <p className="settings-row-note">It connects only to this console, at an address on this computer.</p>
    </details>}
    {local && build?.available === true && <details className="connect-chrome-disclosure">
      <summary>Troubleshooting</summary>
      <ul className="connect-chrome-troubleshooting">
        <li><b>It stays on “Waiting for Chrome…”.</b> Check that Chrome is open on this computer, Developer mode is on, and the extension is turned on in <code>chrome://extensions</code>. Then open its options and choose <b>Reconnect</b>.</li>
        <li><b>Its options say it can't reach the console.</b> The address there must be {build.consoleUrl === null ? "an address on this computer" : <code>{build.consoleUrl}</code>}. An address of another device never works: Chrome connects only on the console's own computer.</li>
        <li><b>It connected, then dropped.</b> Chrome may have closed or stopped the extension; open Chrome or choose <b>Reconnect</b> in its options. It reconnects by itself while the console runs.</li>
        <li><b>“Folder missing” after an update.</b> Remove the extension and Load unpacked the folder in the set-up steps again.</li>
        <li><b>Its card shows Errors.</b> Press ↻ to reload it. If the errors stay, Remove it and load the folder again.</li>
      </ul>
    </details>}
    <p className="settings-field-note connect-chrome-copied" role="status">{copied}</p>
  </>;
}
