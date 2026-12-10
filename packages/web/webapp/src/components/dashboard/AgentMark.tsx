import { useState } from "react";
import { agentInitials } from "./dashboard-model";

/** Decorative: surrounding controls already name the agent. */
export function AgentMark({ label, url, className }: { label: string; url?: string; className: string }) {
  // Remount the error boundary on URL changes, including A → B → A.
  return <MarkImage key={url} label={label} url={url} className={className} />;
}

function MarkImage({ label, url, className }: { label: string; url?: string; className: string }) {
  const [unavailable, setUnavailable] = useState(false);
  return <span className={className} aria-hidden="true">
    {url && !unavailable ? <img className="agent-mark-image" src={url} alt="" onError={() => setUnavailable(true)} /> : agentInitials(label)}
  </span>;
}
