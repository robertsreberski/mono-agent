import { useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "../../api";
import type { AgentSummary } from "../../types";

type Report = import("../../../../src/contracts.js").WebBrowserReadiness;

// Fixed operator instructions, never constructed from a response, agent name,
// user configuration or browser platform (which may differ from the agent's).
export const BROWSER_SETUP = `(
  set -eu
  umask 077
  target=$(node -p 'process.platform + (process.platform === "linux" && !process.report.getReport().header.glibcVersionRuntime ? "-musl" : "") + "-" + process.arch')
  case "$target" in
    darwin-arm64|darwin-x64|linux-arm64|linux-x64|linux-musl-arm64|linux-musl-x64) ;;
    *) echo "Unsupported platform"; exit 1 ;;
  esac
  prefix="$HOME/.local/mono-agent-browser/0.33.1"
  mkdir -p "$HOME/.local/mono-agent-browser"
  mkdir "$prefix"
  npm install --prefix "$prefix" --global=false --ignore-scripts --no-save --no-audit --no-fund agent-browser@0.33.1
  bin="$prefix/node_modules/agent-browser/bin/agent-browser-$target"
  chmod u+x "$bin"
  test "$("$bin" --version)" = "agent-browser 0.33.1"
  echo "$bin"
)`;

function describe({ policy, sandbox, cli }: Report): string {
  if (!policy.browser || !policy.commands) return "Browser not allowed. The Browser tool requires both Browser and either Bash or Exec. Ask the agent owner to review tool policy.";
  if (sandbox.state === "unavailable") return "Sandbox unavailable. Check the agent’s sandbox and private temporary directory.";
  switch (cli.state) {
    case "old": return `agent-browser ${cli.version} is too old. Use 0.33.1 or later in the 0.x series.`;
    case "missing": return "Can’t find agent-browser. Check the configured command or the agent service’s PATH.";
    case "busy": return "Another check just started. Wait a moment and try again.";
    case "failed": return "Couldn’t run the configured command. Check the executable, ownership, permissions and service PATH.";
    case "timeout": return "Check timed out. Check the agent service and try again.";
    case "unsupported": return "A supervised CLI check isn’t supported on this agent platform.";
    case "unverified": return "Couldn’t verify a stable agent-browser 0.x version.";
    case "compatible": {
      const version = `agent-browser ${cli.version}`;
      if (!sandbox.sharedLoopback) return `${version} · Sandbox blocks the local Chrome relay.`;
      if (sandbox.state === "native" || sandbox.state === "off") return `Agent prerequisites passed · ${version}. This doesn’t test access to any page.`;
    }
  }
  return "Couldn’t verify the agent. Try again.";
}

type State = "Not checked" | "Checking…" | "Check expired" | "Couldn’t check. Try again." | Report;

/** Keyed by the Settings target and both live connections. Never probe on mount. */
function useBrowserReadiness(source: string | undefined, instance: string | undefined) {
  const active = useRef<AbortController | null>(null);
  const [state, setState] = useState<State>("Not checked");
  useEffect(() => () => { active.current?.abort(); }, []);
  useEffect(() => {
    if (typeof state === "string" || state.cli.state !== "compatible") return;
    const timer = setTimeout(() => setState("Check expired"), 60_000);
    return () => clearTimeout(timer);
  }, [state]);
  const run = async () => {
    if (!source || !instance || active.current) return;
    const owner = new AbortController();
    active.current = owner;
    setState("Checking…");
    const signal = AbortSignal.any([owner.signal, AbortSignal.timeout(9_000)]);
    try {
      const result = await api.browserReadiness(source, instance, signal);
      signal.throwIfAborted();
      setState(result.version === 1 && result.cli && result.sandbox && result.policy ? result : "Couldn’t check. Try again.");
    } catch {
      if (!owner.signal.aborted) setState("Couldn’t check. Try again.");
    } finally { active.current = null; }
  };
  return { state, run };
}

export function BrowserAgentCheck({ agent, local, live, supported, command }: {
  readonly agent: AgentSummary | null;
  readonly local: boolean | undefined;
  readonly live: boolean;
  readonly supported: boolean;
  readonly command: ReactNode;
}) {
  const reason = !agent ? "Select an agent in Settings to check its browser tools."
    : local === false ? "Check the agent from this page on the console’s computer."
    : local === undefined ? "Waiting to verify this computer."
    : agent.status !== "online" ? "Agent offline or unreachable. Reconnect and check again."
    : !live ? "Waiting for a live console connection."
    : !supported ? "Update the console and reload to check the agent."
    : !agent.browserCheckInstance ? "Can’t verify this agent. Check the loopback connection or update and restart the agent." : null;
  const { state, run } = useBrowserReadiness(agent?.sourceId, agent?.browserCheckInstance);
  const report = typeof state === "string" ? null : state;
  const setup = report && ["missing", "failed", "old", "unverified"].includes(report.cli.state);
  return <section className="browser-agent-check" aria-label="Agent prerequisites">
    <div className="settings-group">
      <div className="settings-row connect-chrome-summary">
        <span className="settings-row-copy">
          <span className="settings-row-title">Browser tools{agent && ` · ${agent.label}`}</span>
          <span className="settings-row-note" role="status">{reason ?? (typeof state === "string" ? state : describe(state))}</span>
          {!reason && <span className="settings-row-note">Checks policy and runs this agent’s configured browser command with <code>--version</code> only. No tabs or installs.</span>}
          {report && (!report.policy.handoff || !report.policy.status) && <span className="settings-row-note">
            Not allowed: {[!report.policy.status && "BrowserStatus", !report.policy.handoff && "BrowserHandoff"].filter(Boolean).join(", ")}.
          </span>}
        </span>
        {!reason && <button className="settings-button" type="button" disabled={state === "Checking…"} onClick={() => void run()}>
          {state === "Not checked" ? "Check agent" : state === "Checking…" ? "Checking…" : "Check again"}
        </button>}
      </div>
    </div>
    {setup && <details className="connect-chrome-disclosure">
      <summary>Set up on the agent computer</summary>
      <ol className="connect-chrome-remote-steps connect-chrome-remote">
        <li>Prefer a compatible executable already available to the agent. Otherwise, on macOS or Linux (arm64 or x64, Node 24+), run this as the agent account from a trusted directory outside its workspace. It installs the pinned CLI in a new private folder, not Chromium. If the folder exists or the check fails, stop and inspect it.</li>
        <li>Copy and run this command in a POSIX shell:{command}</li>
        <li>Set <code>tools.web.fetch.browserCommand</code> in the agent’s local configuration to the absolute path printed after success. This also selects the executable for WebFetch if rendering is enabled. No need to enable rendering.</li>
        <li>Validate the configuration, restart the agent if its configuration or service PATH changed, then choose <b>Check again</b>.</li>
      </ol>
    </details>}
  </section>;
}
