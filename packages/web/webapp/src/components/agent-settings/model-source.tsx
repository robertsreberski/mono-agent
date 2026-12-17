import type { ReactNode } from "react";
import { antigravityDisplayModel, type SubagentHarness } from "@mono-agent/contracts/subagent-presentation";
import { providerOfModel } from "../model-catalog";
import type { SettingsCatalog } from "./AgentSettingsField";
import { canonicalRef } from "./agent-settings-presentation";
import type { ApprovedModel } from "./subagent-draft";

/**
 * One way to name where an approved model comes from and what it is called, for the inventory, a profile's
 * checklist, its default and the picker alike. Antigravity is a provider like any other.
 *
 * Its picker identity contains a slash, which no native provider ID may (local providers refuse `:`, `/` and
 * whitespace), so it never merges with a native provider that happens to be called `antigravity`.
 */
export const ANTIGRAVITY_PROVIDER = { id: "subagents/antigravity", label: "Antigravity" } as const;
export interface ModelIdentity { readonly harness: SubagentHarness; readonly model: string; readonly label?: string | undefined }

const catalogRow = (model: string, catalog: SettingsCatalog) => catalog.options.find((option) => option.id === canonicalRef(model));

export function providerLabel(target: ModelIdentity, catalog: SettingsCatalog): string {
  if (target.harness === "antigravity-cli") return ANTIGRAVITY_PROVIDER.label;
  const provider = providerOfModel(canonicalRef(target.model));
  return catalogRow(target.model, catalog)?.providerLabel ?? catalog.providerLabels.get(provider) ?? provider;
}

/** The model's human name: its own label, the catalog's name, a verified family, else the reference as written. */
export function modelLabel(target: ModelIdentity, catalog: SettingsCatalog): string {
  if (target.label !== undefined) return target.label;
  if (target.harness === "antigravity-cli") return antigravityDisplayModel(target.model);
  return catalog.labels.get(canonicalRef(target.model)) ?? target.model;
}

/** The quiet provider word before a model's name. */
export function SourceBadge({ target, catalog }: { readonly target: ModelIdentity; readonly catalog: SettingsCatalog }) {
  return <span className="sa-source">{providerLabel(target, catalog)}</span>;
}

/**
 * A native model's efforts as this agent's catalog lists them; undefined when the catalog doesn't know it. A model
 * without reasoning takes no effort at all, not even `none`: the profile loader refuses any explicit effort for it.
 */
export const catalogEfforts = (catalog: SettingsCatalog) => (model: ApprovedModel): readonly string[] | undefined => {
  if (model.harness !== "native") return undefined;
  const row = catalogRow(model.model, catalog);
  return row === undefined ? undefined : catalog.nonReasoning.has(canonicalRef(model.model)) ? [] : row.efforts.map(({ id }) => id).filter(Boolean);
};

/** The one consent sentence for approving an Antigravity model, wherever it is approved: added, or chosen for an existing alias. */
export function AntigravityConsent({ id, label, children }: { readonly id?: string; readonly label: string; readonly children?: ReactNode }) {
  return <p id={id} className="settings-row-note">Approving it is consent: profiles that use it send their tasks and instructions to Google, under the Google account signed in to Antigravity on {label}’s machine.{children}</p>;
}

/** Whether a native model offers a 1M context choice. */
export const offersContext1M = (model: ApprovedModel, catalog: SettingsCatalog) =>
  model.harness === "native" && (catalogRow(model.model, catalog)?.supportsContext1M === true || model.context1M !== undefined);

/** Why a model can't be approved again: another alias already approves it (or one of its exact IDs). */
export const takenBy = (inventory: readonly ApprovedModel[], except?: number) => (target: ModelIdentity, mapped: readonly string[] = []): string | undefined => {
  const wanted = [target.model, ...mapped];
  const owner = inventory.find((model) => model.index !== except && model.harness === target.harness && (model.harness === "native"
    ? canonicalRef(model.model) === canonicalRef(target.model) : [model.model, ...Object.values(model.efforts ?? {})].some((id) => id !== undefined && wanted.includes(id))));
  return owner === undefined ? undefined : `Already approved as ${owner.name}`;
};
