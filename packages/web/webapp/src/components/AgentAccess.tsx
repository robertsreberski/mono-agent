import { Menu } from "@base-ui/react/menu";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { useConsoleStore } from "../console-store";
import { Icon } from "./Icon";

/**
 * + menu: one compact "Agent access" entry that expands to what the agent may
 * start itself, when it needs it, for new messages in this chat. Checked is
 * the neutral default; unchecking is an explicit Off, settable directly. It is
 * a preference, not readiness: the console still decides per message (the
 * desktop needs setup; the isolated browser needs this console to be able to
 * run it), and nothing starts until the agent uses it. Hidden for a capability
 * the user selected manually (that choice wins).
 */
export function useAgentEntryMenu(settled: boolean) {
  const store = useConsoleStore();
  const browser = store.browserChoice;
  const computer = store.computerChoice;
  const agent = store.selectedAgent;
  const available = settled && store.agentEntrySupported && !!agent && !store.selectedThread?.trigger && !store.selectedThread?.archivedAt
    && !store.selectionLoading && !store.selectionError;
  const showBrowser = available && !!browser && browser.mode === "off" && !browser.pendingPanel;
  const showComputer = available && !!computer && computer.state !== "on" && agent?.computerUse?.configured === true;
  if (!showBrowser && !showComputer) return null;
  return <AgentEntryMenu
    browser={showBrowser ? { on: browser!.neutral, set: (on) => { if (on) browser!.allowAgent(); else browser!.choose("off"); } } : undefined}
    computer={showComputer ? { on: computer!.state === "default", set: (on) => { if (on) computer!.reset(); else computer!.choose(false); } } : undefined} />;
}

type Toggle = { readonly on: boolean; readonly set: (on: boolean) => void };

function AgentEntryMenu({ browser, computer }: { browser?: Toggle | undefined; computer?: Toggle | undefined }) {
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
        <Icon name="eye-off" size={16} />Isolated browser
        <Menu.CheckboxItemIndicator className="menu-check"><Icon name="check" size={16} /></Menu.CheckboxItemIndicator>
      </Menu.CheckboxItem>}
      {computer && <Menu.CheckboxItem className="menu-item browser-action agent-entry-item" checked={computer.on} closeOnClick={false}
        onCheckedChange={checked => computer.set(checked)}>
        <Icon name="desktop" size={16} />This computer
        <Menu.CheckboxItemIndicator className="menu-check"><Icon name="check" size={16} /></Menu.CheckboxItemIndicator>
      </Menu.CheckboxItem>}
      <p className="attachment-menu-reason" id={note}>Only if needed and available. Never your Chrome or its logins. You’ll see it and can stop it.</p>
    </div>}
  </>;
}

type Capability = "browser" | "computer";
const LABELS: Record<Capability, { readonly starting: string; readonly active: string; readonly stop: string }> = {
  browser: { starting: "Agent is starting an isolated browser", active: "Agent is using an isolated browser", stop: "Stop the agent’s isolated browser for this response" },
  computer: { starting: "Agent is starting desktop control", active: "Agent is using this computer", stop: "Stop the agent’s desktop control for this response" },
};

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
  const [pending, setPending] = useState<Capability>();
  const [error, setError] = useState<string>();
  const turnId = access?.turnId;
  const key = thread && turnId ? `${thread.id}\u0000${turnId}` : undefined;
  // A Stop's late answer only speaks for the chat and response it was sent for.
  const current = useRef(key);
  useLayoutEffect(() => { current.current = key; setPending(undefined); setError(undefined); }, [key]);
  if (!thread || !access) return null;
  const stop = (capability: Capability) => {
    const sentFor = key;
    setPending(capability);
    setError(undefined);
    void store.stopAgentAccess(thread.id, access.turnId, capability).catch(() => {
      if (current.current === sentFor) setError("Couldn’t confirm the stop. Try again, or stop the response.");
    }).finally(() => { if (current.current === sentFor) setPending(undefined); });
  };
  return <div className="agent-access-row" role="group" aria-label="Started by the agent">
    {(["browser", "computer"] as const).map(capability => {
      const slot = access[capability];
      if (!slot) return null;
      const label = LABELS[capability];
      return <div className={`agent-access is-${slot.state}`} key={capability}>
        <Icon name={capability === "computer" ? "desktop" : "eye-off"} size={14} />
        <span role="status">{slot.state === "starting" ? `${label.starting}…` : label.active}</span>
        <button type="button" className="agent-access-stop" aria-label={label.stop} disabled={pending !== undefined}
          title="Stops before the agent’s next action; an action already running finishes."
          onClick={() => stop(capability)}>{pending === capability ? "Stopping…" : "Stop"}</button>
      </div>;
    })}
    {error && <span role="alert" className="agent-access-error">{error}</span>}
  </div>;
}
