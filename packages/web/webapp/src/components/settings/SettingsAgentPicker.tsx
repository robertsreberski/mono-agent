import { useRef } from "react";
import { Menu } from "@base-ui/react/menu";
import type { AgentSummary } from "../../types";
import { Icon } from "../Icon";

function Tile({ agent }: { readonly agent: AgentSummary }) {
  return <span aria-hidden="true" className={`settings-agent-switch-tile${agent.status === "offline" ? " is-offline" : ""}`}>
    {agent.label.slice(0, 2).toUpperCase()}
  </span>;
}

export function SettingsAgentPicker({ agent, sourceId, agents, onSelect }: {
  readonly agent: AgentSummary | null;
  readonly sourceId: string | undefined;
  readonly agents: readonly AgentSummary[];
  readonly onSelect: ((sourceId: string) => void) | undefined;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const identity = agent?.label ?? "Agent unavailable";
  const label = `Settings agent: ${identity}${agent ? `, ${agent.status}` : ""}`;
  const field = <>{agent && <Tile agent={agent} />}<span className="settings-agent-switch-name">{identity}</span>
    {agent && agent.status !== "online" && <span className={`chat-status is-${agent.status}`}>{agent.status}</span>}</>;
  if (!onSelect || !agents.some(item => item.sourceId !== sourceId)) {
    return <div className="settings-agent-switch-trigger" role="group" aria-label={label}>{field}</div>;
  }
  const pinned = agents.filter(item => item.pinned);
  const connected = agents.filter(item => !item.pinned && item.status !== "offline");
  const offline = agents.filter(item => !item.pinned && item.status === "offline");
  const option = (item: AgentSummary) => <Menu.RadioItem key={item.sourceId} value={item.sourceId} label={item.label} closeOnClick
    className="conversation-menu-item" aria-label={`${item.label}, ${item.status}`}>
    <Tile agent={item} /><span className="settings-agent-switch-name">{item.label}</span>
    {item.status !== "online" && <span className="conversation-menu-hint">{item.status === "offline" ? "Offline" : "Degraded"}</span>}
    <Menu.RadioItemIndicator render={<Icon name="check" size={13} />} />
  </Menu.RadioItem>;
  return <Menu.Root modal={false}>
    <Menu.Trigger ref={trigger} className="settings-agent-switch-trigger" aria-label={label}>{field}<Icon name="chevron-down" size={12} className="settings-agent-switch-caret" /></Menu.Trigger>
    <Menu.Portal>
      <Menu.Positioner className="conversation-menu-positioner" side="bottom" align="start" sideOffset={4} collisionPadding={8}>
        <Menu.Popup className="conversation-menu-popup settings-agent-switch-menu" aria-label="Choose settings agent" finalFocus={trigger}>
          <Menu.RadioGroup value={sourceId ?? ""} onValueChange={onSelect}>
            {[...pinned, ...connected].map(option)}
            {offline.length > 0 && <Menu.Group>
              <Menu.GroupLabel className="thread-search-group">Offline</Menu.GroupLabel>{offline.map(option)}
            </Menu.Group>}
          </Menu.RadioGroup>
        </Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>
  </Menu.Root>;
}
