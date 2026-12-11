// Temporary GPT-6.3 Astra backfill for the pinned Pi 1.9.0 catalog. Upstream Pi
// adds `gpt-6.3-astra` on `openai` and `openai-codex` with the same API, limits,
// pricing tiers, effort map and compat flags as `gpt-6.2-astra`, so each row
// clones the pinned sibling and changes only its id and name. A native Pi row
// with the same provider+id always wins. Once the pinned Pi ships both rows,
// delete this module, its hooks in builtin-models.ts and run.ts, and the gap tests.
// Import only Pi here: catalog modules import this one (no contract-graph cycles).
import type { Api, Model, MutableModels } from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";

const BACKFILLS = [
  { provider: "openai", id: "gpt-6.3-astra", name: "GPT-6.3 Astra", sibling: "gpt-6.2-astra" },
  { provider: "openai-codex", id: "gpt-6.3-astra", name: "GPT-6.3 Astra", sibling: "gpt-6.2-astra" },
] as const;

const SUPPLEMENT_PROVIDERS: readonly string[] = [...new Set(BACKFILLS.map((row) => row.provider))];

// Pi's literal overload is for static pairs; dynamic lookup may miss.
const getNativeModel = getBuiltinModel as (provider: string, id: string) => Model<Api> | undefined;

/** Fresh backfill rows for one provider; a missing pinned sibling yields no row. */
function supplementRows(provider: string): Model<Api>[] {
  return BACKFILLS.flatMap((row) => {
    if (row.provider !== provider) return [];
    const sibling = getNativeModel(row.provider, row.sibling);
    return sibling === undefined ? [] : [{ ...structuredClone(sibling), id: row.id, name: row.name }];
  });
}

/** Backfill rows whose provider+id is absent from the given upstream rows. */
export function missingPiSupplementModels(provider: string, native: readonly Model<Api>[]): Model<Api>[] {
  if (!SUPPLEMENT_PROVIDERS.includes(provider)) return [];
  return supplementRows(provider).filter((row) => !native.some((model) => model.provider === provider && model.id === row.id));
}

/** One backfill row, consulted only after the upstream lookup misses. */
export function getPiSupplementModel(provider: string, id: string): Model<Api> | undefined {
  if (!SUPPLEMENT_PROVIDERS.includes(provider)) return undefined;
  return supplementRows(provider).find((row) => row.id === id);
}

/** Add missing rows to the existing built-in providers used for dispatch. */
export function registerPiSupplementModels(models: MutableModels): void {
  for (const providerId of SUPPLEMENT_PROVIDERS) {
    const provider = models.getProvider(providerId);
    if (provider === undefined) continue;
    // Clone once so repeated reads return stable objects; re-check at read time
    // so a row the provider later supplies itself is never duplicated.
    const rows = missingPiSupplementModels(providerId, provider.getModels());
    if (rows.length === 0) continue;
    const getModels = provider.getModels.bind(provider);
    const getAllModels = provider.getAllModels?.bind(provider);
    const withMissing = <T extends { id: string }>(native: readonly T[]): (T | Model<Api>)[] => [
      ...native,
      ...rows.filter((row) => !native.some((model) => model.id === row.id)),
    ];
    // One registration per provider; keep auth, APIs, filters and classifiers.
    models.setProvider({
      ...provider,
      getModels: () => withMissing(getModels()),
      getAllModels: () => withMissing(getAllModels?.() ?? getModels()),
    });
  }
}
