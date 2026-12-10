import { useState } from "react";
import { agentInitials } from "./dashboard-model";

interface AgentMarkProps {
  readonly label: string;
  readonly url?: string;
  readonly className: string;
  /** Keep a surface’s established abbreviation when supplied. */
  readonly initials?: string;
}

/** Decorative: surrounding controls already name the agent. */
export function AgentMark({ url, ...props }: AgentMarkProps) {
  // Reset the failed-image state on URL changes, including A → B → A.
  return <MarkImage key={url} {...props} url={url} />;
}

function MarkImage({ label, url, className, initials }: AgentMarkProps) {
  const [unavailable, setUnavailable] = useState(false);
  return <span className={className} aria-hidden="true">
    {url && !unavailable ? <img className="agent-mark-image" src={url} alt="" onError={() => setUnavailable(true)} /> : initials ?? agentInitials(label)}
  </span>;
}
