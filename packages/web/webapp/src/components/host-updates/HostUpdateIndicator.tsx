import { useEffect } from "react";

import { hostUpdateNeedsAttention, loadHostUpdate, useHostUpdate } from "../../host-update";
import { updateOfferState } from "../../host-update-validate";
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
  // The same classification as the panel and the Settings badge: blocked, available, or only a restart.
  const offer = host.view?.update.state === "ready" ? updateOfferState(host.view.update.status) : "none";
  const title = offer === "update-blocked" ? "Update blocked" : offer === "update-available" ? "Update available" : "Services need a restart";
  return <button type="button" className="icon-button host-update-indicator" aria-label={`${title}. Open updates`} title={title}
    onClick={() => { window.dispatchEvent(new CustomEvent("mono-agent:agent-settings", { detail: { section: "updates" } })); }}>
    <Icon name="download" size={16} />
    <span className="settings-dot" aria-hidden="true" />
  </button>;
}
