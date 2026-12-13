import type { AgentSummary } from "../../types";
import type { SettingsCatalog } from "./AgentSettingsField";
import { AgentSettingsBar, AgentSettingsNotices, AgentSettingsReview } from "./AgentSettingsReview";
import { ProviderRows } from "./ExpandedSettings";
import type { useManagedSettingsOwner } from "./ManagedSettingsStatus";
import type { AgentSettingsEditor } from "./use-agent-settings-editor";

/** A second entry into the same settings draft, never a separate save path. */
export function ProviderSetup({ agent, editor, catalog, navigate, compound, runningCount }: {
  readonly agent: AgentSummary; readonly editor: AgentSettingsEditor; readonly catalog: SettingsCatalog;
  readonly navigate: (target: "agent" | "capabilities") => void;
  readonly compound: ReturnType<typeof useManagedSettingsOwner>["save"]; readonly runningCount: number | undefined;
}) {
  const supported = agent.agentSettingsV2Groups?.includes("providers");
  const field = editor.groups.find(({ group }) => group === "providers")?.fields.find(({ id }) => id === "providers");
  const locked = !editor.canSubmit || !editor.current || editor.drift || !!editor.flight || editor.saving || editor.error;
  const advanced = () => navigate("capabilities");
  const providerDraft = editor.count === 1 && editor.expanded.providers !== undefined && supported && field && !field.unavailable && !editor.error;
  const pending = field?.saved.state === "value" && Array.isArray(field.saved.value) && field.saved.value.some((row) => row.afterRestart);
  return <div className="cap-editor provider-setup">
    {agent.status !== "online" ? <p className="settings-row-note">Reconnect to add providers.</p>
      : !supported ? <p className="settings-row-note">Update the agent to add providers here.</p>
      : editor.error || editor.groupFailures.providers ? <p className="settings-row-note">Provider settings unavailable. <button className="settings-button" type="button" disabled={editor.loading} onClick={editor.refresh}>Retry settings</button></p>
      : !field && (!editor.current || editor.loading) ? <p className="settings-row-note">Reading provider settings…</p>
      : !field || field.unavailable || !["unset", "value"].includes(field.saved.state) ? <p className="settings-row-note">Provider definitions can’t be edited here. See Capabilities for details.</p>
      : <ProviderRows field={field} editor={editor} disabled={locked} label={agent.label} providerLink={null} compact />}
    {(providerDraft || editor.flight) && <AgentSettingsNotices editor={editor} catalog={catalog} />}
    {pending && !editor.count && !editor.flight && <p className="settings-row-note">After restart, return here to authenticate cloud providers. Select models in Capabilities → Model routes.</p>}
    {providerDraft || editor.complete?.providers && !editor.count && supported ? <>
      <AgentSettingsBar editor={editor} agent={agent} restartLink={() => navigate("agent")} onDiscard={() => document.querySelector<HTMLElement>(".provider-add button")?.focus()} />
      <AgentSettingsReview editor={editor} label={agent.label} catalog={catalog} compound={compound} runningCount={runningCount} onIssue={advanced} onExpandedIssue={advanced} />
    </> : editor.count > 0 && !editor.flight && <button className="settings-button" type="button" onClick={advanced}>Review all changes in Capabilities</button>}
  </div>;
}
