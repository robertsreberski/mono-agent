import { useId, useRef, useState } from "react";
import { SUBAGENT_MODEL_LIMIT } from "@mono-agent/contracts/subagent-presentation";
import { Icon } from "../Icon";
import { AddApprovedModel } from "./AddApprovedModel";
import type { SettingsCatalog } from "./AgentSettingsField";
import { Select, Text } from "./ExpandedSettings";
import { ModelChoicePicker } from "./ModelChoicePicker";
import { AntigravityConsent, offersContext1M, takenBy } from "./model-source";
import { aliasProblem, approvedModels, merged, modelUsage, type ApprovedModel, type ProfileView, type SubagentsAction, type SubagentsDraft } from "./subagent-draft";
import type { AgyListingState } from "./use-agy-listing";

/** An unsaved alias: drafted only once it is valid and free, so profiles that tick it follow it. */
function AliasInput({ draft, index, name, locked, noteId, dispatch, onProblem }: {
  readonly draft: SubagentsDraft; readonly index: number; readonly name: string; readonly locked: boolean; readonly noteId: string;
  readonly dispatch: (action: SubagentsAction) => void; readonly onProblem: (problem: string | undefined) => void;
}) {
  const [typed, setTyped] = useState<string>();
  return <Text aria-label={`Alias for ${name || "new approved model"}`} maxLength={40} disabled={locked} value={typed ?? name} aria-invalid={typed !== undefined || undefined} aria-describedby={noteId}
    onChange={(event) => {
      const text = event.currentTarget.value.trim();
      const problem = text === name ? undefined : aliasProblem(text, draft, index);
      if (problem === undefined) { setTyped(undefined); onProblem(undefined); if (text !== name) dispatch({ type: "model-rename", index, name: text }); }
      else { setTyped(event.currentTarget.value); onProblem(`${problem} The alias stays ${name} until then.`); }
    }}
    onBlur={() => { setTyped(undefined); onProblem(undefined); }} />;
}

/** One approved model: its alias, the model it runs from any provider, and which profiles use it. */
function ModelRow({ draft, model, count, views, catalog, label, locked, discovery, dispatch, announce }: {
  readonly draft: SubagentsDraft; readonly model: ApprovedModel; readonly count: number; readonly views: readonly ProfileView[]; readonly catalog: SettingsCatalog; readonly label: string; readonly locked: boolean;
  readonly discovery: AgyListingState; readonly dispatch: (action: SubagentsAction) => void; readonly announce: (text: string) => void;
}) {
  const id = useId();
  const [problem, setProblem] = useState<string>();
  const use = modelUsage(views).get(model.name) ?? { uses: [], offered: [] };
  const { index, name } = model;
  const note = problem ?? [use.uses.length ? `Used by ${use.uses.join(", ")}` : use.offered.length ? "" : "Not used by a profile",
    use.offered.length ? `${model.saved ? "Offered to" : "Joins"} ${use.offered.join(", ")} (all models)` : "",
    model.explicit ? "Explicit only: just profiles that tick it" : "", model.saved ? "" : "not saved"].filter(Boolean).join(" · ");
  // Choosing an Antigravity model for an alias approves it as much as adding one does.
  const consent = model.harness === "antigravity-cli" && model.newTarget;
  const move = (delta: -1 | 1) => {
    dispatch({ type: "model-move", index, delta });
    announce(`${name} moved to position ${index + delta + 1} of ${count}.`);
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-model-row="${index + delta}"] [data-move="${delta}"]`)?.focus());
  };
  return <li data-model-row={index}>
    {model.saved ? <code className="sa-choice-name">{name}</code>
      : <AliasInput draft={draft} index={index} name={name} locked={locked} noteId={`${id}-note`} dispatch={dispatch} onProblem={setProblem} />}
    <span className="sa-choice-route">
      <ModelChoicePicker catalog={catalog} value={model} label={`Model for ${name}`} disabled={locked} descriptionId={consent ? `${id}-note ${id}-consent` : `${id}-note`} taken={takenBy(approvedModels(draft.models), index)} discovery={discovery}
        onChange={(target) => { dispatch({ type: "model-target", index, target }); announce(`${name} now runs ${target.label ?? target.model}. Save through Review to approve it.`); }} />
      {offersContext1M(model, catalog) && <Select aria-label={`Context for ${name}`} disabled={locked} value={model.context1M === undefined ? "" : String(model.context1M)}
        onChange={(event) => dispatch({ type: "model-context", index, value: event.currentTarget.value === "" ? null : event.currentTarget.value === "true" })}>
        <option value="">Default context</option><option value="false">Standard</option><option value="true">1M</option></Select>}
    </span>
    <span id={`${id}-note`} className={`settings-row-note${problem ? " cap-error" : ""}`}>{note}</span>
    {consent && <AntigravityConsent id={`${id}-consent`} label={label} />}
    <span className="sa-choice-actions">
      {([-1, 1] as const).map((delta) => <button key={delta} data-move={delta} type="button" className="settings-button is-ghost cap-drawn" aria-label={`Move ${name} ${delta < 0 ? "up" : "down"}`}
        disabled={locked || index + delta < 0 || index + delta >= count} onClick={() => move(delta)}><Icon name="chevron-down" size={14} strokeWidth={2} className={delta < 0 ? "sa-flip" : undefined} /></button>)}
      <button type="button" className="settings-button is-ghost cap-drawn" aria-label={`Remove ${name}`} aria-describedby={`${id}-note`} disabled={locked || use.uses.length > 0}
        onClick={() => { dispatch({ type: "model-remove", index }); announce(`${name} removed.${use.offered.length ? ` ${use.offered.join(", ")} no longer get it.` : ""}`); }}><Icon name="close" size={14} /></button>
    </span>
  </li>;
}

/** Approved models: one inventory, every provider named the same way, Antigravity included. */
export function ApprovedModels({ draft, views, dispatch, catalog, label, locked, reason, lockReason, mobile, discovery }: {
  /** Applies an edit; false when it was refused (the page locked meanwhile, or the reducer declined). */
  readonly draft: SubagentsDraft; readonly views: readonly ProfileView[]; readonly dispatch: (action: SubagentsAction) => boolean; readonly catalog: SettingsCatalog;
  readonly label: string; readonly locked: boolean; readonly reason: string | undefined; readonly lockReason: string | undefined; readonly mobile: boolean; readonly discovery: AgyListingState;
}) {
  const [adding, setAdding] = useState(false);
  const [announcement, announce] = useState("");
  const addButton = useRef<HTMLButtonElement>(null);
  const inventory = approvedModels(draft.models);
  // A row without a usable name or model (written by hand) is kept as saved, shown by its cells.
  const unusable = draft.models.rows.filter((_, index) => !inventory.some((model) => model.index === index));
  const followers = views.filter((view) => view.all).map((view) => view.name || "New profile");
  return <div className="sa-models" id="subagent-setting-subagents.models">
    {reason && <p className="settings-notice">{reason}</p>}
    <p className="settings-row-note">The models subagents may use, each with a short alias {label} is offered. Every provider is listed the same way.
      Profiles that allow all approved models get every one, including ones you add later; a profile can instead tick exactly the ones it may use.</p>
    <ol className="sa-model-list">{inventory.map((model) => <ModelRow key={model.key} draft={draft} model={model} count={draft.models.rows.length} views={views} catalog={catalog} label={label}
      locked={locked} discovery={discovery} dispatch={dispatch} announce={announce} />)}</ol>
    {unusable.map((row, i) => <p key={row.handle ?? i} className="settings-notice">An approved model without a name or model ({String(merged(draft.models, row).name ?? "unnamed")}) is kept as saved. Fix it in the agent folder.</p>)}
    {inventory.length === 0 && reason === undefined && <p className="settings-row-note">No approved models. Profiles run on the parent’s current model until you add some.</p>}
    <button ref={addButton} type="button" className="settings-button is-ghost cap-drawn sa-add-choice" disabled={locked || draft.models.rows.length >= SUBAGENT_MODEL_LIMIT}
      aria-describedby={draft.models.rows.length >= SUBAGENT_MODEL_LIMIT ? "sa-models-full" : undefined} onClick={() => setAdding(true)}><Icon name="new" size={14} />Add approved model</button>
    {draft.models.rows.length >= SUBAGENT_MODEL_LIMIT && <p id="sa-models-full" className="settings-row-note">At most {SUBAGENT_MODEL_LIMIT} approved models.</p>}
    <span className="sr-only" role="status">{announcement}</span>
    {adding && <AddApprovedModel draft={draft} catalog={catalog} mobile={mobile} label={label} followers={followers} discovery={discovery}
      locked={locked} lockReason={reason ?? lockReason} onAdd={(name, target) => dispatch({ type: "model-add", name, target })}
      onClose={(added) => {
        setAdding(false);
        if (added !== undefined) announce(`${added} added to your changes. Save through Review to approve it.`);
        requestAnimationFrame(() => addButton.current?.focus());
      }} />}
  </div>;
}
