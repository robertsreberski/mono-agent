import { Menu } from "@base-ui/react/menu";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { useConsoleStore } from "../console-store";
import { Icon } from "./Icon";

/**
 * + menu: one compact "Agent access" entry that expands to what the agent may
 * start itself, when it needs it, for new messages in this chat. Checked is
 * the neutral default; unchecking is an explicit Off, settable directly. It is
 * a preference, not readiness: the console still decides per message (the
 * desktop needs setup; Chrome needs a compatible connection), and nothing starts until the agent uses it. Hidden for a capability
 * the user selected manually (that choice wins).
 */
export function useAgentEntryMenu(settled: boolean) {
  const store = useConsoleStore();
  const browser = store.browserChoice;
  const computer = store.computerChoice;
  const agent = store.selectedAgent;
  const available = settled && store.agentEntrySupported && !!agent && !store.selectedThread?.trigger && !store.selectedThread?.archivedAt
    && !store.selectionLoading && !store.selectionError;
  const showBrowser = available && !!browser;
  const showComputer = available && !!computer && computer.state !== "on" && agent?.computerUse?.configured === true;
  if (!showBrowser && !showComputer) return null;
  return <AgentEntryMenu
    queueOff={store.bootstrap?.browserExtension?.chromeEntryVersion === 1}
    chrome={store.bootstrap?.browserExtension?.chromeEntryVersion === 1 && agent?.chromeEntry?.version === 1}
    browser={showBrowser ? { on: browser.neutral, set: (on) => { if (on) browser.allowAgent(); else browser.choose("off"); } } : undefined}
    computer={showComputer ? { on: computer!.state === "default", set: (on) => { if (on) computer!.reset(); else computer!.choose(false); } } : undefined} />;
}

type Toggle = { readonly on: boolean; readonly set: (on: boolean) => void };

function AgentEntryMenu({ browser, computer, chrome, queueOff }: { chrome: boolean; queueOff: boolean; browser?: Toggle | undefined; computer?: Toggle | undefined }) {
  const [expanded, setExpanded] = useState(false);
  const panel = useId();
  const note = useId();
  const off = [browser && !browser.on ? "browser" : undefined, computer && !computer.on ? "computer" : undefined].filter(Boolean);
  return <>
    <Menu.Item className="menu-item agent-entry-toggle" aria-expanded={expanded} aria-controls={expanded ? panel : undefined}
      closeOnClick={false} onClick={() => setExpanded(!expanded)}>
      <Icon name="chevron-down" size={16} />Agent access
      {off.length > 0 && <span className="agent-entry-summary">{off.length === 2 ? "Off" : `${off[0] === "browser" ? "Browser" : "Computer"} off`}</span>}
    </Menu.Item>
    {expanded && <div id={panel} className="browser-choice-detail agent-entry-detail" role="group" aria-label="What the agent may start when it needs it" aria-describedby={note}>
      {browser && <Menu.CheckboxItem className="menu-item browser-action agent-entry-item" checked={browser.on} closeOnClick={false}
        onCheckedChange={checked => browser.set(checked)}>
        <Icon name="globe" size={16} />Browser
        <Menu.CheckboxItemIndicator className="menu-check"><Icon name="check" size={16} /></Menu.CheckboxItemIndicator>
      </Menu.CheckboxItem>}
      {computer && <Menu.CheckboxItem className="menu-item browser-action agent-entry-item" checked={computer.on} closeOnClick={false}
        onCheckedChange={checked => computer.set(checked)}>
        <Icon name="desktop" size={16} />This computer
        <Menu.CheckboxItemIndicator className="menu-check"><Icon name="check" size={16} /></Menu.CheckboxItemIndicator>
      </Menu.CheckboxItem>}
      <p className="attachment-menu-reason" id={note}>The agent can start checked tools when needed.{browser && (chrome
        ? " Connected Chrome can use your sign-ins in this chat’s tab group. A separate browser has no sign-ins."
        : " Only a separate browser without sign-ins is available.")}{browser && (queueOff
          ? " Browser off stops agent-started browsing now, for queued messages and for future sends here."
          : " Browser off stops agent-started browsing now and for future sends here.")}</p>
    </div>}
  </>;
}

/**
 * What the agent itself started in the open conversation's running response,
 * from the console's live projection only. Stop revokes that capability for
 * the rest of the response: the next action is refused; one already running
 * finishes. Stopping the whole response stays the composer's Stop.
 */
export function AgentAccessRow() {
  const store = useConsoleStore();
  const thread = store.selectedThread;
  const access = store.connection === "live" ? store.agentAccess?.(thread) : undefined;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const turnId = access?.turnId;
  const key = thread && turnId ? `${thread.id}\u0000${turnId}` : undefined;
  // A Stop's late answer only speaks for the chat and response it was sent for.
  const current = useRef(key);
  useLayoutEffect(() => { current.current = key; setPending(false); setError(undefined); }, [key]);
  if (!thread || !access?.computer) return null;
  const stop = () => {
    const sentFor = key;
    setPending(true);
    setError(undefined);
    void store.stopAgentAccess(thread.id, access.turnId, "computer").catch(() => {
      if (current.current === sentFor) setError("Couldn’t confirm the stop. Try again, or stop the response.");
    }).finally(() => { if (current.current === sentFor) setPending(false); });
  };
  return <div className="agent-access-row" role="group" aria-label="Started by the agent">
    <div className={`agent-access is-${access.computer.state}`}>
      <Icon name="desktop" size={14} />
      <span role="status">{access.computer.state === "starting" ? "Agent is starting desktop control…" : "Agent is using this computer"}</span>
      <button type="button" className="agent-access-stop" aria-label="Stop the agent’s desktop control for this response" disabled={pending}
        title="Stops before the agent’s next action; an action already running finishes."
        onClick={stop}>{pending ? "Stopping…" : "Stop"}</button>
    </div>
    {error && <span role="alert" className="agent-access-error">{error}</span>}
  </div>;
}
