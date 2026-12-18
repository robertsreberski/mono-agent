import { useState } from "react";
import type { SettingsV2Issue } from "../../../../../channel-operator/src/agent-settings-v2.js";
import type { SettingsCatalog } from "./AgentSettingsField";
import { expandedIssueContent } from "./ExpandedSettings";
import { catalogEfforts } from "./model-source";
import { ProfileAccess, ProfileAdvanced, ProfileLimits } from "./ProfileAccessSection";
import { ProfileIdentity, ProfileInstructions } from "./ProfileIdentitySections";
import { ProfileModels } from "./ProfileModelsSection";
import { SettingsSheet, useSheetDismiss } from "./SettingsSheet";
import { approvedModels, profileIssues, type ProfileView, type SubagentsAction, type SubagentsDraft } from "./subagent-draft";
import { neverForProfiles } from "./subagents-model";


/**
 * One profile, edited in place in the shared draft: every control is one reducer action, so closing and
 * reopening the sheet shows exactly what Review will send.
 */
export function SubagentProfileSheet({ draft, view, dispatch, catalog, label, locked, mobile, promptFileUnavailable, knownTools, servers, inherited, issues, onClose }: {
  readonly draft: SubagentsDraft; readonly view: ProfileView; readonly dispatch: (action: SubagentsAction) => void;
  readonly catalog: SettingsCatalog; readonly label: string; readonly locked: boolean; readonly mobile: boolean; readonly promptFileUnavailable: boolean;
  readonly knownTools: readonly string[]; readonly servers: readonly string[];
  /** The run limits this profile inherits, draft-aware. */
  readonly inherited: { readonly timeoutMs: number; readonly maxTurns: number };
  /** What the agent's Review said about profiles. */
  readonly issues: readonly SettingsV2Issue[];
  /** `then: "models"` closes the sheet to add an approved model. */
  readonly onClose: (announcement?: string, then?: "models") => void;
}) {
  const dismiss = useSheetDismiss(mobile, onClose);
  const [promptMode, setPromptMode] = useState<"prompt" | "promptPath">(view.instructions.kind === "file" ? "promptPath" : "prompt");
  const problems = profileIssues(draft, view, catalogEfforts(catalog));
  // Missing basics are listed once at the top; anything else is named at its field.
  const basics = problems.filter(({ cell }) => (cell === "name" && view.name === "") || cell === "description" || cell === "instructions");
  const fixedName = !view.isNew && typeof draft.profiles.stored.find(({ handle }) => handle === view.handle)?.cells.name === "string";
  const common = { view, dispatch, locked, label, issues: problems };
  const remove = () => {
    dispatch({ type: "profile-remove", index: view.index });
    dismiss(`${view.name || "New profile"} removed.${view.isNew ? "" : " Restore is available until you save."}`);
  };
  const revert = () => {
    setPromptMode(typeof draft.profiles.stored.find(({ handle }) => handle === view.handle)?.cells.promptPath === "string" ? "promptPath" : "prompt");
    dispatch({ type: "profile-revert", index: view.index });
  };
  return <SettingsSheet title={view.name || "New profile"} description={`${view.isNew ? "New saved profile" : "Saved profile"} · edits join your unsaved changes`} mobile={mobile}
    closeLabel={mobile ? "Back to profiles" : "Close profile"} dismiss={() => dismiss()}
    footer={<>
      <button type="button" className="settings-button is-danger" disabled={locked} onClick={remove}>Remove profile</button>
      {!view.isNew && view.dirty && <button type="button" className="settings-button is-ghost" disabled={locked} onClick={revert}>Revert</button>}
      <button type="button" className="settings-button is-primary" onClick={() => dismiss()}>Done</button>
    </>}>
    {issues.map((issue, i) => <p key={i} className="settings-notice cap-error" role="alert">{expandedIssueContent(issue)}</p>)}
    {basics.length > 0 && <p className="settings-notice" role="status"><span><strong>Before it can be saved:</strong> {basics.map(({ text }) => text).join(" ")}</span></p>}
    <ProfileIdentity {...common} fixedName={fixedName} />
    <ProfileInstructions {...common} mode={promptMode} onMode={setPromptMode} fileUnavailable={promptFileUnavailable} />
    <ProfileModels {...common} inventory={approvedModels(draft.models)} catalog={catalog} onAddModels={() => dismiss(undefined, "models")} />
    <ProfileAccess {...common} />
    <ProfileAdvanced {...common} knownTools={knownTools.filter((tool) => !neverForProfiles(tool))} servers={servers} inheritedTurns={inherited.maxTurns} />
    <ProfileLimits {...common} inheritedMs={inherited.timeoutMs} />
    <p className="settings-row-note">Persistent subagents keep the profile they started with until they are closed.</p>
  </SettingsSheet>;
}
