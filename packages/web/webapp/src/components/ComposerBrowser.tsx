import { Menu } from "@base-ui/react/menu";
import { useAssistantRuntime } from "@assistant-ui/react";
import { useContext, useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { api, ApiError } from "../api";
import { BrowserSendContext, type BrowserMode } from "../browser-choice";
import { useConsoleStore } from "../console-store";
import { useSharedChromeStatus } from "../shared-chrome";
import { Icon } from "./Icon";

type ChromeStatus = ReturnType<typeof useSharedChromeStatus>["status"];
const interrupted = "Not sent. Browser access changed. Review your draft and send again.";

function connectionProblem(status: ChromeStatus, failed: boolean) {
  if (!status) return failed ? "Chrome status unavailable" : "Checking Chrome…";
  if (status.connected !== true) return status.refused ? "Update the Chrome extension" : "Chrome disconnected";
  const extension = status.extension;
  if (!extension || typeof extension.protocol !== "number") return "Chrome status unavailable";
  if (extension.protocol !== 1) return "Update the Chrome extension";
  if (typeof extension.connectedAt !== "string" || !Number.isFinite(Date.parse(extension.connectedAt))
    || typeof extension.version !== "string" || !extension.version.trim()) return "Chrome status unavailable";
}

/** Only already advertised facts. Checking the CLI stays an explicit action. */
function agentProblem(store: ReturnType<typeof useConsoleStore>) {
  const agent = store.selectedAgent;
  const support = store.bootstrap?.browserExtension;
  if (store.connection !== "live") return "Console disconnected";
  if (agent?.status !== "online" || agent.sourceId !== store.selectedAgentId) return "Agent offline";
  if (support?.composerSubmissionVersion !== 1 || support.agentCheckVersion !== 1) return "Update the console";
  if (typeof agent.browserIntentInstance !== "string" || !agent.browserIntentInstance.trim()
    || typeof agent.browserCheckInstance !== "string" || !agent.browserCheckInstance.trim()) return "Reconnect or update the agent";
}

/** A successful check is only an optimization. Admission always rechecks the
 * actual agent, execution boundary and Chrome generation for this message. */
export async function checkBrowserSend(store: ReturnType<typeof useConsoleStore>, mode: BrowserMode,
  signal: AbortSignal, previous?: { key: string; until: number },
  verifyConnection?: (status: NonNullable<ChromeStatus>) => void) {
  const agent = store.selectedAgent;
  if (store.bootstrap?.browserExtension?.composerSubmissionVersion !== 1) throw new Error("Update the console and reload before sending.");
  if (!agent?.browserIntentInstance || agent.status !== "online" || store.connection !== "live") {
    throw new Error("Can’t confirm browser access. Reconnect or update the agent.");
  }
  if (store.selectedThread?.trigger || store.selectedThread?.archivedAt) throw new Error("Browser access isn’t available in this conversation.");
  let chrome: string | undefined;
  if (mode === "shared") {
    const status = await api.browserStatus(signal);
    if (!status?.extension || connectionProblem(status, false)) throw new Error("Connect Chrome, or turn off Use Chrome to send without it.");
    signal.throwIfAborted();
    verifyConnection?.(status);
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
  const trigger = useRef<HTMLButtonElement>(null);
  const [problem, setProblem] = useState<string>();
  const [checking, setChecking] = useState(false);
  const active = useRef<AbortController | null>(null);
  const cache = useRef<{ key: string; until: number } | undefined>(undefined);
  const canSend = useRef(sendable);
  canSend.current = sendable;
  const visible = !!choice && !!store.selectedAgent && !store.selectedThread?.trigger && !store.selectedThread?.archivedAt
    && !store.selectionLoading && !store.selectionError && settled;
  const [menuOpen, setMenuOpen] = useState(false);
  const pendingPanel = visible && choice.pendingPanel;
  const watching = visible && store.connection === "live" && (menuOpen || pendingPanel || mode === "shared");
  const { status, failed, current, retry, apply } = useSharedChromeStatus(watching);
  const onOpenChange = (open: boolean) => {
    // A verified panel or an active Send already owns a fresh status read.
    // Starting another one would invalidate that check just by opening +.
    if (open && watching && !pendingPanel && !active.current) retry();
    setMenuOpen(open);
  };
  const agentReason = visible ? agentProblem(store) : undefined;
  const reason = store.connection !== "live" ? agentReason : connectionProblem(status, failed) ?? agentReason;
  const loss = mode === "shared" ? reason : mode === "isolated" ? agentReason : undefined;
  const blocked = pendingPanel || (mode !== "off" && (!visible || !!loss));
  const connection = mode === "shared" ? status?.extension?.connectedAt : undefined;
  useLayoutEffect(() => {
    if (pendingPanel && watching && (failed || status) && current() === status) choice.settlePanel(!reason);
  }, [choice, current, failed, pendingPanel, reason, status, watching]);
  useLayoutEffect(() => {
    setChecking(false);
    setProblem(undefined);
    return () => { active.current?.abort(); active.current = null; cache.current = undefined; };
  }, [mode, store.selectedAgentId, store.selectedThreadId, store.selectionGeneration]);
  // Invalidate a preflight, not its explanation. A reconnect (or the next
  // status read) must not clear the warning before another explicit Send.
  useLayoutEffect(() => {
    cache.current = undefined;
    if (!active.current) return;
    active.current.abort();
    active.current = null;
    setChecking(false);
    setProblem(interrupted);
  }, [visible, loss, connection, store.connection,
    store.selectedAgent?.browserCheckInstance, store.selectedAgent?.browserIntentInstance, store.conversationVisible,
    store.bootstrap?.browserExtension?.composerSubmissionVersion, store.bootstrap?.browserExtension?.agentCheckVersion,
    store.computerChoice?.on, store.selectedAgent?.computerUse?.configured]);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    if (active.current || !settled || blocked) { event.preventDefault(); return; }
    if (mode === "shared" && current() !== status) {
      event.preventDefault();
      setProblem(interrupted);
      return;
    }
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
    void checkBrowserSend(store, mode, signal, cache.current, next => {
      // The Send read can see a replacement before the stream does. Do not
      // accept a different Chrome or overwrite a still newer push.
      if (next.extension?.connectedAt === connection) return;
      if (current() === status) apply(next);
      throw new Error(interrupted);
    }).then(result => {
      signal.throwIfAborted();
      if (mode === "shared" && (connectionProblem(current(), false) || current()?.extension?.connectedAt !== connection)) {
        throw new Error(interrupted);
      }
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
  const choose = (next: BrowserMode) => {
    if (next === "shared" && (reason || current() !== status)) return;
    if (next === "isolated" && agentReason) return;
    active.current?.abort();
    active.current = null;
    choice.choose(next);
  };
  const menu = visible && <BrowserMenu mode={mode} choose={choose} status={status} reason={reason}
    agentReason={agentReason} threadId={store.selectedThreadId} openSettings={openSettings} />;
  const label = mode === "shared" ? "Use Browser" : "Isolated";
  const turnOff = () => {
    choose("off");
    trigger.current?.focus({ preventScroll: true });
  };
  const indicator = visible && mode !== "off" && <div className="browser-choice-row">
    <button type="button" className="browser-indicator"
      aria-label={mode === "shared" ? `${label} — turn off Chrome for new messages` : "Turn off isolated browser for new messages"}
      title="Turn off for new messages" onClick={turnOff}>{label}<Icon name="close" size={13} /></button>
    {loss && <span role="status">{loss}</span>}
  </div>;
  const feedback = pendingPanel ? <div className="composer-browser browser-pending">
    <span role="status">{store.connection === "live" ? "Checking Chrome before you send…" : "Waiting for the console to check Chrome…"}</span>
    <button type="button" onClick={turnOff}>Continue without Chrome</button>
  </div> : visible && (checking || problem) && <div className="composer-browser">
    {checking && <span role="status">Checking browser tools…</span>}
    {problem && <div role="alert">{problem} {openSettings && <button type="button" onClick={openSettings}>Chrome settings</button>}</div>}
  </div>;
  return { trigger, menu, onOpenChange, indicator, feedback, submit, checking, blocked };
}

function BrowserMenu({ mode, choose, status, reason, agentReason, threadId, openSettings }: {
  mode: BrowserMode; choose: (next: BrowserMode) => void; status: ChromeStatus;
  reason?: string; agentReason?: string; threadId: string | null; openSettings?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const panel = useId();
  const description = useId();
  const isolated = useId();
  const group = status?.groups.find(item => item.threadId === threadId);
  return <>
    <Menu.CheckboxItem className="menu-item browser-action" checked={mode === "shared"} closeOnClick
      disabled={!!reason && mode !== "shared"} aria-describedby={reason ? description : undefined}
      onCheckedChange={checked => choose(checked ? "shared" : "off")}>
      <Icon name="globe" size={16} />Use Chrome
      <Menu.CheckboxItemIndicator className="menu-check"><Icon name="check" size={16} /></Menu.CheckboxItemIndicator>
    </Menu.CheckboxItem>
    {reason && <p className="attachment-menu-reason browser-reason" role="status" id={description}>{reason}</p>}
    <Menu.Item className="menu-item" aria-expanded={expanded} aria-controls={expanded ? panel : undefined}
      closeOnClick={false} onClick={() => setExpanded(!expanded)}>
      <Icon name="chevron-down" size={16} />Browser options
    </Menu.Item>
    {expanded && <div id={panel} className="browser-choice-detail">
      {!connectionProblem(status, false) && <p className="attachment-menu-reason">
        <strong>Chrome connected · {group?.tabCount ?? 0} {group?.tabCount === 1 ? "tab" : "tabs"} · {group?.sharedTabCount ?? 0} shared by you</strong>
      </p>}
      <p className="attachment-menu-reason">Chrome uses your logins. Share a tab separately in the panel.</p>
      <Menu.CheckboxItem className="menu-item browser-action" checked={mode === "isolated"} closeOnClick
        disabled={!!agentReason && mode !== "isolated"} aria-describedby={isolated}
        onCheckedChange={checked => choose(checked ? "isolated" : "off")}>
        <Icon name="eye-off" size={16} />Use isolated browser
        <Menu.CheckboxItemIndicator className="menu-check"><Icon name="check" size={16} /></Menu.CheckboxItemIndicator>
      </Menu.CheckboxItem>
      <p className="attachment-menu-reason" id={isolated}>A fresh browser on the agent’s computer, without your Chrome logins.{agentReason && ` ${agentReason}.`}</p>
      {openSettings && <Menu.Item className="menu-item" onClick={openSettings}><Icon name="settings" size={16} />Chrome settings</Menu.Item>}
    </div>}
  </>;
}
