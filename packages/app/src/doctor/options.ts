import type { SandboxEngine } from "@mono-agent/turn/host/types";
import type { MonoAgentAppConfigInput } from "../composition/app-config.js";
import type { ChannelDriver } from "../channels/types.js";
import type { BundledAgentBrowser } from "../request-tools/bundled-agent-browser.js";

interface DoctorStatusExecOptions {
  readonly cwd: string;
  readonly env: Record<string, string | undefined>;
  readonly timeout: number;
  readonly maxBuffer: number;
  readonly encoding: "utf8";
}

interface DoctorStatusExecResult {
  readonly stdout: string;
}

/** Injectable process seam for bounded, read-only local tool version checks. */
export type DoctorStatusExecFile = (
  file: string,
  args: readonly string[],
  options: DoctorStatusExecOptions,
) => Promise<DoctorStatusExecResult>;

type CodexWebSearchProbe = (options: {
  readonly model: string;
}) => Promise<{ readonly ok: boolean; readonly reason: string; readonly model: string }>;

export interface ValidateMonoAgentFolderOptions extends MonoAgentAppConfigInput {
  readonly drivers?: readonly ChannelDriver[];
  /** Validate only built-in drivers, never resolving plugin packages or using live drivers. */
  readonly builtInChannelsOnly?: true;
  /** App-owned frozen evidence for exact zero-config routes, used only in settings preview/save. */
  readonly hasDiscoveredRuntimeRoute?: (ref: import("@mono-agent/turn/host/types").RuntimeModelReference) => boolean;
  /** Durable identity for a content read from a different, private candidate path. */
  readonly durableConfigPath?: string;
  /** Optional sandbox engine override for deterministic validation tests. */
  readonly sandboxEngine?: SandboxEngine;
  /** Settings-only: do not reopen unchanged refs. Never used by startup or CLI validation. */
  readonly retainedSettingsBindings?: {
    readonly mcp?: { readonly path: string };
    readonly prompts: ReadonlySet<string>;
  };
  /** Bytes already opened and attested by the settings owner. Never reopen those paths. */
  readonly attestedSettingsFiles?: ReadonlyMap<string, { readonly bytes?: Buffer }>;
  /**
   * When false, validation must not create directories or otherwise mutate the
   * target filesystem. This is used for downstream consumer validation from a
   * different working directory. Defaults to true.
   */
  readonly allowFilesystemWrites?: boolean;
  /**
   * When false, skip live probes (Ollama reachability, the
   * local run health and local tool version checks) and validate
   * only structure/shape. Those probes can only ever downgrade a section to
   * `waiting`, never `error`, so skipping them leaves the pass/fail verdict
   * (`ok`) unchanged — the start preflight relies on this. Defaults to true.
   */
  readonly liveness?: boolean;
  /** Browser reads forbid local executable/enforcement probes too; CLI defaults to true. */
  readonly subprocessProbes?: boolean;
  /** Start preflight remains permissive for duplicates; validate/doctor defaults to error. */
  readonly ignoreDuplicateKeys?: boolean;
  /** Skip only the full tool-history integrity scan while the old worker is serving. */
  readonly supervisedRestartPreflight?: boolean;
  /** Model refs whose credentials were proven by a successful live turn. */
  readonly verifiedCredentialModelRefs?: readonly string[];
  /** Injectable subprocess seam for deterministic local tool version checks. */
  readonly statusExecFile?: DoctorStatusExecFile;
  /** Injectable ChatGPT-subscription Codex search readiness probe. */
  readonly codexWebSearchProbe?: CodexWebSearchProbe;
  /** Test seam: locate the agent-browser copy installed with this Mono Agent (production: this app's own package). */
  readonly agentBrowserCopy?: (signal?: AbortSignal) => Promise<BundledAgentBrowser>;
  /** Managed workers resolve optional plugins only from their attested app closure. */
  /**
   * Internal managed-worker fast path. The launch verifier has already bound
   * this informational detail to the exact private runtime marker, so doctor
   * must not repeat the full dependency-tree provenance traversal.
   */
  readonly verifiedRuntimeProvenanceDetail?: string;
}
