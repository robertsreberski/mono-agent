import { useEffect, useRef, useState } from "react";
import type { SettingsV2AntigravityModels } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { groupAntigravityModels, type AntigravityListedModel } from "../../../../../contracts/src/antigravity.js";
import { Icon } from "../Icon";
import { ModelSelector, type ModelSelectorOption } from "../assistant-ui/ModelSelector";
import { canonicalRef } from "./agent-settings-presentation";
import type { SettingsCatalog } from "./AgentSettingsField";

const AGY_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const agyKey = (model: string) => `agy:${model}`;

export type ChoiceSource = "native" | "agy";
/** The agent's own Antigravity model listing (over ACP, no prompt): not asked yet, in flight, failed to reach, or its answer. */
export type AgyListing = SettingsV2AntigravityModels | "loading" | "error" | undefined;
/** What an approved model runs: a native model reference, or an approved Antigravity model. */
export type ChoiceValue =
  | { readonly source: "native"; readonly model?: string }
  | { readonly source: "agy"; readonly id: string; readonly label?: string };

const unavailableText = (listing: AgyListing) => listing === "error" ? "the agent couldn’t be asked"
  : typeof listing === "object" && listing.status === "unavailable" ? listing.reason === "not-found" ? "Antigravity (agy) isn’t installed for this agent"
    : listing.reason === "timeout" ? "Antigravity didn’t answer in time" : listing.reason === "sandbox" ? "this agent’s sandbox can’t run it now"
      : listing.reason === "invalid-output" ? "its list couldn’t be read" : "Antigravity didn’t list any models"
    : undefined;

/** The grouped models agy listed: each model once, a model listed at several efforts keeping each effort's exact ID. */
export const listedAgyModels = (listing: AgyListing): readonly AntigravityListedModel[] =>
  typeof listing === "object" && listing.status === "ok" ? groupAntigravityModels(listing.models) : [];

/**
 * One approved model's model, in the same picker as native settings models.
 * Native or Antigravity is chosen inside it, like provider navigation. The
 * picker asks for Antigravity models when it needs them: opened on an
 * Antigravity choice, or switched to Antigravity. Never when the page loads.
 */
export function ModelChoicePicker({ catalog, value, label, id, disabled, invalid, descriptionId, used, agy, sourceLocked, onNative, onAgy }: {
  readonly catalog: SettingsCatalog; readonly value: ChoiceValue; readonly label: string; readonly id?: string;
  readonly disabled: boolean; readonly invalid?: boolean; readonly descriptionId?: string;
  /** Native models already a choice, by catalog ID, with why. */
  readonly used: ReadonlyMap<string, string>;
  /** Antigravity, when the agent offers it here. */
  readonly agy?: {
    readonly listing: AgyListing;
    /** A listing is in flight; an earlier answer stays on screen meanwhile. */
    readonly loading?: boolean;
    /** The operator's own listing; absent when this agent can't list. */
    readonly list?: () => void;
    /** Lists when this picker (`owner`) needs the models and none usable are known (missing, empty, stale or failed). */
    readonly ensure?: (owner: object) => void;
    /** This picker no longer needs them: closed, back on Native, or gone. */
    readonly release?: (owner: object) => void;
    /** Why a listed model can't be chosen again, if it can't. */
    readonly taken: (model: AntigravityListedModel) => string | undefined;
    /** Why no further Antigravity model can be added. */
    readonly full?: string;
  };
  /** Why this choice can't change source (for example, profiles use it). */
  readonly sourceLocked?: string;
  readonly onNative: (model: string) => void;
  readonly onAgy: (model: AntigravityListedModel) => void;
}) {
  const [open, setOpen] = useState(false);
  // This picker's own identity for the listing: its close or unmount never cancels another picker's follow-up.
  const [owner] = useState(() => ({}));
  const releaseRef = useRef(agy?.release);
  releaseRef.current = agy?.release;
  useEffect(() => () => releaseRef.current?.(owner), [owner]);
  const [tab, setTab] = useState<ChoiceSource>(value.source);
  const showAgy = tab === "agy" && (agy !== undefined || value.source === "agy");
  // Native rows, as the settings route picker shows them: the saved reference first, kept as written when not in the catalog.
  const ref = value.source === "native" ? value.model ?? "" : "";
  const key = canonicalRef(ref);
  const found = catalog.options.find((item) => item.id === key);
  const native = catalog.options.map((item) => { const reason = used.get(item.id); return { ...item, efforts: [], ...(reason === undefined || item.id === key ? {} : { unavailableReason: `Already ${reason}` }) }; });
  const nativeCurrent: ModelSelectorOption | undefined = ref === "" ? undefined : found ? { ...found, id: ref, efforts: [] }
    : { id: ref, name: ref, description: catalog.status === "stale" ? "Retained as written" : "Not in this agent’s catalog · kept as written", retained: true, efforts: [] };
  const listed = listedAgyModels(agy?.listing);
  const agyModels: ModelSelectorOption[] = listed.map((model) => {
    const own = value.source === "agy" && model.model === value.id;
    const reason = own ? undefined : agy?.taken(model);
    // This choice's own model keeps its saved name.
    const name = (own ? value.label : undefined) ?? model.label;
    return { id: agyKey(model.model), name: name ?? model.model, ...(name === undefined ? {} : { description: model.model }), efforts: [],
      ...(reason === undefined ? {} : { unavailableReason: reason }) };
  });
  const agyCurrent: ModelSelectorOption | undefined = value.source === "agy" ? { id: agyKey(value.id), name: value.label ?? value.id, ...(value.label === undefined ? {} : { description: value.id }), efforts: [] } : undefined;
  const selectedValue = value.source === "agy" ? agyKey(value.id) : ref;
  const models = showAgy ? (agyCurrent !== undefined && !agyModels.some((model) => model.id === agyCurrent.id) ? [agyCurrent, ...agyModels] : agyModels)
    : nativeCurrent === undefined ? native : [nativeCurrent, ...native.filter((item) => item.id !== key)];
  // Reselecting the model this choice already runs changes nothing: its saved mapping, which may approve fewer
  // efforts than agy lists now, is never replaced by the listing.
  const isCurrent = (model: string) => value.source === "agy" && model === value.id;
  const choose = (next: string) => {
    if (showAgy) { const model = listed.find((entry) => agyKey(entry.model) === next); if (model && !isCurrent(model.model)) onAgy(model); return; }
    if (next !== ref) onNative(next);
  };
  const failed = unavailableText(agy?.listing);
  const loading = agy?.loading === true || agy?.listing === "loading";
  // One action that stays in place (and keeps focus) while it lists: never removed mid-flight.
  const refresh = agy?.list === undefined ? null : <button type="button" className="model-selector__inline-action" aria-disabled={loading || undefined} onClick={() => { if (!loading) agy.list!(); }}>
    <Icon name="refresh" size={13} />{loading ? "Listing…" : agy.listing === undefined ? "List models" : failed !== undefined ? "Try again" : "List again"}</button>;
  const status = !showAgy ? undefined
    : <p className="model-selector__change-hint" role={!loading && failed !== undefined ? "alert" : "status"}>
      {agy?.full !== undefined ? `${agy.full} ` : ""}
      {loading ? `${listed.length > 0 ? "Listing models again" : "Listing models from Antigravity"}: the agent opens it over ACP with telemetry off, reads its model IDs without sending a prompt, and closes it. `
        : failed !== undefined ? `Models couldn’t be listed: ${failed}. ` : typeof agy?.listing === "object" ? `Antigravity listed ${listed.length === 1 ? "1 model" : `${listed.length} models`}. `
        : agy?.list !== undefined ? "Not listed yet. " : ""}
      Type an exact ID to use it as written.{refresh !== null && <> {refresh}</>}
    </p>;
  const sources = agy === undefined && value.source !== "agy" ? undefined : {
    label: "Source", value: tab,
    options: [{ id: "native", label: "Native", ...(value.source !== "native" && sourceLocked !== undefined ? { disabledReason: sourceLocked } : {}) },
      { id: "agy", label: "Antigravity", ...(value.source !== "agy" && (sourceLocked ?? agy?.full ?? (agy === undefined ? "Not offered by this agent" : undefined)) !== undefined
        ? { disabledReason: sourceLocked ?? agy?.full ?? "Not offered by this agent" } : {}) }],
    onChange: (next: string) => {
      const source = next === "agy" ? "agy" : "native";
      setTab(source);
      // Switching to Antigravity needs its models: listed now unless a usable, recent listing is known.
      if (source === "agy") agy?.ensure?.(owner); else agy?.release?.(owner);
    },
  };
  return <ModelSelector models={models} value={selectedValue} effort="" open={open} disabled={disabled}
    onOpenChange={(next) => {
      if (next) { setTab(value.source); if (value.source === "agy") agy?.ensure?.(owner); } else agy?.release?.(owner);
      setOpen(next);
    }}
    onValueChange={choose} onEffortChange={() => undefined} agentProviders={showAgy ? [] : catalog.providers}
    {...(value.source === "native" && ref !== "" && found === undefined && catalog.status === "current" ? { badge: "custom" as const } : {})}
    editor={{ label, catalog: showAgy ? "current" : catalog.status, invalid, descriptionId, closeOnSelect: true, ...(id === undefined ? {} : { id }), empty: "Choose a model",
      ...(sources === undefined ? {} : { sources }),
      ...(value.source === "agy" ? { marker: <span className="model-selector__source" title="Runs in Antigravity"><Icon name="agent" size={12} />Antigravity</span> } : {}),
      ...(value.source === "agy" ? { current: agyCurrent! } : nativeCurrent === undefined ? {} : { current: nativeCurrent }),
      ...(status === undefined ? {} : { status, emptyList: "No listed models." }),
      ...(showAgy ? { freeform: { accepts: (query: string) => AGY_MODEL_ID.test(query) && agy?.full === undefined && (agy?.taken({ model: query }) === undefined || (value.source === "agy" && value.id === query)),
        label: (query: string) => `Use exact ID “${query}”`, onSelect: (query: string) => { if (!isCurrent(query)) onAgy({ model: query }); } } } : {}) }} />;
}
