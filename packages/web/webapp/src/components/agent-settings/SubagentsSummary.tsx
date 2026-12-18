import { useState } from "react";
import type { SettingsV2BackgroundProjection } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { SUBAGENT_HARD_DENY } from "../../../../../contracts/src/subagent-tools.js";
import { humanDuration, type Availability, type Capacity, type FeatureState, type Reader } from "./subagents-model";
import type { AgentSettingsEditor } from "./use-agent-settings-editor";

type Navigate = (target: "agent" | "capabilities") => void;
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** Open the background setup and put the keyboard on its first control. */
export function openSetup() {
  const details = document.getElementById(SETUP_ID)?.closest("details");
  if (details && !details.open) details.open = true;
  requestAnimationFrame(() => {
    details?.scrollIntoView({ block: "start", behavior: "instant" });
    document.getElementById(SETUP_COUNT_ID)?.focus({ preventScroll: true });
  });
}
export const SETUP_ID = "subagents-background";
export const SETUP_COUNT_ID = "subagents-setup-count";

export function Summary({ cap, available, label, r, background, editor, locked, activationLocked }: { readonly cap: Capacity; readonly available: Availability; readonly label: string; readonly r: Reader;
  readonly background: SettingsV2BackgroundProjection | undefined; readonly editor: AgentSettingsEditor; readonly locked: boolean; readonly activationLocked: boolean }) {
  const [why, setWhy] = useState(false);
  const binding = cap.binding[0];
  const protection = protectionSummary(r, background, label);
  const delegationDraft = r.dirty("subagents.enabled");
  const savedOn = r.saved("subagents.enabled") === true;
  return <section className="sa-summary" aria-label="At a glance">
    <div className="sa-tile">
      <span className="sa-tile-label">Delegation</span>
      <strong className="sa-tile-value">{available.delegation ? "On" : "Off"}{delegationDraft && <span className="settings-chip is-warning">Draft</span>}
        {available.starts === "blocked" && <span className="settings-chip is-warning">Can’t start</span>}</strong>
      <span className="sa-tile-note">{delegationNote(available, label)}</span>
      <span className="sa-tile-actions">
        {delegationDraft ? <button type="button" className="settings-button is-ghost" disabled={locked} onClick={() => editor.changeExpanded("subagents.enabled")}>Revert</button>
          : savedOn ? <button type="button" className="settings-button is-ghost" disabled={locked} onClick={() => editor.changeExpanded("subagents.enabled", { kind: "set", field: "subagents.enabled", value: false })}>Turn off</button>
          : <button type="button" className="settings-button is-accent" disabled={locked || activationLocked || editor.count > 0} onClick={() => void editor.reviewChanges("subagents-enable")}
            title={editor.count > 0 ? "Review or discard your other changes first." : undefined}>Turn on delegation…</button>}
      </span>
    </div>
    <div className="sa-tile">
      <span className="sa-tile-label">At once</span>
      <strong className="sa-tile-value">{cap.mode === "off" ? "None" : cap.mode === "unknown" ? "Not known" : cap.mode === "background" ? `Up to ${cap.atOnce} in the background` : `Up to ${cap.atOnce} per reply`}</strong>
      <span className="sa-tile-note">{cap.mode === "off" || cap.mode === "unknown" ? available.reasons[0] : cap.mode === "background"
        ? <>In one conversation. Limited by {binding!.label.toLowerCase()} ({binding!.value}).</>
        : <>While the reply waits. No background subagents: {available.reasons[0]?.replace(/\.$/u, "").toLowerCase()}.</>}{" "}
        {(cap.mode === "reply" || cap.mode === "background") && <button type="button" className="sa-link" aria-expanded={why} onClick={() => setWhy(!why)}>Why?</button>}</span>
      <span className="sa-tile-actions"><button type="button" className="settings-button is-accent sa-setup-shortcut" onClick={openSetup}>Set up background…</button></span>
    </div>
    <div className="sa-tile">
      <span className="sa-tile-label">Each run</span>
      <strong className="sa-tile-value">{cap.run.limitedBy === "job-runtime-cap" ? "About" : "Up to"} {humanDuration(cap.run.ms)}</strong>
      <span className="sa-tile-note">or {cap.run.turns} model turns, whichever comes first{cap.run.limitedBy === "job-runtime-cap" ? "; an estimate under the background job limit set in the agent folder" : ""}.</span>
    </div>
    <div className={`sa-tile${protection.tone === "danger" ? " is-danger" : protection.tone === "warning" ? " is-warning" : ""}`}>
      <span className="sa-tile-label">Protection</span>
      <strong className="sa-tile-value">{protection.title}</strong>
      <span className="sa-tile-note">{protection.note}</span>
    </div>
    {why && (cap.mode === "reply" || cap.mode === "background") && <div className="sa-why" role="region" aria-label="What limits subagents at once">
      <p className="settings-row-note">The smallest of these applies. It is a configured ceiling, not a promise of free slots right now.</p>
      <dl>{cap.limits.map((limit) => <div key={limit.id} className={cap.binding.includes(limit) ? "is-binding" : undefined}><dt>{limit.label}{limit.shared && <span className="settings-chip">Shared</span>}</dt>
        <dd><strong>{limit.value}</strong>{limit.set ? "" : " · default"}{cap.binding.includes(limit) && <span className="settings-chip is-warning">Limits now</span>}<small>{limit.note}</small></dd></div>)}</dl>
      {cap.mode === "reply" && <p className="settings-row-note">Background subagents need all of these: {["delegation on", `Agent and AgentManage allowed for ${label}`, "persistent subagents on", "background work on and usable"].join(", ")}. Missing now: {available.reasons.join(" ")}</p>}
      {cap.queue && <p className="settings-row-note">More background work waits in a queue of {cap.queue.max} for up to {humanDuration(cap.queue.ageMs)}, then fails. A full queue refuses at once. A restart stops all background work.</p>}
    </div>}
  </section>;
}

const featureText = (state: FeatureState) => state === "on" ? "on" : state === "off" ? "off" : state === "blocked" ? "blocked" : "not known";

/** Configured settings next to what can actually run, given the agent's own tools. */
function delegationNote(available: Availability, label: string): string {
  if (!available.delegation) return `${label} doesn’t start subagents.`;
  if (available.starts === "blocked") return `Turned on, but no subagent can start: ${available.agentTool === "denied" ? "Agent is always blocked" : "Agent isn’t on the tool list"} for ${label}.`;
  if (available.starts === "unknown") return `Turned on. ${label}’s tool policy couldn’t be read here, so nothing is claimed about what can start.`;
  const persistentWhy = available.persistent === "blocked" ? ` (${available.manageTool === "denied" ? "AgentManage is blocked" : "AgentManage isn’t allowed"}: only one-off subagents run, while the reply waits)`
    : available.persistent === "unknown" ? " (AgentManage couldn’t be checked)" : "";
  return `Inline subagents ${featureText(available.inline)} · persistent ${featureText(available.persistent)}${persistentWhy}.`;
}

/** The background state for the folded section: off is a setting, not unavailability. */
export function backgroundStatus(available: Availability): string {
  if (available.persistent !== "on") return available.persistentSet ? "Persistent subagents can’t run" : "Persistent subagents off";
  return available.background === "off" ? "Background off" : available.background === "blocked" ? "Background blocked" : available.background === "unknown" ? "Background not reported" : "Background unavailable";
}

/** Saved protection only; a draft is named as unsaved, and nothing unreported is assumed. */
function protectionSummary(r: Reader, background: SettingsV2BackgroundProjection | undefined, label: string): { readonly title: string; readonly note: string; readonly tone?: "warning" | "danger" } {
  const savedMode = r.saved("sandbox.mode");
  const reported = r.group("sandbox") !== undefined;
  const drafted = r.dirty("sandbox.mode") || r.dirty("processJobs.enabled") ? " Your unsaved changes may change this; Review shows how." : "";
  if (background?.saved?.unprotectedState) return { title: "Unprotected job storage", tone: "danger", note: `The trusted-host setting in the agent folder keeps background job storage unprotected, as saved. Change it there.${drafted}` };
  if (background?.protection?.blocked) return { title: "Needs attention", tone: "danger", note: `Background protection state can’t be read, so commands and turns are refused. Run mono-agent doctor in the agent folder.${drafted}` };
  if (savedMode === "native") return { title: "Native sandbox, as saved", note: `Subagents run inside ${label}’s sandbox. The engine isn’t checked here.${drafted}` };
  if (background?.protection?.required) return { title: "Native sandbox required", tone: "warning", note: `Saved background settings protect job storage with the native sandbox. Without a working sandbox, commands and turns are refused. Not checked here.${drafted}` };
  // Without the background projection, retained job storage may still need protection.
  if (background === undefined || background.support === "invalid" || background.protection === undefined || !reported) {
    return { title: "Not fully reported", note: `Saved sandbox: ${savedMode === "off" ? "off" : savedMode === undefined ? "not set" : String(savedMode)}. This agent doesn’t report whether background job storage needs protection.${drafted}` };
  }
  if (savedMode === "off") return { title: "No sandbox, as saved", note: `${label}’s saved config turns the sandbox off; subagents inherit that.${drafted}` };
  return { title: "No sandbox set, as saved", note: `Subagents inherit ${label}’s setting.${drafted}` };
}


export function Inherited({ label, r, background, denied, navigate, available }: { readonly label: string; readonly r: Reader; readonly background: SettingsV2BackgroundProjection | undefined;
  readonly denied: readonly string[] | undefined; readonly navigate: Navigate; readonly available: Availability }) {
  const protection = protectionSummary(r, background, label);
  const network = r.saved("sandbox.network.mode");
  const networkText: Record<string, string> = { none: "No network", localhost: "This machine only", allowlist: "Listed hosts", all: "Any host" };
  return <div className="sa-inherit">
    <dl>
      <div><dt>Protection</dt><dd><strong>{protection.title}.</strong> {protection.note}</dd></div>
      {typeof network === "string" && <div><dt>Network for commands</dt><dd>{networkText[network] ?? network}, as saved</dd></div>}
      <div><dt>Blocked for {label}</dt><dd>{denied === undefined ? "Couldn’t be read here, so nothing is assumed; profile tool counts don’t include these blocks. Check Capabilities → Built-in tools."
        : denied.length ? <>{denied.join(", ")}. Also blocked for every subagent.</> : "Nothing is blocked."}</dd></div>
      <div><dt>Never for subagents</dt><dd>{SUBAGENT_HARD_DENY.join(", ")}. Subagents never start or steer other subagents.</dd></div>
      <div><dt>AskParent</dt><dd>{available.persistent === "on" ? `Persistent subagents can ask ${label} a question unless tool policy blocks AskParent. For Antigravity this requires edit, auto or unrestricted access and no MCP deny in saved CLI settings. Antigravity can’t be steered.`
        : available.persistent === "blocked" ? `Configured, but not offered now: persistent subagents can’t run. ${available.reasons.find((reason) => /Agent/u.test(reason)) ?? ""}`
        : available.persistent === "unknown" ? `Offered only if ${label} may use Agent and AgentManage, which couldn’t be read here.`
        : available.delegation ? "Not offered while persistent subagents are off." : "Not offered while delegation is off."}</dd></div>
      <div><dt>MCP servers</dt><dd>Native models get only the servers their profile lists. For eligible Antigravity turns, mono-agent provides one server with just the ask_parent tool.</dd></div>
      {background?.protection && background.protection.retainedRoots > 0 && <div><dt>Earlier job storage</dt><dd>{plural(background.protection.retainedRoots, "folder")} from earlier background work {background.protection.required ? "stay protected" : "remain"}.</dd></div>}
    </dl>
    <p className="settings-row-note">These are saved settings. The sandbox engine isn’t started or checked here.</p>
    <p className="settings-row-note"><strong>Still in the agent folder:</strong> the trusted-host setting <code>processJobs.unsafeAllowUnprotectedState</code>, the job runtime cap and queue, the persistent subagent storage folder, and prompt file contents.</p>
    <button type="button" className="settings-button" onClick={() => navigate("capabilities")}>Sandbox and tool policy in Capabilities</button>
  </div>;
}
