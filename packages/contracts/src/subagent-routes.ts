import type { AntigravityEffort } from "./antigravity.js";

export const SUBAGENT_HARNESSES = ["native", "antigravity-cli"] as const;
export type SubagentHarness = typeof SUBAGENT_HARNESSES[number];
export const SUBAGENT_ACCESS_LEVELS = ["read-only", "edit", "auto", "unrestricted"] as const;
export type SubagentAccess = typeof SUBAGENT_ACCESS_LEVELS[number];
export const SUBAGENT_MODEL_LIMIT = 32;
export const SUBAGENT_MODEL_ALIAS = /^[a-z0-9][a-z0-9-]{0,39}$/u;
export const SUBAGENT_RESERVED_ALIASES = ["agent", "parent", "all", "general-purpose"] as const;
export const SUBAGENT_EFFORT_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
export type SubagentEffort = typeof SUBAGENT_EFFORT_LEVELS[number];

/** A parsed native target, never a provider adapter or a credential. */
interface NativeTarget {
  readonly model: { readonly provider: string; readonly model: string; readonly reference: string };
  readonly context1M: boolean;
}

/** One approved alias. A mapped row approves the map values, not the display ID. */
export type SubagentModel = {
  readonly name: string;
  readonly label?: string;
  readonly visibility?: "explicit";
} & (
  | ({ readonly harness: "native" } & NativeTarget)
  | {
      readonly harness: "antigravity-cli";
      readonly model: string;
      readonly efforts?: Readonly<Partial<Record<AntigravityEffort, string>>>;
    }
);

/** Only an alias can be requested by name. Omission on a new start follows the configured default. */
export type SubagentDefault =
  | { readonly origin: "alias"; readonly alias: string }
  | { readonly origin: "parent"; readonly alias?: never };

export interface SubagentNativeGrant {
  /** Explicitly empty means no preset tools. Denies still win, including over injected tools. */
  readonly allowedTools: readonly string[];
  readonly disallowedTools: readonly string[];
  readonly mcpServers: readonly string[];
  readonly maxTurns?: number;
}

/** Concrete approvals at load/admission. Never re-expand a retained grant from a later inventory. */
export interface SubagentGrant {
  readonly models: readonly SubagentModel[];
  readonly default: SubagentDefault;
  readonly effort?: SubagentEffort;
  readonly access: SubagentAccess;
  /** Present exactly when a native route is reachable, including a parent default. */
  readonly native?: SubagentNativeGrant;
}

/** A single dispatch target. Omitting an alias is meaningful only on a native inherited route. */
export type SubagentRoute =
  | ({ readonly harness: "native"; readonly effort?: SubagentEffort } & NativeTarget & SubagentDefault)
  | {
      readonly harness: "antigravity-cli";
      readonly alias: string;
      /** Display ID, not authority to dispatch a different member of the family. */
      readonly model: string;
      readonly exactId: string;
      readonly effort?: AntigravityEffort;
    };

/** Behavioral policy. Wire discriminants and the final dispatch switch stay explicit. */
// askParent governs the native markAwaiting controller. Antigravity returns questions at settlement instead.
export const SUBAGENT_CAPABILITIES = {
  native: { steering: true, askParent: true, wrapUp: true, remoteBinding: false, operatorPreviews: false, executedRoute: true, workdir: false },
  "antigravity-cli": { steering: false, askParent: false, wrapUp: false, remoteBinding: true, operatorPreviews: true, executedRoute: false, workdir: true },
} as const satisfies Record<SubagentHarness, Record<"steering" | "operatorPreviews" | "askParent" | "wrapUp" | "remoteBinding" | "executedRoute" | "workdir", boolean>>;

export function externalAccess(grant: SubagentGrant): boolean {
  return grant.models.some(({ harness }) => SUBAGENT_CAPABILITIES[harness].workdir);
}

/** Host-only admission data. Never tool inputs, job metadata or assistant content. */
export interface SubagentChoicePin {
  readonly folder: string;
  readonly device: string;
  readonly inode: string;
  readonly grant: string;
}
export interface SubagentChoiceAdmission {
  readonly pin: SubagentChoicePin;
  readonly selected: SubagentRoute;
  readonly requestedModel?: string;
  readonly requestedEffort?: string;
  readonly expected?: { readonly incarnation: string; readonly sessionId: string; readonly turns: number };
  readonly handoff?: { readonly from: string; readonly digest: string };
}
