import { resolveSubagentRoute, SUBAGENT_HARD_DENY, type SubagentGrant } from "@mono-agent/contracts";
import type { InstanceOutcome, InstanceRegistryHandle, InstanceSpec, SubagentInstance } from "../../subagents/types.js";

export const parent = { model: "gpt-5.5", provider: "openai-codex", reference: "openai-codex:gpt-5.5" };
export const pin = { folder: "/fiction/work", device: "12", inode: "34", grant: "a".repeat(64) };
export const nativeGrant: SubagentGrant = {
  default: { origin: "parent" }, access: "read-only", models: [],
  native: { allowedTools: ["Read"], disallowedTools: SUBAGENT_HARD_DENY, mcpServers: [] },
};
export const selected = resolveSubagentRoute(nativeGrant, { parent: { model: parent, context1M: false } });
export function nativeSpec(name: string, id?: string): InstanceSpec {
  return { name, ...(id ? { id } : {}), systemPrompt: "Review", claim: { choice: { pin, selected } },
    definition: { name, description: "Review", systemPrompt: "Review", grant: nativeGrant } };
}
export function resume(row: SubagentInstance, effort?: string) {
  const expected = { incarnation: row.incarnation!, sessionId: row.sessionId, turns: row.turns };
  return { choice: { pin, expected, ...(effort ? { requestedEffort: effort } : {}),
    selected: resolveSubagentRoute(row.definition.grant, { active: row.choiceRoute, effort }) } };
}
export async function arm(handle: InstanceRegistryHandle, row: SubagentInstance) {
  await handle.armChoice(row.id, row.activeTurn!.token, row.sessionId, "main");
  return row.activeTurn!.token;
}
export async function finish(handle: InstanceRegistryHandle, id: string, outcome: InstanceOutcome) {
  const row = await handle.get(id);
  return handle.finish(id, outcome, row!.activeTurn!.token);
}
export async function start(handle: InstanceRegistryHandle, spec: InstanceSpec) {
  const first = await handle.create(spec);
  await arm(handle, first);
  return first;
}
export async function settled(handle: InstanceRegistryHandle, spec: InstanceSpec) {
  const first = await start(handle, spec);
  return handle.finish(first.id, { status: "ok", usage: { costUsd: 0 } }, first.activeTurn!.token);
}
export async function continueNative(handle: InstanceRegistryHandle, id: string) {
  const prior = (await handle.get(id))!;
  const begun = await handle.begin(id, undefined, undefined, undefined, resume(prior));
  await arm(handle, begun);
  return begun;
}

export const accessFor = (workspace: string) => ({ workspace, readableRoots: [], permitsChildFolder: (folder: string) => folder === workspace });

/** Synthetic prepared lease, with session fields installed only after the actual registry arm. */
export function primaryFixture(runtime: { run: (prompt: string, options: Record<string, unknown>) => Promise<unknown> },
  recoverSession: NonNullable<ReturnType<typeof import("@mono-agent/turn/host").createMonoRuntime>["recoverSession"]>) {
  return (model: typeof parent) => ({
    ...runtime, recoverSession,
    prepareNativeDispatch: async (system: string, options: Record<string, unknown>) => ({
      snapshot: { model: { provider: model.provider, id: model.model }, effort: options.effort, supportedEfforts: [options.effort] },
      run: (session: object) => runtime.run(system, { ...options, ...session }), close: async () => {},
    }),
  } as never);
}
