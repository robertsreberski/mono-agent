import { Menu } from "@base-ui/react/menu";
import { useId, useLayoutEffect, useState, type FormEvent, type RefObject } from "react";
import { useConsoleStore } from "../console-store";
import { Icon } from "./Icon";

type Store = ReturnType<typeof useConsoleStore>;

/** Only facts the console already advertises. Nothing here probes the driver,
 * the OS permissions or Chrome; the agent verifies each selected message. */
export function computerProblem(store: Store): string | undefined {
  const agent = store.selectedAgent;
  if (store.connection !== "live") return "Console disconnected";
  if (agent?.status !== "online" || agent.sourceId !== store.selectedAgentId) return "Agent offline";
  if (!agent.computerUse || !agent.browserIntentInstance) return "Update or restart the agent to use this";
  if (!agent.computerUse.configured) return "Set up desktop control in this agent’s settings first";
}

/**
 * + → Use Computer. Independent of the browser choice: selecting it never
 * changes Chrome, shares a tab or asks for permissions. It applies to new
 * messages in this chat until removed; Send is blocked while it can't apply.
 */
export function useComposerComputer(settled: boolean, trigger: RefObject<HTMLButtonElement | null>) {
  const store = useConsoleStore();
  const choice = store.computerChoice;
  const on = choice?.on === true;
  const agent = store.selectedAgent;
  const [problem, setProblem] = useState<string>();
  const available = !!agent && !store.selectedThread?.trigger && !store.selectedThread?.archivedAt
    && !store.selectionLoading && !store.selectionError && settled;
  // Older agents never receive the selection, so they never see the option.
  const visible = available && !!choice && (on || agent?.computerUse !== undefined);
  const reason = visible ? computerProblem(store) : undefined;
  const blocked = on && (!visible || !!reason);
  const description = useId();
  useLayoutEffect(() => { setProblem(undefined); }, [on, store.selectedAgentId, store.selectedThreadId, store.selectionGeneration]);
  /** Synchronous: a refusal keeps the draft, because nothing was cleared yet. */
  const allows = (event: FormEvent<HTMLFormElement>): boolean => {
    if (!blocked) return true;
    event.preventDefault();
    setProblem(reason ? `Not sent. ${reason}.` : "Not sent. Use Computer isn’t available in this conversation.");
    return false;
  };
  const turnOff = () => {
    choice?.choose(false);
    trigger.current?.focus({ preventScroll: true });
  };
  const menuItem = visible && <>
    <Menu.CheckboxItem className="menu-item browser-action" checked={on} closeOnClick
      disabled={!!reason && !on} aria-describedby={description}
      onCheckedChange={checked => choice?.choose(checked)}>
      <Icon name="desktop" size={16} />Use Computer
      <Menu.CheckboxItemIndicator className="menu-check"><Icon name="check" size={16} /></Menu.CheckboxItemIndicator>
    </Menu.CheckboxItem>
    <p className="attachment-menu-reason browser-reason" id={description} role={reason ? "status" : undefined}>
      {reason ?? "Lets the agent see and control this computer through its desktop driver, with the permissions that driver already has. For new messages in this chat."}
    </p>
  </>;
  const indicator = visible && on && <div className="browser-choice-row computer-choice-row">
    <button type="button" className="browser-indicator" aria-label="Use Computer — turn off for new messages"
      title="Turn off for new messages" onClick={turnOff}>Use Computer<Icon name="close" size={13} /></button>
    {reason && <span role="status">{reason}</span>}
  </div>;
  const feedback = visible && problem && <div className="composer-browser"><div role="alert">{problem}</div></div>;
  return { menuItem, indicator, feedback, blocked, allows };
}
