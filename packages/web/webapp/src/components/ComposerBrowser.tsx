import { useAssistantRuntime } from "@assistant-ui/react";
import { useContext, useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { api, ApiError } from "../api";
import { BrowserSendContext, type BrowserMode } from "../browser-choice";
import { useConsoleStore } from "../console-store";
import { useSharedChromeStatus } from "../shared-chrome";
import { Icon } from "./Icon";

/** A successful check is only an optimization. Admission always rechecks the
 * actual agent, execution boundary and Chrome generation for this message. */
export async function checkBrowserSend(store: ReturnType<typeof useConsoleStore>, mode: BrowserMode,
  signal: AbortSignal, previous?: { key: string; until: number }) {
  const agent = store.selectedAgent;
  if (store.bootstrap?.browserExtension?.composerSubmissionVersion !== 1) throw new Error("Update the console and reload before sending.");
  if (!agent?.browserIntentInstance || agent.status !== "online" || store.connection !== "live") {
    throw new Error("Can’t confirm browser access. Reconnect or update the agent.");
  }
  if (store.selectedThread?.trigger || store.selectedThread?.archivedAt) throw new Error("Browser access isn’t available in this conversation.");
  let chrome: string | undefined;
  if (mode === "shared") {
    const status = await api.browserStatus(signal);
    if (!status?.connected || status.extension?.protocol !== 1) throw new Error("Connect Chrome, or turn off Use Chrome to send without it.");
    chrome = status.extension.connectedAt;
  }
  signal.throwIfAborted();
  const key = JSON.stringify([mode, agent.sourceId, agent.browserIntentInstance, agent.browserCheckInstance, chrome]);
  if (previous?.key === key && previous.until > performance.now()) return previous;
  if (store.bootstrap.browserExtension.agentCheckVersion !== 1 || !agent.browserCheckInstance) {
    throw new Error("Update the agent and console to check browser tools.");
  }
  const report = await api.browserReadiness(agent.sourceId, agent.browserCheckInstance, signal).catch(error => {
    // Remote viewers cannot run the local Settings probe. The positive route
    // still independently checks the exact agent before inference.
    if (error instanceof ApiError && error.status === 403 && error.code === "local_only") return "remote" as const;
    throw new Error("Can’t check browser tools. Check the agent in Chrome settings.");
  });
  signal.throwIfAborted();
  if (report === "remote") return undefined;
  if (report.version !== 1 || !report.policy?.browser || !report.policy.commands) throw new Error("Browser tools aren’t allowed. Review the agent’s tool policy.");
  if (report.cli?.state === "busy") throw new Error("Another browser check just started. Try again in a moment.");
  if (report.cli?.state !== "compatible") throw new Error("Check agent-browser setup in Chrome settings.");
  if (!["off", "native"].includes(report.sandbox.state) || !(mode === "shared" ? report.sandbox.sharedLoopback : report.sandbox.isolatedNetwork)) {
    throw new Error("The agent’s sandbox doesn’t allow this browser mode.");
  }
  return { key, until: performance.now() + 60_000 };
}

/** Intercept the form before assistant-ui clears text, quote and pending files.
 * Both the button and the keyboard shortcut use this exact form. */
export function useComposerBrowser(settled: boolean, sendable: boolean, openSettings?: () => void) {
  const store = useConsoleStore();
  const runtime = useAssistantRuntime().thread.composer;
  const capture = useContext(BrowserSendContext);
  const choice = store.browserChoice;
  const mode = choice?.mode ?? "off";
  const panel = useId();
  const options = useRef<HTMLButtonElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [checking, setChecking] = useState(false);
  const active = useRef<AbortController | null>(null);
  const cache = useRef<{ key: string; until: number } | undefined>(undefined);
  const canSend = useRef(sendable);
  canSend.current = sendable;
  const visible = !!choice && store.connection === "live" && !!store.selectedAgent && !store.selectedThread?.trigger && !store.selectedThread?.archivedAt
    && !store.selectionLoading && !store.selectionError && settled;
  useLayoutEffect(() => {
    setChecking(false);
    setProblem(undefined);
    return () => { active.current?.abort(); active.current = null; cache.current = undefined; };
  }, [visible, mode, store.selectedAgentId, store.selectedThreadId, store.selectionGeneration, store.connection,
    store.selectedAgent?.browserCheckInstance, store.selectedAgent?.browserIntentInstance, store.conversationVisible,
    store.bootstrap?.browserExtension?.composerSubmissionVersion, store.bootstrap?.browserExtension?.agentCheckVersion]);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    if (active.current || !settled || (mode !== "off" && !visible)) { event.preventDefault(); return; }
    if (mode === "off") {
      if (capture && !capture(store, runtime.getState())) event.preventDefault();
      return;
    }
    event.preventDefault();
    const form = event.currentTarget;
    const before = runtime.getState();
    const owner = new AbortController();
    active.current = owner;
    setChecking(true);
    setProblem(undefined);
    const signal = AbortSignal.any([owner.signal, AbortSignal.timeout(10_000)]);
    void checkBrowserSend(store, mode, signal, cache.current).then(result => {
      signal.throwIfAborted();
      cache.current = result;
      const after = runtime.getState();
      if (!form.isConnected || after.text !== before.text || after.quote !== before.quote
        || after.attachments.length !== before.attachments.length || after.attachments.some((file, index) => file.id !== before.attachments[index]?.id)) {
        throw new Error("Your draft changed. Review it and send again.");
      }
      active.current = null;
      setChecking(false);
      if (!canSend.current || !after.canSend || !capture?.(store, after)) throw new Error("Review the draft and send again.");
      runtime.send();
    }).catch(error => {
      if (owner.signal.aborted) return;
      active.current = null;
      setChecking(false);
      setProblem(signal.aborted ? "Browser check timed out. Try again." : error instanceof Error ? error.message : "Couldn’t check the browser.");
    });
  };
  const close = () => { setExpanded(false); options.current?.focus(); };
  const choose = (next: BrowserMode) => { active.current?.abort(); active.current = null; choice.choose(next); };
  const control = visible && <div className="composer-browser" onKeyDown={event => {
    if (expanded && event.key === "Escape") { event.stopPropagation(); close(); }
  }}>
    <div className="browser-choice-row">
      <button type="button" className="browser-toggle" aria-pressed={mode === "shared"} aria-label="Use Chrome"
        onClick={() => choose(mode === "shared" ? "off" : "shared")}>
        <Icon name={mode === "shared" ? "check" : "globe"} size={14} />Use Chrome <span>{mode === "shared" ? "On" : "Off"}</span>
      </button>
      {mode === "isolated" && <button type="button" className="browser-toggle" aria-pressed="true" onClick={() => choose("off")} aria-label="Turn off isolated browser">Isolated ×</button>}
      <button type="button" ref={options} className="browser-options" aria-controls={panel} aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>Browser options <Icon name="chevron-down" size={12} /></button>
    </div>
    {checking && <span role="status">Checking browser tools…</span>}
    {problem && <div role="alert">{problem} {openSettings && <button type="button" onClick={openSettings}>Chrome settings</button>}</div>}
    {expanded && <div id={panel} className="browser-choice-detail">
      <BrowserDetail threadId={store.selectedThreadId} />
      <p>Use Chrome lets the agent work with your logins for messages sent here in this window. To share the current tab, use Share in the Chrome panel.</p>
      <button type="button" aria-pressed={mode === "isolated"} onClick={() => choose(mode === "isolated" ? "off" : "isolated")}>Use isolated browser</button> · No Chrome logins. Requires agent setup.
      {openSettings && <div><button type="button" onClick={openSettings}>Chrome settings</button></div>}
    </div>}
  </div>;
  return { control, submit, checking };
}

function BrowserDetail({ threadId }: { threadId: string | null }) {
  const { status, failed } = useSharedChromeStatus();
  const group = status?.groups.find(item => item.threadId === threadId);
  return <strong>{failed ? "Chrome status unavailable" : !status ? "Checking connection…" : !status.connected ? "Chrome disconnected"
    : `Chrome connected · ${group?.tabCount ?? 0} ${group?.tabCount === 1 ? "tab" : "tabs"} · ${group?.sharedTabCount ?? 0} shared by you`}</strong>;
}
