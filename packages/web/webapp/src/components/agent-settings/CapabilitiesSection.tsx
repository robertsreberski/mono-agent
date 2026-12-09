import { CredentialControls, CREDENTIAL_SAVE_UNCERTAIN, type CredentialNotice } from "./CredentialControls";
import type { ReactNode } from "react";
import { CapabilityActionControls, CAPABILITY_SAVE_UNCERTAIN, type CapabilityRestartState, type CapabilitySavedState } from "./CapabilityActionControls";
import { useEffect, useRef, useState } from "react";
import { api } from "../../api";
import type { AgentSummary, WebCapabilitySetupSnapshot, WebCapabilityActionsSnapshot, WebCredentialSaveRequest } from "../../types";

type Card = WebCapabilitySetupSnapshot["cards"][number];
const statusLabel = { ok: "Ready", waiting: "Waiting", disabled: "Disabled", error: "Needs attention" } as const;
const statusIcon = { ok: "✓", waiting: "◷", disabled: "−", error: "!" } as const;
type CapabilityAction = WebCapabilityActionsSnapshot["actions"][number];
function subagentsStatus(action: CapabilityAction): "ok" | "error" | "disabled" {
  // Enabling is proven by the running process, not by a saved candidate.
  if (action.active) return "ok";
  return action.reason === "subagents-denied" || action.reason === "candidate-invalid" ? "error" : "disabled";
}
function subagentsAction(snapshot: WebCapabilityActionsSnapshot) {
  return snapshot.actions.find(action => action.id === "subagents-enable");
}
function Status({ status }: { readonly status: Card["status"] }) {
  return <span className={`capability-status is-${status}`}><span aria-hidden="true">{statusIcon[status]}</span> {statusLabel[status]}</span>;
}
function nextStep(card: Card): string {
  if (card.id === "tracing" && card.status === "ok") return "Inspect local run evidence with mono-agent runs.";
  if (card.status === "error") return "Run mono-agent validate to diagnose configuration before restarting.";
  if (card.status === "waiting") return "Complete the prerequisites below, then run mono-agent validate.";
  if (card.status === "disabled") {
    const field = card.ownedConfigPaths[0];
    if (field !== undefined) {
      const hasEnv = card.steps.some((step) => /^[A-Z_][A-Z0-9_]*=/m.test(step));
      return `${hasEnv ? "Set the .env tokens and add" : "Add"} the ${field} block, then validate and restart.`;
    }
    return card.steps[0] ?? card.requirements[0] ?? "Run mono-agent validate.";
  }
  return "Configuration checks passed. Run mono-agent validate to check live readiness.";
}

interface InstructionStep {
  readonly prose: string;
  readonly blocks: { readonly kind: "json" | "env"; readonly text: string }[];
}

/** Older agents send strings: group examples for display without changing the wire. */
function instructionSteps(steps: readonly string[]): InstructionStep[] {
  const result: InstructionStep[] = [];
  const envLine = /^(?:export\s+)?[A-Z_][A-Z0-9_]*=/;
  const addBlock = (kind: "json" | "env", text: string) => {
    if (result.length === 0) result.push({ prose: "Review this example in the owner terminal.", blocks: [] });
    result[result.length - 1]!.blocks.push({ kind, text });
  };
  for (let index = 0; index < steps.length; index++) {
    const step = steps[index]!;
    if (step.trimStart().startsWith("{")) {
      try { JSON.parse(step); addBlock("json", step); continue; } catch { /* Not JSON: retain the prose. */ }
    }
    const lines: string[] = [];
    let cursor = index;
    while (cursor < steps.length && steps[cursor]!.split("\n").every((line) => line.trim() === "" || line.trimStart().startsWith("#") || envLine.test(line))) {
      lines.push(steps[cursor++]!);
    }
    if (lines.some((line) => line.split("\n").some((item) => envLine.test(item)))) {
      addBlock("env", lines.join("\n")); index = cursor - 1; continue;
    }
    result.push({ prose: step, blocks: [] });
  }
  return result;
}

export function CapabilityCard({ card, children, actionNext }: { readonly card: Card; readonly children?: ReactNode; readonly actionNext?: string | undefined }) {
  const [variant, setVariant] = useState(card.selectedVariant ?? card.variants?.[0]?.id);
  const choice = card.variants?.find((item) => item.id === variant) ?? card;
  return <article className="capability-card" aria-labelledby={`capability-${card.id}`}>
    <div className="capability-heading"><h3 id={`capability-${card.id}`}>{card.title}</h3><Status status={card.status} /></div>
    <p className="capability-purpose" title={card.purpose}>{card.purpose}</p>
    <p className="capability-next"><strong>Next:</strong> {actionNext ?? nextStep(card)}</p>
    {children}
    <details className="capability-details"><summary>Details &amp; manual setup</summary>
      {card.variants && <>
        <label className="capability-choice">Inspect memory tier (read-only)
          <select value={variant} onChange={(event) => setVariant(event.target.value)}>
            {card.variants.map((item) => <option key={item.id} value={item.id}>{item.title}{card.selectedVariant === item.id ? " · configured" : " · not selected"}</option>)}
          </select>
        </label>
        <p><Status status={choice.status} /></p>
      </>}
      <p>{choice.purpose}</p>
      <h4>What you need</h4><ul>{choice.requirements.map((item) => <li key={item}>{item}</li>)}</ul>
      <h4>Usage / cost</h4><p>{choice.usage}</p>
      <h4>Validation evidence</h4><ul>{card.evidence.map((item) => <li key={item.id}><code>{item.id}</code>: {item.status}</li>)}</ul>
      <h4>How to enable / next steps</h4>
      {choice.ownedConfigPaths.length > 0 && <p>Config fields: <code>{choice.ownedConfigPaths.join(", ")}</code></p>}
      <ol className="capability-steps">{instructionSteps(choice.steps).map((step, index) => <li key={index}>
        <p className="capability-step-prose">{step.prose}</p>
        {step.blocks.map((block, blockIndex) => <pre key={blockIndex} aria-label={block.kind === "json" ? "JSON configuration example" : ".env placeholders"}><code>{block.text}</code></pre>)}
      </li>)}</ol>
    </details>
  </article>;
}

const credentialCardsFor: Readonly<Record<string, readonly WebCredentialSaveRequest["card"][]>> = {
  "channel:telegram": ["telegram"], "channel:slack": ["slack"], "channel:openai-api": ["openai-api"],
  "channel:a2a": ["a2a"], memory: ["embeddings"], tools: ["parallel-search", "parallel-fetch", "ollama-search"],
};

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
  return { savedBySource, setSavedBySource, credentialsBySource, setCredentialsBySource, errorsBySource, setErrorsBySource };
}

export function capabilityNeedsAttention(agent: AgentSummary, session: ReturnType<typeof useCapabilitySession>): boolean {
  const evidence = session.errorsBySource.get(agent.sourceId);
  return (agent.status === "online" && agent.supportsCapabilitySetup === true && evidence?.identity === capabilityIdentity(agent) &&
    (evidence.setup === true || agent.supportsCapabilityActions === true && evidence.actions === true)) ||
    Object.values(session.savedBySource.get(agent.sourceId) ?? {}).some(value => value.uncertain) ||
    Object.values(session.credentialsBySource.get(agent.sourceId) ?? {}).some(entry => entry.notice?.outcome === "unknown" && !entry.notice.inFlight);
}

export function CapabilitiesSection({ session, ...props }: { readonly agent: AgentSummary; readonly restart?: CapabilityRestartState; readonly active?: boolean; readonly session?: ReturnType<typeof useCapabilitySession> }) {
  const ownSession = useCapabilitySession();
  return <CapabilityContent {...props} session={session ?? ownSession} />;
}

function CapabilityContent({ agent, restart = null, active = true, session }: { readonly agent: AgentSummary; readonly restart?: CapabilityRestartState; readonly active?: boolean; readonly session: ReturnType<typeof useCapabilitySession> }) {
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
  if (!active) return null;
  const actionSnapshot = agent.supportsCapabilityActions === true && actions?.identity === identity ? actions.snapshot : null;
  if (agent.status === "offline") return <>{credentialWarning}<div className="settings-notice">This agent is offline. Capability status is unavailable; no readiness is assumed.</div></>;
  if (agent.status === "degraded") return <>{credentialWarning}<div className="settings-notice">This agent’s connection is degraded. Capability status cannot be confirmed; check the connection and try again. No readiness is assumed.</div></>;
  if (agent.supportsCapabilitySetup !== true) return <>{credentialWarning}<div className="settings-notice">This agent version doesn't report capabilities. Update the agent to view readiness and manual setup steps.</div></>;
  const errorNotice = <div className="settings-notice">Capability validation is unavailable. {snapshot !== null && "Showing the last report below, not a fresh check. "}Run <code>mono-agent validate</code> in the agent folder. <button className="settings-button" type="button" onClick={() => setRevision((value) => value + 1)}>Retry capability status</button></div>;
  if (snapshot === null) return <>{credentialWarning}{error ? errorNotice : <p role="status">Reading capability status… Checking this agent’s configuration; this can take a few seconds.</p>}</>;
  return <>
    {error && errorNotice}
    <p className="settings-section-summary">Preview and save supported setup changes, or follow manual instructions. The recovery panel can undo the last available console save. Credential values are write-only.</p>
    <p className="settings-notice capability-scope">Ready means local configuration checks passed, not that providers, embeddings, browsers or servers respond. Run <code>mono-agent validate</code> in the agent folder for live checks.</p>
    <div className="capability-report-status">
      <p className="settings-section-summary">Checked <time dateTime={snapshot.observedAt}>{new Date(snapshot.observedAt).toLocaleTimeString()}</time>. {snapshot.observation === "loaded-snapshot" ? "Uses settings from the agent’s last start, not later edits." : "Uses saved settings."} Restart after editing settings or .env.</p>
      <button type="button" className="settings-button" onClick={() => setRevision((value) => value + 1)}>Refresh capability status</button>
    </div>
    {agent.supportsCapabilityActions !== true && <p className="settings-notice">This agent version has no console Enable actions. Use manual setup or update the agent.</p>}
    {actionsError && <p className="settings-notice">Enable availability could not be verified. Refresh capability status; no write is assumed.</p>}
    {!actionSnapshot && Object.values(saved).some((value) => value.uncertain) && <p role="alert">{CAPABILITY_SAVE_UNCERTAIN}</p>}
    <h2 className="settings-section-title capability-section-title">Setup &amp; readiness</h2>
    <div className="capability-grid">
      {actionSnapshot && (() => {
        const undo = actionSnapshot.actions.find((item) => item.id === "config-undo");
        if (undo === undefined || (undo.reason === "undo-unavailable" && saved[undo.id] == null)) return null;
        return <article className="capability-card" aria-labelledby="capability-recovery">
          <div className="capability-heading"><h3 id="capability-recovery">Configuration recovery</h3></div>
          <p className="capability-purpose">One-level Undo of the last console save.{undo.available ? " A console save is on record and Undo is available." : ""}</p>
          <CapabilityActionControls agent={agent} action={undo} process={actionSnapshot.process} restart={restart} refresh={() => setRevision((value) => value + 1)} saved={saved[undo.id] ?? null} isCurrent={() => currentIdentity.current === identity} setSaved={(value) => setSaved((prior) => ({ ...prior, [undo.id]: currentIdentity.current === identity ? value : { ...value, uncertain: true } }))} />
        </article>;
      })()}
      {actionSnapshot && (() => {
        const subagents = subagentsAction(actionSnapshot);
        if (subagents === undefined) return null;
        const status = subagentsStatus(subagents);
        return <article className="capability-card" aria-labelledby="capability-subagents">
          <div className="capability-heading"><h3 id="capability-subagents">Subagents</h3><span className={`capability-status is-${status}`}><span aria-hidden="true">{statusIcon[status]}</span> {status === "ok" ? "Enabled" : statusLabel[status]}</span></div>
          <p className="capability-purpose">Let the agent delegate to its configured subagents. Enable turns on delegation and, only for a restrictive explicit allowlist, adds the Agent tool. Omitted or allow-all policy, deny rules and profiles are never changed.</p>
          <CapabilityActionControls agent={agent} action={subagents} process={actionSnapshot.process} restart={restart} refresh={() => setRevision((value) => value + 1)} saved={saved[subagents.id] ?? null} isCurrent={() => currentIdentity.current === identity} setSaved={(value) => setSaved((prior) => ({ ...prior, [subagents.id]: currentIdentity.current === identity ? value : { ...value, uncertain: true } }))} />
          <details className="capability-details"><summary>Details & manual setup</summary>
            <h4>Manual config</h4>
            <p>Back up <code>mono-agent.config.json</code> first. Set <code>subagents.enabled</code> to <code>true</code> and, only for a restrictive explicit allowlist, add <code>Agent</code>. An omitted or <code>"*"</code> policy needs no change. Never remove deny rules. Run <code>mono-agent validate</code>, then restart.</p>
            <pre aria-label="JSON configuration example"><code>{`{
  "subagents": {
    "enabled": true
  },
  "tools": {
    "allowedTools": ["Read", "Glob", "Grep", "Agent"]
  }
}`}</code></pre>
          </details>
        </article>;
      })()}
      {snapshot.cards.map((card) => {
        const action = actionSnapshot?.actions.find((item) => item.id === (card.id === "memory" ? "memory-lite" : card.id === "channel:cron" ? "cron-controls" : ""));
        const actionNext = action?.active ? "Inspect readiness evidence below."
          : action?.reason === "already-configured" || (action?.available && saved[action.id] && !saved[action.id]?.uncertain) ? "Check saved settings and activation below; saving does not restart the agent."
          : action?.available ? "Review and Save below, or use manual setup. Saving does not activate the feature." : undefined;
        const credentialCards = credentialCardsFor[card.id] ?? [];
        return <CapabilityCard key={`${agent.sourceId}:${card.id}`} card={card} actionNext={actionNext}>{action && actionSnapshot && <CapabilityActionControls agent={agent} action={action} process={actionSnapshot.process} restart={restart} refresh={() => setRevision((value) => value + 1)} saved={saved[action.id] ?? null} isCurrent={() => currentIdentity.current === identity} setSaved={(value) => setSaved((prior) => ({ ...prior, [action.id]: currentIdentity.current === identity ? value : { ...value, uncertain: true } }))} />}{agent.supportsCredentialSetup === true && credentialCards.map((credentialCard) => <CredentialControls key={credentialCard} agent={agent} card={credentialCard} restart={restart} notice={credentialNotice(credentialCard)} saveRevision={credentialNotices[credentialCard]?.saveRevision ?? 0} setNotice={(value, settled) => retainCredentialNotice(credentialCard, value, settled)} />)}</CapabilityCard>;
      })}
    </div>
    {snapshot.hostPreflight && <details><summary>Host preflight (optional)</summary><ul>{snapshot.hostPreflight.checks.map((check) => <li key={check.id}>{check.id}: {check.status}</li>)}</ul></details>}
  </>;
}
