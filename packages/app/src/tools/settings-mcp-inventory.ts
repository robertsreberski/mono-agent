import type { MonoAgentConfig } from "@mono-agent/config";
import { classifyContinuationMcpServerTransport, isStdioMcpServerSpec } from "@mono-agent/conversation";
import { isValidMcpServerName } from "@mono-agent/turn/host/config";

export interface SettingsMcpIdentity {
  readonly name: string;
  readonly transport: "stdio" | "loopback-http" | "remote";
  readonly continuation: boolean;
}

export function projectSettingsMcpInventory(servers: Readonly<Record<string, unknown>>): SettingsMcpIdentity[] {
  const result: SettingsMcpIdentity[] = [];
  for (const [name, spec] of Object.entries(servers)) {
    if (!isValidMcpServerName(name) || name.length > 128) continue;
    const continuation = classifyContinuationMcpServerTransport(spec);
    result.push({ name, transport: isStdioMcpServerSpec(spec) ? "stdio" : continuation === "http" ? "loopback-http" : "remote", continuation: continuation !== "unsupported" });
    if (result.length === 32) break;
  }
  return result;
}

// Populated only by the runtime's ordinary MCP config loader, never by a
// Console read. Keep only the identities used to construct pickers.
const loaded = new WeakMap<MonoAgentConfig, readonly SettingsMcpIdentity[]>();
export function rememberSettingsMcpInventory(config: MonoAgentConfig, servers: Readonly<Record<string, unknown>>): void {
  loaded.set(config, projectSettingsMcpInventory(servers));
}
export function loadedSettingsMcpInventory(config: MonoAgentConfig): readonly SettingsMcpIdentity[] | undefined {
  return loaded.get(config);
}
