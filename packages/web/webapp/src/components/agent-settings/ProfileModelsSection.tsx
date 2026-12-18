import { useId } from "react";
import { Icon } from "../Icon";
import type { SettingsCatalog } from "./AgentSettingsField";
import { Select } from "./ExpandedSettings";
import { catalogEfforts, modelLabel, providerLabel, SourceBadge } from "./model-source";
import { problemOf, type SectionProps } from "./ProfileIdentitySections";
import { FieldNote, SheetField } from "./SettingsSheet";
import { effortChoice, type ApprovedModel } from "./subagent-draft";

const nameList = (names: readonly string[]) => names.length <= 5 ? names.join(", ") : `${names.slice(0, 4).join(", ")} and ${names.length - 4} more`;
const PARENT = "Parent’s current model";

/** Which approved models it may use, the one it runs when none is named, and that model's effort. */
export function ProfileModels({ view, dispatch, locked, label, issues, inventory, catalog, onAddModels }: SectionProps & {
  readonly inventory: readonly ApprovedModel[]; readonly catalog: SettingsCatalog; readonly onAddModels: () => void;
}) {
  const id = useId();
  const { index } = view;
  const explicit = inventory.filter((model) => model.explicit).map(({ name }) => name);
  const defaultProblem = problemOf(issues, "default"), effortProblem = problemOf(issues, "effort"), listProblem = problemOf(issues, "models");
  const effort = effortChoice(view, catalogEfforts(catalog));
  const defaultName = view.defaultModel === undefined ? undefined : modelLabel(view.defaultModel, catalog);
  const scope = view.all ? inventory.length === explicit.length ? "No approved models yet. Add the models subagents may use under Approved models."
      : `${label} picks any approved model per call: ${nameList(view.allowed.map(({ name }) => name))}, and any approved later.${explicit.length ? ` ${nameList(explicit)} ${explicit.length === 1 ? "needs" : "need"} a tick in a list.` : ""}`
    : view.listed.length === 0 ? `None ticked: it runs only on the parent’s current model.`
    : `Only the ticked models; models approved later aren’t added. ${label} picks one of these per call.`;
  const effortNote = effort.basis === "parent" ? "The parent’s current model decides which efforts apply."
    : effort.basis === "antigravity-unknown" ? `Antigravity doesn’t say which efforts ${defaultName} supports, so it runs at its own default.`
    : effort.basis === "native-unknown" ? `${defaultName} isn’t in ${label}’s model catalog, so its efforts can’t be checked here. ${label} checks the effort when you save.`
    : effort.options.length === 0 ? `${defaultName} has no reasoning effort, so it runs at its own default.`
    : `${defaultName} supports ${effort.options.join(", ")}. ${label} may pick another supported effort per call.`;
  return <section className="sa-sheet-group" aria-labelledby={`${id}-models-head`}><h3 id={`${id}-models-head`}>Models</h3>
    <SheetField label={<span id={`${id}-models`}>Models</span>}>
      <button type="button" role="switch" aria-checked={view.all} className="sa-all-switch" disabled={locked} aria-describedby={`${id}-models-note`}
        onClick={() => dispatch({ type: "profile-all-models", index, on: !view.all })}>
        <span>Allow all approved models</span>
        <span aria-hidden="true" className="settings-switch" data-checked={view.all || undefined}><span className="settings-switch-thumb" /></span></button>
      {!view.all && <div className="sa-pick" role="group" aria-labelledby={`${id}-models`} aria-describedby={`${id}-models-note`}>
        {inventory.map((model) => {
          const ticked = view.listed.includes(model.name);
          return <label key={model.key} className="sa-pick-row" data-pick={model.name}>
            <input type="checkbox" className="settings-checkbox" checked={ticked} disabled={locked} onChange={() => dispatch({ type: "profile-model", index, name: model.name, on: !ticked })} />
            <span className="sa-pick-text"><span>{model.name}</span><small>{modelLabel(model, catalog)}</small></span>
            <SourceBadge target={model} catalog={catalog} />
            {view.defaultAlias === model.name && <span className="settings-chip is-accent">Default</span>}
          </label>;
        })}
        {view.unknown.map((name) => <label key={`unknown-${name}`} className="sa-pick-row is-problem" data-pick={name}>
          <input type="checkbox" className="settings-checkbox" checked disabled={locked} aria-invalid="true" onChange={() => dispatch({ type: "profile-model", index, name, on: false })} />
          <span className="sa-pick-text"><span>{name}</span><small>Not an approved model</small></span></label>)}
      </div>}
      <FieldNote id={`${id}-models-note`} problem={listProblem}>{scope}</FieldNote>
      {inventory.length === 0 && <button type="button" className="settings-button" disabled={locked} onClick={onAddModels}><Icon name="new" size={14} />Add an approved model</button>}
    </SheetField>
    <SheetField label="Default model" htmlFor={`${id}-default`}>
      <Select id={`${id}-default`} disabled={locked} value={view.defaultAlias ?? "parent"} aria-invalid={defaultProblem !== undefined || undefined} aria-describedby={`${id}-default-note`}
        onChange={(event) => dispatch({ type: "profile-default", index, value: event.currentTarget.value })}>
        <option value="parent">{PARENT}</option>
        {view.defaultAlias !== undefined && view.defaultModel === undefined && <option value={view.defaultAlias}>{view.defaultAlias} (not one it may use)</option>}
        {view.allowed.map((model) => <option key={model.key} value={model.name}>{model.name} · {modelLabel(model, catalog)} · {providerLabel(model, catalog)}</option>)}
      </Select>
      <FieldNote id={`${id}-default-note`} problem={defaultProblem}>{view.defaultAlias === undefined ? `A start that names no model runs on the model ${label} is using at that moment.`
        : `Used when ${label} names no model.`}</FieldNote>
    </SheetField>
    <SheetField label="Effort" htmlFor={`${id}-effort`}>
      <Select id={`${id}-effort`} disabled={locked} value={view.effort ?? ""} aria-invalid={effortProblem !== undefined || undefined} aria-describedby={`${id}-effort-note`}
        onChange={(event) => dispatch({ type: "profile-effort", index, value: event.currentTarget.value || null })}>
        <option value="">Model default</option>
        {effort.options.map((level) => <option key={level} value={level}>{level}</option>)}
        {view.effort !== undefined && !effort.options.includes(view.effort) && <option value={view.effort}>{view.effort} ({effort.verified ? "not supported" : "as saved"})</option>}
      </Select>
      <FieldNote id={`${id}-effort-note`} problem={effortProblem}>{effortNote}</FieldNote>
    </SheetField>
  </section>;
}
