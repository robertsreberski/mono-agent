import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "../../api";
import type { AgentSummary, WebCredentialSnapshot, WebCredentialSaveRequest } from "../../types";
import type { SettingsV2KeyState } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { Icon } from "../Icon";
import type { CapabilityRestartState } from "./CapabilityActionControls";

type CardId = WebCredentialSaveRequest["card"];
export type CredentialNotice = { readonly outcome: "saved" | "saved-config-pending" | "unknown" | "refused" | "too-long"; readonly inFlight?: true; readonly reconciliation?: string };
export const CREDENTIAL_SAVE_UNCERTAIN = "Save outcome uncertain. Do not automatically resend credentials.";
const labels = { bot: "Bot credential", app: "App credential", bearer: "Client bearer", credential: "Service credential" };
const titles: Partial<Record<CardId, string>> = { a2a: "A2A provider bearer", embeddings: "Journal / BuJo embeddings key", "parallel-search": "Parallel search key", "parallel-fetch": "Parallel fetch key", "ollama-search": "Hosted Ollama search key" };
const fieldLabel = (card: CardId, id: keyof typeof labels, channelToken = false) =>
  id === "credential" ? titles[card] ?? labels[id] : card === "a2a" && id === "bearer" ? "Provider bearer"
    : channelToken && (id === "bot" || id === "app") ? id === "bot" ? "Bot token" : "App token" : labels[id];
const prerequisites = {
  "plugin-required": "A2A credential setup is managed in the owner terminal. The console doesn’t load plugins to check it.",
  "endpoint-required": "Prepare the selected endpoint first. A2A requires an enabled provider, Agent Card and skill; hosted Ollama requires the exact https://ollama.com endpoint.",
  "memory-required": "Prepare Journal/BuJo memory, its matching managed root and embedding configuration in the owner terminal. Saving never creates or migrates memory roots.",
  "tool-policy": "First select this provider and allow its WebSearch/WebFetch tool in the saved settings. Save never changes providers or tool policy.",
  "invalid-destination": "The configured credential environment name is invalid or reserved. Resolve it in the owner terminal.",
  keyless: "This local/keyless embedding service stays keyless. No credential entry is offered.",
} as const;
export function CredentialControls({ agent, card, restart, notice, setNotice, saveRevision, onReportedConfigPending, disclosureTitle, channelKey }: { readonly channelKey?: { readonly field: "bot" | "app" | "bearer"; readonly required?: boolean; readonly pending?: boolean; readonly state: SettingsV2KeyState | "not-confirmed" | undefined }; readonly disclosureTitle?: string; readonly agent: AgentSummary; readonly card: CardId; readonly restart: CapabilityRestartState; readonly notice: CredentialNotice | null; readonly setNotice: (value: CredentialNotice | null, settled?: boolean) => void; readonly saveRevision?: number; readonly onReportedConfigPending?: (pending: boolean) => void }) {
  const [report, setReport] = useState<{ identity: string; snapshot: WebCredentialSnapshot } | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState(false);
  const [revision, setRevision] = useState(0);
  const form = useRef<HTMLFormElement>(null);
  const mounted = useRef(true);
  const inFlight = useRef(false);
  const manualRefresh = useRef(false);
  const noticeRef = useRef(notice); noticeRef.current = notice;
  const publishRef = useRef(setNotice); publishRef.current = setNotice;
  const reportPendingRef = useRef(onReportedConfigPending); reportPendingRef.current = onReportedConfigPending;
  const channelToken = channelKey !== undefined;
  const listenerBearer = channelKey?.field === "bearer";
  const identity = `${agent.sourceId}:${agent.generation}`;
  const snapshot = report?.identity === identity ? report.snapshot : null;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; form.current?.reset(); }; }, []);
  useEffect(() => {
    form.current?.reset(); setLoading(true); setReadError(false);
    const reconcile = manualRefresh.current; manualRefresh.current = false;
    const controller = new AbortController();
    void api.credentials(agent.sourceId, controller.signal).then((result) => { if (!controller.signal.aborted) {
      setReport({ identity, snapshot: result });
      const fresh = result.cards.find((item) => item.id === card);
      reportPendingRef.current?.(fresh?.configPending === true);
      if (noticeRef.current?.outcome === "unknown" && reconcile && fresh) publishRef.current({ outcome: "unknown", reconciliation: fresh.fields.map((field) => `${fieldLabel(card, field.id, channelToken)}: ${field.state === "set" ? "set" : "not set"}`).join(" · ") });
      else if (fresh?.configReady && !fresh.configPending && noticeRef.current?.outcome === "saved-config-pending") publishRef.current({ outcome: "saved" });
    } }).catch(() => { if (!controller.signal.aborted) setReadError(true); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => { controller.abort(); form.current?.reset(); };
  }, [identity, agent.sourceId, card, channelToken, revision, saveRevision]);
  const status = snapshot?.cards.find((item) => item.id === card);
  const dispatch = async (retry: boolean) => {
    if (inFlight.current || notice?.inFlight || loading || snapshot === null) return;
    const base = { card, process: snapshot.process, fence: snapshot.fence, confirmed: true as const };
    const fields: WebCredentialSaveRequest["fields"] = {};
    if (!retry && form.current) {
      const data = new FormData(form.current);
      for (const key of ["bot", "app", "bearer", "credential", "allowedIds"] as const) { const value = data.get(key); if (typeof value === "string" && value.trim()) fields[key] = value; }
    }
    form.current?.reset(); // Clear DOM before dispatch. Values never enter React/application state or storage.
    if (Object.values(fields).some((value) => new TextEncoder().encode(value).length > 4096)) { setNotice({ outcome: "too-long" }); return; }
    inFlight.current = true; setBusy(true);
    // Hoisted before dispatch: a generation-driven card unmount cannot erase ambiguity.
    setNotice({ outcome: "unknown", inFlight: true });
    try {
      const result = await (retry ? api.retryCredentialConfig(agent.sourceId, base) : api.saveCredentials(agent.sourceId, { ...base, fields, ...(channelKey === undefined ? {} : { mode: "tokens-only" as const }) }));
      setNotice({ outcome: result.outcome }, true);
    } catch (error) {
      setNotice({ outcome: error instanceof ApiError && ["credential_conflict", "credential_invalid", "credential_unavailable", "agent_not_found"].includes(error.code ?? "") ? "refused" : "unknown" }, true);
    } finally {
      inFlight.current = false; form.current?.reset();
      if (mounted.current) {
        setBusy(false);
        if (saveRevision === undefined) setRevision((value) => value + 1);
      }
    }
  };
  const hasAllowedIds = channelKey === undefined && (card === "telegram" || card === "slack");
  const pending = notice?.outcome === "saved-config-pending" || status?.configPending;
  const disabled = busy || notice?.inFlight === true || loading;
  const canEdit = Boolean(status?.available && !pending && !channelKey?.pending);
  const refresh = () => {
    form.current?.reset();
    manualRefresh.current = true;
    setRevision((value) => value + 1);
  };
  const refreshButton = <button type="button" className="settings-button" disabled={disabled} onClick={refresh}>Refresh credential status</button>;
  const content = <div className="capability-action" aria-live="polite">
    <h4>{titles[card] ?? "Write-only credentials"}</h4>
    {card === "embeddings" && <p>Optional for prepared Journal/BuJo embeddings only. Local/keyless embeddings remain unchanged; no memory roots are created or migrated.</p>}
    {card === "ollama-search" && <p>Only the exact https://ollama.com endpoint is eligible. Local Ollama remains keyless.</p>}
    {(card === "parallel-search" || card === "parallel-fetch") && <p>Optional authentication for the selected Parallel provider. Leaving it alone preserves anonymous access. The default key is shared by search/fetch; existing custom references are preserved.</p>}
    <p>Saved only to the agent’s owner-only dotenv. Values are never shown again. Saving does not activate settings.</p>
    {status ? <>
      <p>{status.fields.map((field) => `${fieldLabel(card, field.id, channelToken)}: ${field.state === "set" ? "set" : "not set"}`).join(" · ")}</p>
      {status.environmentOverrides && <p>Environment overrides some settings. Save stores credentials; overridden settings are not changed. Resolve overrides in the owner terminal to change them.</p>}
      {status.configReady && <p>Configuration prerequisites are satisfied. Check readiness after the next start.</p>}
      {!status.available && <p>{status.reason === "no-reloadable-source" ? "Unavailable: this host has no reloadable dotenv source." : status.reason === "env-shadowed" ? "Unavailable: shell/environment credentials shadow this action. Resolve them in the owner terminal." : titles[card] && status.reason === "prerequisites" ? "Set elsewhere. Check the key binding in the owner terminal." : status.reason in prerequisites ? prerequisites[status.reason as keyof typeof prerequisites] : "Unavailable: resolve configuration prerequisites in the owner terminal."}</p>}
      {canEdit && <form className="credential-form" ref={form} autoComplete="off" onSubmit={(event) => { event.preventDefault(); void dispatch(false); }} aria-label={`Save ${card} credentials`}>
        {status.fields.filter(({ id }) => channelKey === undefined || channelKey.field === id).map((field) => <label className="capability-choice" key={field.id}>{fieldLabel(card, field.id, channelToken)}<input className="settings-input" name={field.id} type="password" autoComplete="new-password" maxLength={4096} spellCheck={false} aria-label={fieldLabel(card, field.id, channelToken)} /></label>)}
        {hasAllowedIds && <label className="capability-choice">Allowed {card === "telegram" ? "chat" : "channel"} IDs<input className="settings-input" name="allowedIds" autoComplete="off" maxLength={4096} placeholder="Comma-separated" /></label>}
        <p>{listenerBearer ? "Stores only the client bearer. Enabling or changing the listener is a separate reviewed change." : channelKey ? "Stores only this token. Turning the channel on and choosing who can use it are separate settings you review before saving." : card === "a2a" ? "Confirm Save stores the bearer and requires it on the prepared provider at the next start, unless an environment override controls that flag. It never enables or installs the provider." : titles[card] ? "Confirm Save replaces this credential and stores its environment reference. Provider selections, tool policy and memory roots are unchanged. No vendor calls are made." : <>Confirm Save to replace entered credentials and save eligible channel settings. Blank credential fields keep existing values.{hasAllowedIds && " Telegram and Slack require an allowlist or an existing explicit allow-all setting. Leave allowed IDs blank to keep the current allowlist."} Environment overrides are not changed. No vendor calls are made.</>}</p>
        <div className="settings-row-actions">
          <button className="settings-button" disabled={disabled} type="submit">{busy || notice?.inFlight ? "Saving…" : listenerBearer ? "Store bearer" : channelKey ? "Store token" : "Confirm Save credentials"}</button>
          {refreshButton}
        </div>
      </form>}
    </> : !loading && readError ? <p>Credential status unavailable. No saved state is assumed.</p> : !loading && snapshot ? <p>This agent does not report this credential action. Update the agent or use manual setup.</p> : <p>Reading credential status…</p>}
    {loading && status && <p>Refreshing credential status…</p>}
    {readError && status && <p>Could not refresh credential status. Showing the previous status, not a fresh check.</p>}
    {pending && channelKey === undefined && <p><strong>Saved; config pending.</strong> Credential values are already saved. <button type="button" className="settings-button" disabled={disabled || !status?.available} onClick={() => void dispatch(true)}>Retry configuration only</button></p>}
    {notice?.outcome === "saved" && <p><strong>Saved; applies on next start.</strong> {!pending && agent.restart?.supported === true && <button type="button" className="settings-button" disabled={restart?.readState !== "ready"} onClick={() => restart?.restartAgain()}>Restart to apply…</button>}</p>}
    {notice?.outcome === "unknown" && !busy && (notice.reconciliation ? <p role="alert">Previous outcome was uncertain; status now shows {notice.reconciliation}. This confirms presence, not which value was saved. <button type="button" className="settings-button" onClick={() => setNotice(null)}>Dismiss uncertainty note</button></p> : <p role="alert"><strong>{CREDENTIAL_SAVE_UNCERTAIN}</strong> Refresh status and inspect the agent’s dotenv in the owner terminal before choosing whether to replace again.</p>)}
    {notice?.outcome === "refused" && <p role="alert">Save refused; refreshed status. Review prerequisites and enter values again only if needed.</p>}
    {notice?.outcome === "too-long" && <p role="alert">Value too long. Each field must be at most 4096 UTF-8 bytes. Enter shorter values; nothing was sent.</p>}
    {!canEdit && refreshButton}
  </div>;
  if (disclosureTitle === undefined) return content;
  const keyState = status?.fields.find(({ id }) => id === "credential")?.state;
  const badge = channelKey !== undefined ? (channelKey.pending ? "Not confirmed" : channelKey.state === undefined ? undefined : { stored: "Stored", "not-set": "Not set", "this-run-only": "This run only", "set-elsewhere": "Set elsewhere", "not-confirmed": "Not confirmed" }[channelKey.state]) : readError || status === undefined ? undefined
    : status.available ? keyState === undefined ? undefined : keyState === "set" ? "Stored" : "Not set"
      : ["env-shadowed", "prerequisites"].includes(status.reason) ? "Set elsewhere" : "Unavailable";
  return <details className="cap-manual cap-editor-more cap-web-credential" onToggle={({ currentTarget }) => { if (!currentTarget.open) form.current?.reset(); }}>
    <summary aria-disabled={channelKey?.pending || undefined} onClick={channelKey?.pending ? (event) => event.preventDefault() : undefined} id={channelKey === undefined ? undefined : `channel-${card}-${channelKey.field}`}><Icon name="chevron" size={12} className="cap-tree-chevron" />{disclosureTitle}…
      {badge !== undefined && <small data-warning={badge === "Not confirmed" || badge === "Not set" && channelKey?.required || undefined}>{badge}</small>}</summary>
    {!channelKey?.pending && <><p className="settings-row-note">{listenerBearer ? "Optional on this machine; required before other machines can connect." : "Separate write-only action. Stored keys are not part of Save or Undo."}</p>{content}</>}</details>;

}
