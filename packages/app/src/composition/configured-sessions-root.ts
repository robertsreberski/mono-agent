import { lstat, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import { MonoAgentConfigError, readMonoAgentConfigJson, resolveJsonMonoAgentConfig } from "@mono-agent/config";
import type { MonoAgentConfig, MonoAgentConfigJson } from "@mono-agent/config";

import { acpSessionAuthorizationsRoot } from "../acp/acp-session-store.js";
import { agentArtifactDerivedRoots } from "../artifacts/agent-artifact-paths.js";
import {
  assertDefaultSessionsRootAdoptable,
  assertSupportedSessionsRoot,
  type DefaultSessionsRootNeighbor,
} from "../conversation-admin/sessions-root.js";
import { subagentInstancesRoot } from "../subagents/subagent-instances.js";
import { configuredSessionsRootFromJson, resolveAppSessionsRootSetting, type MonoAgentAppConfigInput } from "./app-config.js";

type SessionsRootConfig = Pick<MonoAgentConfig, "runtime" | "artifacts" | "subagents" | "memory" | "context" | "tools" | "providers" | "traceability">;

/**
 * Every configured location the implicit default store must stay clear of.
 * State roots that are themselves removed or pruned must be fully disjoint;
 * roots that may legitimately be the agent directory only must not sit inside it.
 */
export function defaultSessionsRootNeighbors(config: SessionsRootConfig): readonly DefaultSessionsRootNeighbor[] {
  const artifacts = config.artifacts.dir;
  return [
    { label: "artifacts.dir", path: artifacts },
    { label: "durable session/tool history", path: agentArtifactDerivedRoots(artifacts).history },
    { label: "ACP sessions", path: acpSessionAuthorizationsRoot(artifacts) },
    { label: "subagents.instances.root", path: subagentInstancesRoot(config) },
    { label: "runtime.workspace", path: config.runtime.workspace, mayContainRoot: true },
    { label: "memory.path", path: config.memory?.path, mayContainRoot: true },
    { label: "context.identityPath", path: config.context.identityPath, mayContainRoot: true },
    { label: "context.soulPath", path: config.context.soulPath, mayContainRoot: true },
    { label: "context.skillsRoot", path: config.context.skillsRoot, mayContainRoot: true },
    { label: "tools.mcpConfigPath", path: config.tools.mcpConfigPath, mayContainRoot: true },
    { label: "providers.piAuthPath", path: config.providers?.piAuthPath, mayContainRoot: true },
    { label: "traceability.registryDir", path: config.traceability.registryDir, mayContainRoot: true },
  ];
}

/**
 * Read-only sessions-root preflight shared by startup composition and doctor.
 * Explicit roots keep their existing checks; the continuous-mode default must
 * also be an eligible, non-overlapping session store before it is adopted.
 */
export async function assertConfiguredSessionsRootReady(config: SessionsRootConfig): Promise<void> {
  const session = config.runtime.session;
  if (session.root === undefined || session.implicitRoot !== true) {
    await assertSupportedSessionsRoot(session.root);
    return;
  }
  await assertDefaultSessionsRootAdoptable(session.root, defaultSessionsRootNeighbors(config));
}

/**
 * Startup form of {@link assertConfiguredSessionsRootReady}: an absent default
 * store is created owner-only right away, so content that appears later lands
 * in a framework-created directory instead of being adopted on first use.
 */
export async function prepareConfiguredSessionsRoot(config: SessionsRootConfig): Promise<void> {
  await assertConfiguredSessionsRootReady(config);
  const { root, implicitRoot } = config.runtime.session;
  if (root === undefined || implicitRoot !== true) return;
  // The preflight rejected a symlinked or non-directory parent; recursive
  // creation only fills in missing private ancestors.
  await mkdir(dirname(root), { recursive: true, mode: 0o700 });
  try { await mkdir(root, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  await assertConfiguredSessionsRootReady(config);
}

/**
 * Destructive-path eligibility for the default store, bound to one frozen JSON
 * snapshot: the same neighbours and layout rule as startup. Returns undefined
 * for explicit or memory-only roots, which keep their existing purge rules.
 *
 * `storeExists` decides how an unloadable config is treated. An existing store
 * is never purged under a config the runtime cannot load. With no store on
 * disk there is nothing to authorize, so partial configs keep the existing
 * reset contract; a loadable config is still checked, so overlaps that would
 * refuse the next startup refuse the reset instead.
 */
export function defaultSessionsRootPurgeCheck(
  json: Readonly<Record<string, unknown>>,
  cwd: string,
  storeExists: boolean,
): ((root: string) => Promise<void>) | undefined {
  const setting = configuredSessionsRootFromJson(json, cwd);
  if (setting?.implicit !== true) return undefined;
  let config: MonoAgentConfig;
  try {
    config = resolveJsonMonoAgentConfig({ json: json as MonoAgentConfigJson, cwd });
  } catch (error) {
    if (!storeExists && error instanceof MonoAgentConfigError) return undefined;
    throw error;
  }
  if (config.runtime.session.root !== setting.root || config.runtime.session.implicitRoot !== true) {
    throw new MonoAgentConfigError("invalid_json",
      "restart --clear-sessions default sessions root does not match the runtime configuration; nothing was deleted.",
      { path: "runtime.session.root" });
  }
  const neighbors = defaultSessionsRootNeighbors(config);
  return async (root: string) => {
    if (root !== setting.root) {
      throw new MonoAgentConfigError("invalid_json",
        "restart --clear-sessions default sessions root changed after validation; nothing was deleted.",
        { path: "runtime.session.root" });
    }
    await assertDefaultSessionsRootAdoptable(root, neighbors);
  };
}

/**
 * `restart --clear-sessions` check before the worker is stopped: the retired
 * key refusal plus the default-root rule above. It is advisory; the purge
 * re-derives the rule from its own frozen snapshot before deleting anything.
 */
export async function assertClearSessionsPreflight(input: MonoAgentAppConfigInput): Promise<void> {
  const sessions = await resolveAppSessionsRootSetting(input);
  if (sessions?.implicit !== true) return;
  let storeExists = true;
  try { await lstat(sessions.root); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; storeExists = false; }
  const { json } = await readMonoAgentConfigJson(input.configPath);
  await defaultSessionsRootPurgeCheck(json as Readonly<Record<string, unknown>>, input.cwd, storeExists)?.(sessions.root);
}
