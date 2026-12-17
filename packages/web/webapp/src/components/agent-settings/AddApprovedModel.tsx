import { useId, useState } from "react";
import type { SettingsCatalog } from "./AgentSettingsField";
import { Text } from "./ExpandedSettings";
import { ModelChoicePicker } from "./ModelChoicePicker";
import { takenBy } from "./model-source";
import { SettingsSheet, SheetField, useSheetDismiss } from "./SettingsSheet";
import { aliasProblem, approvedModels, type ModelTarget, type SubagentsDraft } from "./subagent-draft";
import type { AgyListingState } from "./use-agy-listing";

/** A free alias for a model: its name without the provider, in the alias alphabet. */
export function suggestAlias(model: string, draft: SubagentsDraft): string {
  const base = model.slice(model.lastIndexOf(":") + 1).toLowerCase().replace(/[^a-z0-9-]+/gu, "-").replace(/-+/gu, "-").replace(/^-|-$/gu, "").slice(0, 40).replace(/-$/u, "") || "model";
  let name = base;
  for (let n = 2; aliasProblem(name, draft) !== undefined && n < 100; n += 1) name = `${base.slice(0, 36)}-${n}`;
  return name;
}

/** Adds one approved model: a model from any provider tab, then a suggested, editable alias. Nothing joins the list until Add. */
export function AddApprovedModel({ draft, catalog, mobile, label, followers, discovery, onCancel, onAdd }: {
  readonly draft: SubagentsDraft; readonly catalog: SettingsCatalog; readonly mobile: boolean; readonly label: string;
  /** Profiles that allow all approved models, so they get the new one too. */
  readonly followers: readonly string[];
  readonly discovery: AgyListingState;
  readonly onCancel: () => void; readonly onAdd: (name: string, target: ModelTarget) => void;
}) {
  const id = useId();
  // On a phone Add also leaves through the sheet's history entry, so the next Back leaves the page.
  const dismiss = useSheetDismiss(mobile, (added?: { readonly name: string; readonly target: ModelTarget }) => added === undefined ? onCancel() : onAdd(added.name, added.target));
  const [target, setTarget] = useState<ModelTarget>();
  const [alias, setAlias] = useState("");
  const [edited, setEdited] = useState(false);
  const problem = aliasProblem(alias, draft);
  const submit = () => { if (target !== undefined && problem === undefined) dismiss({ name: alias, target }); };
  const who = followers.length === 0 ? "" : ` ${followers.join(", ")} ${followers.length === 1 ? "allows" : "allow"} all approved models, so ${followers.length === 1 ? "it" : "they"} can use it once saved.`;
  return <SettingsSheet title="Add approved model" description="Joins your unsaved changes; save through Review" mobile={mobile} closeLabel="Cancel adding an approved model"
    className="sa-add-sheet" dismiss={() => dismiss()}
    footer={<>
      <button type="button" className="settings-button is-ghost" onClick={() => dismiss()}>Cancel</button>
      <button type="button" className="settings-button is-primary" disabled={target === undefined || problem !== undefined} onClick={submit}>Add</button>
    </>}>
    <form className="sa-sheet-group" onSubmit={(event) => { event.preventDefault(); submit(); }}>
      <SheetField label="Model" htmlFor={`${id}-model`}>
        <ModelChoicePicker catalog={catalog} id={`${id}-model`} label="Model" disabled={false} value={target} descriptionId={`${id}-model-note`}
          taken={takenBy(approvedModels(draft.models))} discovery={discovery}
          onChange={(next) => { setTarget(next); if (!edited || alias === "") { setAlias(suggestAlias(next.model, draft)); setEdited(false); } }} />
        <p id={`${id}-model-note`} className="settings-row-note">{target === undefined ? "Choose a model from any provider, Antigravity included."
          : target.harness === "antigravity-cli" ? `Approving it is consent: profiles that use it send their tasks and instructions to Google, under the Google account signed in to Antigravity on ${label}’s machine.${who}`
          : `A model ${label} runs itself.${who}`}</p>
      </SheetField>
      <SheetField label="Alias" htmlFor={`${id}-alias`}>
        <Text id={`${id}-alias`} maxLength={40} value={alias} placeholder="alias" aria-invalid={(target !== undefined && problem !== undefined) || undefined} aria-describedby={`${id}-alias-note`}
          onChange={(event) => { setAlias(event.currentTarget.value.trim()); setEdited(true); }} />
        <p id={`${id}-alias-note`} className={`settings-row-note${target !== undefined && problem !== undefined ? " cap-error" : ""}`}>
          {target !== undefined && problem !== undefined ? problem : `${label} and profiles name this model by it. It can’t be changed after the first save.`}</p>
      </SheetField>
    </form>
  </SettingsSheet>;
}
