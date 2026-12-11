import { useEffect } from "react";

import { hostUpdateNeedsAttention, loadHostUpdate, useHostUpdate } from "../../host-update";
import { hasReadinessBlockers } from "../../host-update-validate";
import { Icon } from "../Icon";
import "./host-updates.css";

const REFRESH_MS = 10 * 60_000;

/**
 * Unobtrusive header entry to the console-wide Updates view. Rendered only
 * while the host offers an update or an owned service needs a restart, so
 * the header is unchanged otherwise. Reads cached host status only; an
 * unrecognized or unsupported response renders nothing.
 */
export function HostUpdateIndicator() {
  const host = useHostUpdate();
  useEffect(() => {
    void loadHostUpdate();
    const timer = window.setInterval(() => { void loadHostUpdate(); }, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, []);
  if (!hostUpdateNeedsAttention(host.view)) return null;
  const restartOnly = host.view?.update.state === "ready" && host.view.update.status.availability?.state !== "available";
  // Admission would refuse it: say blocked, not available.
  const blocked = !restartOnly && host.view?.update.state === "ready" && hasReadinessBlockers(host.view.update.status);
  const title = restartOnly ? "Services need a restart" : blocked ? "Update blocked" : "Update available";
  return <button type="button" className="icon-button host-update-indicator" aria-label={`${title}. Open updates`} title={title}
    onClick={() => { window.dispatchEvent(new CustomEvent("mono-agent:agent-settings", { detail: { section: "updates" } })); }}>
    <Icon name="download" size={16} />
    <span className="settings-dot" aria-hidden="true" />
  </button>;
}
