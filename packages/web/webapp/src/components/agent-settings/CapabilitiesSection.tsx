import { listenerLoopback } from "./agent-settings-presentation";
import { SETTINGS_V2_FIELDS, isSettingsV2Listener, type SettingsV2Issue, type SettingsV2Unavailable } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { ExpandedCapability, expandedNodes } from "./ExpandedSettings";
import type { useManagedSettingsOwner } from "./ManagedSettingsStatus";
import { AgentSettingsField, type SettingsCatalog } from "./AgentSettingsField";
import { AgentSettingsBar, AgentSettingsNotices, AgentSettingsRecovery, AgentSettingsReview } from "./AgentSettingsReview";
import { editorGroups } from "./agent-settings-presentation";
import { useAgentSettingsEditor, type AgentSettingsEditor } from "./use-agent-settings-editor";
import type { AgentSettingsIssue, FieldIdV1 } from "@mono-agent/channel-operator/agent-settings";
import { CredentialControls, CREDENTIAL_SAVE_UNCERTAIN, type CredentialNotice } from "./CredentialControls";
import type { ReactNode } from "react";
import { Icon } from "../Icon";
import { CapabilityTree, Terminal, type CapabilityExpansion, type CapabilityAnchor } from "./CapabilityTree";
import { capabilityGroups, editableCapabilityGroups, expandedCapabilityGroups, subagentsStatus, type CapabilityAction, type CapabilityLink, type CapabilityNode } from "./capability-tree-model";
import { CapabilityActionControls, CAPABILITY_SAVE_UNCERTAIN, type CapabilityRestartState, type CapabilitySavedState } from "./CapabilityActionControls";
import { useEffect, useRef, useState } from "react";
import { api } from "../../api";
import type { AgentSummary, WebCapabilitySetupSnapshot, WebCapabilityActionsSnapshot } from "../../types";

function subagentsAction(snapshot: WebCapabilityActionsSnapshot) {
  return snapshot.actions.find(action => action.id === "subagents-enable");
}

type PendingCredentialReport = { readonly identity: string; readonly cards: ReadonlySet<string> };
type CredentialEntry = { identity: string; notice: CredentialNotice | null; saveRevision: number };
const noSaves: Record<string, CapabilitySavedState> = {};
const noCredentials: Record<string, CredentialEntry> = {};

const capabilityIdentity = (agent: AgentSummary) => JSON.stringify([agent.sourceId, agent.generation]);

type ReadErrors = { readonly identity: string; readonly setup?: true; readonly actions?: true };
function updateReadErrors(previous: ReadonlyMap<string, ReadErrors>, source: string, identity: string, read: "setup" | "actions", failed: boolean) {
  const entry = previous.get(source);
  const current = entry?.identity === identity ? entry : undefined;
  if (entry === current && Boolean(current?.[read]) === failed) return previous;
  const next = new Map(previous);
  const retained = { ...current, identity };
  if (failed) retained[read] = true;
  else delete retained[read];
  if (retained.setup || retained.actions) next.set(source, retained);
  else next.delete(source);
  return next;
}

/** Retain outcomes by source during the visit; never retain write-only form fields. */
export function useCapabilitySession() {
  const [savedBySource, setSavedBySource] = useState<ReadonlyMap<string, Record<string, CapabilitySavedState>>>(() => new Map());
  const [credentialsBySource, setCredentialsBySource] = useState<ReadonlyMap<string, Record<string, CredentialEntry>>>(() => new Map());
  const [errorsBySource, setErrorsBySource] = useState<ReadonlyMap<string, ReadErrors>>(() => new Map());
  const [expansionBySource, setExpansionBySource] = useState<ReadonlyMap<string, CapabilityExpansion>>(() => new Map());
  const [pendingCredentialsBySource, setPendingCredentialsBySource] = useState<ReadonlyMap<string, PendingCredentialReport>>(() => new Map());
  return { pendingCredentialsBySource, setPendingCredentialsBySource, expansionBySource, setExpansionBySource, savedBySource, setSavedBySource, credentialsBySource, setCredentialsBySource, errorsBySource, setErrorsBySource };
}

export function capabilityNeedsAttention(agent: AgentSummary, session: ReturnType<typeof useCapabilitySession>): boolean {
  const identity = capabilityIdentity(agent);
  const evidence = session.errorsBySource.get(agent.sourceId);
  const credentials = Object.values(session.credentialsBySource.get(agent.sourceId) ?? {});
  const pending = session.pendingCredentialsBySource.get(agent.sourceId);
  const canRead = agent.status === "online" && agent.supportsCapabilitySetup === true;
  return (canRead && evidence?.identity === identity && (evidence.setup === true || agent.supportsCapabilityActions === true && evidence.actions === true)) ||
    (canRead && agent.supportsCredentialSetup === true && (
      (pending?.identity === identity && pending.cards.size > 0) ||
      credentials.some(entry => entry.identity === identity && entry.notice?.outcome === "saved-config-pending")
    )) ||
    Object.values(session.savedBySource.get(agent.sourceId) ?? {}).some(value => value.uncertain) ||
    credentials.some(entry => entry.notice?.outcome === "unknown" && !entry.notice.inFlight);
}

type CapabilityLinkRenderer = (leaf: CapabilityLink, label: string) => ReactNode;
interface CapabilityContentProps {
  readonly agent: AgentSummary; readonly restart?: CapabilityRestartState; readonly active?: boolean;
  readonly link?: CapabilityLinkRenderer; readonly anchor?: CapabilityAnchor | undefined;
  readonly editor?: AgentSettingsEditor | undefined; readonly restartLink?: (() => void) | undefined;
  readonly catalog?: SettingsCatalog | undefined;
  readonly compound?: ReturnType<typeof useManagedSettingsOwner>["save"] | undefined;
  readonly applying?: boolean;
  readonly managedNotice?: boolean;
  readonly runningCount?: number | undefined;
}
export function CapabilitiesSection({ session, ...props }: CapabilityContentProps & { readonly session?: ReturnType<typeof useCapabilitySession> }) {
  const ownSession = useCapabilitySession();
  const retained = session ?? ownSession;
  const localEditor = useAgentSettingsEditor(props.agent, !props.applying && props.editor === undefined && (props.active ?? true));
  // Unmount live readers (and abort their requests), not the workspace draft,
  // disclosure state or independent, source-scoped uncertain write notices.
  if (props.applying) {
    if (props.active === false) return null;
    const source = props.agent.sourceId;
    return <>
      {Object.values(retained.credentialsBySource.get(source) ?? {}).some(entry => entry.notice?.outcome === "unknown") && <p role="alert">{CREDENTIAL_SAVE_UNCERTAIN}</p>}
      {Object.values(retained.savedBySource.get(source) ?? {}).some(value => value.uncertain) && <p role="alert">{CAPABILITY_SAVE_UNCERTAIN}</p>}
    </>;
  }
  return <CapabilityContent {...props} editor={props.editor ?? localEditor} session={retained} />;
}

const noCatalog: SettingsCatalog = { options: [], providers: [], status: "loading", labels: new Map(), nonReasoning: new Set(), providerLabels: new Map() };
function CapabilityContent({ agent, restart = null, active = true, session, link, anchor, editor, restartLink, catalog = noCatalog, compound, managedNotice, runningCount }: CapabilityContentProps & { readonly editor: AgentSettingsEditor; readonly session: ReturnType<typeof useCapabilitySession> }) {
  const identity = capabilityIdentity(agent);
  const identityRef = useRef(identity);
  const currentIdentity = useRef(identity); currentIdentity.current = identity;
  const [report, setReport] = useState<{ identity: string; snapshot: WebCapabilitySetupSnapshot } | null>(null);
  const snapshot = report?.identity === identity ? report.snapshot : null;
  const [actions, setActions] = useState<{ identity: string; snapshot: WebCapabilityActionsSnapshot } | null>(null);
  const [actionsError, setActionsError] = useState(false);
  const saved = session.savedBySource.get(agent.sourceId) ?? noSaves;
  const setSaved = (update: (prior: Record<string, CapabilitySavedState>) => Record<string, CapabilitySavedState>) =>
    session.setSavedBySource(prior => new Map(prior).set(agent.sourceId, update(prior.get(agent.sourceId) ?? noSaves)));
  const reportedConfigPending = session.pendingCredentialsBySource.get(agent.sourceId);
  const recordConfigPending = (card: string, pending: boolean) => {
    if (currentIdentity.current !== identity) return;
    session.setPendingCredentialsBySource(previous => {
      const entry = previous.get(agent.sourceId);
      const sameProcess = entry?.identity === identity ? entry : undefined;
      if ((sameProcess?.cards.has(card) ?? false) === pending) return previous;
      const cards = new Set(sameProcess?.cards);
      if (pending) cards.add(card);
      else cards.delete(card);
      const next = new Map(previous);
      if (cards.size > 0) next.set(agent.sourceId, { identity, cards });
      else next.delete(agent.sourceId);
      return next;
    });
  };
  const credentialNotices = session.credentialsBySource.get(agent.sourceId) ?? noCredentials;
  const credentialWarning = Object.values(credentialNotices).some(value => value.notice?.outcome === "unknown") ? <p role="alert">{CREDENTIAL_SAVE_UNCERTAIN}</p> : null;
  const credentialNotice = (card: string) => {
    const stored = credentialNotices[card];
    if (stored?.identity === identity) return stored.notice;
    // Preserve ambiguity, not a previous generation’s presence observation.
    return stored?.notice?.outcome === "unknown" ? { outcome: "unknown" as const, ...(stored.notice.inFlight ? { inFlight: true as const } : {}) } : null;
  };
  const retainCredentialNotice = (card: string, value: CredentialNotice | null, settled = false) => {
    const stale = currentIdentity.current !== identity;
    const notice: CredentialNotice | null = value && stale && !["refused", "too-long"].includes(value.outcome) ? { outcome: "unknown" } : value;
    session.setCredentialsBySource(prior => {
      const source = prior.get(agent.sourceId);
      // The card that started a write may be gone. A replacement for this same
      // source/card must invalidate its possibly pre-write status on settlement.
      const saveRevision = (source?.[card]?.saveRevision ?? 0) + (settled ? 1 : 0);
      return new Map(prior).set(agent.sourceId, { ...source, [card]: { identity, saveRevision, notice } });
    });
  };
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    if (identityRef.current !== identity) { setReport(null); identityRef.current = identity; }
    setError(false);
    const supported = agent.status === "online" && agent.supportsCapabilitySetup === true;
    const publishError = (hasError: boolean) => session.setErrorsBySource(previous =>
      updateReadErrors(previous, agent.sourceId, identity, "setup", hasError));
    if (active || !supported) publishError(false);
    if (active && supported) {
      void api.capabilitySetup(agent.sourceId, controller.signal).then(result => {
        if (controller.signal.aborted || currentIdentity.current !== identity) return;
        setReport({ identity, snapshot: result });
        publishError(result.cards.some(card => card.status === "error"));
      }).catch(() => { if (!controller.signal.aborted) setError(true); });
    }
    return () => controller.abort();
  }, [identity, agent.sourceId, agent.status, agent.supportsCapabilitySetup, revision, active, session.setErrorsBySource]);
  useEffect(() => {
    const controller = new AbortController(); setActionsError(false); setActions(null);
    const supported = agent.status === "online" && agent.supportsCapabilityActions === true;
    const publishError = (hasError: boolean) => session.setErrorsBySource(previous =>
      updateReadErrors(previous, agent.sourceId, identity, "actions", hasError));
    if (active || !supported) publishError(false);
    if (active && supported) {
      void api.capabilityActions(agent.sourceId, controller.signal).then(snapshot => {
        if (controller.signal.aborted || currentIdentity.current !== identity) return;
        setActions({ identity, snapshot });
        const subagents = subagentsAction(snapshot);
        publishError(subagents !== undefined && subagentsStatus(subagents) === "error");
        setSaved((prior) => Object.fromEntries(Object.entries(prior).filter(([id, value]) => value.uncertain || id === "config-undo" || snapshot.actions.some((action) => action.id === id && (action.active || action.reason === "already-configured")))));
      }).catch(() => { if (!controller.signal.aborted) setActionsError(true); });
    }
    return () => controller.abort();
  }, [identity, agent.sourceId, agent.status, agent.supportsCapabilityActions, revision, active, session.setErrorsBySource]);
  const settled = useRef(editor.settled);
  useEffect(() => {
    if (settled.current !== editor.settled) setRevision(value => value + 1);
    settled.current = editor.settled;
  }, [editor.settled]);
  if (!active) return null;
  const supportsEditor = agent.agentSettingsVersion === 1 || Boolean(agent.agentSettingsV2Groups?.length);
  const showEditor = editor.snapshot !== undefined && (supportsEditor || editor.count > 0 || editor.flight !== undefined);
  const showB1aRecovery = supportsEditor || editor.flight !== undefined || editor.saving;
  const b1aRecovery = showB1aRecovery && (agent.status !== "offline" || !managedNotice) ? <AgentSettingsRecovery editor={editor} /> : null;
  const memory = snapshot?.cards.find(({ id }) => id === "memory");
  const memoryMode = memory?.variants?.find(({ id }) => id === memory.selectedVariant)?.title;
  const display = agent.status === "online" ? snapshot : null;
  const notice = agent.status === "offline" ? (managedNotice ? null : "This agent is offline. Capability status is unavailable; no readiness is assumed.")
    : agent.status === "degraded" ? "This agent’s connection is degraded. Capability status cannot be confirmed; check the connection and try again. No readiness is assumed."
    : agent.supportsCapabilitySetup !== true ? "This agent version doesn't report capabilities. Update the agent to view readiness and manual setup steps." : null;
  const actionSnapshot = agent.supportsCapabilityActions === true && actions?.identity === identity ? actions.snapshot : null;
  if (notice && !showEditor) return <>{credentialWarning}<div className="settings-notice">{notice}</div><AgentSettingsNotices editor={editor} catalog={catalog} />{b1aRecovery}</>;
  const errorNotice = <div className="settings-notice">Capability validation is unavailable. {snapshot !== null && "Showing the last report below, not a fresh check. "}Run <code>mono-agent validate</code> in the agent folder. <button className="settings-button" type="button" onClick={() => setRevision((value) => value + 1)}>Retry capability status</button></div>;
  if (display === null && !showEditor) return <>{credentialWarning}{error ? errorNotice : managedNotice ? null : <p role="status">Reading capability status… Checking this agent’s configuration; this can take a few seconds.</p>}<AgentSettingsNotices editor={editor} catalog={catalog} />{b1aRecovery}</>;
  const refresh = () => { setRevision(value => value + 1); editor.refresh(); };
  const renderAction = (action: CapabilityAction) => actionSnapshot && <CapabilityActionControls agent={agent} action={action} process={actionSnapshot.process} restart={restart} refresh={refresh}
    saved={saved[action.id] ?? null} isCurrent={() => currentIdentity.current === identity}
    setSaved={(value) => setSaved((prior) => ({ ...prior, [action.id]: currentIdentity.current === identity ? value : { ...value, uncertain: true } }))} />;
  const toolsReported = display?.cards.some(card => card.id === "tools");
  const showsCredentials = (node: CapabilityNode) => agent.supportsCredentialSetup === true &&
    Boolean(node.card || (node.id === "web-search" || node.id === "web-fetch") && (toolsReported || editor.groups.some((group) => group.group === "web")));
  const readOnlyGroups = capabilityGroups(agent, display, actionSnapshot).map(group => ({ ...group, nodes: group.nodes.map((node): CapabilityNode => {
    const action = actionSnapshot?.actions.find(item => node.fields.some(field => field.disposition === "action" && field.value === item.id));
    const outcome = action && saved[action.id];
    const credentialFields = node.fields.filter(field => field.disposition === "credential");
    const notices = credentialFields.map(field => credentialNotice(field.value));
    if (outcome?.uncertain || notices.some(notice => notice?.outcome === "unknown" && !notice.inFlight)) {
      return { ...node, state: "attention", next: "Inspect the last save before retrying." };
    }
    if (showsCredentials(node) && (notices.some(notice => notice?.outcome === "saved-config-pending") ||
      (reportedConfigPending?.identity === identity && credentialFields.some(field => reportedConfigPending.cards.has(field.value))))) {
      return { ...node, state: "attention", next: "Retry configuration only." };
    }
    if (node.state !== "attention" && (notices.some(notice => notice?.outcome === "saved") ||
      (action && actionSnapshot && outcome && !outcome.configuredOnly && outcome.startedAt === actionSnapshot.process.startedAt))) {
      return { ...node, state: "pending", next: "Check saved settings and activation below." };
    }
    if (action?.available && !action.active && !node.next) return { ...node, next: "Review and Save below, or use manual setup. Saving does not activate the feature." };
    return node;
  }) }));
  const groups = showEditor ? expandedCapabilityGroups(editableCapabilityGroups(readOnlyGroups, editor), editor) : readOnlyGroups;
  const undo = actionSnapshot?.actions.find(item => item.id === "config-undo");
  const setOpen = (id: string, open: boolean) => session.setExpansionBySource(prior => {
    const entry = prior.get(agent.sourceId);
    if (entry?.[id] === open) return prior;
    return new Map(prior).set(agent.sourceId, { ...entry, [id]: open });
  });
  const focusIssue = (issue: AgentSettingsIssue) => {
    if (issue.field === undefined) return;
    const id = issue.field;
    const group = editorGroups.find((group) => (group.fields as readonly FieldIdV1[]).includes(id) || ("advanced" in group && (group.advanced.fields as readonly FieldIdV1[]).includes(id)));
    if (!group) return;
    setOpen("capability-group-identity-models", true);
    setOpen(`capability-${group.id}`, true);
    if ("advanced" in group && (group.advanced.fields as readonly FieldIdV1[]).includes(id)) setOpen(`capability-${group.advanced.id}`, true);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const node = document.getElementById(`agent-setting-${id === "runtime.effort" || id === "runtime.model.context1M" ? "runtime.model" : id}`);
      const target = issue.row === undefined ? (node?.querySelector<HTMLElement>("input:not(:disabled)") ?? node?.querySelector<HTMLElement>("select:not(:disabled),button:not(:disabled)")) : node?.querySelector<HTMLElement>(`[aria-label="Fallback ${issue.row + 1} model"]`);
      target?.focus();
    }));
  };
  const jump = (target: NonNullable<SettingsV2Unavailable["target"]>) => {
    const node = target === "memory" ? "memory" : expandedNodes[target];
    const group = groups.find((group) => group.nodes.some(({ id }) => id === node));
    if (group) setOpen(`capability-group-${group.id}`, true);
    setOpen(`capability-${node}`, true);
    requestAnimationFrame(() => requestAnimationFrame(() => document.querySelector<HTMLElement>(`#capability-${node} > summary`)?.focus()));
  };
  const focusExpandedIssue = (issue: SettingsV2Issue) => {
    if (!issue.field) return;
    const [group, capability] = SETTINGS_V2_FIELDS[issue.field];
    setOpen(group === "delegation" || group === "helpers" ? "capability-group-delegation-background" : group === "providers" ? "capability-group-identity-models" : group === "telegram" || group === "slack" || group === "cron" || group === "webhook-endpoints" || group === "trigger-folders" || isSettingsV2Listener(group) ? "capability-group-channels-automation" : "capability-group-tools-web", true);
    setOpen(`capability-${expandedNodes[capability]}`, true);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const field = document.getElementById(`agent-setting-${issue.field}`);
      const detail = field?.closest("details");
      if (detail) detail.open = true;
      field?.querySelector<HTMLElement>("input:not(:disabled),button:not(:disabled),select:not(:disabled)")?.focus();
    }));
  };
  const content = <>
    {notice && <div className="settings-notice">{notice}</div>}
    {error && errorNotice}
    <AgentSettingsNotices editor={editor} catalog={catalog} />
    <p className="settings-section-summary">What {agent.label} can do and how it is configured.</p>
    {display && <div className="capability-report-status">
      <p className="settings-row-note"><strong>Checked <time dateTime={display.observedAt}>{new Date(display.observedAt).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}</time></strong> {display.observation === "loaded-snapshot" ? "against the startup snapshot, not later edits." : "against the saved config."} Passing checks do not prove that a provider or server responds.</p>
      <button type="button" className="settings-button" aria-label="Refresh capability status" onClick={refresh}><Icon name="refresh" size={12} />Refresh</button>
    </div>}
    {display === null && !error && !notice && !managedNotice && <p role="status">Reading capability status… Checking this agent’s configuration; this can take a few seconds.</p>}
    {agent.status === "online" && !supportsEditor && <p className="settings-row-note">This agent version can’t edit these settings here. Update the agent to use the editor.</p>}
    {agent.supportsCapabilityActions !== true && <p className="settings-notice">This agent version has no console Enable actions. Use manual setup or update the agent.</p>}
    {actionsError && <p className="settings-notice">Enable availability could not be verified. Refresh capability status; no write is assumed.</p>}
    {!actionSnapshot && Object.values(saved).some(value => value.uncertain) && <p role="alert">{CAPABILITY_SAVE_UNCERTAIN}</p>}
    <CapabilityTree agent={agent} groups={groups} expansion={session.expansionBySource.get(agent.sourceId)} onOpen={setOpen} link={link} preflight={display?.hostPreflight} anchor={anchor}
      control={(node, field) => {
        if (field.disposition === "expanded") {
          // Webhook endpoints are their own group, shown inside the Webhook node beside the listener.
          const group = editor.groups.find((group) => group.group !== "webhook-endpoints" && group.group !== "trigger-folders" && group.fields.some(({ id }) => SETTINGS_V2_FIELDS[id][1] === field.value));
          const endpoints = field.value === "webhook" ? editor.groups.find((group) => group.group === "webhook-endpoints") : undefined;
          const channel = group?.group === "telegram" || group?.group === "slack" ? group.group : undefined;
          const channelKeys = channel && agent.supportsCredentialSetup ? (channel === "slack" ? ["bot", "app"] as const : ["bot"] as const).map((field) =>
            <CredentialControls key={field} agent={agent} card={channel} restart={restart} notice={credentialNotice(channel)} saveRevision={credentialNotices[channel]?.saveRevision ?? 0}
              disclosureTitle={field === "bot" ? "Bot token" : "App token"} channelKey={{ field, state: group?.channelSetup?.[field],
                required: ["needs-token", "needs-both-tokens"].includes(group?.channelSetup?.activation?.code ?? ""),
                pending: group?.channelSetup?.activation?.target === "credential-setup" }}
              onReportedConfigPending={(pending) => recordConfigPending(channel, pending)} setNotice={(value, settled) => { retainCredentialNotice(channel, value, settled); if (settled) editor.refresh(); }} />) : undefined;
          const listener = group && isSettingsV2Listener(group.group) ? group.group : undefined;
          const hostField = listener === "webhook" ? "webhook.host" : "openaiApi.host";
          const hostDraft = editor.expanded[hostField];
          const bearer = listener && agent.supportsCredentialSetup ? <CredentialControls agent={agent} card={listener} restart={restart} notice={credentialNotice(listener)}
            saveRevision={credentialNotices[listener]?.saveRevision ?? 0} disclosureTitle="Client bearer" channelKey={{ field: "bearer", state: group?.listener?.bearer,
              pending: group?.listener?.pending !== undefined, required: !listenerLoopback(hostDraft?.kind === "set" ? hostDraft.value : hostDraft === undefined ? group?.listener?.saved?.host : undefined) }}
            onReportedConfigPending={(pending) => recordConfigPending(listener, pending)} setNotice={(value, settled) => { retainCredentialNotice(listener, value, settled); if (settled) editor.refresh(); }} /> : undefined;
          return group ? <ExpandedCapability endpoints={endpoints} channelKeys={channelKeys ?? bearer} key={`${agent.sourceId}:${group.revision}:${field.value}`} capability={field.value} snapshot={group} editor={editor} catalog={catalog} label={agent.label} {...(memoryMode === undefined ? {} : { memoryMode })} jump={jump} providerLink={link?.("providers", "Sign-in on Providers")} /> : null;
        }
        if (field.disposition === "setting") {
          const setting = editor.snapshot?.fields.find((item) => item.id === field.fieldId);
          return setting ? <AgentSettingsField field={setting} editor={editor} catalog={catalog} /> : null;
        }
        if (field.disposition === "action") {
          const action = actionSnapshot?.actions.find(item => item.id === field.value);
          return action ? renderAction(action) : null;
        }
        if (field.disposition !== "credential" || !showsCredentials(node)) return null;
        const card = field.value;
        const disclosure = node.fields.some((item) => item.disposition === "expanded") && (node.id === "web-search" || node.id === "web-fetch");
        return <CredentialControls agent={agent} card={card} restart={restart} notice={credentialNotice(card)} saveRevision={credentialNotices[card]?.saveRevision ?? 0}
          {...(disclosure ? { disclosureTitle: field.label } : {})}
          onReportedConfigPending={(pending) => recordConfigPending(card, pending)} setNotice={(value, settled) => retainCredentialNotice(card, value, settled)} />;
      }} />
    {showB1aRecovery ? b1aRecovery : undo && (undo.reason !== "undo-unavailable" || saved[undo.id] != null) && <article className="capability-recovery" aria-labelledby="capability-recovery">
      <h2 id="capability-recovery">Configuration recovery</h2>
      <p className="settings-row-note">One-level Undo of the last console save.{undo.available ? " A console save is on record and Undo is available." : ""}</p>
      {renderAction(undo)}
    </article>}
    <p className="settings-row-note"><Terminal /> means these settings are changed in the agent folder, not in the console.</p>
    {showEditor && <><AgentSettingsBar editor={editor} agent={agent} restartLink={restartLink} onDiscard={() => requestAnimationFrame(() => document.querySelector<HTMLElement>("#capability-identity > summary")?.focus())} />
      <AgentSettingsReview editor={editor} label={agent.label} catalog={catalog} onIssue={focusIssue} onExpandedIssue={focusExpandedIssue} compound={compound} runningCount={runningCount} /></>}
  </>;
  return showEditor ? <div className="cap-editor">{content}</div> : content;
}
