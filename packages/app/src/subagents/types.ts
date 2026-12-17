import type { SubagentChoiceAdmission, SubagentChoicePin, SubagentChoicePolicy, SubagentChoiceRoute } from "@mono-agent/contracts";
import type { RuntimeModelReference, OwnedForegroundProcesses } from "@mono-agent/turn/host/types";
import type { LiveInputMailbox } from "@mono-agent/conversation";
import type { ProcessIncarnation } from "@mono-agent/conversation/process-incarnation";
import type { SubagentSalvage } from "./subagent-salvage.js";
import type { SubagentVerificationTarget, SubagentVerificationDeclaration, SubagentVerificationObservation } from "./subagent-verification-observer.js";
import type { SubagentTurnIntent, SubagentRecoveryFence, SubagentOwnerIdentity, SubagentContinuity, SubagentFailureReason } from "./subagent-registry-ownership.js";
import type { SubagentRecoveryAcknowledgement } from "./subagent-recovery-binding.js";
interface InstanceDefinition {
  readonly choicePolicy?: SubagentChoicePolicy;
  readonly name: string;
  readonly description: string;
  readonly systemPrompt: string;
  readonly model?: RuntimeModelReference;
  readonly effort?: string;
  readonly allowedTools?: readonly string[];
  readonly disallowedTools?: readonly string[];
  readonly mcpServerNames?: readonly string[];
  readonly maxTurns?: number;
  readonly timeoutMs?: number;
  /** Operator route through the Antigravity CLI; see `antigravity-cli.ts`. */
  readonly antigravity?: { readonly model?: string; readonly mode: "read-only" | "accept-edits" | "auto" | "skip-permissions"; readonly rates?: RuntimeModelReference;
    readonly choices?: readonly { readonly name: string; readonly model: string; readonly label?: string; readonly rates?: RuntimeModelReference }[] };
}

export interface SubagentQuestion { question: string; options?: string[] }

export interface InstanceUsage { input: number; output: number; cacheRead: number; cacheWrite: number; costUsd: number | null; knownCostUsd?: number }

export interface SubagentInstance {
  /** Derived, never stored. Admission returns the candidate session; ordinary reads show the committed route. */
  choiceRoute?: SubagentChoiceRoute;
  pendingChoiceRoute?: SubagentChoiceRoute;
  choicePin?: SubagentChoicePin;
  choiceFresh?: boolean;
  switchStamp?: string;
  id: string;
  conversationId: string;
  name: string;
  systemPrompt: string;
  definition: InstanceDefinition;
  sessionId: string;
  sessionsRoot: string;
  incarnation?: string;
  activeTurn?: SubagentTurnIntent;
  recovery?: SubagentRecoveryFence;
  /** Derived public guidance, never accepted as stored ownership authority. */
  recoveryBlocked?: boolean;
  recoveryJobId?: string;
  /** Derived host-only identity of the last managed publication. */
  settledTurnToken?: string;
  reservation?: { token: string };
  status: "queued" | "idle" | "running" | "awaiting_reply" | "closed" | "expired";
  pendingQuestion?: SubagentQuestion;
  turns: number;
  usage: InstanceUsage;
  createdAt: number;
  updatedAt: number;
  lastStatus?: string;
  lastAnswerHead?: string;
}

export interface SubagentRecoverySubject {
  readonly conversationId: string;
  readonly instanceId: string;
  readonly incarnation?: string;
  readonly owner?: SubagentOwnerIdentity;
  readonly verification?: SubagentVerificationTarget;
}

export interface SubagentRecoveryFacts {
  readonly status: SubagentVerificationObservation["status"];
  readonly commands?: SubagentCommandReceipts;
  readonly observation?: Omit<SubagentVerificationObservation, "schemaVersion" | "policyRevision">;
}

export interface SubagentRecoveryInspection {
  readonly choiceRoute?: SubagentChoiceRoute;
  readonly pendingChoiceRoute?: SubagentChoiceRoute;
  readonly turns?: number;
  readonly usage?: InstanceUsage;
  readonly lastTurnUsage?: InstanceUsage;
  readonly switchStamp?: string;
  readonly schema: "mono-agent.subagent-recovery.v1";
  readonly instanceId: string;
  readonly incarnation?: string;
  readonly jobId?: string;
  readonly recovery?: SubagentRecoveryFence;
  readonly status: "not_required" | "held" | "ready" | "structured_job_recovery_unavailable" | "observation_policy_unavailable" | "observation_policy_denied" | "observation_unavailable" | "observation_inconsistent" | "observation_truncated";
  readonly facts?: SubagentRecoveryFacts;
  /** Derived authorized evidence only; never persisted or proof of continuity. */
  readonly salvage?: SubagentSalvage;
  readonly parentVerificationRequired: boolean;
  readonly resumable?: true;
  readonly ack?: string;
}

export interface InstanceSpec { claim?: { choice: SubagentChoiceAdmission; reservation?: string }; verification?: SubagentVerificationDeclaration; id?: string; name: string; systemPrompt: string; definition: InstanceDefinition }

/** A new route for the turn being admitted, persisted on the stored definition so later continuations inherit it. */
export interface InstanceRoute { choice?: SubagentChoiceAdmission; model?: RuntimeModelReference; effort?: string; /** Antigravity CLI instances: an approved exact model ID. */ antigravityModel?: string }

export interface InstanceOutcome { status: string; certifiedTimeout?: true; continuity?: { turnToken: string; state: "retained" | "lost" | "unknown" }; closeAfterSuccess?: boolean; failureKind?: "session_continuity_lost"; usage?: Partial<InstanceUsage>; answerHead?: string; question?: SubagentQuestion }

export interface VerifiedSubagentOwner {
  readonly retained: boolean;
  readonly verification?: SubagentVerificationTarget;
  /** Derived under the registry lock for this job only. No job schema change. */
  readonly launch?: { readonly profile: string; readonly route: SubagentChoiceRoute; readonly fresh: boolean };
}

export interface InstanceRegistryHandle {
  armChoice(id: string, token: string, sessionId: string, phase: "main" | "wrap_up", cliSessionId?: string): Promise<void>;
  noteChoice(id: string, token: string, observation: { noDelivery?: true; lost?: true; usage?: Partial<InstanceUsage> }): Promise<void>;
  verifyOwner(identity: SubagentOwnerIdentity): Promise<VerifiedSubagentOwner>;
  inspect(id: string, access?: unknown): Promise<SubagentRecoveryInspection>;
  salvageReleased(identity: SubagentOwnerIdentity): Promise<SubagentSalvage | undefined>;
  checkAcknowledgement(id: string, acknowledgement: SubagentRecoveryAcknowledgement, access?: unknown): Promise<void>;
  publishOwned(phase: "intent" | "confirm" | "finalize" | "acknowledge", publication: SubagentRegistryPublication): Promise<void>;
  list(): Promise<SubagentInstance[]>;
  get(id: string): Promise<SubagentInstance | undefined>;
  create(spec: InstanceSpec, access?: unknown): Promise<SubagentInstance>;
  reserve(id: string, token: string, acknowledgement?: SubagentRecoveryAcknowledgement, access?: unknown, route?: InstanceRoute, createdForAdmission?: boolean): Promise<SubagentInstance>;
  releaseReservation(id: string, token: string): Promise<void>;
  begin(id: string, token?: string, acknowledgement?: SubagentRecoveryAcknowledgement, access?: unknown, route?: InstanceRoute): Promise<SubagentInstance>;
  fence(id: string, outcome: { status: "timeout" | "cancelled" }, turnToken?: string): Promise<void>;
  markAwaiting(id: string, question: SubagentQuestion, choiceTurnToken?: string): Promise<SubagentInstance>;
  finish(id: string, outcome: InstanceOutcome, token?: string): Promise<SubagentInstance>;
  close(id: string, access?: unknown): Promise<SubagentInstance>;
}
/** Only bounded host outcome categories; answer prose is not recovery evidence. */
export interface SubagentDisposition {
  status: "ok" | "awaiting_reply" | "failed" | "timeout" | "cancelled" | "empty" | "interrupted" | "busy";
  continuity: SubagentContinuity;
  reason?: SubagentFailureReason;
  closeAfterSuccess?: boolean;
  /** Intentional parent stop, certified continuity and released ownership only. */
  resumeAfterStop?: true;
  certifiedTimeout?: true;
}

export interface ManagedSubagentAdmission {
  readonly instanceIncarnation: string;
  readonly turnToken: string;
}

export interface ManagedSubagentExecution {
  readonly ownedForegroundProcesses: OwnedForegroundProcesses;
  /** In-process steering mailbox for this detached turn; absent means steering is unavailable. */
  readonly liveInput?: LiveInputMailbox;
  started(): Promise<void>;
  /** Attached to the actual provider promise BEFORE the reporting race. */
  settled(outcome?: InstanceOutcome): Promise<void>;
  report(outcome: InstanceOutcome): Promise<void>;
}

export interface SubagentRegistryPublication {
  readonly identity: SubagentOwnerIdentity;
  readonly sequence: number;
  readonly disposition: SubagentDisposition;
  readonly released: boolean;
  /** Durable owner settlement proves the provider and child commands never started. */
  readonly neverStarted?: true;
  readonly outcome?: InstanceOutcome;
}

export interface ManagedSubagentRegistry {
  readonly root: string;
  roleTurns?(identities: readonly SubagentOwnerIdentity[]): Promise<ReadonlyMap<string, import("@mono-agent/contracts").SubagentRoleTurn>>;
  salvage?(identity: SubagentOwnerIdentity): Promise<SubagentSalvage | undefined>;
  verify(identity: SubagentOwnerIdentity): Promise<void | VerifiedSubagentOwner>;
  publish(phase: "intent" | "confirm" | "finalize" | "acknowledge", publication: SubagentRegistryPublication): Promise<void>;
}
/** App-private, bounded evidence. Reporting terminality never discharges ownership. */
export interface SubagentExecutionOwnership {
  schemaVersion: 1;
  registryRoot?: string;
  disposition?: SubagentDisposition;
  usage?: InstanceUsage;
  instanceIncarnation: string;
  turnToken: string;
  owner: { pid: number; incarnation: ProcessIncarnation; settlement: "not_started" | "running" | "settled" | "dead" | "unknown" };
  revoked: boolean;
  parentStopRequested?: true;
  publication: { sequence: number; state: "pending" | "confirmed"; receiptPending?: boolean; receiptRecorded?: number };
  command?: SubagentOwnedCommand;
  /** Host-bound attempt/call keys. Never evict keys while the turn can execute. */
  seenCalls: string[];
}

export interface SubagentOwnedCommand {
  id: string;
  callKey: string;
  tool: "Exec" | "Bash";
  state: "preparing" | "attested" | "running" | "terminating" | "cleanup_unknown" | "released";
  cwd: string;
  sandboxSettingsPath: string | null;
  sandboxSocketTempPath?: string;
  pid: number | null;
  pgid: number | null;
  incarnation: ProcessIncarnation | null;
  deadlineAt: number;
  budgetMs?: number;
}
/** Private host measurements, not a verdict about the intended verification. */
export interface SubagentCommandReceipt {
  readonly id: string;
  readonly tool: "Exec" | "Bash";
  readonly cwd: string;
  readonly capturedAt: number;
  readonly budgetMs: number | null;
  readonly durationMs: number | null;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean | null;
  readonly cancelled: boolean | null;
  readonly truncated: boolean | null;
  readonly completion: "observed" | "unobserved";
  readonly cleanup: "confirmed" | "unknown";
}

export interface SubagentCommandReceipts {
  readonly schemaVersion: 1;
  commands: SubagentCommandReceipt[];
  omitted: number;
}
