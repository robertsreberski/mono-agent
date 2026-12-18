import { useEffect, useRef, useState } from "react";
import { settingsV2SubagentEffortCells, type SettingsV2AntigravityModels } from "../../../../../channel-operator/src/agent-settings-v2.js";
import type { AntigravityListedModel } from "../../../../../contracts/src/antigravity.js";
import { ANTIGRAVITY_MODEL_ID, groupAntigravityModels } from "@mono-agent/contracts/subagent-presentation";
import { Icon } from "../Icon";
import { ModelSelector, type ModelSelectorOption } from "../assistant-ui/ModelSelector";
import { canonicalRef } from "./agent-settings-presentation";
import type { SettingsCatalog } from "./AgentSettingsField";
import { ANTIGRAVITY_PROVIDER, SourceBadge, type ModelIdentity } from "./model-source";
import type { ModelTarget } from "./subagent-draft";
import type { AgyListingState } from "./use-agy-listing";

/**
 * The agent's own Antigravity model listing (over ACP, no prompt): not asked yet, in flight, failed to reach, answered for
 * an agent process that is no longer the one these settings were read from, or its answer. A listing is never an approval.
 */
export type AgyListing = SettingsV2AntigravityModels | "loading" | "error" | "stale" | undefined;
const AGY = ANTIGRAVITY_PROVIDER.id;
/** An Antigravity row's picker key: under the slash-bearing Antigravity identity, so never a native `provider:model` reference. */
const agyKey = (model: string) => `${AGY}#${model}`;

/** The grouped models agy listed: each model once, a model listed at several efforts keeping each effort's exact ID. */
export const listedAgyModels = (listing: AgyListing): readonly AntigravityListedModel[] =>
  typeof listing === "object" && listing.status === "ok" ? groupAntigravityModels(listing.models) : [];

const reasons: Readonly<Record<string, string>> = {
  "not-signed-in": "Antigravity isn’t signed in on this agent’s machine. Run agy in a terminal there and sign in with a Google account, then check again.",
  "not-found": "Antigravity isn’t installed for this agent. Install the Antigravity CLI on the agent’s machine, then check again.",
  timeout: "Antigravity didn’t answer in time.", sandbox: "This agent’s sandbox can’t run Antigravity now.",
  "invalid-output": "Antigravity’s model list couldn’t be read.", failed: "Antigravity couldn’t list its models.",
};

/** Where an Antigravity listing stands, with its one deliberate action, shown inside the Antigravity tab. */
function DiscoveryStatus({ discovery }: { readonly discovery: AgyListingState }) {
  const { listing } = discovery;
  const loading = discovery.loading || listing === "loading";
  const count = listedAgyModels(listing).length;
  const failed = listing === "error" ? "The agent couldn’t be asked." : listing === "stale" ? "The agent restarted or reconnected since these settings were read. Reload them, then list again." : typeof listing === "object" && listing.status === "unavailable" ? reasons[listing.reason ?? "failed"] ?? reasons.failed : undefined;
  const text = loading ? count > 0 ? "Listing models again…" : "Listing models from Antigravity…"
    : failed ?? (typeof listing === "object" ? `Antigravity listed ${count === 1 ? "1 model" : `${count} models`}.` : "Not listed yet.");
  return <p className="model-selector__change-hint" role={!loading && failed !== undefined ? "alert" : "status"}>{text}{" "}
    {discovery.list !== undefined && listing !== "stale" && <button type="button" className="model-selector__inline-action" aria-disabled={loading || undefined} onClick={() => { if (!loading) discovery.list!(); }}>
      <Icon name="refresh" size={13} />{loading ? "Listing…" : listing === undefined ? "List models" : failed !== undefined ? "Check again" : "List again"}</button>}
    {" "}Or type an exact model ID.</p>;
}

/**
 * The picker's rows and what each one chooses. Every row resolves through one typed map from its picker key to
 * its target, so a native provider that happens to be called `antigravity` is just another native provider.
 */
export function pickerChoices(catalog: SettingsCatalog, value: ModelIdentity | undefined, listed: readonly AntigravityListedModel[],
  taken: (target: ModelIdentity, mapped?: readonly string[]) => string | undefined) {
  const targets = new Map<string, ModelTarget>();
  const agyValue = value?.harness === "antigravity-cli" ? value : undefined;
  const ref = value?.harness === "native" ? value.model : "";
  const found = catalog.options.find((item) => item.id === canonicalRef(ref));
  const native = catalog.options.map((item): ModelSelectorOption => {
    const id = item.id === canonicalRef(ref) ? ref : item.id;
    targets.set(id, { harness: "native", model: id });
    const reason = id === ref ? undefined : taken({ harness: "native", model: item.id });
    return { ...item, id, efforts: [], ...(reason === undefined ? {} : { unavailableReason: reason }) };
  });
  const agyRow = (target: ModelTarget, reason?: string): ModelSelectorOption => {
    targets.set(agyKey(target.model), target);
    return { id: agyKey(target.model), name: target.label ?? target.model, description: target.model, provider: AGY, providerLabel: ANTIGRAVITY_PROVIDER.label, efforts: [],
      ...(reason === undefined ? {} : { unavailableReason: reason }) };
  };
  const agy = listed.map((model) => {
    const target: ModelTarget = { harness: "antigravity-cli", model: model.model, ...(model.label === undefined ? {} : { label: model.label }),
      ...(model.efforts === undefined ? {} : { efforts: settingsV2SubagentEffortCells(model.efforts) }) };
    return agyValue?.model === model.model ? agyRow({ ...target, ...(agyValue.label === undefined ? {} : { label: agyValue.label }) })
      : agyRow(target, taken({ harness: "antigravity-cli", model: model.model }, Object.values(model.efforts ?? {})));
  });
  // The value as it is saved, when the catalog or the listing doesn't show it.
  const current: ModelSelectorOption | undefined = agyValue !== undefined ? agyRow({ harness: "antigravity-cli", model: agyValue.model, ...(agyValue.label === undefined ? {} : { label: agyValue.label }) })
    : ref === "" ? undefined : found ? { ...found, id: ref, efforts: [] }
    : { id: ref, name: ref, description: catalog.status === "stale" ? "Retained as written" : "Not in this agent’s catalog · kept as written", retained: true, efforts: [] };
  if (current !== undefined && !targets.has(current.id)) targets.set(current.id, { harness: "native", model: ref });
  const shown = current !== undefined && [...native, ...agy].some((model) => model.id === current.id);
  return { models: [...(current === undefined || shown ? [] : [current]), ...native, ...agy], targets, key: agyValue !== undefined ? agyKey(agyValue.model) : ref, current, found, ref, agyValue };
}

/**
 * The model an approved alias runs, in the same picker as every Settings model. Antigravity is one more provider tab:
 * choosing it (or opening on an Antigravity model, or when it is the only provider) asks the agent for its models;
 * never on page load. Leaving the tab says the models are no longer needed.
 */
export function ModelChoicePicker({ catalog, value, label, id, disabled, invalid, descriptionId, taken, discovery, onChange }: {
  readonly catalog: SettingsCatalog; readonly value: ModelIdentity | undefined; readonly label: string; readonly id?: string;
  readonly disabled: boolean; readonly invalid?: boolean; readonly descriptionId?: string;
  /** Why a model can't be chosen here (already approved), if it can't. */
  readonly taken: (target: ModelIdentity, mapped?: readonly string[]) => string | undefined;
  readonly discovery: AgyListingState;
  readonly onChange: (target: ModelTarget) => void;
}) {
  const [open, setOpen] = useState(false);
  // This picker's own identity for the listing: its close or unmount never cancels another picker's follow-up.
  const [owner] = useState(() => ({}));
  const release = useRef(discovery.release);
  release.current = discovery.release;
  useEffect(() => () => release.current(owner), [owner]);
  const { models, targets, key, current, found, ref, agyValue } = pickerChoices(catalog, value, listedAgyModels(discovery.listing), taken);
  // With no native provider, the Antigravity tab is the only one: it opens there, with its status and exact-ID entry.
  const agyOnly = catalog.providers.length === 0 && !catalog.options.some((option) => option.provider !== undefined);
  const startOnAgy = agyValue !== undefined || agyOnly;
  const choose = (next: string) => {
    const target = targets.get(next);
    // Reselecting the model this alias already runs changes nothing: a saved effort map is never replaced by a listing.
    if (target === undefined || next === key) return;
    onChange(target);
  };
  return <ModelSelector models={models} value={key} effort="" open={open} disabled={disabled}
    onOpenChange={(next) => { if (next && startOnAgy) discovery.ensure?.(owner); if (!next) discovery.release(owner); setOpen(next); }}
    onValueChange={choose} onEffortChange={() => undefined} agentProviders={[...catalog.providers, ANTIGRAVITY_PROVIDER]}
    providerStatus={{ ...Object.fromEntries(catalog.providers.map(({ id: provider }) => [provider, "loaded" as const])), [AGY]: discovery.loading ? "loading" : "loaded" }}
    {...(value?.harness === "native" && ref !== "" && found === undefined && catalog.status === "current" ? { badge: "custom" as const } : {})}
    editor={{ label, catalog: catalog.status, invalid, descriptionId, closeOnSelect: true, ...(id === undefined ? {} : { id }), empty: "Choose a model", emptyList: "No models to show.",
      ...(value === undefined ? {} : { marker: <SourceBadge target={value} catalog={catalog} /> }), ...(current === undefined ? {} : { current }),
      ...(startOnAgy ? { initialProvider: AGY } : {}),
      onProviderChange: (provider: string | null) => { if (provider === AGY) discovery.ensure?.(owner); else discovery.release(owner); },
      providerNote: { provider: AGY, content: <DiscoveryStatus discovery={discovery} /> },
      freeform: { provider: AGY, accepts: (query: string) => ANTIGRAVITY_MODEL_ID.test(query) && (query === agyValue?.model || taken({ harness: "antigravity-cli", model: query }) === undefined),
        label: (query: string) => `Use exact ID “${query}”`, onSelect: (query: string) => { if (query !== agyValue?.model) onChange({ harness: "antigravity-cli", model: query }); } } }} />;
}
