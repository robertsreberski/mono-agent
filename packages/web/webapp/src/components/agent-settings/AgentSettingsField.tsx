import { useEffect, useId, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { AGENT_SETTINGS_EFFORTS, AGENT_SETTINGS_MAX_FALLBACKS, type AgentSettingsEffort, type AgentSettingsField as Field, type AgentSettingsRoute, type FieldIdV1 } from "@mono-agent/channel-operator/agent-settings";
import type { AgentSummary } from "../../types";
import { useConsoleStore, type ProviderCatalogState } from "../../console-store";
import { Icon } from "../Icon";
import { ModelSelector, type ModelSelectorOption } from "../assistant-ui/ModelSelector";
import { buildSelectorModels, catalogModelReference } from "../model-catalog";
import { attemptText, canonicalRef, isModelField, knownLoadedDifferent, durations, editorEffort, exactDuration, fieldValue, issueText, naturalUnit, parseDuration, parsePercent, percentText, settingDisplay, settingLabels, type DurationUnit } from "./agent-settings-presentation";
import { rows, unset, value, type AgentSettingsEditor, type DraftValue } from "./use-agent-settings-editor";

const emptyCatalog: Readonly<Record<string, ProviderCatalogState>> = {};
const pickableEffort = (raw: string): raw is AgentSettingsEffort => (AGENT_SETTINGS_EFFORTS as readonly string[]).includes(raw);
const routeKey = (r: AgentSettingsRoute) => r.canonical ?? canonicalRef(r.model);
const stringValue = (x: DraftValue | undefined) => typeof value(x) === "string" ? value(x) as string : "";
export const activateBand = (event: MouseEvent<HTMLLabelElement>) => {
  if (event.target !== event.currentTarget) return;
  const control = event.currentTarget.control;
  if (!control || control.matches(":disabled")) return;
  control.focus({ preventScroll: true });
  if (control instanceof HTMLSelectElement) {
    try { control.showPicker?.(); } catch { /* The focused native control remains usable by keyboard. */ }
  }
};
const firstControl = (key: string) => document.getElementById(key)?.querySelector<HTMLElement>("input,select,button:not(:disabled)");

export function useSettingsCatalog(agent: AgentSummary | null, editor: AgentSettingsEditor, enabled: boolean) {
  const { catalogBySource, ensureProviderCatalog } = useConsoleStore();
  const source = agent?.sourceId;
  const catalog = source === undefined ? emptyCatalog : catalogBySource?.[source] ?? emptyCatalog;
  const evidence = editor.current ?? editor.snapshot;
  const providers = (agent?.providers ?? []).filter((p) => evidence?.eligibleProviders.includes(p.id));
  useEffect(() => {
    if (source === undefined || !enabled || !editor.canSubmit || evidence?.catalog !== "current") return;
    for (const id of evidence.eligibleProviders) void ensureProviderCatalog?.(id, source);
  }, [source, agent?.generation, editor.canSubmit, enabled, evidence, ensureProviderCatalog]);
  const options = useMemo(() => {
    if (!evidence || evidence.catalog !== "current") return [];
    const pages = Object.fromEntries(evidence.eligibleProviders.map((id) => [id, catalog[id]?.models ?? []]));
    const meta = new Map(Object.values(pages).flatMap((models) => models.map((m) => [catalogModelReference(m), m] as const)));
    // Only the frozen catalog roster is admission evidence. The legacy info
    // shortlist includes startup/discovery references the server doesn't admit here.
    return buildSelectorModels({ agent, modelOptions: [], defaultEffort: "", catalogByProvider: pages }).filter((row) => row.id !== "").map((row): ModelSelectorOption => {
      const model = meta.get(row.id);
      const efforts = model?.reasoning === false ? ["none"] : model?.effortLevels?.filter(pickableEffort) ?? [];
      return { ...row, efforts: [{ id: "", name: "Provider default" }, ...[...new Set(efforts)].map((id) => ({ id, name: editorEffort(id) }))] };
    });
  }, [agent, catalog, evidence]);
  const labels = useMemo(() => new Map([
    ...Object.entries(agent?.modelOptions ?? {}).flatMap(([ref, model]) => model.label ? [[canonicalRef(ref), model.label] as const] : []),
    ...Object.values(catalog).flatMap(({ models }) => models.map((model) => [canonicalRef(catalogModelReference(model)), model.name] as const)),
  ]), [agent?.modelOptions, catalog]);
  // Models the catalog marks without reasoning: a subagent profile may name no effort for them.
  const nonReasoning = useMemo(() => new Set(Object.values(catalog).flatMap(({ models }) => models.filter((model) => model.reasoning === false).map((model) => canonicalRef(catalogModelReference(model))))), [catalog]);
  return { options, providers, labels, nonReasoning, providerLabels: new Map((agent?.providers ?? []).map(({ id, label }) => [id, label])), status: evidence?.catalog === "stale" ? "stale" as const
    : evidence?.eligibleProviders.some((id) => catalog[id]?.status !== "loaded" && catalog[id]?.status !== "error") ? "loading" as const : "current" as const };
}
export type SettingsCatalog = ReturnType<typeof useSettingsCatalog>;

export function ModelName({ model, catalog, canonical }: { readonly model: string; readonly catalog: SettingsCatalog; readonly canonical?: string | undefined }) {
  const name = catalog.labels.get(canonicalRef(canonical ?? model));
  return name ?? <code>{model}</code>;
}

export function SettingValue({ id, state, hint, catalog }: { readonly id: FieldIdV1; readonly state: DraftValue | undefined; readonly hint: Field["hint"] | undefined; readonly catalog: SettingsCatalog }) {
  const raw = value(state);
  return isModelField(id) && typeof raw === "string" ? <ModelName model={raw} catalog={catalog} /> : settingDisplay(id, state, hint);
}

export function SelectWrap({ children }: { readonly children: ReactNode }) {
  return <label className="cap-tap" onClick={activateBand}>{children}<Icon className="cap-select-chevron" name="arrow-down" size={14} /></label>;
}

export function RoutePicker({ catalog, used, route, onModel, onEffort, onContext, disabled, label, invalid, descriptionId, add, id, empty }: {
  readonly catalog: SettingsCatalog; readonly used: ReadonlyMap<string, string>; readonly route?: AgentSettingsRoute;
  readonly onModel: (model: string) => void; readonly onEffort?: ((effort: AgentSettingsEffort | undefined) => void) | undefined;
  readonly onContext?: ((context: boolean | undefined) => void) | undefined;
  readonly disabled: boolean; readonly label: string; readonly invalid?: boolean; readonly descriptionId?: string; readonly add?: boolean;
  /** The trigger's ID, for a visible label; and what an unset route means, instead of "Select model". */
  readonly id?: string; readonly empty?: string;
}) {
  const ref = route?.model ?? "";
  const key = canonicalRef(route?.canonical ?? ref);
  const current = catalog.options.find((item) => item.id === key);
  const options = catalog.options.map((item) => {
    const reason = used.get(item.id);
    return { ...item, ...(reason === undefined ? {} : { unavailableReason: `Already ${reason}` }) };
  });
  const effort = route?.effort;
  const selected = current ? { ...current, id: ref, ...(effort && !current.efforts.some(({ id }) => id === effort)
    ? { efforts: [...current.efforts, { id: effort, name: `${editorEffort(effort)} · as written` }] } : {}) }
    : { id: ref, name: ref, description: catalog.status === "stale" ? "Retained as written" : "Not in this agent’s catalog · kept as written", retained: true as const,
      efforts: [{ id: "", name: "Provider default" }, ...(effort ? [{ id: effort, name: `${editorEffort(effort)} · as written` }] : [])] };
  const models = ref === "" ? options : [selected, ...options.filter((item) => item.id !== key)];
  return <ModelSelector models={onEffort === undefined ? models.map((m) => ({ ...m, efforts: [] })) : models} value={ref}
    effort={effort ?? ""} context1M={route?.context1M ?? null} onValueChange={(next) => { if (next !== ref) onModel(next); }}
    onEffortChange={(next) => { if (next === "" || pickableEffort(next)) onEffort?.(next || undefined); }} disabled={disabled}
    agentProviders={catalog.providers} {...(current === undefined && ref && catalog.status === "current" ? { badge: "custom" as const } : {})}
    editor={{ label, catalog: catalog.status, add, invalid, descriptionId, ...(id === undefined ? {} : { id }), ...(empty === undefined ? {} : { empty }),
      ...(onContext === undefined ? {} : { onContextChange: (choice) => onContext(choice ?? undefined) }) }} />;
}

const applicabilityText = {
  "session-per-message": "Not used in Per message mode. The saved value is kept.", "rollover-off": "Not used while daily rollover is off. The saved value is kept.",
  "continuity-off": "Not used while Continuity is off. The saved value is kept.", "upkeep-off": "Not used while Upkeep is off. The saved value is kept.",
  "compaction-off": "Not used while Compaction is off. The saved value is kept.",
  "not-representable": "This saved value can’t be safely edited here. Use the owner terminal.",
  "too-many-routes": "The console edits up to 32 fallback routes. This list stays unchanged; other settings still work.",
  editable: "",
} as const;
function currentValue(editor: AgentSettingsEditor, id: FieldIdV1): DraftValue | undefined {
  return editor.changes[id] ?? editor.snapshot?.fields.find((field) => field.id === id)?.saved;
}
function applicable(field: Field, editor: AgentSettingsEditor): Field["availability"] {
  if (field.availability === "not-representable" || field.availability === "too-many-routes") return field.availability;
  const id = field.id;
  const get = (fieldId: FieldIdV1) => value(currentValue(editor, fieldId));
  if (id.startsWith("runtime.compaction.") && id !== "runtime.compaction.enabled" && get("runtime.compaction.enabled") === false) return "compaction-off";
  if (id.startsWith("runtime.session.continuity.") && id !== "runtime.session.continuity.enabled") {
    if (get("runtime.session.continuity.enabled") === false) return "continuity-off";
    if (id.startsWith("runtime.session.continuity.upkeep.") && id !== "runtime.session.continuity.upkeep.enabled" && get("runtime.session.continuity.upkeep.enabled") !== true) return "upkeep-off";
  }
  if (["runtime.session.idleTimeoutMs", "runtime.session.rollover", "runtime.session.rolloverTimezone", "runtime.session.rolloverNotice", "runtime.session.isolateProactive"].includes(id)
    && get("runtime.session.mode") === "per-message") return "session-per-message";
  if ((id === "runtime.session.rolloverTimezone" || id === "runtime.session.rolloverNotice") && get("runtime.session.rollover") !== "daily") return "rollover-off";
  return "editable";
}

export function AgentSettingsField({ field, editor, catalog }: { readonly field: Field; readonly editor: AgentSettingsEditor; readonly catalog: SettingsCatalog }) {
  const uid = useId();
  const { id, saved, loaded, hint } = field;
  const position = `agent-setting-${id}`;
  const describedBy = `${uid}-about`;
  const children: readonly FieldIdV1[] = id === "runtime.model" ? [id, "runtime.effort", "runtime.model.context1M"] : [id];
  const dirty = children.some((child) => editor.changes[child] !== undefined);
  const issues = editor.issues.filter((issue) => issue.field !== undefined && children.includes(issue.field));
  const state = currentValue(editor, id) ?? unset;
  const raw = value(state);
  const isDefault = state.state === "unset";
  const availability = applicable(field, editor);
  const editable = availability === "editable";
  const disabled = editor.saving || editor.flight !== undefined || !editable;
  const invalid = state.state === "invalid" || issues.length > 0;
  const set = (next: DraftValue) => editor.change(id, next);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => { if (inputRef.current && hint.control === "checkbox") inputRef.current.indeterminate = isDefault; }, [hint.control, isDefault]);
  const [preferredUnit, setUnit] = useState<DurationUnit>();
  const [typing, setTyping] = useState<string>();
  useEffect(() => { setTyping(undefined); }, [editor.snapshot?.revision]);
  const duration = typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? exactDuration(raw, preferredUnit ?? naturalUnit(raw)) : undefined;
  const placeholderUnit = preferredUnit ?? naturalUnit(hint.defaultValue ?? 0);
  const defaultDuration = hint.control === "duration" && hint.defaultValue !== undefined ? exactDuration(hint.defaultValue, placeholderUnit) : undefined;
  const unit = duration?.unit ?? defaultDuration?.unit ?? placeholderUnit;
  const placeholder = defaultDuration?.text ?? (hint.defaultValue === undefined ? hint.defaultLabel
    : hint.control === "percent" ? percentText(hint.defaultValue) : String(hint.defaultValue));
  const revert = () => { setTyping(undefined); for (const child of children) editor.change(child); requestAnimationFrame(() => firstControl(position)?.focus()); };
  const setDefault = () => { setTyping(undefined); set(unset); requestAnimationFrame(() => firstControl(position)?.focus()); };
  const routeList = rows(currentValue(editor, "runtime.fallbacks"));
  const primary = stringValue(currentValue(editor, "runtime.model"));
  const used = new Map(routeList.map((route, i) => [routeKey(route), `Fallback ${i + 1}`]));
  const checkbox = hint.control === "checkbox";
  const checkboxLabel = id === "runtime.session.rolloverNotice" ? "Tell the conversation when a new session starts" : settingLabels[id];
  const checkValue = raw === true;
  const controls = {
    id: uid, disabled, "aria-describedby": describedBy, "aria-invalid": invalid || undefined, "aria-label": settingLabels[id],
  };
  let control: ReactNode;
  if (!editable && (availability === "too-many-routes" || availability === "not-representable")) {
    control = <span className="settings-fact-value">{field.count === undefined ? "Not reported" : `${field.count} routes`} <span className="cap-terminal">Terminal</span></span>;
  } else if (id === "runtime.fallbacks") {
    control = <FallbackRoutes id={uid} current={routeList} initial={rows(saved)} primary={primary} catalog={catalog} disabled={disabled} editor={editor} describedBy={describedBy} />;
  } else if (id === "runtime.model" || id === "runtime.session.continuity.upkeep.extractionModel") {
    const effort = stringValue(currentValue(editor, "runtime.effort"));
    const context1M = value(currentValue(editor, "runtime.model.context1M"));
    const primaryPicker = id === "runtime.model";
    const route = typeof raw === "string" ? { model: raw, ...(primaryPicker && pickableEffort(effort) ? { effort } : {}), ...(primaryPicker && typeof context1M === "boolean" ? { context1M } : {}) } : undefined;
    control = <RoutePicker catalog={catalog} used={primaryPicker ? used : new Map()} route={route} label={settingLabels[id]} disabled={disabled} invalid={invalid} descriptionId={describedBy}
      onModel={(next) => set(fieldValue(next))} onEffort={primaryPicker ? (next) => editor.change("runtime.effort", next === undefined ? unset : fieldValue(next)) : undefined}
      onContext={primaryPicker ? (next) => editor.change("runtime.model.context1M", next === undefined ? unset : fieldValue(next)) : undefined} />;
  } else if (checkbox) {
    control = <label className="cap-tap cap-checkbox" htmlFor={uid}>
      <input {...controls} ref={inputRef} aria-label={checkboxLabel} type="checkbox" checked={checkValue} aria-checked={isDefault ? "mixed" : checkValue} onChange={() => set(fieldValue(isDefault || !checkValue))} />
      <span>{id === "runtime.session.rolloverNotice" ? checkboxLabel : raw === true ? "On" : raw === false ? "Off" : hint.defaultLabel}</span>
    </label>;
  } else if (hint.control === "select") {
    const options = id === "runtime.session.mode" ? ["continuous", "per-message"] : id === "runtime.session.rollover" ? ["none", "daily"] : ["auto", ...AGENT_SETTINGS_EFFORTS];
    control = <SelectWrap><select {...controls} className="cap-drawn cap-select" value={String(raw ?? "")} onChange={(event) => set(event.target.value ? fieldValue(event.target.value) : unset)}>
      <option value="">{hint.defaultLabel}</option>
      {options.map((entry) => <option key={entry} value={entry}>{settingDisplay(id, fieldValue(entry)).replace(" (explicit)", "")}</option>)}
    </select></SelectWrap>;
  } else if (hint.control === "text") {
    control = <label className="cap-tap cap-text-wrap" onClick={activateBand}><input {...controls} className="cap-drawn cap-input" value={state.state === "invalid" ? state.text : String(raw ?? "")} placeholder={hint.defaultLabel}
      maxLength={id === "agent.name" ? 160 : 96} onChange={(event) => { const text = event.target.value; set(text.trim() ? fieldValue(text) : { state: "invalid", text }); }} /></label>;
  } else {
    const display = typing ?? (state.state === "invalid" ? state.text : typeof raw !== "number" ? ""
      : hint.control === "duration" ? duration?.text ?? String(raw) : hint.control === "percent" ? percentText(raw) : String(raw));
    const onInput = (text: string) => {
      setTyping(text);
      const parsed = hint.control === "duration" ? parseDuration(text, unit) : hint.control === "percent" ? parsePercent(text) : /^\d{1,15}$/u.test(text) ? Number(text) : undefined;
      set(parsed === undefined ? { state: "invalid", text } : fieldValue(parsed));
    };
    const hasBudgetMode = ["runtime.maxTurns", "runtime.compaction.maxInputTokens", "runtime.compaction.contextWindowOverride", "concurrency.maxConcurrentRuns", "concurrency.maxPendingRuns"].includes(id);
    const mode = isDefault ? "default" : raw === 0 && hint.zeroLabel ? "zero" : "limit";
    const budget = hasBudgetMode && <SelectWrap><select className="cap-drawn cap-select is-mode" aria-label={`${settingLabels[id]} mode`} aria-describedby={describedBy}
      value={mode} disabled={disabled} onChange={(event) => {
        setTyping(undefined);
        if (event.target.value === "default") set(unset);
        else if (event.target.value === "zero") set(fieldValue(0));
        else { set(fieldValue(hint.nonzeroMin ?? (hint.min && hint.min > 0 ? hint.min : 1))); requestAnimationFrame(() => inputRef.current?.focus()); }
      }}>
      <option value="default">{hint.defaultLabel}</option>
      {hint.zeroLabel && <option value="zero">{id === "runtime.compaction.maxInputTokens" ? "No ceiling" : "No limit"}</option>}
      <option value="limit">{id === "runtime.compaction.contextWindowOverride" ? "Override…" : "Limit to…"}</option>
    </select></SelectWrap>;
    control = <>{budget}{(!hasBudgetMode || mode === "limit") && <label className="cap-tap" onClick={activateBand}><input {...controls} ref={inputRef} className="cap-drawn cap-input is-number" inputMode={hint.control === "integer" ? "numeric" : "decimal"} value={display} placeholder={placeholder}
      onBlur={() => setTyping(undefined)} onChange={(event) => onInput(event.target.value)} maxLength={23} /></label>}
      {hint.control === "duration" ? <SelectWrap><select aria-label={`${settingLabels[id]} unit`} className="cap-drawn cap-select" value={unit} disabled={disabled}
        onChange={(event) => { setTyping(undefined); setUnit(event.target.value as DurationUnit); }}>
        {Object.keys(durations).map((u) => <option key={u} value={u}>{u}</option>)}
      </select></SelectWrap> : (!hasBudgetMode || mode === "limit") && <span aria-hidden="true">{hint.unit === "ratio" ? "% of window" : hint.unit}</span>}</>;
  }
  const requiresModel = id === "runtime.model";
  const loadedDiff = knownLoadedDifferent(field) || (editor.complete?.fields.includes(id) && loaded.state !== "unknown");
  return <div id={position} className={`cap-field cap-editor-field${dirty ? " is-dirty" : ""}${invalid ? " is-invalid" : ""}`}>
    <div className="cap-field-key">{settingLabels[id]}</div>
    <div className="cap-edit">
      <div className="cap-edit-line">{control}</div>
      <div id={describedBy} className="settings-row-note cap-editor-note">
        {availability !== "editable" && <div>{applicabilityText[availability]}</div>}
        {issues.filter((issue) => issue.row === undefined).map((issue) => <div key={`${issue.field}-${issue.code}`} className="cap-error">{issueText(issue, hint)}</div>)}
        {dirty ? <div>Saved: <b><SettingValue id={id} state={saved} hint={hint} catalog={catalog} /></b> <button className="cap-revert" type="button" disabled={editor.saving || editor.flight !== undefined} onClick={revert}>Revert</button></div>
          : loadedDiff && <div>Running: <SettingValue id={id} state={loaded} hint={hint} catalog={catalog} /> until restart.</div>}
        {id === "concurrency.maxPendingRuns" ? <div>Per channel. Excess runs fail fast rather than queue.</div> : null}
        {id === "runtime.session.continuity.ledgerEnabled" && value(currentValue(editor, "runtime.session.continuity.upkeep.enabled")) === true && <div>Upkeep also enables ledger reading.</div>}
        {raw === 0 && hint.zeroLabel && <div>{hint.zeroLabel}.</div>}

      </div>
    </div>
    <div className="cap-field-aside">{!requiresModel && id !== "runtime.fallbacks" && (isDefault ? <span>Default</span> : availability !== "not-representable" && <button className="settings-button is-ghost cap-drawn" type="button" aria-label={`Use default for ${settingLabels[id]}`} disabled={disabled} onClick={setDefault}>Use default</button>)}</div>
  </div>;
}

/** Put a removed route back before the next saved route still in the list, so retained rows keep their order. */
export function restoreRoute(current: readonly AgentSettingsRoute[], initial: readonly AgentSettingsRoute[], route: AgentSettingsRoute, key: (route: AgentSettingsRoute) => string) {
  const later = initial.slice(initial.indexOf(route) + 1).map(key);
  const at = current.findIndex((row) => later.includes(key(row)));
  const next = [...current];
  next.splice(at < 0 ? next.length : at, 0, route);
  return next;
}

function FallbackRoutes({ id, initial, current, primary, catalog, disabled, editor, describedBy }: {
  readonly id: string; readonly current: readonly AgentSettingsRoute[]; readonly initial: readonly AgentSettingsRoute[];
  readonly primary: string; readonly catalog: SettingsCatalog; readonly disabled: boolean; readonly editor: AgentSettingsEditor; readonly describedBy: string;
}) {
  const set = (next: readonly AgentSettingsRoute[]) => editor.change("runtime.fallbacks", next.length > 0 ? fieldValue(next) : unset);
  const [announcement, announce] = useState("");
  const newRow = useRef(0);
  const rowKey = (route: AgentSettingsRoute) => route.handle ?? route.model;
  const nameOf = (route: AgentSettingsRoute) => catalog.options.find((option) => option.id === routeKey(route))?.name ?? route.model;
  const modify = (index: number, mutate: (row: AgentSettingsRoute) => AgentSettingsRoute) => set(current.map((route, i) => i === index ? mutate(route) : route));
  const move = (index: number, delta: number) => {
    const route = current[index]!;
    const next = [...current]; next.splice(index, 1); next.splice(index + delta, 0, route);
    set(next); announce(`${nameOf(route)}, fallback ${index + delta + 1} of ${next.length}`);
    requestAnimationFrame(() => {
      const row = document.getElementById(`${id}-${rowKey(route)}`);
      const button = row?.querySelector<HTMLButtonElement>(`[data-move="${delta}"]`);
      if (button && !button.disabled) button.focus(); else row?.querySelector<HTMLButtonElement>(`[data-move="${-delta}"]`)?.focus();
    });
  };
  const removed = initial.filter((route) => !current.some((item) => rowKey(item) === rowKey(route)));
  return <div className="cap-route-editor">
    <ol className="cap-routes" aria-label="Ordered fallbacks">
      {current.map((route, i) => {
        const name = nameOf(route);
        const key = `${id}-${rowKey(route)}`;
        const used = new Map<string, string>(current.flatMap((other, ix) => ix === i ? [] : [[routeKey(other), `Fallback ${ix + 1}`] as const]));
        used.set(canonicalRef(primary), "Primary");
        const issues = editor.issues.filter((issue) => issue.field === "runtime.fallbacks" && issue.row === i);
        return <li className="cap-route" key={key} id={key}>
          <span className="cap-route-index" aria-hidden="true">{i + 1}</span>
          <RoutePicker catalog={catalog} used={used} route={route} label={`Fallback ${i + 1} model`} disabled={disabled} invalid={issues.length > 0} descriptionId={issues.length ? `${key}-errors` : describedBy}
            onModel={(model) => modify(i, (prior) => { const { canonical: _canonical, ...rest } = prior; return { ...rest, model }; })}
            onEffort={(effort) => modify(i, (prior) => { const { effort: _effort, ...rest } = prior; return effort === undefined ? rest : { ...rest, effort }; })}
            onContext={(context1M) => modify(i, (prior) => { const { context1M: _context, ...rest } = prior; return context1M === undefined ? rest : { ...rest, context1M }; })} />
          <label className="cap-tap cap-attempts" onClick={activateBand}><input className="cap-drawn cap-input is-narrow" inputMode="numeric" aria-label={`Attempts for ${name}`} disabled={disabled}
            aria-describedby={issues.length ? `${key}-errors` : `${id}-attempt-hint`} aria-invalid={issues.some((issue) => issue.code === "invalid-value") || undefined}
            value={route.attempts ?? ""} placeholder="1" maxLength={3} onChange={(event) => { const input = event.target.value; if (input === "" || /^\d+$/u.test(input)) modify(i, (prior) => { const { attempts: _attempts, ...rest } = prior; return input === "" ? rest : { ...rest, attempts: Number(input) }; }); }} /><span aria-hidden="true">{(route.attempts ?? 1) === 1 ? "attempt" : "attempts"}</span></label>
          <span className="cap-route-actions">
            <button type="button" className="settings-button is-ghost cap-drawn" data-move="-1" aria-label={`Move ${name} up`} disabled={disabled || i === 0} onClick={() => move(i, -1)}><Icon name="chevron-down" size={14} strokeWidth={2} /></button>
            <button type="button" className="settings-button is-ghost cap-drawn" data-move="1" aria-label={`Move ${name} down`} disabled={disabled || i === current.length - 1} onClick={() => move(i, 1)}><Icon name="chevron-down" size={14} strokeWidth={2} /></button>
            <button type="button" className="settings-button is-ghost cap-drawn" aria-label={`Remove ${name}`} disabled={disabled} onClick={() => { set(current.filter((_, n) => n !== i)); announce(`${name} removed.`); requestAnimationFrame(() => (document.getElementById(`${key}-restore`) ?? document.getElementById(`${id}-add`)?.querySelector("button"))?.focus()); }}><Icon name="close" size={14} strokeWidth={2} /></button>
          </span>
          {issues.length > 0 && <div className="settings-row-note cap-error" id={`${key}-errors`}>{issues.map((issue) => <div key={issue.code}>{issueText(issue)}</div>)}</div>}
        </li>;
      })}
      {removed.map((route) => <li className="cap-removed" key={rowKey(route)}><s><ModelName model={route.model} canonical={route.canonical} catalog={catalog} /> · {route.effort ? editorEffort(route.effort) : "Provider default"} · {attemptText(route.attempts ?? 1)}</s>
        <button type="button" className="settings-button is-ghost cap-drawn" id={`${id}-${rowKey(route)}-restore`} disabled={disabled || current.length >= AGENT_SETTINGS_MAX_FALLBACKS} onClick={() => { set(restoreRoute(current, initial, route, rowKey)); requestAnimationFrame(() => firstControl(`${id}-${rowKey(route)}`)?.focus()); }}>Restore</button></li>)}
    </ol>
    <div className="cap-route-add" id={`${id}-add`}><RoutePicker catalog={catalog} used={new Map([[canonicalRef(primary), "Primary"], ...current.map((route, i) => [routeKey(route), `Fallback ${i + 1}`] as const)])}
      add disabled={disabled || current.length >= AGENT_SETTINGS_MAX_FALLBACKS || catalog.status === "stale"} label="Add fallback" onModel={(model) => {
        const next = { model, handle: `draft-${id}-${++newRow.current}` }; set([...current, next]); announce(`${model} added as fallback ${current.length + 1}.`);
        requestAnimationFrame(() => firstControl(`${id}-${rowKey(next)}`)?.focus());
      }} /></div>
    {current.length > 0 && <div className="settings-row-note" id={`${id}-attempt-hint`}>Attempts per fallback: 1–10. Default: 1 attempt.</div>}
    <span className="sr-only" role="status">{announcement}</span>
  </div>;
}
