import { Menu } from "@base-ui/react/menu";
import { useLayoutEffect, useState } from "react";
import { useConsoleStore } from "../console-store";
import { Icon } from "./Icon";

/**
 * + menu: whether the agent may start the isolated browser or desktop control
 * itself for new messages in this chat. Checked is the neutral default;
 * unchecking is an explicit Off, settable without first turning anything on.
 * Hidden for a capability the user selected manually (that choice wins).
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
  return <>
    {showBrowser && <Menu.CheckboxItem className="menu-item browser-action agent-entry-item" checked={browser.neutral} closeOnClick
      title="When it needs one, the agent may start a fresh browser without your logins. You’ll see it and can stop it."
      onCheckedChange={checked => { if (checked) browser.allowAgent(); else browser.choose("off"); }}>
      <Icon name="agent" size={16} />Agent may use isolated browser
      <Menu.CheckboxItemIndicator className="menu-check"><Icon name="check" size={16} /></Menu.CheckboxItemIndicator>
    </Menu.CheckboxItem>}
    {showComputer && <Menu.CheckboxItem className="menu-item browser-action agent-entry-item" checked={computer.state === "default"} closeOnClick
      title="When it needs to, the agent may start desktop control. You’ll see it and can stop it."
      onCheckedChange={checked => { if (checked) computer.reset(); else computer.choose(false); }}>
      <Icon name="agent" size={16} />Agent may use this computer
      <Menu.CheckboxItemIndicator className="menu-check"><Icon name="check" size={16} /></Menu.CheckboxItemIndicator>
    </Menu.CheckboxItem>}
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
  useLayoutEffect(() => { setPending(undefined); setError(undefined); }, [turnId, thread?.id]);
  if (!thread || !access) return null;
  const stop = (capability: Capability) => {
    setPending(capability);
    setError(undefined);
    void store.stopAgentAccess(thread.id, access.turnId, capability).catch(() => {
      setError("Couldn’t confirm the stop. Try again, or stop the response.");
    }).finally(() => { setPending(undefined); });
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
