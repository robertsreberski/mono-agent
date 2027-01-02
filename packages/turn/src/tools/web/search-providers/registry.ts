// @ts-check
import type { SearchProvider } from "./contract.js";
import { parallelProvider } from "./parallel.js";
import { localProvider } from "./local.js";
import { searxngProvider } from "./searxng.js";
import { ollamaProvider } from "./ollama.js";
import { codexProvider } from "./codex.js";
import { duckduckgoProvider } from "./duckduckgo.js";
import { startpageProvider } from "./startpage.js";

export type { SearchProvider } from "./contract.js";

export const webSearchProviders: Map<string, SearchProvider> = new Map();

/**
 * Source-level registration only; never load config-supplied module paths.
 */
export function registerSearchProvider(provider: SearchProvider): () => void {
  if (!/^[a-z][a-z0-9-]{0,63}$/u.test(provider.name) || ["auto", "keyless"].includes(provider.name)) {
    throw new Error("Invalid web search provider name.");
  }
  if (webSearchProviders.has(provider.name)) throw new Error("Duplicate web search provider.");
  webSearchProviders.set(provider.name, provider as SearchProvider);
  return () => { webSearchProviders.delete(provider.name); };
}

for (const provider of [searxngProvider, ollamaProvider, codexProvider, duckduckgoProvider, startpageProvider, parallelProvider, localProvider]) {
  registerSearchProvider(provider);
}

export function expandSearchProvider(name: any): any[] {
  return name === "keyless" ? ["duckduckgo", "startpage"] : [name];
}
