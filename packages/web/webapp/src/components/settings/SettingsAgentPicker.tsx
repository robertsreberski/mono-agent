import { useLayoutEffect, useRef } from "react";
import { Menu } from "@base-ui/react/menu";
import type { AgentSummary } from "../../types";
import { AgentMark } from "../dashboard/AgentMark";
import { Icon } from "../Icon";

function Tile({ agent, applying }: { readonly agent: AgentSummary; readonly applying: boolean }) {
  return <AgentMark label={agent.label} url={agent.logoUrl} initials={agent.label.slice(0, 2).toUpperCase()}
    className={`settings-agent-switch-tile${!applying && agent.status === "offline" ? " is-offline" : ""}`} />;
}

export function SettingsAgentPicker({ agent, sourceId, agents, onSelect, isApplyingSource }: {
  readonly isApplyingSource?: (source: string) => boolean;
  readonly agent: AgentSummary | null;
  readonly sourceId: string | undefined;
  readonly agents: readonly AgentSummary[];
  readonly onSelect: ((sourceId: string) => void) | undefined;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const display = useRef<HTMLDivElement>(null);
  const restoreToDisplay = useRef(false);
  const canChoose = onSelect !== undefined && agents.some(item => item.sourceId !== sourceId);
  const applying = sourceId !== undefined && isApplyingSource?.(sourceId) === true;
  const placeholder = applying ? "Applying settings" : canChoose ? "Choose an agent" : "Agent unavailable";
  const label = agent ? `Settings agent: ${agent.label}, ${applying ? "applying settings" : agent.status}` : placeholder;
  const statusTitle = agent && !applying && agent.status !== "online" ? `${agent.label} is ${agent.status}` : undefined;
  useLayoutEffect(() => {
    // Selecting the only remaining agent removes the menu and its trigger.
    if (!canChoose && restoreToDisplay.current) display.current?.focus({ preventScroll: true });
    restoreToDisplay.current = false;
  }, [sourceId, canChoose]);
  const field = <>{agent && <Tile agent={agent} applying={applying} />}<span className="settings-agent-switch-name">{agent?.label ?? placeholder}</span>
    {agent && !applying && agent.status !== "online" && <span className={`chat-status is-${agent.status}`}><i aria-hidden="true" /><span>{agent.status}</span></span>}</>;
  if (!canChoose) {
    return <div ref={display} tabIndex={-1} className="settings-agent-switch-trigger" role="group" aria-label={label} title={statusTitle}>{field}</div>;
  }
  const pinned = agents.filter(item => item.pinned);
  const isApplying = (item: AgentSummary) => isApplyingSource?.(item.sourceId) === true;
  const connected = agents.filter(item => !item.pinned && (isApplying(item) || item.status !== "offline"));
  const offline = agents.filter(item => !item.pinned && !isApplying(item) && item.status === "offline");
  const option = (item: AgentSummary, inOfflineGroup = false) => <Menu.RadioItem key={item.sourceId} value={item.sourceId} label={item.label} closeOnClick
    className="conversation-menu-item" aria-label={`${item.label}, ${isApplying(item) ? "applying settings" : item.status}`}>
    <Tile agent={item} applying={isApplying(item)} /><span className="settings-agent-switch-name">{item.label}</span>
    {isApplying(item) ? <span className="conversation-menu-hint">Applying</span> : !inOfflineGroup && item.status !== "online" && <span className="conversation-menu-hint">{item.status === "offline" ? "Offline" : "Degraded"}</span>}
    <Menu.RadioItemIndicator render={<Icon name="check" size={13} />} />
  </Menu.RadioItem>;
  return <Menu.Root>
    <Menu.Trigger ref={trigger} className="settings-agent-switch-trigger" aria-label={label} title={statusTitle}>{field}<Icon name="chevron-down" size={12} className="settings-agent-switch-caret" /></Menu.Trigger>
    <Menu.Portal className="settings-agent-switch-portal">
      <Menu.Positioner anchor={() => trigger.current?.parentElement ?? null} className="conversation-menu-positioner" side="bottom" align="start" sideOffset={4} collisionPadding={8}>
        <Menu.Popup className="settings-surface conversation-menu-popup settings-agent-switch-menu" aria-label="Choose settings agent" finalFocus={trigger}>
          <Menu.RadioGroup value={sourceId ?? ""} onValueChange={next => {
            restoreToDisplay.current = !agents.some(item => item.sourceId !== next);
            onSelect(next);
          }}>
            {[...pinned, ...connected].map(item => option(item))}
            {offline.length > 0 && <Menu.Group>
              <Menu.GroupLabel className="thread-search-group">Offline</Menu.GroupLabel>{offline.map(item => option(item, true))}
            </Menu.Group>}
          </Menu.RadioGroup>
        </Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>
  </Menu.Root>;
}
