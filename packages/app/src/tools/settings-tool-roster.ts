import type { MonoAgentConfig } from "@mono-agent/config";

// A fresh config object is the startup generation boundary. No names carry
// over to a replacement generation and no server is contacted to fill this.
const observed = new WeakMap<MonoAgentConfig, readonly string[]>();
const limit = 128;
export function observeSettingsToolRoster(config: MonoAgentConfig, names: readonly string[]): void {
  const roster = new Set<string>();
  for (const name of names) {
    if (/^[a-zA-Z0-9._-]{1,128}$/u.test(name)) roster.add(name);
    if (roster.size === limit) break;
  }
  observed.set(config, [...roster]);
}
export function settingsToolRoster(config: MonoAgentConfig): readonly string[] | undefined { return observed.get(config); }
