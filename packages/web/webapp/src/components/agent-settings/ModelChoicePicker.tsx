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

/** The agent's own Antigravity model listing (over ACP, no prompt): not asked yet, in flight, failed to reach, or its answer. */
export type AgyListing = SettingsV2AntigravityModels | "loading" | "error" | undefined;
const AGY = ANTIGRAVITY_PROVIDER.id;
const agyKey = (model: string) => `${AGY}:${model}`;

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
  const failed = listing === "error" ? "The agent couldn’t be asked." : typeof listing === "object" && listing.status === "unavailable" ? reasons[listing.reason ?? "failed"] ?? reasons.failed : undefined;
  const text = loading ? count > 0 ? "Listing models again…" : "Listing models from Antigravity…"
    : failed ?? (typeof listing === "object" ? `Antigravity listed ${count === 1 ? "1 model" : `${count} models`}.` : "Not listed yet.");
  return <p className="model-selector__change-hint" role={!loading && failed !== undefined ? "alert" : "status"}>{text}{" "}
    {discovery.list !== undefined && <button type="button" className="model-selector__inline-action" aria-disabled={loading || undefined} onClick={() => { if (!loading) discovery.list!(); }}>
      <Icon name="refresh" size={13} />{loading ? "Listing…" : listing === undefined ? "List models" : failed !== undefined ? "Check again" : "List again"}</button>}
    {" "}Or type an exact model ID.</p>;
}

/**
 * The model an approved alias runs, in the same picker as every Settings model. Antigravity is one more provider tab:
 * choosing it (or opening on an Antigravity model) asks the agent for its models; never on page load.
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
  const agyValue = value?.harness === "antigravity-cli" ? value : undefined;
  const ref = value?.harness === "native" ? value.model : "";
  const found = catalog.options.find((item) => item.id === canonicalRef(ref));
  const native = catalog.options.map((item): ModelSelectorOption => {
    if (item.id === canonicalRef(ref)) return { ...item, id: ref, efforts: [] };
    const reason = taken({ harness: "native", model: item.id });
    return { ...item, efforts: [], ...(reason === undefined ? {} : { unavailableReason: reason }) };
  });
  const listed = listedAgyModels(discovery.listing);
  const agyRow = (model: string, name: string | undefined, reason?: string): ModelSelectorOption => ({ id: agyKey(model), name: name ?? model, description: agyKey(model),
    provider: AGY, providerLabel: ANTIGRAVITY_PROVIDER.label, efforts: [], ...(reason === undefined ? {} : { unavailableReason: reason }) });
  const agy = listed.map((model) => agyValue?.model === model.model ? agyRow(model.model, agyValue.label ?? model.label)
    : agyRow(model.model, model.label, taken({ harness: "antigravity-cli", model: model.model }, Object.values(model.efforts ?? {}))));
  // The value as it is saved, when the catalog or the listing doesn't show it.
  const current: ModelSelectorOption | undefined = agyValue !== undefined ? agyRow(agyValue.model, agyValue.label)
    : ref === "" ? undefined : found ? { ...found, id: ref, efforts: [] }
    : { id: ref, name: ref, description: catalog.status === "stale" ? "Retained as written" : "Not in this agent’s catalog · kept as written", retained: true, efforts: [] };
  const shown = current !== undefined && [...native, ...agy].some((model) => model.id === current.id);
  const models = [...(current === undefined || shown ? [] : [current]), ...native, ...agy];
  const choose = (next: string) => {
    const model = listed.find((entry) => agyKey(entry.model) === next);
    // Reselecting the model this alias already runs changes nothing: a saved effort map is never replaced by a listing.
    if (model !== undefined) {
      if (model.model !== agyValue?.model) onChange({ harness: "antigravity-cli", model: model.model, ...(model.label === undefined ? {} : { label: model.label }),
        ...(model.efforts === undefined ? {} : { efforts: settingsV2SubagentEffortCells(model.efforts) }) });
    } else if (!next.startsWith(`${AGY}:`) && next !== ref) onChange({ harness: "native", model: next });
  };
  return <ModelSelector models={models} value={agyValue !== undefined ? agyKey(agyValue.model) : ref} effort="" open={open} disabled={disabled}
    onOpenChange={(next) => { if (next && agyValue !== undefined) discovery.ensure?.(owner); if (!next) discovery.release(owner); setOpen(next); }}
    onValueChange={choose} onEffortChange={() => undefined} agentProviders={[...catalog.providers, ANTIGRAVITY_PROVIDER]}
    onProviderRequest={(provider) => { if (provider === AGY) discovery.ensure?.(owner); }}
    providerStatus={{ ...Object.fromEntries(catalog.providers.map(({ id: provider }) => [provider, "loaded" as const])), [AGY]: discovery.loading ? "loading" : "loaded" }}
    {...(value?.harness === "native" && ref !== "" && found === undefined && catalog.status === "current" ? { badge: "custom" as const } : {})}
    editor={{ label, catalog: catalog.status, invalid, descriptionId, closeOnSelect: true, ...(id === undefined ? {} : { id }), empty: "Choose a model", emptyList: "No models to show.",
      ...(value === undefined ? {} : { marker: <SourceBadge target={value} catalog={catalog} /> }), ...(current === undefined ? {} : { current }),
      ...(agyValue !== undefined ? { initialProvider: AGY } : {}),
      providerNote: { provider: AGY, content: <DiscoveryStatus discovery={discovery} /> },
      freeform: { provider: AGY, accepts: (query: string) => ANTIGRAVITY_MODEL_ID.test(query) && (query === agyValue?.model || taken({ harness: "antigravity-cli", model: query }) === undefined),
        label: (query: string) => `Use exact ID “${query}”`, onSelect: (query: string) => { if (query !== agyValue?.model) onChange({ harness: "antigravity-cli", model: query }); } } }} />;
}
