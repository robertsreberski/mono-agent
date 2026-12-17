import { groupBranches } from "./branches";
import { useSubmissionReview } from "./submission-review";
import { agentEntrySend, browserMode, useBrowserChoice, type BrowserSend, type BrowserMode } from "./browser-choice";
import { agentAccessFor, noteAgentAccess } from "./agent-access";
import { useComputerChoice } from "./computer-choice";
import type { PatchWebConsoleAppearance } from "../../src/contracts.js";
import { consoleHandoffTarget } from "./settings-navigation";
/** Immutable destination/settings for an admitted attachment send, not UI selection. */
export interface AttachmentSubmissionSnapshot {
  readonly sourceId: string;
  readonly threadId: string | null;
  readonly submissionId: string;
  readonly browserMode?: BrowserMode;
  /** Use Computer for this recording. Absent on older recordings, which never gain it. */
  readonly computerUse?: true;
  readonly settings: Pick<StartTurnInput, "model" | "effort" | "inheritRunSettings" | "context1M">;
}
export interface AttachmentSubmissionSession {
  isCurrent(): boolean;
  snapshot(): AttachmentSubmissionSnapshot;
  prepare(signal?: AbortSignal): Promise<string>;
  readonly submissionId: string;
  assertCanSendAttachments(): void;
  submit(text: string, attachmentIds?: readonly string[], quote?: NonNullable<StartTurnInput["quote"]>, onDispatch?: () => void): Promise<void>;
}

import { normalizeBrowserCosts } from "../../src/cost-wire.js";
import { routeWriteState } from "./mobile-history";
import type { TagSummary, TagColor } from "./types";
import type { ProjectColor } from "./types";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  api,
  ApiError,
  LEAN_MESSAGE_PAGE_LIMIT,
  LEAN_THREAD_PAGE_LIMIT,
  MESSAGE_PAGE_LIMIT,
  NOT_MODIFIED,
  THREAD_PAGE_LIMIT,
  type BootstrapScope,
  type NotModified,
  type ReadThreadDetail,
} from "./api";
import { clearRetainedReplyImages } from "./components/reply-image-cache";
import { forgetComposerDraft, transferComposerDraft } from "./composer-draft";
import {
  findCronReplyRecoveryReference,
  forgetCronReplyRecoveryReference,
  readCronReplyRecoveryReferences,
  rememberCronReplyRecoveryReference,
  type CronReplyRecoveryReference,
} from "./cron-reply-recovery";
import { currentDataMode } from "./data-mode";
import { createManualCompactionOrder, manualCompactionResults } from "./manual-compaction-order";
import { runningManualCompaction } from "./manual-compaction";
import { recordDataUsage } from "./data-usage";
import { recordServerTime } from "./server-clock";
import {
  forgetSubmissionRecoveryReference,
  rememberSubmissionRecoveryReference,
  type SubmissionRecoveryReference,
} from "./submission-recovery";
import {
  createThreadCache,
  holdsToolCall,
  newerProjection,
  readMessageDelta,
  THREAD_CACHE_ENTRIES,
  type ThreadCache,
  type ThreadCacheEntry,
} from "./thread-cache";
import {
  createThreadPersistence,
  type HydratedConsole,
  type PersistableState,
  type ThreadPersistence,
  type CacheClearResult,
} from "./thread-persistence";
import { BROWSER_CHANGED_EVENT } from "./shared-chrome";
import { threadPresentation } from "./thread-presentation";
import { notifyThreadUsageChanged } from "./thread-usage-events";
import { createUnreadMarker, unreadCountsBySource } from "./unread";
import { INBOX_CHANGED_EVENT, INBOX_THREAD_EVENT, type InboxThreadSignal } from "./inbox";
import { noteInboxConversationViewed } from "./inbox-read";
import { API_VERSION, DEFAULT_UPLOAD_LIMITS } from "./types";
import type {
  ActiveThreads,
  AgentAccess,
  AgentSummary,
  Bootstrap,
  CatalogModel,
  CronOverview,
  CronReplySnapshotKind,
  MessageDelta,
  MessagePart,
  ProjectSummary,
  RunPreset,
  RunState,
  SkillRegistryState,
  StartTurnInput,
  SubmissionReceipt,
  ThreadDetail,
  ThreadSummary,
  WebEvent,
  WebMessage,
} from "./types";
import {
  CATALOG_TTL_MS,
  effectiveModelForAgent,
  effortLevelsForAgentModel,
  findCatalogModel,
  inheritedEffortForModel,
  providerOfModel,
} from "./components/model-catalog";
import type { RunPresetApplication } from "./components/run-presets";

export { holdsToolCall, mergeToolCallPart } from "./thread-cache";

export type ConnectionState = "connecting" | "live" | "reconnecting" | "offline";
export type ConsoleNavigationDestination = "chats" | "automations";

/** The sidebar collection follows the selected thread, not the action that selected it. */
const navigationDestinationForThread = (
  thread: Pick<ThreadSummary, "trigger">,
): ConsoleNavigationDestination => thread.trigger?.kind === "cron" ? "automations" : "chats";

/** One reply attachment, as the store hands it back after minting access. */
type ReplyAttachmentMessagePart = Extract<MessagePart, { readonly type: "attachment" }>;

type SelectionRequest =
  | {
      readonly kind: "bucket";
      readonly generation: number;
      readonly sourceId: string;
    }
  | {
      readonly kind: "thread";
      readonly generation: number;
      readonly threadId: string;
      /** `selectThread` owns this read, so the selection effect must stand aside. */
      readonly direct: boolean;
    }
  | {
      readonly kind: "cron";
      readonly generation: number;
      readonly sourceId: string;
      readonly jobId: string;
    };

interface CreateThreadRequest {
  readonly generation: number;
  readonly sourceId: string;
}

interface SelectionFailure {
  readonly request: SelectionRequest;
  readonly message: string;
}

interface ThreadListFailure {
  readonly generation: number;
  readonly sourceId: string;
  readonly archived: boolean;
  readonly message: string;
}

export type CronReplyUiState =
  | { readonly status: "idle" }
  | { readonly status: "importing" }
  | { readonly status: "retry"; readonly message: string }
  | { readonly status: "error"; readonly message: string };

export interface CronReplySource {
  readonly sourceId: string;
  readonly jobId: string;
  readonly runId: string;
  readonly snapshotKind: CronReplySnapshotKind;
}

/**
 * The fleet-wide running listing as the console holds it, with the one fact the
 * wire contract cannot carry: whether it still stands.
 */
export interface ActiveThreadsState {
  readonly threads: readonly ThreadSummary[];
  /** Distinct running conversations, counted before the server's cap. */
  readonly total: number;
  readonly truncated: boolean;
  /** Per discovered agent, zeroes included. */
  readonly runningCounts: Readonly<Record<string, number>>;
  /**
   * Whether this is a statement about NOW rather than the last thing heard.
   *
   * False without a live stream behind it -- the events that would invalidate
   * it are exactly what a dropped stream misses -- and false after a read of
   * the listing failed. Both are last known, and a console that drew either as
   * current could claim an idle fleet it simply cannot see.
   */
  readonly authoritative: boolean;
}

interface ConsoleStoreValue {
  readonly saveConsoleAppearance: (input: PatchWebConsoleAppearance) => Promise<void>;
  readonly bootstrap: Bootstrap | null;
  readonly agents: readonly AgentSummary[];
  readonly visibleAgents: readonly AgentSummary[];
  readonly threads: readonly ThreadSummary[];
  readonly visibleThreads: readonly ThreadSummary[];
  readonly selectedAgent: AgentSummary | null;
  readonly selectedThread: ThreadSummary | null;
  readonly detail: ThreadDetail | null;
  readonly selectedAgentId: string | null;
  readonly selectedThreadId: string | null;
  readonly loading: boolean;
  readonly detailLoading: boolean;
  /** An operator-selected agent or conversation has not resolved yet. */
  readonly selectionLoading: boolean;
  /** A new conversation request still owns the currently displayed context. */
  readonly creatingThread: boolean;
  /** The current operator-selected destination failed before it could resolve. */
  readonly selectionError: string | null;
  /** The current agent's visible conversation bucket could not be refreshed. */
  readonly threadListError: string | null;
  readonly error: string | null;
  readonly actionError: string | null;
  readonly connection: ConnectionState;
  /** The agent-scoped list shown in the middle navigation column. */
  readonly navigationDestination: ConsoleNavigationDestination;
  readonly showArchived: boolean;
  readonly showOfflineAgents: boolean;
  readonly hiddenOfflineAgentCount: number;
  readonly model: string;
  readonly effort: string;
  readonly context1M?: boolean | null;
  /** What this thread, or the next draft thread, will actually run on. */
  readonly effectiveModel: string;
  readonly effectiveEffort: string;
  /** True while this conversation overrides what the agent would start with. */
  readonly hasRunOverride: boolean;
  readonly resetRunOverride: () => void;
  readonly runOverride: Partial<StoredRunPreference>;
  readonly runOverrideRevision: number;
  readonly restoreRunOverride: (previous: Partial<StoredRunPreference>) => void;
  /**
   * Applies one starred preset's model, effort and window to this conversation
   * as ONE change: one queued PATCH for an existing conversation, or the draft's
   * preferences together. Never sends a message or touches agent defaults.
   * Returns false when the draft refuses it (nothing changed).
   */
  readonly applyRunPreset: (application: RunPresetApplication) => boolean;
  readonly modelOptions: readonly string[];
  readonly effortOptions: readonly string[];
  readonly catalogByProvider: ProviderCatalog;
  readonly catalogBySource: Readonly<Record<string, ProviderCatalog>>;
  readonly ensureProviderCatalog: (provider: string, sourceId?: string) => Promise<void>;
  readonly skillRegistry: SkillRegistryState;
  readonly cronOverview: CronOverview | null;
  readonly cronLoading: boolean;
  readonly cronError: string | null;
  readonly hasMoreThreads: boolean;
  readonly hasOlderMessages: boolean;
  /**
   * One agent's projects by agent, archived included.
   *
   * The Dashboard and the conversation picker filter archived out; the open
   * project may be an archived one only until its removal closes the page.
   * Seeded from the bootstrap, refetched on agent switch and on reconnect.
   */
  readonly tagsByAgent: Readonly<Record<string, readonly TagSummary[]>>;
  readonly loadTags: (sourceId: string) => Promise<readonly TagSummary[]>;
  readonly createTag: (name: string, sourceId?: string, color?: TagColor) => Promise<TagSummary>;
  readonly patchTag: (id: string, patch: { readonly name?: string; readonly color?: TagColor }) => Promise<TagSummary>;
  readonly deleteTag: (id: string) => Promise<void>;
  readonly setThreadTag: (threadId: string, tagId: string, checked: boolean) => Promise<void>;
  readonly projectsByAgent: Readonly<Record<string, readonly ProjectSummary[]>>;
  /** The project whose page replaces the Dashboard, or null for the Dashboard. */
  readonly openProjectId: string | null;
  /** The open project, or null when its summary has not loaded (yet). */
  readonly openProject: ProjectSummary | null;
  /** The open project's member conversations, newest first. */
  readonly projectMembers: readonly ThreadSummary[];
  readonly projectMembersLoading: boolean;
  readonly projectMembersError: string | null;
  readonly hasMoreProjectMembers: boolean;
  readonly loadProjects: (sourceId: string) => Promise<readonly ProjectSummary[]>;
  readonly createProject: (name: string, context?: string, sourceId?: string, color?: ProjectColor) => Promise<ProjectSummary>;
  readonly patchProject: (
    projectId: string,
    patch: { readonly name?: string; readonly context?: string; readonly archived?: boolean; readonly color?: ProjectColor },
  ) => Promise<ProjectSummary>;
  readonly archiveProject: (projectId: string) => Promise<void>;
  readonly deleteProject: (projectId: string) => Promise<void>;
  readonly setThreadProject: (threadId: string, projectId: string | null) => Promise<void>;
  readonly openProjectById: (projectId: string) => void;
  readonly closeProject: () => void;
  readonly loadMoreProjectMembers: () => Promise<void>;
  /**
   * Whether any conversation this tab is HOLDING has a turn running.
   *
   * The cache's whole set, not the visible listing: the listing is one agent's
   * one bucket, and a turn running on another agent -- or on a conversation
   * past the listed page -- is still one the operator is watching and still one
   * whose stream a reload would drop.
   */
  readonly hasRunningThread: boolean;
  /**
   * Every conversation this tab is HOLDING that has work in flight, newest
   * first, whatever agent or archive bucket it belongs to.
   *
   * What the dashboard's Running section is built from, and deliberately a
   * different question from {@link ConsoleStoreValue.hasRunningThread}: that
   * one guards a reload and counts only foreground turns, this one counts
   * anything {@link threadPresentation} calls active, background jobs included.
   *
   * The CACHE's set, so it is bounded by what this browser happens to hold --
   * the bootstrap page, conversations that have been opened, summaries the
   * stream has moved. It is not a cross-agent listing and must never be drawn
   * as if it were one. Entries the DEVICE restored are excluded until a server
   * answer has touched them, for the same reason `hasRunningThread` excludes
   * them: a tab killed mid-turn stored `running` for a turn that has finished.
   *
   * Discovery-UNFILTERED: an agent can leave discovery while this browser is
   * still holding its conversations, and dropping those rows is the dashboard's
   * job, where the current agent list lives.
   */
  readonly cachedRunningThreads: readonly ThreadSummary[];
  /**
   * What the SERVER says is running, fleet-wide, or `null` when this session
   * has never been told.
   *
   * The cross-agent answer {@link ConsoleStoreValue.cachedRunningThreads}
   * cannot give: it covers agents this tab has never opened and conversations
   * past every loaded page, it is counted before it is capped, and it is the
   * only thing an empty Running section may be drawn from.
   *
   * Held apart from the bucket pages and from the transcript cache: receiving
   * a card for another agent loads no transcript and evicts nothing.
   */
  readonly activeThreads: ActiveThreadsState | null;
  /**
   * Conversations that have moved since THIS DEVICE saw them.
   *
   * Device-local and per browser origin -- the server has no idea what a person
   * has read, and one account is a phone, a laptop and a tab left open. Covers
   * the conversations this console has been told about: the loaded page, the
   * fleet listing, and the one on screen.
   */
  readonly unreadThreadIds: ReadonlySet<string>;
  /** The same set, per agent, for the squares on the strip. */
  readonly unreadCountByAgent: ReadonlyMap<string, number>;
  /**
   * The shell's statement that the CONVERSATION is on screen.
   *
   * What turns "selected" into "being looked at": on a phone the chat screen is
   * inert behind the dashboard for most of a session, and only the shell knows
   * which of the two the operator is on.
   */
  readonly conversationVisible: boolean;
  readonly setConversationVisible: (visible: boolean) => void;
  readonly selectAgent: (sourceId: string) => void;
  readonly setAgentPinned: (sourceId: string, pinned: boolean, options?: { readonly localFeedback?: boolean }) => Promise<void>;
  /** Shared web-owned restart flow for the transcript and (later) settings. */
  readonly requestAgentRestart: typeof api.requestAgentRestart;
  readonly restartFromProposal: typeof api.restartFromProposal;
  readonly restartStatus: typeof api.restartStatus;
  readonly latestAgentRestart: typeof api.latestAgentRestart;
  readonly updateAgentLogo: (sourceId: string, previousUrl: string | undefined, file: File | null) => Promise<void>;
  readonly setAgentRunDefaults: (sourceId: string, model: string | null, effort: string | null, context1M?: boolean | null) => Promise<void>;
  readonly clearAgentRunDefaults: (sourceId: string) => Promise<void>;
  /** Star or unstar one preset for an agent; rejects with the server's reason. */
  readonly setAgentRunPreset: (sourceId: string, action: "star" | "unstar", preset: RunPreset) => Promise<void>;
  readonly listThreadReferences: () => readonly ThreadSummary[];
  readonly resolveThreadReference: (threadId: string) => ThreadSummary | undefined;
  readonly selectThread: (threadId: string) => void;
  readonly selectCronJob: (sourceId: string, jobId: string, threadId: string) => void;
  readonly setNavigationDestination: (destination: ConsoleNavigationDestination) => void;
  readonly retrySelection: () => void;
  readonly retryThreadList: () => void;
  readonly createThread: (projectId?: string) => Promise<ThreadSummary>;
  readonly branchAction: (id: string, action: import("./branches").BranchAction) => Promise<void>;
  readonly renameThread: (threadId: string, title: string) => Promise<void>;
  readonly archiveThread: (threadId: string) => Promise<void>;
  readonly unarchiveThread: (threadId: string) => Promise<void>;
  readonly deleteThread: (
    threadId: string,
    options?: { readonly emptyOnly?: boolean },
  ) => Promise<void>;
  readonly sendTurn: (
    input: StartTurnInput,
    onThreadResolved?: (threadId: string) => void,
  ) => Promise<void>;
  readonly sendLiveInput: (text: string) => Promise<void>;
  readonly selectionGeneration: number;
  readonly submissionReview: ReturnType<typeof useSubmissionReview>;
  readonly browserChoice: ReturnType<typeof useBrowserChoice>;
  readonly computerChoice: ReturnType<typeof useComputerChoice>;
  /** Whether the console and the selected live agent support agent-started access. */
  readonly agentEntrySupported: boolean;
  /** What the agent itself started in this thread's running turn (newest known projection). */
  readonly agentAccess: (thread: ThreadSummary | null | undefined) => AgentAccess | undefined;
  /** Stop one capability the agent started in the selected thread's running turn. Resolves whether it stopped. */
  readonly stopAgentAccess: (threadId: string, turnId: string, capability: "browser" | "computer") => Promise<boolean>;
  readonly captureAttachmentSubmission: (restored?: AttachmentSubmissionSnapshot) => AttachmentSubmissionSession;
  readonly sendSubmission: (
    input: StartTurnInput,
    onThreadResolved?: (threadId: string) => void,
    target?: { readonly thread: ThreadSummary; readonly isCurrent: () => boolean },
    attemptId?: string,
    onDispatch?: () => void,
    browser?: BrowserSend,
  ) => Promise<void>;
  readonly cancelTurn: (origin?: "user-stop" | "api") => Promise<void>;
  readonly setShowArchived: (show: boolean) => void;
  readonly setShowOfflineAgents: (show: boolean) => void;
  readonly setModel: (model: string) => void;
  readonly setEffort: (effort: string) => void;
  readonly setContext1M: (enabled: boolean) => void;
  readonly retry: () => void;
  readonly clearActionError: () => void;
  readonly loadMoreThreads: () => Promise<void>;
  readonly loadOlderMessages: () => Promise<void>;
  readonly refreshCron: () => Promise<void>;
  readonly loadCronRunActivity: (runId: string) => Promise<void>;
  readonly cronReplyState: (sourceId: string, jobId: string, runId: string) => CronReplyUiState;
  readonly replyToCronRun: (source: CronReplySource) => Promise<void>;
  readonly composerFocusThreadId: string | null;
  readonly consumeComposerFocus: (threadId: string) => void;
  /**
   * Replace one truncated tool call in the open conversation with its whole
   * body. Resolves to `true` when the transcript changed.
   */
  readonly loadFullToolCall: (toolCallId: string) => Promise<boolean>;
  /**
   * Mint a fresh capability for one reply attachment of the open conversation.
   *
   * What this device keeps carries no capability URLs -- they are short-lived
   * credentials and persistence strips them -- so a picture or a file restored
   * from the device arrives with an identity and no way to read its bytes. It is
   * not gone, and this is how the transcript asks for the key again.
   */
  readonly refreshReplyAttachmentAccess: (partId: string) => Promise<ReplyAttachmentMessagePart>;
  /**
   * When this tab last saw the stream move a conversation's transcript, as an
   * epoch millisecond, or `0` for one it has seen nothing for.
   *
   * For the pollers. A round issued in the same breath as a streamed write asks
   * about a conversation the agent side has only just moved, and this is what
   * lets one give way -- once -- rather than spending a request on it. Per
   * CONVERSATION, not per message: a card rendered by assistant-ui has no props
   * path to the message that owns it, and the pollers' whole scope is the open
   * conversation anyway.
   */
  readonly transcriptMovedAt: (threadId: string) => number;
  /**
   * Clear this tab’s in-memory cache except the conversation on screen, even
   * if the persistent clear fails. Resolves to the device store's
   * {@link CacheClearResult}; other tabs can still save their in-memory copies.
   */
  readonly clearCachedData: () => Promise<CacheClearResult>;
  /**
   * Whether the listing on screen came from the SERVER, or is what this device
   * kept from the last visit.
   *
   * A cold start now draws before anything is asked for, so "there is a
   * projection" and "the server answered" are no longer the same question --
   * and everything that treats the listing as fact has to ask this one instead.
   */
  readonly hasServerSnapshot: boolean;
  /** Dismiss the failure banner. The next successful snapshot clears it too. */
  readonly clearError: () => void;
}

const ConsoleStore = createContext<ConsoleStoreValue | null>(null);

const byMostRecent = (a: ThreadSummary, b: ThreadSummary) =>
  Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
/**
 * Deterministic order for the held-activity projection.
 *
 * Two conversations updated in the same millisecond -- which a page that lands
 * as one response makes ordinary -- would otherwise swap places on any
 * recompute, and every swap is a published change and a re-render.
 */
const byMostRecentThenId = (a: ThreadSummary, b: ThreadSummary) =>
  byMostRecent(a, b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
/** Deterministic order for one agent's project listing: activity, then id. */
const byProjectRecent = (a: ProjectSummary, b: ProjectSummary) =>
  Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
/**
 * The open project's member page: ids in server order plus the summaries that
 * resolve them.
 *
 * ONE state so membership and summaries always move together. Two sibling
 * updaters can run in either order, and a decision smuggled between them in a
 * closure reads stale on one side -- which is how a stale event once detached
 * what the reconciled summary still attached. Summaries are ALSO merged into
 * the canonical listing, which is what the row component and the runtime read;
 * this map is what keeps the page alive when a bootstrap replaces the bucket
 * window a member had fallen outside of.
 */
interface ProjectMemberState {
  readonly ids: readonly string[];
  readonly byId: Readonly<Record<string, ThreadSummary>>;
}
const EMPTY_PROJECT_MEMBERS: ProjectMemberState = { ids: [], byId: {} };
/**
 * Everything the dashboard's Running section DRAWS for one conversation.
 *
 * The comparison key for publication: the cache commits several times a second
 * during a turn, and a message body moving is not something this section shows.
 */
const runningProjectionKey = (thread: ThreadSummary): string => {
  const activity = thread.runState.activity;
  return [
    thread.id,
    thread.sourceId,
    thread.title,
    thread.updatedAt,
    thread.archivedAt ?? "",
    threadPresentation(thread).text,
    // The card's status line, which `threadPresentation` cannot see: a turn
    // that has made another tool call, started asking a question or been priced
    // draws differently, and a projection that ignored it would publish the
    // line once and then never move it again.
    thread.runState.status,
    activity === undefined
      ? ""
      : `${String(activity.toolCallCount)}/${activity.phase}/${String(activity.cumulativeUsd)}/${String(activity.costUnknown)}/${String(activity.knownCostUsd)}`,
  ].join("\u0000");
};
const sameRunningProjection = (
  a: readonly ThreadSummary[],
  b: readonly ThreadSummary[],
): boolean => a.length === b.length
  && a.every((thread, index) => runningProjectionKey(thread) === runningProjectionKey(b[index]!));
const sameRunningCounts = (
  a: Readonly<Record<string, number>>,
  b: Readonly<Record<string, number>>,
): boolean => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
};
/**
 * Whether a freshly read listing would draw the same Running section.
 *
 * The listing is re-read after every event a running turn produces and each
 * response is a new object, so without this the whole console re-rendered
 * several times a second for a set of cards that had not changed.
 */
const sameActiveThreads = (a: ActiveThreads | null, b: ActiveThreads): boolean =>
  a !== null
  && a.total === b.total
  && a.truncated === b.truncated
  && sameRunningProjection(a.threads, b.threads)
  && sameRunningCounts(a.runningCounts, b.runningCounts);
const NO_RUNNING_THREADS: readonly ThreadSummary[] = [];
const NO_UNREAD_THREADS: ReadonlySet<string> = new Set();
const NO_UNREAD_COUNTS: ReadonlyMap<string, number> = new Map();
const sameThreadIds = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  a.size === b.size && [...a].every((id) => b.has(id));
const sameUnreadCounts = (
  a: ReadonlyMap<string, number>,
  b: ReadonlyMap<string, number>,
): boolean => a.size === b.size && [...a].every(([id, count]) => b.get(id) === count);
/** How the console names one (agent, archived) listing, on the wire and on the device. */
export const threadBucketKey = (sourceId: string, archived: boolean): string =>
  `${sourceId}\0chats-v1\0${archived ? "archived" : "active"}`;
const cronChannelKey = (sourceId: string, jobId: string): string => `${sourceId}\0${jobId}`;
/**
 * "This conversation is not in THIS bucket" -- see {@link UNLISTED_THREAD_MEMORY}.
 *
 * Keyed by the bucket the answering page came from, never by the conversation
 * alone. A page of agent A's bucket says nothing whatever about agent B's, and
 * an answer recorded against the id alone silenced every later event for a
 * conversation that had simply fallen outside A's window: switch to B, whose
 * bucket the bootstrap already seeded so nothing refetches, and B's most
 * recently active conversation would never appear.
 */
const unlistedThreadKey = (sourceId: string, archived: boolean, threadId: string): string =>
  `${threadBucketKey(sourceId, archived)}\0${threadId}`;

/**
 * One bucket's rows and one answer about them, as one listing.
 *
 * ORDERED BY THE SERVER'S REVISION, not by the order the responses reached the
 * tab. Two reads of one bucket are not ordered against each other -- a page, a
 * bootstrap and a `{thread}` payload all describe the same rows -- so taking
 * the last arrival unconditionally let a delayed revision 2 overwrite a
 * revision 3 the tab had already applied, rolling back a title, an archive
 * state or a run override the server had accepted. At an EQUAL revision the
 * incoming one wins, so an optimistic edit made at the revision it patches
 * still lands.
 *
 * Which is NOT "an equal revision is the same server state": `patchRunState`
 * moves a listing row's `runState` without moving its `revision`, so a snapshot
 * the server made before the turn event can overwrite it here for one window,
 * until the `{thread}` payload emitted with that event lands. The reload gate
 * does not read this projection -- it reads the cache, whose listing paths
 * confirm through `confirmListed` and take a row only when it is strictly
 * newer (see `newerProjection`'s doc in thread-cache.ts).
 */
const mergeThreads = (
  current: readonly ThreadSummary[],
  incoming: readonly ThreadSummary[],
): ThreadSummary[] => {
  const merged = new Map(current.map((thread) => [thread.id, thread]));
  for (const thread of incoming) {
    const held = merged.get(thread.id);
    merged.set(thread.id, held === undefined ? thread : newerProjection(held, thread));
  }
  return [...merged.values()].sort(byMostRecent);
};

/**
 * What the transcript reads from one cached conversation.
 *
 * `detail` stays exactly the shape it was -- the open conversation's summary
 * and messages -- so `runtime.tsx`, `Chat.tsx` and `notifications.tsx` are
 * untouched by the cache behind it. What changed is that the arrays inside it
 * are the CACHE's, and the cache reuses them: an untouched transcript projects
 * to the same `messages` array it did last time, which is what assistant-ui
 * short-circuits its whole store update on.
 */

const projectDetail = (entry: ThreadCacheEntry): ThreadDetail => ({
  thread: entry.thread,
  messages: entry.messages,
  ...(entry.messagesNextCursor === undefined
    ? {}
    : { messagesNextCursor: entry.messagesNextCursor }),
});

export const cronChannelPath = (sourceId: string, jobId: string): string =>
  `/agents/${encodeURIComponent(sourceId)}/cron/${encodeURIComponent(jobId)}`;

const threadRoute = (thread: ThreadSummary | undefined): string =>
  thread?.trigger?.kind === "cron" && thread.trigger.jobId !== undefined
    ? cronChannelPath(thread.sourceId, thread.trigger.jobId)
    : "/";

const updateThreadRoute = (thread: ThreadSummary | undefined, replace = false): void => {
  const path = threadRoute(thread);
  if (window.location.pathname === path) return;
  window.history[replace ? "replaceState" : "pushState"](routeWriteState(window.history.state, path, replace ? "replace" : "push"), "", path);
};

const updateCronRoute = (sourceId: string, jobId: string): void => {
  const path = cronChannelPath(sourceId, jobId);
  if (window.location.pathname === path) return;
  window.history.pushState(routeWriteState(window.history.state, path, "push"), "", path);
};

const cronReplyKey = (sourceId: string, jobId: string, runId: string): string =>
  JSON.stringify([sourceId, jobId, runId]);

/**
 * A `409 cron_reply_pending` collision means a previous Reply for the same
 * cron result is still being delivered under a server-owned operation id.
 * The raw server string names the mechanism, not the action, so the footer
 * gets actionable copy instead. The retry path already adopts the
 * server-owned id (see `replyToCronRun`), so this changes wording only.
 */
const cronReplyPendingMessage = (error: unknown): string | undefined => {
  if (!(error instanceof ApiError) || error.code !== "cron_reply_pending") return undefined;
  const base = "Another Reply for this result is still being delivered. "
    + "Use Retry Reply to continue it — no duplicate conversation will be created.";
  const pendingSince = error.details?.pendingSince;
  if (typeof pendingSince !== "string" || pendingSince.length === 0) return base;
  const when = new Date(pendingSince);
  if (Number.isNaN(when.getTime())) return base;
  return `${base} (since ${when.toLocaleString()})`;
};

const initialCronReplyStates = (): Record<string, CronReplyUiState> => Object.fromEntries(
  readCronReplyRecoveryReferences().map((reference) => [
    cronReplyKey(reference.sourceId, reference.jobId, reference.runId),
    { status: "retry", message: "A previous Reply has an unknown outcome. Retry to resolve it." },
  ]),
);

const cronRouteSelection = (): { readonly sourceId: string; readonly jobId: string } | undefined => {
  const match = /^\/agents\/([^/]+)\/cron\/([^/]+)\/?$/u.exec(window.location.pathname);
  if (match === null) return undefined;
  try {
    return { sourceId: decodeURIComponent(match[1]!), jobId: decodeURIComponent(match[2]!) };
  } catch {
    return undefined;
  }
};

export const SELECTED_AGENT_STORAGE_KEY = "mono-agent.web.selected-agent";
export const SELECTED_THREADS_STORAGE_KEY = "mono-agent.web.selected-threads";
/** Bounded catalog walk: 5 x 100 rows is well past any advertised cap. */
const CATALOG_PAGE_LIMIT = 5;
export { CATALOG_TTL_MS };

export const RUN_PREFERENCES_STORAGE_KEY = "mono-agent.web.run-preferences";
export const preferenceKeyForThread = (sourceId: string, threadId: string | null): string =>
  JSON.stringify([sourceId, threadId ?? "new"]);

export interface StoredRunPreference {
  readonly model: string;
  readonly effort: string;
  readonly context1M?: boolean | null;
}

/**
 * One provider's lazily fetched `/v1/models` slice, cached per agent process.
 *
 * There is no cursor here on purpose. One was stored and never resumed, which
 * made the walk look continuable when it was not; a revalidation restarts from
 * the first page and replaces the rows, which is both simpler and the only
 * behaviour that can drop a model the provider no longer serves.
 */
export interface ProviderCatalogState {
  readonly models: readonly CatalogModel[];
  readonly status: "loading" | "loaded" | "error";
  /** `Date.now()` of the walk that produced `models`; absent until one has. */
  readonly fetchedAt?: number;
}

type ProviderCatalog = Readonly<Record<string, ProviderCatalogState>>;
const EMPTY_PROVIDER_CATALOG: ProviderCatalog = {};

const asciiNoCase = (value: string): string =>
  value.replace(/[A-Z]/g, (character) =>
    String.fromCharCode(character.charCodeAt(0) + 32),
  );

export const sortAgentsPinnedFirst = (
  agents: readonly AgentSummary[],
): readonly AgentSummary[] => [...agents].sort((left, right) => {
  const pinOrder = Number(right.pinned) - Number(left.pinned);
  if (pinOrder !== 0) return pinOrder;
  // SQLite NOCASE folds ASCII only. Keep optimistic ordering identical to the
  // authoritative store so a refresh never makes international labels jump.
  const leftLabel = asciiNoCase(left.label);
  const rightLabel = asciiNoCase(right.label);
  if (leftLabel < rightLabel) return -1;
  if (leftLabel > rightLabel) return 1;
  return left.sourceId < right.sourceId ? -1 : left.sourceId > right.sourceId ? 1 : 0;
});

export const agentVisibility = (
  agents: readonly AgentSummary[],
  selectedAgentId: string | null,
  showOfflineAgents: boolean,
): {
  readonly visibleAgents: readonly AgentSummary[];
  readonly hiddenOfflineAgentCount: number;
} => {
  const hiddenIds = new Set(agents.flatMap((agent) =>
    agent.status === "offline" && !agent.pinned && agent.sourceId !== selectedAgentId
      ? [agent.sourceId]
      : [],
  ));
  return {
    visibleAgents: showOfflineAgents
      ? agents
      : agents.filter((agent) => !hiddenIds.has(agent.sourceId)),
    hiddenOfflineAgentCount: hiddenIds.size,
  };
};

export const readStoredRunPreferences = (): Record<string, StoredRunPreference> => {
  try {
    const stored = JSON.parse(localStorage.getItem(RUN_PREFERENCES_STORAGE_KEY) ?? "{}") as unknown;
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
    return Object.fromEntries(
      Object.entries(stored).flatMap(([key, value]) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) return [];
        const candidate = value as { model?: unknown; effort?: unknown; context1M?: unknown };
        if (typeof candidate.model !== "string" || typeof candidate.effort !== "string") return [];
        return [[key, { model: candidate.model, effort: candidate.effort, ...(typeof candidate.context1M === "boolean" || candidate.context1M === null ? { context1M: candidate.context1M } : {}) }]];
      }),
    );
  } catch {
    return {};
  }
};

const readPersistedThreadIds = (): Record<string, string> => {
  try {
    const stored = JSON.parse(localStorage.getItem(SELECTED_THREADS_STORAGE_KEY) ?? "{}") as unknown;
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
    return Object.fromEntries(
      Object.entries(stored).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return {};
  }
};

const persistThreadId = (sourceId: string, threadId: string | null): void => {
  const selections = readPersistedThreadIds();
  if (threadId) selections[sourceId] = threadId;
  else delete selections[sourceId];
  localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify(selections));
};

export const resolveBootstrapSelection = (
  next: Bootstrap,
  selectedAgentId: string | null,
  selectedThreadId: string | null,
  persistedThreadIds: Readonly<Record<string, string>> = {},
  pendingHandoff: string | null = null,
): { readonly agentId: string | null; readonly threadId: string | null } => {
  if (pendingHandoff !== null && !next.agents.some((agent) => agent.sourceId === pendingHandoff)) {
    return { agentId: pendingHandoff, threadId: null };
  }
  const currentAgent = next.agents.find((agent) => agent.sourceId === (pendingHandoff ?? selectedAgentId));
  const agentId =
    currentAgent?.sourceId ??
    // The bucket the SERVER opened on when this tab named none: it resolves the
    // same chain, and adopting its answer is what keeps a first load to one
    // request instead of a bootstrap plus the page for a different agent.
    next.agents.find((agent) => agent.sourceId === next.threadsSourceId)?.sourceId ??
    next.agents.find((agent) => agent.status !== "offline")?.sourceId ??
    next.agents[0]?.sourceId ??
    null;
  // A bootstrap carries ONE page of ONE bucket now, so a conversation missing
  // from `threads` is the ordinary case -- older than the page, or another
  // agent's -- and no longer says anything about whether it still exists.
  // Re-resolving for that alone moves the operator out of the conversation
  // they were in, so an id this tab is ALREADY on is kept and the detail read
  // the selection issues is what settles it: `loadThread` closes the
  // conversation the server answers 404 for and moves off one it finds
  // archived. An answer that DOES carry it and shows it unusable here --
  // archived, or another agent's -- settles it right now instead.
  if (currentAgent !== undefined && selectedThreadId !== null) {
    // An archived conversation the operator is READING stays open; only one
    // this answer says belongs to someone else is re-resolved.
    const selected = next.threads.find((thread) => thread.id === selectedThreadId);
    if (selected === undefined || selected.sourceId === agentId) {
      return { agentId, threadId: selectedThreadId };
    }
  }
  // The stored selection is per agent, so the agent this resolves to has one
  // whether or not it is the agent the tab came in on.
  const persistedId = agentId === null ? undefined : persistedThreadIds[agentId];
  const persisted = persistedId === undefined
    ? undefined
    : next.threads.find((thread) => thread.id === persistedId);
  if (persistedId !== undefined) {
    if (persisted !== undefined && persisted.sourceId === agentId && !persisted.archivedAt) {
      return { agentId, threadId: persistedId };
    }
    // Unlisted is "keep it" only for the agent the tab is already on. For an
    // agent it is falling back TO, this page is the only evidence there is and
    // an id it does not carry is not something to open blind.
    if (persisted === undefined && currentAgent !== undefined) return { agentId, threadId: persistedId };
  }
  const thread = [...next.threads]
    .filter((candidate) => candidate.sourceId === agentId && !candidate.archivedAt)
    .sort(byMostRecent)[0];
  return { agentId, threadId: thread?.id ?? null };
};

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : "The web console request failed.";

/**
 * How long any one thread write may take before it is abandoned. Writes to one
 * conversation are serialized (see `enqueueThreadWrite`), so an unbounded one
 * does not merely hang itself: it wedges every later write to that thread, and
 * the optimistic UI keeps showing a selection that never reached the server.
 */
export const THREAD_WRITE_TIMEOUT_MS = 15_000;

/**
 * What the REQUEST ITSELF did, as opposed to what the caller was told.
 *
 * A deadline aborts a request; it does not un-send it, and a transport that
 * ignores abort can go on to deliver the mutation long after the caller has
 * given up. Anything that has to reason about ordering needs this rather than
 * the caller's promise.
 *
 * THREE answers, not two, because the browser promise only has two and one of
 * them is a lie. `fetch` rejects the moment it sees an abort -- the request it
 * has already transmitted keeps running through the proxy and the server -- so
 * a rejection AFTER WE ABORTED says only that this caller stopped listening.
 * Collapsing that into "the request failed" is what let a reconciliation read
 * around a DELETE that was still on the wire.
 *
 * - `answered`: the request reached the server and the server replied. True
 *   even after an abort: a transport that finished anyway has still landed, and
 *   that is evidence.
 * - `failed`: the request itself failed, on its own, and the error is the
 *   server's or the transport's. Something is known.
 * - `abandoned`: WE stopped listening. Nothing is known -- not that it failed,
 *   not that it was applied, not that it stopped.
 */
export type RequestLanding =
  | { readonly outcome: "answered" }
  | { readonly outcome: "failed"; readonly error: unknown }
  | { readonly outcome: "abandoned" };

/**
 * Start one request under a deadline, and hand back the three different answers
 * a CALLER, a QUEUE and an ORDERING argument need from it.
 *
 * `result` is the caller's. The signal is what a healthy `fetch` needs, and the
 * race is what makes the deadline hold anyway: a transport that ignores abort
 * (a proxy holding the socket, a service worker that never answers) would
 * otherwise leave it pending forever, and the whole point is that the caller
 * always settles.
 *
 * `settled` is the write chain's, and it is deliberately NOT the deadline. A
 * timeout aborts a request; it does not un-send it. Advancing the queue when
 * the deadline fired released the next write to the same conversation while the
 * abandoned one was still on the wire, and the older mutation landed last --
 * precisely the reordering the chain exists to prevent. A healthy `fetch`
 * rejects the moment it sees the abort, so the two settle together. A transport
 * that ignores abort now stalls that one conversation's queue rather than
 * silently reordering it, and the operator sees the timeout either way. Wedging
 * one visible queue is the honest failure; reordering writes is a silent one.
 *
 * `landed` is for anything that has to ORDER itself against this request, and
 * it never rejects. A reconciliation that reads while the request it is
 * reconciling is still on the wire is not a linearization point at all: the
 * read saw the row, the abandoned DELETE then removed it, and the console had
 * already called that a refusal. Waiting on this first is what makes the read
 * mean anything.
 *
 * Which is why it reports `abandoned` rather than the rejection the deadline
 * itself provoked. Waiting on the browser promise was still reading around the
 * request: `fetch` rejects on the abort while the DELETE runs on, so the wait
 * ended at the one moment that proves nothing. A caller ordering against this
 * needs to be told that, not handed the abort dressed as settlement.
 */
export const startBoundedRequest = <T,>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number = THREAD_WRITE_TIMEOUT_MS,
): {
  readonly result: Promise<T>;
  readonly settled: Promise<void>;
  readonly landed: Promise<RequestLanding>;
} => {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Set BEFORE the abort, so no rejection the abort causes can be read as the
  // request's own. A rejection that arrives first -- a real failure a
  // microtask ahead of the deadline's macrotask -- still finds it false.
  let abandoned = false;
  const attempt = run(controller.signal);
  // Also keeps the loser of the race handled, so a late rejection is never
  // reported as unhandled.
  const landed: Promise<RequestLanding> = attempt.then(
    // Fulfilment is proof of landing however late it is, so this is NOT
    // conditioned on the abort: a transport that finished the request anyway
    // has told us the one thing an abandoned request usually cannot.
    () => ({ outcome: "answered" }) as const,
    (error: unknown) => (abandoned
      ? ({ outcome: "abandoned" }) as const
      : ({ outcome: "failed", error }) as const),
  );
  const settled = landed.then(() => undefined);
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      abandoned = true;
      controller.abort();
      reject(new Error("The web console request timed out."));
    }, timeoutMs);
  });
  const result = (async () => {
    try {
      return await Promise.race([attempt, deadline]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  })();
  return { result, settled, landed };
};

/**
 * One signal that aborts when either of two does.
 *
 * `AbortSignal.any` is Safari 17.4+, and this console is installed as an iOS
 * PWA on whatever iPhone the operator has; a static method the phone does not
 * have is a blank screen, not a slow read.
 */
const anySignal = (first: AbortSignal, second: AbortSignal): AbortSignal => {
  const controller = new AbortController();
  const abort = () => { controller.abort(); };
  for (const source of [first, second]) {
    if (source.aborted) {
      controller.abort();
      break;
    }
    source.addEventListener("abort", abort, { once: true });
  }
  return controller.signal;
};

/**
 * ONE conversation read, conditional whenever a validator is held.
 *
 * Every path that re-reads the open conversation goes through this -- the
 * selection effect, the debounced refresh and the gap resync -- so a console
 * that has already been served this transcript never asks for it again
 * unconditionally. A cold read holds no validator and quotes none.
 */
export const readConversation = (
  threadId: string,
  etag: string | undefined,
  signal: AbortSignal,
): Promise<ReadThreadDetail | NotModified> => (etag === undefined
  ? api.thread(threadId, signal)
  : api.threadIfChanged(threadId, etag, signal));

/** {@link startBoundedRequest} for callers with no queue to advance. */
export const boundedRequest = <T,>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number = THREAD_WRITE_TIMEOUT_MS,
): Promise<T> => startBoundedRequest(run, timeoutMs).result;

/**
 * How long any one READ may take before it is abandoned.
 *
 * Reads had no deadline at all, and the tombstone's whole argument for a
 * ten-minute lifetime was that it outlives every request the console can have
 * outstanding. That argument was false: a bootstrap, a thread page or a
 * selection fetch on a wedged transport stays pending forever, so it could
 * answer after its tombstone expired and re-admit a conversation the server had
 * destroyed. Bounding the read is what makes the lifetime an upper bound;
 * generous compared to a write because a slow phone on a metered link should
 * see a slow sidebar, not an error.
 */
export const THREAD_READ_TIMEOUT_MS = 60_000;

/**
 * How long events are collected before one refresh answers all of them.
 *
 * A running turn emits several events per second, and a debounce is what makes
 * a burst cost one request rather than one per event.
 */
export const REFRESH_DEBOUNCE_MS = 300;

/**
 * The shortest gap between two reads of the fleet-wide running listing.
 *
 * Every event that could have changed what is running invalidates it, and a
 * fleet with several turns in flight produces a steady stream of them. One
 * small response per second is the ceiling that buys; the events themselves
 * still move the card a turn is on, through the run state they carry.
 */
export const ACTIVE_THREADS_REFRESH_INTERVAL_MS = 1_000;

/**
 * The same window, widened on a lean link.
 *
 * A hint-driven refresh is a whole conditional read of the open conversation.
 * Waiting a second before answering a burst of them turns a running turn's
 * worth of hints into one request instead of three.
 */
export const LEAN_REFRESH_DEBOUNCE_MS = 1_000;

/**
 * How long applied writes are collected before the transcript is re-published.
 *
 * The bytes are already spent by the time a delta arrives -- what this saves is
 * the work of drawing every frame of a streamed answer, which on a phone is
 * battery and heat. The cache is written the moment each delta lands, in order,
 * so nothing about correctness depends on this: it is only when the operator's
 * screen is redrawn. A write that ENDS a turn is never held back.
 */
export const LEAN_DELTA_BATCH_MS = 1_000;

/** Read at the moment of the request, so a mode change needs no re-render. */
const threadPageLimit = (): number =>
  currentDataMode() === "lean" ? LEAN_THREAD_PAGE_LIMIT : THREAD_PAGE_LIMIT;

/**
 * How long changes are collected before one transaction writes them to the
 * device.
 *
 * A streaming turn commits a delta about once a second, and each of those is a
 * transcript this browser would otherwise rewrite. One second is short enough
 * that closing the tab mid-turn loses at most the last second of it -- which a
 * restored entry's conditional read pays for anyway -- and long enough that a
 * burst of deltas, a repair and a summary patch cost one transaction between
 * them.
 */
export const PERSIST_DEBOUNCE_MS = 1_000;

/**
 * How long the boot waits for the device before going to the network anyway.
 *
 * `indexedDB.open` is not guaranteed to answer: WebKit has shipped several
 * versions where an open from a page resumed out of suspension never fires
 * `success`, `error` OR `blocked`, and the request simply sits there. Awaiting
 * that unbounded is a console that never loads and a "Try again" that awaits
 * the same dead promise. The device is an optimisation; the network is the
 * product, so the network always goes out.
 */
export const HYDRATION_DEADLINE_MS = 1_500;

/**
 * Wait for hydration, or for {@link HYDRATION_DEADLINE_MS}, whichever is first,
 * and say which happened.
 *
 * Never rejects and never leaves a timer behind. A hang is not the only way the
 * device can hold the boot: anything the applier throws would reject the race,
 * the caller's own catch would run, and the snapshot request would never be
 * issued at all -- permanently, because the hydration promise is memoised and a
 * retry re-awaits the same rejection. The network goes out either way.
 *
 * What it does NOT do is cancel the hydration: a read that answers late is
 * still a read that answered, and the applier decides on its own terms whether
 * it is still wanted.
 */
export const withHydrationDeadline = async (
  hydration: Promise<void>,
): Promise<"hydrated" | "deadline"> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      hydration.then(
        () => "hydrated" as const,
        (hydrationError: unknown) => {
          console.debug(`[mono-agent] restoring from the device failed: ${String(hydrationError)}`);
          return "hydrated" as const;
        },
      ),
      new Promise<"deadline">((resolve) => {
        timer = setTimeout(() => resolve("deadline"), HYDRATION_DEADLINE_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

/**
 * How long a selection has to settle before the stream re-points at it.
 *
 * A `?thread=` subscription is fixed at connect time, so following the
 * selection means closing one socket and opening another. Walking the sidebar
 * with the arrow keys would otherwise open one per row, and the server caps a
 * console at {@link MAX_SSE_CLIENTS} on its side. A conversation the operator
 * lands back on inside this window costs nothing at all: the subscription never
 * moved.
 */
export const STREAM_SUBSCRIPTION_DEBOUNCE_MS = 250;

/**
 * How long a BACKGROUNDED console may go without a frame before its stream is
 * presumed dead.
 *
 * iOS suspends a tab's connections without closing them: `readyState` still
 * reads OPEN when the app comes back, and a read-only stream never writes, so
 * the browser may never find out. Counted only ACROSS a hidden period -- a
 * console in the foreground is quiet because nothing is happening, not because
 * its stream died -- and the heartbeat is an SSE comment, invisible to
 * JavaScript, so silence is measured from the last real frame.
 */
export const STREAM_SILENCE_LIMIT_MS = 30_000;

/** `EventSource.CLOSED`, by value: the constructor is replaced under test. */
const STREAM_CLOSED = 2;

/**
 * How long an event that names NO conversation is held before the selected
 * bucket page is re-read.
 *
 * Deliberately longer than {@link REFRESH_DEBOUNCE_MS}: this is the least
 * specific and most expensive thing an event can ask for, and it is reached
 * only by the handful of server invalidations that carry neither a conversation
 * nor a summary -- a bulk cron sync, or a conversation this tab has never seen.
 * Everything a running turn emits names its conversation and never gets here.
 */
export const THREAD_LIST_REVALIDATE_DEBOUNCE_MS = 2_000;

/**
 * What one refresh has to re-read.
 *
 * Accumulated by every caller that asks for one and read once when the debounce
 * fires, so an event that invalidated only the open conversation costs only the
 * open conversation -- and two different asks inside one debounce window still
 * cost one round trip each at most.
 */
interface RefreshScope {
  /** The agent list, the thread listing, and the selection they resolve to. */
  readonly bootstrap: boolean;
  /** The selected conversation's messages. */
  readonly detail: boolean;
  /** A gap repair may fail silently once while the network is recovering. */
  readonly retryDetailOnFailure: boolean;
}

const NOTHING_TO_REFRESH: RefreshScope = {
  bootstrap: false,
  detail: false,
  retryDetailOnFailure: false,
};

/**
 * How many conversations the console remembers as "not in the bucket on
 * screen".
 *
 * A bare listing event names a conversation and nothing else -- not even the
 * agent it belongs to -- so every turn on a BACKGROUND agent asks this tab to
 * go looking for a row it will never list, twice per turn (at the start and at
 * the finish). One page answers that question; this is where the answer is
 * kept, so the next event about the same conversation costs nothing. Bounded
 * and evicted oldest-first, so a long-lived tab cannot grow it without limit.
 */
export const UNLISTED_THREAD_MEMORY = 256;

/**
 * How long a deleted conversation stays remembered. The tombstone exists to
 * reject responses that were already in flight when the delete landed, so it
 * has to outlive the longest request the console can have outstanding.
 *
 * DERIVED from those deadlines rather than asserted next to them: the previous
 * ten minutes was a comment claiming a relationship the code did not enforce,
 * and the read half of the claim was not even true. Written this way, raising
 * either deadline raises the lifetime with it and the relationship cannot
 * silently invert.
 */
export const REMOVED_THREAD_TTL_MS =
  10 * Math.max(THREAD_READ_TIMEOUT_MS, THREAD_WRITE_TIMEOUT_MS);

export interface RemovedThreadRegistry {
  readonly remember: (threadId: string, suppressed: ThreadSummary) => void;
  /**
   * Record a projection this tombstone kept out. A delete that then FAILS has
   * to hand back what it hid: responses that arrived while it was pending had
   * already filtered the conversation out, so forgetting the tombstone alone
   * left the sidebar missing a conversation the server still has.
   *
   * Kept only if it is NEWER than what is already held -- ordered by the
   * server's revision, not by the order the responses reached the tab.
   */
  readonly suppress: (threadId: string, suppressed: ThreadSummary) => void;
  /**
   * Stop asserting that this conversation is gone, and hand back the newest
   * projection the tombstone suppressed so the caller can put it back.
   *
   * The FENCE stays. This is the unreconcilable case -- the delete may well
   * have been applied -- so a response issued before it still cannot be trusted
   * to say the conversation exists. See {@link RemovedThreadRegistry.release}
   * for the case where the server has told us it refused.
   */
  readonly forget: (threadId: string) => ThreadSummary | undefined;
  /**
   * Undo the delete entirely: the server ANSWERED that it refused, and a read
   * issued afterwards still saw the conversation. Nothing was applied, so a
   * response issued before the delete is no longer stale about whether the
   * conversation exists and must not be fenced out -- a pre-delete bootstrap
   * answering after the restore would otherwise drop the row straight back out
   * of the sidebar with no refresh to put it back.
   */
  readonly release: (threadId: string) => ThreadSummary | undefined;
  readonly has: (threadId: string) => boolean;
  /**
   * The admission epoch a caller must quote for its response to be considered.
   * Read it when a request is ISSUED, and hand it back when the response is
   * applied; every delete advances it.
   */
  readonly epoch: () => number;
  /**
   * True when a response issued at `issuedAt` was overtaken by a delete of this
   * conversation, and so cannot speak to whether it still exists.
   */
  readonly predatesDelete: (threadId: string, issuedAt: number) => boolean;
  /** Live tombstones -- entries kept only as a fence are not counted. */
  readonly size: () => number;
}

interface RemovedThread {
  readonly at: number;
  /** The admission epoch this delete was issued at. */
  readonly fencedAt: number;
  /** False once a failed delete has taken the assertion back. */
  tombstoned: boolean;
  /**
   * True when an EARLIER delete of this same row ended without proving it was
   * not applied, and so is still relying on a fence.
   *
   * A second delete REPLACES the entry the first left behind, which is the only
   * record that the fence is still protecting something. Without carrying this
   * across, a later delete the server refused would `release` -- and take with
   * it a fence the earlier delete deliberately kept.
   */
  readonly unreconciled: boolean;
  suppressed: ThreadSummary;
}

/**
 * Deleted conversations remembered long enough to reject a late response.
 *
 * Eviction is by AGE ALONE. A fixed 256-entry ring dropped the oldest tombstone
 * on the 257th delete, and a response held across that delete then put the
 * conversation back -- the one thing a tombstone is for. A 4,096-entry backstop
 * was kept after that and had exactly the same defect at a higher threshold:
 * it, too, could drop a tombstone that was still protecting something. So there
 * is no count limit. Age already bounds the map -- every entry is swept once it
 * expires, so its size is the delete rate times the lifetime, and reaching even
 * a few thousand live entries would take thousands of deletes inside ten
 * minutes, which no operator produces and which would cost a few hundred
 * kilobytes if it happened. Bounded memory is not worth resurrecting a
 * conversation the operator deleted.
 */
export const createRemovedThreadRegistry = (
  now: () => number = () => Date.now(),
  ttlMs: number = REMOVED_THREAD_TTL_MS,
): RemovedThreadRegistry => {
  const removed = new Map<string, RemovedThread>();
  // Advanced by every delete. A read quotes it when it is ISSUED, so a response
  // that quotes a lower epoch than a conversation's delete was overtaken by
  // that delete and cannot be admitted -- however the delete then turned out.
  let epoch = 0;
  const expired = (entry: RemovedThread): boolean => now() - entry.at >= ttlMs;
  const live = (threadId: string): RemovedThread | undefined => {
    const entry = removed.get(threadId);
    if (entry === undefined) return undefined;
    if (expired(entry)) {
      removed.delete(threadId);
      return undefined;
    }
    return entry;
  };
  const tombstone = (threadId: string): RemovedThread | undefined => {
    const entry = live(threadId);
    return entry?.tombstoned === true ? entry : undefined;
  };
  const stopAsserting = (
    threadId: string,
    keepFence: boolean,
  ): ThreadSummary | undefined => {
    const entry = tombstone(threadId);
    if (entry === undefined) return undefined;
    // The fence may not be dropped while an EARLIER delete of this row is still
    // unreconciled. `release` is the server saying THIS delete applied nothing;
    // it says nothing whatever about the one before it, which may yet commit,
    // so a response issued before either of them is still not evidence the row
    // survived. Keeping the fence costs the caller nothing -- the repair a
    // refusal makes quotes the CURRENT epoch and is admitted -- while dropping
    // it is what let a response held across the first delete resurrect a
    // conversation the server had destroyed.
    if (keepFence || entry.unreconciled) entry.tombstoned = false;
    else removed.delete(threadId);
    return entry.suppressed;
  };
  return {
    remember: (threadId, suppressed) => {
      // A live entry here is an earlier delete of the SAME row that never
      // proved it was not applied: `release` -- the one outcome that proves
      // that -- takes its entry away, so anything still standing is unresolved.
      // Carried forward because this delete replaces that entry, and with it
      // the only record that its fence is still protecting something.
      const unreconciled = live(threadId) !== undefined;
      removed.delete(threadId);
      epoch += 1;
      removed.set(
        threadId,
        { at: now(), fencedAt: epoch, tombstoned: true, unreconciled, suppressed },
      );
      // Insertion order is chronological, so the live entries are a suffix.
      for (const [candidate, entry] of removed) {
        if (!expired(entry)) break;
        removed.delete(candidate);
      }
    },
    suppress: (threadId, suppressed) => {
      const entry = tombstone(threadId);
      if (entry === undefined) return;
      // ORDERED BY REVISION, not by arrival. Overwriting unconditionally made
      // "the newest projection this tombstone hid" mean "the last response to
      // reach the tab", and responses do not arrive in the order the server
      // produced them: a delayed revision 2 landing after revision 3 became
      // what a failed delete restored, rolling back a title, an archive state
      // or a run override the server had already accepted. The revision is the
      // server's own monotonic counter for the row, so it orders the
      // projections by when the SERVER made them.
      //
      // An equal revision is the same server state, so the first one wins and
      // nothing is gained by replacing it.
      if (suppressed.revision <= entry.suppressed.revision) return;
      entry.suppressed = suppressed;
    },
    forget: (threadId) => stopAsserting(threadId, true),
    release: (threadId) => stopAsserting(threadId, false),
    has: (threadId) => tombstone(threadId) !== undefined,
    epoch: () => epoch,
    // The fence outlives the tombstone deliberately: it is what a response
    // issued before the delete has to be measured against, and such a response
    // is bounded by the same deadlines the lifetime is derived from.
    predatesDelete: (threadId, issuedAt) => {
      const entry = live(threadId);
      return entry !== undefined && issuedAt < entry.fencedAt;
    },
    size: () => [...removed.values()].filter((entry) => entry.tombstoned).length,
  };
};

/**
 * What a failed DELETE actually tells you about the server.
 *
 * It tells you the ANSWER did not arrive. It does not tell you the request was
 * never applied: the server commits the row deletion first and only then awaits
 * attachment cleanup and emits its invalidations, so a dropped connection or
 * this console's own deadline can fire while the conversation is already gone.
 *
 * - `refused`: the server answered with one of the codes it publishes for this
 *   route BEFORE it touches anything -- the conversation still has an active
 *   turn, is not archived, is a configured cron channel, or a guard rejected
 *   the mutation outright. Nothing was applied.
 * - `applied`: the console's own handler answered `thread_not_found`. It is the
 *   handler that would have deleted the row, so the postcondition the operator
 *   asked for already holds however it got there.
 * - `unknown`: everything else. The state is genuinely unknown and neither
 *   assumption is available -- see {@link reconcileFailedDelete}.
 */
export type DeleteFailureVerdict = "refused" | "applied" | "unknown";

/**
 * Every code the DELETE route can answer with before it has touched anything:
 * the three the handler itself raises, and the guards that reject a mutation
 * before any handler runs.
 *
 * A CODE, not a status class. Reading "4xx" as "the server refused" credits
 * this server with every 4xx on the path -- a proxy's 404, a gateway's 408, a
 * load balancer's 429 -- and none of those knows whether the delete was
 * applied. Anything not published here is `unknown`, which is reconciled rather
 * than assumed, so an unlisted code costs a round trip and never a wrong answer.
 */
const DELETE_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "turn_active",
  "thread_not_empty",
  "thread_not_archived",
  "cron_channel_configured",
  "untrusted_host",
  "cross_site_request",
  "invalid_origin",
  "origin_mismatch",
  "origin_required",
  "invalid_host",
]);

export const classifyDeleteFailure = (error: unknown): DeleteFailureVerdict => {
  if (!(error instanceof ApiError)) return "unknown";
  // Only the route's own not-found is evidence. A bare 404 is as likely to be
  // a proxy that never reached this console, and the console's `/api` fallback
  // answers `not_found` for a route that does not exist at all.
  if (error.status === 404) return error.code === "thread_not_found" ? "applied" : "unknown";
  if (error.status < 400 || error.status >= 500) return "unknown";
  return error.code !== undefined && DELETE_REFUSAL_CODES.has(error.code)
    ? "refused"
    : "unknown";
};

export interface FailedDeleteOutcome {
  readonly verdict: DeleteFailureVerdict;
  /**
   * What the server said the conversation is, when it was asked -- present
   * whenever a read answered, including on `unknown`. A verdict is a claim
   * about the REQUEST; this is an observation of the ROW, and the two come
   * apart exactly when the request ended without an answer.
   */
  readonly thread?: ThreadSummary;
}

/**
 * How long a reconciliation waits for THIS CLIENT'S OWN abandoned DELETE to
 * stop being outstanding.
 *
 * The write deadline again, because that is the budget the request already had
 * and a healthy `fetch` rejects the instant it sees the abort, so a live
 * transport pays nothing here at all.
 */
export const DELETE_LANDING_GRACE_MS = THREAD_WRITE_TIMEOUT_MS;

/** `undefined` when the request is still outstanding after `timeoutMs`. */
const landingWithin = async (
  landed: Promise<RequestLanding>,
  timeoutMs: number,
): Promise<RequestLanding | undefined> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const grace = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
  });
  try {
    return await Promise.race([landed, grace]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

/**
 * Turn a delete failure into an answer by ASKING the server, rather than by
 * assuming either way -- and ask only once the question can be answered.
 *
 * TWO things have to be true before a read means anything here.
 *
 * First, this client's own DELETE must have stopped being outstanding. The
 * console's deadline aborts a request; it does not un-send one, so a read
 * issued while the DELETE is still on the wire cannot order itself against it:
 * the read saw the row, the DELETE then landed and removed it, and the console
 * had already called that a refusal. `landed` is what makes the read a
 * linearization point with respect to this client.
 *
 * Which is why an ABANDONED request is `unknown` and not a rejection to
 * classify. `fetch` rejects on the abort while the request it transmitted goes
 * on running, so waiting for the browser promise still ended the wait at the
 * one moment that proves nothing -- the same defect one level in. The two ways
 * to have no linearization point, a request that never settles and a request
 * this console stopped listening to, are now told apart and answered the same
 * honest way: nothing is claimed, and nothing is read.
 *
 * Second, a refusal is about the REQUEST, never about the conversation as it
 * stands. "Cancel the active turn first" is a true statement about a row
 * another client may have deleted while the answer was in flight, so a refusal
 * is confirmed by a read like anything else. This costs one round trip on a
 * refused delete and is the only thing that can notice the row is already gone.
 *
 * Which makes `refused` a two-sided test, and the read only one side of it. The
 * server has to have ANSWERED that it refused, AND a read issued after that has
 * to still find the row. Taking the read alone made a sighting a refusal even
 * for a failure that was never an answer, and a request that was never answered
 * is a request that may still be running: the row was there when the read ran,
 * and the DELETE committed just after it. That is the abandoned case
 * with a different first move, and it is answered the same honest way -- the
 * row is reported so the caller can repair its projection from it, and the
 * verdict stays `unknown` so nothing downstream may act as though the server
 * had promised the conversation survived.
 *
 * Bounded by the WRITE deadline, not the more generous read one: the operator
 * is already waiting on a delete that failed, and a reconciliation that has not
 * answered inside that budget has told us what it can -- nothing.
 *
 * REMAINING GAP, stated rather than closed: nothing here linearizes against
 * OTHER clients. Between this read answering and the projection being repaired,
 * another tab can delete the conversation, and no client-side protocol can see
 * that. The read narrows the window to one round trip and the server's next
 * invalidation closes it; a client cannot do better than that.
 */
export const reconcileFailedDelete = async (
  threadId: string,
  landed: Promise<RequestLanding>,
): Promise<FailedDeleteOutcome> => {
  const landing = await landingWithin(landed, DELETE_LANDING_GRACE_MS);
  // Still on the wire, or abandoned by this console's own deadline. Either way
  // there is nothing to order a read against, so no verdict is available.
  if (landing === undefined || landing.outcome === "abandoned") return { verdict: "unknown" };
  // It answered after the caller gave up, which is exactly what an abandoned
  // request is always allowed to do.
  if (landing.outcome === "answered") return { verdict: "applied" };
  const answer = classifyDeleteFailure(landing.error);
  if (answer === "applied") return { verdict: "applied" };
  try {
    const current = await boundedRequest((signal) => api.thread(threadId, signal));
    // The conversation outlived the request. That is proof NOTHING WAS APPLIED
    // only when the server ANSWERED, because an answer is what ends a request
    // and only an ended request makes this read a linearization point.
    //
    // A rejection that is not an answer is the abandoned case one door along.
    // `fetch` rejects on a reset connection, a proxy that dropped the socket, a
    // gateway that replied for a server it could not reach -- and in every one
    // of those the DELETE this console transmitted may still be running and may
    // commit immediately after this read. So the row is REPORTED, because it is
    // the freshest thing the server has said and the caller needs it, and the
    // verdict is WITHHELD, because a point-in-time sighting is not a refusal.
    return answer === "refused"
      ? { verdict: "refused", thread: current.thread }
      : { verdict: "unknown", thread: current.thread };
  } catch (reconcileError) {
    // A second failure is not a second chance to guess: only an affirmative
    // "not found" moves this off `unknown`.
    return { verdict: classifyDeleteFailure(reconcileError) === "applied" ? "applied" : "unknown" };
  }
};

/**
 * Whether one response may put one conversation into the projection.
 *
 * Every insertion path runs through this. The tombstone used to be consulted at
 * three of eleven of them, so a bootstrap, a thread page, or a selection fetch
 * held across a delete put the conversation straight back into the sidebar --
 * and `refreshNow` fires on every SSE event behind a 300 ms debounce, which
 * makes an in-flight bootstrap across a delete ordinary rather than exotic.
 *
 * TWO tests, not one. The tombstone filters while it stands, and what it
 * filters it also RECORDS, because a delete that fails has to be able to put
 * back everything it hid -- the detail paths used to drop those projections on
 * the floor, so the newest thing this tab had seen was not what a rollback
 * handed back. The fence outlives the tombstone: a delete that turns out
 * unreconcilable stops asserting the conversation is gone, but a response
 * ISSUED BEFORE it is still not evidence that it survived. Without the fence an
 * archived page that predated the delete walked back into the sidebar over the
 * refresh that had just removed the row.
 *
 * `issuedAt` is {@link RemovedThreadRegistry.epoch} read when the request went
 * out. It is a required argument on purpose: a caller that cannot say when it
 * asked has no business inserting anything.
 */
const admitThread = (
  removed: RemovedThreadRegistry,
  incoming: ThreadSummary,
  issuedAt: number,
): boolean => {
  if (removed.has(incoming.id)) {
    removed.suppress(incoming.id, incoming);
    return false;
  }
  return !removed.predatesDelete(incoming.id, issuedAt);
};

/** {@link admitThread} over one response's worth of conversations. */
const admitThreads = (
  removed: RemovedThreadRegistry,
  incoming: readonly ThreadSummary[],
  issuedAt: number,
): readonly ThreadSummary[] =>
  incoming.filter((thread) => admitThread(removed, thread, issuedAt));

/**
 * One message repair, and what became known while it was on the wire.
 *
 * The join is what keeps a copy that fell behind from buying a request per
 * streamed frame; `wantedSeq` and `dirty` are what keep the join from being a
 * silent drop, because the read was issued before those versions existed and
 * its answer cannot be assumed to carry them.
 */
interface MessageRepair {
  promise: Promise<void>;
  /** The highest version a delta named while this was out. */
  wantedSeq: number;
  /** A hint arrived while this was out, and hints carry no version. */
  dirty: boolean;
}

export interface ThreadWriteChain {
  readonly enqueue: <T>(
    threadId: string,
    run: (signal: AbortSignal) => Promise<T>,
    timeoutMs?: number,
  ) => Promise<T>;
  /**
   * Resolve once every write ISSUED BEFORE THIS CALL has left the queue -- and
   * REJECT if the last of them did not reach the server.
   *
   * Settlement used to collapse fulfilment and rejection to `void`, which made
   * "everything I sent has landed" indistinguishable from "everything I sent
   * has stopped". A send waits on this precisely so the server is not asked
   * what to run on until the operator's newest run settings are there; after a
   * failed reset the server still holds the OLD override and answers with it,
   * so proceeding ran the very configuration the operator had just cleared.
   *
   * A later write that SUCCEEDS clears the failure: it is the operator's newest
   * intent and the server has it, so it must not wedge the composer.
   */
  readonly settle: (threadId: string) => Promise<void>;
  /** Conversations with work in flight. */
  readonly pending: () => readonly string[];
}

/**
 * Serialize every write to one conversation. Ordering is the contract: two
 * operator choices released together landed in transport order, so the older
 * one could overwrite the newer, and the one-time migration could land after a
 * selection the operator had already made. Rename, archive and unarchive belong
 * here for the same reason -- they PATCH the same row and apply the whole
 * thread the server hands back, so a held rename response reset an archive that
 * had already completed.
 *
 * A module-level factory rather than a closure over refs so the ordering
 * invariant can be tested for what it is -- ordering -- with no React, no
 * fifteen-second deadline, and no knowledge of what any request looks like.
 *
 * `onDrain` fires when a conversation's queue empties.
 */
export const createThreadWriteChain = (
  onDrain: (threadId: string) => void = () => undefined,
): ThreadWriteChain => {
  const tails = new Map<string, Promise<unknown>>();
  // The last write to this conversation that did not reach the server, still
  // unobserved by a `settle`. Recorded from INSIDE the request rather than off
  // the caller's promise, so it is already written by the time the queue link
  // resolves and `settle` cannot read it a microtask too early.
  const unlanded = new Map<string, unknown>();
  return {
    enqueue: <T,>(
      threadId: string,
      run: (signal: AbortSignal) => Promise<T>,
      timeoutMs: number = THREAD_WRITE_TIMEOUT_MS,
    ): Promise<T> => {
      const previous = tails.get(threadId) ?? Promise.resolve();
      const recorded = (signal: AbortSignal): Promise<T> => run(signal).then(
        (value) => { unlanded.delete(threadId); return value; },
        (error: unknown) => { unlanded.set(threadId, error); throw error; },
      );
      // The link is claimed synchronously, so writes issued in one tick chain
      // in issue order, and is resolved from inside the run with the request's
      // REAL settlement -- see `startBoundedRequest` for why that is not the
      // deadline. It is the link, never the caller's promise, so a failed write
      // hands the queue on rather than stranding every write behind it.
      let handOff!: (settled: Promise<void> | undefined) => void;
      const link = new Promise<unknown>((resolve) => { handOff = resolve; });
      tails.set(threadId, link);
      const next = previous.then(() => {
        let started: { readonly result: Promise<T>; readonly settled: Promise<void> };
        try {
          started = startBoundedRequest(recorded, timeoutMs);
        } catch (error) {
          // A synchronous throw still has to release the queue.
          handOff(undefined);
          throw error;
        }
        handOff(started.settled);
        return started.result;
      });
      void link.then(() => {
        if (tails.get(threadId) !== link) return;
        tails.delete(threadId);
        onDrain(threadId);
      });
      return next;
    },
    // One await is the whole guarantee: the tail read here already stands
    // behind every earlier write, and anything enqueued after it is by
    // definition not something this caller was waiting for.
    settle: async (threadId) => {
      const tail = tails.get(threadId);
      // Nothing outstanding: whatever failed earlier has already been reported
      // to the operator and rolled back, so the projection they are looking at
      // is the server's own state and there is nothing to hold back.
      if (tail === undefined) {
        unlanded.delete(threadId);
        return;
      }
      await tail;
      if (!unlanded.has(threadId)) return;
      const error = unlanded.get(threadId);
      unlanded.delete(threadId);
      throw new Error(
        `An earlier change to this conversation did not reach the server: ${errorMessage(error)}`,
      );
    },
    pending: () => [...tails.keys()],
  };
};

interface TagChange {
  readonly threadId: string;
  readonly tagId: string;
  readonly checked: boolean;
}

const applyTagChange = (ids: readonly string[], { tagId, checked }: TagChange): string[] => {
  const next = new Set(ids);
  if (checked) next.add(tagId);
  else next.delete(tagId);
  return [...next];
};

/** One operator run-setting write for a conversation, in the order it was made. */
export interface PendingRunOverride {
  readonly id: number;
  readonly patch: { readonly model?: string | null; readonly effort?: string | null; readonly context1M?: boolean | null };
}

/**
 * The conversation as the operator has asked it to run: the server's latest
 * projection with every still-unanswered run-setting write folded over it in
 * issue order.
 *
 * Optimistic edits used to be written INTO the held projection, so anything
 * else that landed meanwhile replaced them: an earlier write's response (the
 * queue answers in order, so ON-then-Standard briefly showed ON again), a
 * listing or event at the same revision, or a rollback to the snapshot taken
 * before an earlier write that never landed. Keeping the intent beside the
 * projection makes the choice stick until its own write answers; a failed
 * write simply stops being folded in, leaving whatever the server last said.
 */
export const withPendingRunOverrides = <T extends ThreadSummary | null>(
  thread: T,
  pending: readonly PendingRunOverride[] | undefined,
): T => {
  if (thread === null || pending === undefined || pending.length === 0) return thread;
  let next: ThreadSummary = thread;
  for (const { patch } of pending) {
    next = {
      ...next,
      ...("model" in patch ? { runModel: patch.model ?? null } : {}),
      ...("effort" in patch ? { runEffort: patch.effort ?? null } : {}),
      ...("context1M" in patch ? { runContext1M: patch.context1M ?? null } : {}),
    };
  }
  return next as T;
};

export const validateRunPreference = (
  agent: AgentSummary | null,
  preference: StoredRunPreference,
  advertisedProviders: readonly string[] = [],
  // The fetched catalog pages. A model reached only through `/v1/models` has no
  // `modelOptions` entry, so without this the effort it advertises is judged
  // against nothing and the selection the picker just offered is erased.
  catalogByProvider: Readonly<Record<string, readonly CatalogModel[]>> = {},
  inheritedModel?: string,
): StoredRunPreference => {
  // With no agent context there is nothing to judge the preference against.
  if (!agent) return preference;
  const advertisedModels = agent.models ?? [];
  // Discovery may briefly report an empty shortlist while the agent boots. The
  // operator's overrides are server-admitted by then (or harmless drafts), so
  // keep them: invalidating a real run selection against a boot blip would
  // silently erase what the conversation actually runs on.
  if (advertisedModels.length === 0) return preference;
  const advertisedProviderSet = new Set<string>([
    ...advertisedModels.map((reference) => providerOfModel(reference)),
    ...advertisedProviders,
  ]);
  const model = preference.model && (
    advertisedModels.includes(preference.model) ||
    advertisedProviderSet.has(providerOfModel(preference.model))
  )
    ? preference.model
    : "";
  const effectiveModel = (model ? effectiveModelForAgent(agent, model) : inheritedModel ?? effectiveModelForAgent(agent, model)) ?? "";
  const contextAdvertisement = agent.modelOptions?.[effectiveModel] ?? findCatalogModel(catalogByProvider, effectiveModel);
  const efforts = effortLevelsForAgentModel(
    agent,
    effectiveModel,
    findCatalogModel(catalogByProvider, effectiveModel),
  );
  return {
    model,
    ...(preference.context1M === undefined ? {} : { context1M: preference.model === model && contextAdvertisement?.supportsContext1M === true ? preference.context1M : null }),
    effort: preference.effort && efforts.includes(preference.effort)
      ? preference.effort
      : "",
  };
};

function consumeConsoleHandoff(target: string | null): void {
  if (target === null) return;
  const url = new URL(window.location.href);
  if (url.searchParams.get("agent") !== target) return;
  url.searchParams.delete("agent");
  const path = `${url.pathname}${url.search}${url.hash}`;
  window.history.replaceState(routeWriteState(window.history.state, path, "replace"), "", path);
}

export function ConsoleStoreProvider({ children }: { readonly children: ReactNode }) {
  const pendingHandoffRef = useRef<string | null>(consoleHandoffTarget(window.location.href));
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(() =>
    cronRouteSelection()?.sourceId ?? pendingHandoffRef.current ?? localStorage.getItem(SELECTED_AGENT_STORAGE_KEY),
  );
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [navigationDestination, setNavigationDestinationState] =
    useState<ConsoleNavigationDestination>(() =>
      cronRouteSelection() === undefined ? "chats" : "automations");
  /**
   * The conversation the OPEN stream names, which lags the selection by
   * {@link STREAM_SUBSCRIPTION_DEBOUNCE_MS}.
   *
   * Seeded from the selection this browser stored, so the ordinary page load
   * opens its one stream already pointed at the conversation the snapshot is
   * about to resolve to. A guess that turns out wrong costs one reconnect; not
   * guessing cost one on every single load.
   */
  const [subscribedThreadId, setSubscribedThreadId] = useState<string | null>(() => {
    const sourceId = cronRouteSelection()?.sourceId ?? localStorage.getItem(SELECTED_AGENT_STORAGE_KEY);
    if (sourceId === null) return null;
    return readPersistedThreadIds()[sourceId] || null;
  });
  /**
   * Bumped to rebuild the stream in place -- same subscription, new socket.
   *
   * What a resume needs and what an `EventSource` the operating system killed
   * will not do for itself.
   */
  const [streamGeneration, setStreamGeneration] = useState(0);
  const [detail, setDetail] = useState<ThreadDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [selectionRequest, setSelectionRequestState] = useState<SelectionRequest | null>(null);
  const [createThreadRequest, setCreateThreadRequestState] = useState<CreateThreadRequest | null>(null);
  const [selectionFailure, setSelectionFailureState] = useState<SelectionFailure | null>(null);
  const [threadListFailure, setThreadListFailureState] = useState<ThreadListFailure | null>(null);
  const [threadListRetryRevision, setThreadListRetryRevision] = useState(0);
  const [operatorSelectionGeneration, setOperatorSelectionGeneration] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionErrorState] = useState<string | null>(null);
  // The durable list failure and its short-lived notice settle together only
  // while that notice is still the one this request published. Any newer
  // action error clears the notice owner without disturbing the list failure.
  const threadListFailureRef = useRef<ThreadListFailure | null>(null);
  const threadListActionErrorRef = useRef<ThreadListFailure | null>(null);
  const setThreadListFailure = useCallback((failure: ThreadListFailure | null) => {
    threadListFailureRef.current = failure;
    setThreadListFailureState(failure);
  }, []);
  const setActionError = useCallback((message: string | null) => {
    threadListActionErrorRef.current = null;
    setActionErrorState(message);
  }, []);
  const setThreadListActionError = useCallback((failure: ThreadListFailure) => {
    threadListActionErrorRef.current = failure;
    setActionErrorState(failure.message);
  }, []);
  const clearThreadListActionError = useCallback((failure: ThreadListFailure) => {
    if (threadListActionErrorRef.current !== failure) return;
    threadListActionErrorRef.current = null;
    setActionErrorState((current) => current === failure.message ? null : current);
  }, []);
  const [connection, setConnectionState] = useState<ConnectionState>("connecting");
  /**
   * One agent's projects by agent, archived included.
   *
   * Seeded from the bootstrap's own set and refetched on demand: an agent
   * switch, a reconnect, or an open for a project this tab has not listed yet.
   * The Dashboard and the picker filter archived out of what they draw.
   */
  const [tagsByAgent, setTagsByAgent] = useState<Readonly<Record<string, readonly TagSummary[]>>>({});
  const tagsByAgentRef = useRef<Readonly<Record<string, readonly TagSummary[]>>>({});
  const loadedTagsRef = useRef(new Set<string>());
  const tagReadsRef = useRef<Map<string, Promise<readonly TagSummary[]>>>(new Map());
  const removedTagsRef = useRef(new Map<string, number>());
  const [projectsByAgent, setProjectsByAgent] = useState<Readonly<Record<string, readonly ProjectSummary[]>>>({});
  /** The project whose page replaces the Dashboard, or null for the Dashboard. */
  const [openProjectId, setOpenProjectId] = useState<string | null>(null);
  const [projectMemberState, setProjectMemberState] = useState<ProjectMemberState>(EMPTY_PROJECT_MEMBERS);
  const [projectMembersCursor, setProjectMembersCursor] = useState<string | null>(null);
  const [projectMembersLoading, setProjectMembersLoading] = useState(false);
  const [projectMembersError, setProjectMembersError] = useState<string | null>(null);
  /**
   * Whether a snapshot from the SERVER has landed.
   *
   * False on a console that opened on what the device kept and has not been
   * answered yet -- which is a console whose listing, whose agents and whose
   * run state are all last-visit facts. See {@link ConsoleStoreValue.hasServerSnapshot}.
   */
  const [hasServerSnapshot, setHasServerSnapshot] = useState(false);
  const [skillRegistryState, setSkillRegistryState] = useState<{
    readonly sourceId: string | null;
    readonly registry: SkillRegistryState;
    /** The validator the last READY answer carried, quoted by the next read. */
    readonly etag?: string;
  }>({ sourceId: null, registry: { status: "loading", items: [] } });
  const [skillRefreshToken, setSkillRefreshToken] = useState(0);
  const [cronRefreshToken, setCronRefreshToken] = useState(0);
  const [showArchived, setShowArchived] = useState(false);
  const [threadCursorByBucket, setThreadCursorByBucket] = useState<Record<string, string | null | undefined>>({});
  const [cronRunCursorByChannel, setCronRunCursorByChannel] = useState<Record<string, string | null | undefined>>({});
  const [cronOverview, setCronOverview] = useState<CronOverview | null>(null);
  const [cronOverviewSourceId, setCronOverviewSourceId] = useState<string | null>(null);
  const [cronLoading, setCronLoading] = useState(false);
  const [cronError, setCronError] = useState<string | null>(null);
  const [cronReplyStates, setCronReplyStates] = useState<Record<string, CronReplyUiState>>(
    initialCronReplyStates,
  );
  const [composerFocusThreadId, setComposerFocusThreadId] = useState<string | null>(null);
  const [routeRevision, setRouteRevision] = useState(0);
  const [showOfflineAgents, setShowOfflineAgents] = useState(false);
  const [modelByContext, setModelByContext] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      Object.entries(readStoredRunPreferences()).map(([key, value]) => [key, value.model]),
    ),
  );
  const [effortByContext, setEffortByContext] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      Object.entries(readStoredRunPreferences()).map(([key, value]) => [key, value.effort]),
    ),
  );
  const [context1MByContext, setContext1MByContext] = useState<Record<string, boolean | null>>(() =>
    Object.fromEntries(Object.entries(readStoredRunPreferences()).flatMap(([key, value]) =>
      value.context1M === undefined ? [] : [[key, value.context1M]])),
  );
  const [catalogByScope, setCatalogByScope] = useState<ReadonlyMap<string, ProviderCatalog>>(() => new Map());
  const catalogByScopeRef = useRef(catalogByScope);
  catalogByScopeRef.current = catalogByScope;
  const catalogInFlightRef = useRef<Set<string>>(new Set());
  const migratedKeysRef = useRef<Set<string>>(new Set());
  // Bumped by every operator-initiated override write, PER THREAD. The
  // legacy-preference migration reads the thread and then patches it; a
  // selection made inside that window is newer than the browser-local value
  // being adopted, so the migration abandons rather than restoring the stale
  // value over it. One shared counter read any write anywhere as a write to
  // the migrating thread: changing thread B made A's migration drop A's
  // preference and send no PATCH, deleting it while A's server override stayed
  // null. The generation therefore has to be per conversation.
  const overrideWriteRef = useRef<Map<string, number>>(new Map());
  // Run-setting writes still waiting for their answer, per conversation. See
  // `withPendingRunOverrides`.
  const [pendingRunOverrides, setPendingRunOverrides] = useState<Readonly<Record<string, readonly PendingRunOverride[]>>>({});
  const pendingRunOverrideSeqRef = useRef(0);
  const [pendingTagChanges, setPendingTagChanges] = useState<readonly TagChange[]>([]);
  const tagWriteResultsRef = useRef(new Map<string, ThreadSummary>());
  // Every write to one conversation -- the one-time migration, each operator
  // choice, rename, archive, unarchive -- queues behind the previous one, so
  // the server sees them in the order the operator made them. Two writes
  // released concurrently landed out of order, making the OLDER selection
  // final. See `createThreadWriteChain`.
  const threadWriteChainRef = useRef<ThreadWriteChain>(createThreadWriteChain(
    // The write generation only guards a migration, and a migration runs INSIDE
    // this chain: with the queue empty there is none left to guard. Kept, the
    // map grew one entry per conversation ever written to for the life of the
    // tab and was pruned only by a permanent delete.
    (threadId) => {
      overrideWriteRef.current.delete(threadId);
      tagWriteResultsRef.current.delete(threadId);
    },
  ));
  const deleteThreadRef = useRef<(
    threadId: string,
    options?: { readonly emptyOnly?: boolean },
  ) => Promise<void>>(async () => undefined);
  // Conversations deleted in this session. A response already in flight when
  // one was deleted must not put it back into the projection.
  const removedThreadsRef = useRef<RemovedThreadRegistry>(createRemovedThreadRegistry());
  const cronReplyInFlightRef = useRef<Map<string, {
    readonly source: CronReplySource;
    readonly promise: Promise<void>;
  }>>(new Map());
  const selectedThreadRef = useRef<string | null>(null);
  const pendingSubmissionPayloadsRef = useRef<Map<string, {
    readonly browserRevoked?: () => boolean;
    readonly legacyBrowserAccepted?: (threadId: string, turnId: string) => void;
    readonly submissionId: string;
    readonly payload: string;
  }>>(new Map());
  /**
   * Bumped by every selection the OPERATOR makes -- an agent, a conversation, a
   * new conversation, an archive or unarchive -- and by nothing the console
   * decides on its own.
   *
   * A failed delete owes the operator the selection its tombstone cost them,
   * and the question it has to answer is "have they chosen somewhere else since
   * I started?". `selectedThreadRef.current === null` was standing in for that
   * and answers a different question in both directions: a bootstrap that
   * answered mid-delete re-resolves the selection to a surviving conversation,
   * which is not null and not a choice, so the repair was skipped; and an
   * operator who deliberately moved to an empty agent leaves it null, which IS
   * a choice, so Alpha's conversation id was restored under Beta and every
   * later run action targeted a thread the console was not showing.
   */
  const operatorSelectionRef = useRef(0);
  const selectionRequestRef = useRef<SelectionRequest | null>(null);
  const createThreadRequestRef = useRef<CreateThreadRequest | null>(null);
  const selectionFailureRef = useRef<SelectionFailure | null>(null);
  const selectedAgentRef = useRef<string | null>(selectedAgentId);
  const selectedAgentCronReadRef = useRef(false);
  const navigationDestinationRef = useRef<ConsoleNavigationDestination>(navigationDestination);
  const setNavigationScope = useCallback((destination: ConsoleNavigationDestination) => {
    navigationDestinationRef.current = destination;
    setNavigationDestinationState(destination);
  }, []);
  const catalogScopesRef = useRef<ReadonlyMap<string, string>>(new Map());
  const skillRequestGenerationRef = useRef(0);
  const cronRequestGenerationRef = useRef(0);
  const cronRunCursorRequestGenerationRef = useRef(0);
  const cronEffectSignatureRef = useRef<string | undefined>(undefined);
  const skillRegistryStateRef = useRef(skillRegistryState);
  const refreshTimerRef = useRef<number | null>(null);
  const refreshInFlightRef = useRef(false);
  const refreshQueuedRef = useRef(false);
  const refreshScopeRef = useRef<RefreshScope>(NOTHING_TO_REFRESH);
  /** The last conversation the stream moved, and when. */
  const transcriptWriteRef = useRef<{ threadId: string; at: number } | null>(null);
  /** Conversations whose applied deltas are waiting for the lean paint tick. */
  const deltaPublishRef = useRef<{ timer: number | null; threads: Set<string> }>({
    timer: null,
    threads: new Set(),
  });
  const scheduleRefreshRef = useRef<(scope: Partial<RefreshScope>) => void>(() => undefined);
  const threadListTimerRef = useRef<number | null>(null);
  /**
   * The (agent, archived) buckets a bootstrap has already delivered.
   *
   * A bootstrap carries every bucket the server has, so the page request the
   * sidebar issued right after one fetched the same rows a second time -- on
   * the first load, on every agent switch and on every archive toggle.
   */
  const seededBucketsRef = useRef<Set<string>>(new Set());
  /** Compatible authoritative first-page reads shared by rapid revisits. */
  const bucketReadsRef = useRef<Map<string, Promise<readonly ThreadSummary[]>>>(new Map());
  /** One in-flight project listing per agent, shared by rapid revisits. */
  const projectReadsRef = useRef<Map<string, Promise<readonly ProjectSummary[]>>>(new Map());
  /**
   * Deleted project ids a late listing must not resurrect, with the same TTL
   * spirit as the thread tombstones: a delete this tab confirmed stays deleted
   * even when an older page is still on the wire.
   */
  const removedProjectsRef = useRef(new Map<string, number>());
  /** Member page request fence: a late page never lands in another project's ids. */
  const projectMembersGenerationRef = useRef(0);
  /** The current listing and selection, for the SSE handler to read at event time. */
  const threadsRef = useRef<readonly ThreadSummary[]>([]);
  /** Project state mirrors, for the SSE handler and member paging to read at event time. */
  const projectsByAgentRef = useRef<Readonly<Record<string, readonly ProjectSummary[]>>>({});
  const openProjectIdRef = useRef<string | null>(null);
  const projectMembersCursorRef = useRef<string | null>(null);
  /** The open conversation's own summary, which outlives its row in the listing. */
  const detailThreadRef = useRef<ThreadSummary | null>(null);
  /**
   * What this browser keeps between visits -- see `thread-persistence.ts`.
   *
   * Created on first render rather than per render: the module opens nothing
   * until it is asked to, but there is exactly one owner of the device store.
   */
  const persistenceRef = useRef<ThreadPersistence | null>(null);
  persistenceRef.current ??= createThreadPersistence();
  /**
   * Whether hydration has settled.
   *
   * Nothing may be WRITTEN before it has: the first flush deletes every stored
   * row this tab is not holding, and before hydration it is holding none of
   * them.
   */
  const persistReadyRef = useRef(false);
  const persistTimerRef = useRef<number | null>(null);
  const schedulePersistRef = useRef<() => void>(() => undefined);
  /** The listing and the snapshot as of this render, for the flush to write. */
  const persistedBucketRef = useRef<PersistableState["bucket"]>(undefined);
  const persistedSnapshotRef = useRef<PersistableState["snapshot"]>(undefined);
  /**
   * The console that wrote what was restored, until the live one is known.
   *
   * Checked exactly once, against the first snapshot that answers: a different
   * host is a different console's conversations, and none of it is this one's
   * to show.
   */
  const hydratedHostRef = useRef<string | null>(null);
  /** The one hydration, so every caller awaits the same read. */
  const hydrationRef = useRef<Promise<void> | null>(null);
  /** Whether the boot has already given the device its one wait. */
  const hydrationDeadlineSpentRef = useRef(false);

  /**
   * Every conversation this tab is keeping, not just the one on screen.
   *
   * A ref rather than state on purpose: it is the console's copy of the SERVER,
   * and `detail` is a projection of one entry in it. Writes to it are made from
   * event handlers, from responses and from an operator action, and they have
   * to be visible to the next one immediately -- a repair that read a
   * pre-commit snapshot is exactly the defect the previous round had to guard
   * against with a decision made outside the state updater.
   */
  const clearCronCursor = useCallback((thread: ThreadSummary) => {
    const jobId = thread.trigger?.kind === "cron" ? thread.trigger.jobId : undefined;
    if (jobId === undefined) return;
    setCronRunCursorByChannel((current) => {
      const key = cronChannelKey(thread.sourceId, jobId);
      if (!Object.prototype.hasOwnProperty.call(current, key)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }, []);
  const compactionOrderRef = useRef(createManualCompactionOrder());
  const threadCacheRef = useRef<ThreadCache>(createThreadCache(
    THREAD_CACHE_ENTRIES,
    undefined,
    // Off the render path by construction: the cache is written from event
    // handlers and from responses, and this only arms a timer and reads a flag
    // off the held set.
    () => {
      schedulePersistRef.current();
      noteHeldRunStateRef.current();
    },
    clearCronCursor,
  ));
  const noteHeldRunStateRef = useRef<() => void>(() => undefined);
  /**
   * The message repairs on the wire, by (conversation, message).
   *
   * A running turn writes a message every ~50 ms, so a copy that has fallen
   * behind sees a gap on every frame until the read that fixes it answers. One
   * read answers all of them -- and `wantedSeq`/`dirty` are what a version that
   * became known WHILE that read was out is recorded in, so joining the read
   * does not silently swallow it.
   */
  const messageRepairsRef = useRef<Map<string, MessageRepair>>(new Map());
  /** See {@link UNLISTED_THREAD_MEMORY}. */
  const unlistedThreadsRef = useRef<Set<string>>(new Set());

  /** The conversations the next bucket revalidation is being asked about. */
  const pendingRevalidationRef = useRef<Set<string>>(new Set());

  const showArchivedRef = useRef(showArchived);
  const selectedCronJobIdRef = useRef<string | undefined>(undefined);
  const completeThreadRemovalRef = useRef<(thread: ThreadSummary, requestedId: string) => void>(
    () => undefined,
  );
  /** Whether the bootstrap this component asked for on mount has answered. */
  const initialBootstrapRef = useRef<"pending" | "answered">("pending");
  /** Whether any stream owned by this mounted provider has reached `ready`. */
  const initialStreamReadyRef = useRef(false);
  /** The first ready owes one read issued after the subscription exists. */
  const initialStreamSyncOwedRef = useRef(false);
  const dischargeInitialStreamSyncRef = useRef<() => void>(() => undefined);
  /** Whether this store is still mounted. See `scheduleRefresh`. */
  const mountedRef = useRef(true);
  /** Advances on every applied bootstrap; orders a run-preset answer against it. */
  const agentListEpochRef = useRef(0);
  /**
   * Issuance order of bootstrap reads across BOTH request paths (the mount or
   * retry read and the serialized refresh), and the newest one whose agent
   * list has landed. An older read that answers late keeps the newer list.
   */
  const bootstrapIssueSeqRef = useRef(0);
  const appliedAgentListSeqRef = useRef(0);
  // The agent list the newest applied bootstrap carried: what a stale answer
  // resolves the selection against, so it can neither switch nor clear it.
  const acceptedAgentListRef = useRef<Bootstrap["agents"] | null>(null);
  /**
   * A selection this store RESTORED rather than the operator making it.
   *
   * The stored id outlives the browser and one bucket page cannot confirm it,
   * so an id the answer did not carry is opened on trust -- and the detail read
   * is the only thing that can say the conversation was deleted or archived
   * from another client since. What the OPERATOR opened -- a search hit, a push
   * deep link, a sidebar row -- is their choice and is never second-guessed.
   */
  const restoredSelectionRef = useRef<string | null>(null);
  const hasBootstrapRef = useRef(false);
  /**
   * The next `ready` has a GAP behind it: the stream dropped, the app was
   * suspended, or the link went away, and this console cannot say what it
   * missed. It answers with the conditional resync below.
   *
   * A `ready` on a stream this console re-pointed ITSELF -- the operator opened
   * another conversation -- carries no such gap and costs nothing.
   */
  const resyncOnReadyRef = useRef(false);
  /**
   * The listing missed the same window the stream did.
   *
   * Set by a drop, answered by ONE merge page of the active bucket rather than
   * the whole snapshot a reconnect used to buy.
   */
  const staleBucketRef = useRef(false);
  /** When the last frame arrived, so a resume can tell a quiet stream from a dead one. */
  const lastEventAtRef = useRef(0);
  /**
   * The connection state the DOM handlers read.
   *
   * Written by {@link applyConnection}, never during render: `online` fires
   * from a browser event and decides what to do on the state as of the LAST
   * decision, not as of the last commit. Read from a render-assigned ref, an
   * `offline` immediately followed by an `online` still looked "live" and the
   * console stayed offline behind a banner it could not clear.
   */
  const connectionRef = useRef<ConnectionState>("connecting");
  /**
   * {@link hasServerSnapshot}, for the handlers that run between commits.
   *
   * ONE-WAY on purpose: a refresh that fails LATER leaves the console live
   * behind the error banner, because demoting a console the server has answered
   * -- and whose stream is up -- over one failed request would take the
   * composer away from an operator who can still use it. The gate exists for
   * the cold start, which is the case where the listing on screen has no server
   * behind it at all.
   */
  const hasServerSnapshotRef = useRef(false);
  /**
   * The last connection decision as it was MADE, before the snapshot gate
   * below turned it down.
   *
   * A socket can be up while the snapshot is still in flight or has failed
   * outright. Remembering that it said so is what lets the console promote
   * itself the moment the gate opens, rather than waiting for an event that may
   * not come for hours on a quiet fleet.
   */
  const streamLiveRef = useRef(false);
  /**
   * A resume this console owes because the tab was still in the background
   * when it was asked for.
   *
   * `resume` refuses to rebuild a socket the system is about to suspend again;
   * without recording that, an `online` arriving while hidden was simply lost
   * and the next `visibilitychange` -- unforced -- saw a socket that reads
   * healthy and left the console offline over it.
   */
  const resumeOwedRef = useRef(false);
  /**
   * A socket a resume built that has neither opened nor failed yet.
   *
   * `online` can land inside that window, when `readyState` and `errored` still
   * describe the socket that was closed -- and forcing a second resume there
   * tore down the replacement before it had a chance to open.
   */
  const resumeInFlightRef = useRef(false);
  /**
   * Whether this tab has opened a stream before.
   *
   * Every stream after the first is a REBUILD, and a rebuild loses whatever the
   * server emitted between closing one socket and registering the next --
   * `thread.changed` is broadcast to every connection, subscribed or not. What
   * provoked it does not matter: a subscription that moved, a resume, or a
   * dependency of the effect that changed. The `ready` that follows one has a
   * gap behind it like any other.
   */
  const streamOpenedBeforeRef = useRef(false);
  /** When the document went to the background, or `null` while it is on screen. */
  const hiddenSinceRef = useRef<number | null>(null);
  const setSelectionRequest = useCallback((request: SelectionRequest | null) => {
    selectionRequestRef.current = request;
    setSelectionRequestState(request);
  }, []);

  const setCreateThreadRequest = useCallback((request: CreateThreadRequest | null) => {
    createThreadRequestRef.current = request;
    setCreateThreadRequestState(request);
  }, []);

  const setSelectionFailure = useCallback((failure: SelectionFailure | null) => {
    selectionFailureRef.current = failure;
    setSelectionFailureState(failure);
  }, []);

  const failOwnedSelection = useCallback((request: SelectionRequest | null, failure: unknown) => {
    if (request === null
      || selectionRequestRef.current !== request
      || operatorSelectionRef.current !== request.generation) return false;
    const message = errorMessage(failure);
    setSelectionRequest(null);
    setSelectionFailure({ request, message });
    setActionError(message);
    return true;
  }, [setSelectionFailure, setSelectionRequest]);

  /** Invalidate every older navigation before publishing the new one. */
  const beginOperatorSelection = useCallback(() => {
    consumeConsoleHandoff(pendingHandoffRef.current);
    pendingHandoffRef.current = null;
    const generation = operatorSelectionRef.current + 1;
    operatorSelectionRef.current = generation;
    setOperatorSelectionGeneration(generation);
    setSelectionRequest(null);
    setSelectionFailure(null);
    setThreadListFailure(null);
    return generation;
  }, [setSelectionFailure, setSelectionRequest]);

  const creatingThread = createThreadRequest !== null
    && createThreadRequest.generation === operatorSelectionGeneration
    && createThreadRequest.sourceId === selectedAgentId;
  const selectionLoading = selectionRequest !== null || detailLoading || creatingThread;
  const selectionError = selectionFailure?.message ?? null;
  const currentThreadListFailure = threadListFailure?.generation === operatorSelectionGeneration
    && threadListFailure.sourceId === selectedAgentId
    && threadListFailure.archived === showArchived
    ? threadListFailure
    : null;
  const threadListError = currentThreadListFailure?.message ?? null;

  const requireResolvedSelection = useCallback(() => {
    if (selectionRequestRef.current !== null) {
      throw new Error("Wait for the selected conversation to finish loading.");
    }
    if (selectionFailureRef.current !== null) {
      throw new Error("Retry or switch conversations before starting new work.");
    }
    const createRequest = createThreadRequestRef.current;
    if (createRequest !== null
      && createRequest.generation === operatorSelectionRef.current
      && createRequest.sourceId === selectedAgentRef.current) {
      throw new Error("Wait for the new conversation to finish creating.");
    }
  }, []);

  useEffect(() => {
    const keys = new Set([...Object.keys(modelByContext), ...Object.keys(effortByContext), ...Object.keys(context1MByContext)]);
    const stored = Object.fromEntries(
      [...keys].flatMap((key) => {
        const preference = {
          model: modelByContext[key] ?? "",
          effort: effortByContext[key] ?? "",
          ...(Object.hasOwn(context1MByContext, key) ? { context1M: context1MByContext[key] } : {}),
        };
        return preference.model || preference.effort || preference.context1M !== undefined ? [[key, preference]] : [];
      }),
    );
    localStorage.setItem(RUN_PREFERENCES_STORAGE_KEY, JSON.stringify(stored));
  }, [context1MByContext, effortByContext, modelByContext]);

  // SET on every mount, not just cleared on teardown: StrictMode runs this
  // setup, its cleanup, and this setup again, and the ref survives all three.
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    selectedThreadRef.current = selectedThreadId;
  }, [selectedThreadId]);

  useEffect(() => {
    selectedAgentRef.current = selectedAgentId;
  }, [selectedAgentId]);

  useEffect(() => {
    skillRegistryStateRef.current = skillRegistryState;
  }, [skillRegistryState]);

  useEffect(() => {
    showArchivedRef.current = showArchived;
  }, [showArchived]);

  /**
   * The ONE writer of the connection state.
   *
   * Keeps {@link connectionRef} exactly in step with it, because the DOM
   * handlers that decide what a resume owes run between commits.
   */
  const applyConnection = useCallback((next: ConnectionState) => {
    streamLiveRef.current = next === "live";
    // "live" is a claim about the CONSOLE, not about the socket: it is what
    // enables the composer, the run controls and the model picker. A tab that
    // opened on what this device kept and whose snapshot has not landed is
    // showing a listing no server stands behind, and a stream that connects
    // anyway is not evidence about that listing -- so it may not promote it.
    const gated: ConnectionState = next === "live" && !hasServerSnapshotRef.current
      ? "reconnecting"
      : next;
    connectionRef.current = gated;
    setConnectionState(gated);
  }, []);

  /**
   * What this DEVICE has seen, and whether the device is owed a write of it.
   *
   * Held in a ref rather than in state because it is not what anything renders:
   * the two selectors below are, and they are recomputed from it.
   */
  const unreadRef = useRef(createUnreadMarker());
  const seenDirtyRef = useRef(false);
  /**
   * Bumped when ANOTHER tab's seen map is adopted, purely to redraw.
   *
   * The marker itself is a ref, so nothing re-reads it on its own; this is what
   * makes an adoption reach the two selectors below without the adopting tab
   * having to reload to notice what the device already knows.
   */
  const [adoptedSeenEpoch, setAdoptedSeenEpoch] = useState(0);
  const [unreadThreadIds, setUnreadThreadIds] =
    useState<ReadonlySet<string>>(NO_UNREAD_THREADS);
  const [unreadCountByAgent, setUnreadCountByAgent] =
    useState<ReadonlyMap<string, number>>(NO_UNREAD_COUNTS);
  /**
   * Whether the CONVERSATION is what the operator is looking at.
   *
   * The shell's answer, not the store's: on a phone the chat screen is one of
   * two screens and the dashboard is usually the one on top, and only the shell
   * knows which. False until it says otherwise -- a console that assumed
   * "visible" would clear the unread marker for a conversation nobody has
   * looked at.
   */
  const [conversationVisible, setConversationVisibleState] = useState(false);
  const voiceVisibilityRef = useRef({ visible: false, generation: 0 });
  const setConversationVisible = useCallback((visible: boolean) => {
    if (voiceVisibilityRef.current.visible !== visible) {
      voiceVisibilityRef.current = { visible, generation: voiceVisibilityRef.current.generation + 1 };
    }
    setConversationVisibleState(visible);
  }, []);

  /**
   * Write what this tab holds to the device, at most once every
   * {@link PERSIST_DEBOUNCE_MS}.
   *
   * Armed by the cache's own commit hook and by the effect that watches the
   * listing, so nothing here runs during a render. The flush is a full
   * statement of what is held -- every conversation, the active listing, the
   * snapshot -- which is what makes an eviction, a removal and a tombstone all
   * reach the device without any of them having to say so; the module writes
   * only the transcripts whose objects actually moved.
   */
  const schedulePersist = useCallback(() => {
    // An empty flush before hydration has read would delete the very rows the
    // cold start is about to draw. A torn-down console has nothing to say
    // either.
    if (!persistReadyRef.current || !mountedRef.current) return;
    if (persistTimerRef.current !== null) return;
    persistTimerRef.current = window.setTimeout(() => {
      persistTimerRef.current = null;
      const persistence = persistenceRef.current;
      if (persistence === null) return;
      const bucket = persistedBucketRef.current;
      void persistence.save({
        entries: threadCacheRef.current.snapshot(),
        ...(persistedSnapshotRef.current === undefined
          ? {}
          : { snapshot: persistedSnapshotRef.current }),
        // ONLY a listing this bucket was actually filled with. `visibleThreads`
        // is filtered from whatever the projection holds, and an agent switch
        // moves the key one commit before the page that fills it lands -- so
        // for that window the pair is the NEW bucket's key and the OLD bucket's
        // rows, which is an empty listing written over a good one.
        ...(bucket === undefined || !seededBucketsRef.current.has(bucket.key)
          ? {}
          : { bucket }),
        // Only when it moved, and cleared as it is handed over: the map is one
        // row and rewriting it on every transcript flush would be pure spend.
        ...(seenDirtyRef.current ? { seen: unreadRef.current.entries() } : {}),
      });
      seenDirtyRef.current = false;
    }, PERSIST_DEBOUNCE_MS);
  }, []);
  const [hasRunningThread, setHasRunningThread] = useState(false);
  const hasRunningThreadRef = useRef(false);
  const [cachedRunningThreads, setCachedRunningThreads] =
    useState<readonly ThreadSummary[]>(NO_RUNNING_THREADS);
  const cachedRunningThreadsRef = useRef<readonly ThreadSummary[]>(NO_RUNNING_THREADS);
  /**
   * Recomputed on every cache mutation, and published only when it MOVED.
   *
   * A running turn commits several times a second, so a `setState` per commit
   * would re-render every consumer of the store for a boolean that changes
   * twice a turn -- hence the transition guard, which is also what makes it
   * safe for the cache's commit hook to reach a `setState`. That hook is only
   * ever reached from an event handler or a response; the cache is never
   * written during render, and this must stay true.
   *
   * An entry the DEVICE restored says nothing about whether a turn is running.
   * `runState` is persisted verbatim, so a tab killed mid-turn stores
   * `running` for a turn that finished while the browser was shut -- and no
   * event is ever coming for it, so the flag would have latched true for the
   * whole session and the staged build would never have been applied. Such an
   * entry counts only once a server answer has touched it. Deliberately not
   * keyed on `stale`, which `markAllStale` sets on genuinely live entries.
   */
  const noteHeldRunState = useCallback(() => {
    const confirmed = threadCacheRef.current.snapshot()
      .filter((entry) => entry.fromDevice !== true);
    const running = confirmed.some((entry) => entry.thread.runState.status === "running");
    if (running !== hasRunningThreadRef.current) {
      hasRunningThreadRef.current = running;
      setHasRunningThread(running);
    }
    // Guarded separately, and on a different question: the reload guard is
    // about foreground turns only, and the two must be able to move without
    // each other. See `cachedRunningThreads`.
    const active = confirmed
      .filter((entry) => threadPresentation(entry.thread).active)
      .map((entry) => entry.thread)
      .sort(byMostRecentThenId);
    if (sameRunningProjection(cachedRunningThreadsRef.current, active)) return;
    const next = active.length === 0 ? NO_RUNNING_THREADS : active;
    cachedRunningThreadsRef.current = next;
    setCachedRunningThreads(next);
  }, []);
  // Assigned during render, like `schedulePersistRef`: the cache's commit hook
  // is created once, and an effect would leave it a commit behind.
  noteHeldRunStateRef.current = noteHeldRunState;

  /**
   * The fleet-wide running listing, as last accepted from the server.
   *
   * Deliberately its own state: it is neither a bucket page nor a cache entry,
   * so a card for an agent this tab has never opened costs no transcript read
   * and evicts nothing the operator is holding.
   */
  const [activeThreads, setActiveThreads] = useState<ActiveThreads | null>(null);
  const activeThreadsRef = useRef<ActiveThreads | null>(null);
  /** Reads issued, and the highest one ACCEPTED. See `acceptActiveThreads`. */
  const activeThreadsSeqRef = useRef(0);
  const acceptedActiveThreadsSeqRef = useRef(0);
  /** A read of the listing failed; what is held is the last thing heard. */
  const [activeThreadsStale, setActiveThreadsStale] = useState(false);
  const activeRefreshInFlightRef = useRef(false);
  const activeRefreshDirtyRef = useRef(false);
  const activeRefreshTimerRef = useRef<number | null>(null);
  /** The read that is on the wire right now, so teardown can abandon it. */
  const activeRefreshControllerRef = useRef<AbortController | null>(null);
  const activeRefreshedAtRef = useRef(0);
  const invalidateActiveThreadsRef = useRef<() => void>(() => undefined);

  /**
   * Take a listing only when it is NEWER than the one already accepted.
   *
   * Three reads answer with one: the mount bootstrap, the refresh bootstrap and
   * the endpoint itself, and they are in flight at the same time. A bootstrap
   * issued before an event and answered after it describes the fleet as it was
   * BEFORE that event, so without the fence it walks an older set of cards --
   * and older per-agent counts -- back over the newer ones.
   */
  const acceptActiveThreads = useCallback((incoming: ActiveThreads | undefined, seq: number, compactionStamp: number) => {
    // A server that predates this listing has no opinion about what is running.
    // Keeping the last known answer is honest; replacing it with nothing is
    // an authoritative zero this console was never given.
    if (incoming === undefined || seq <= acceptedActiveThreadsSeqRef.current) return;
    const next = { ...incoming, threads: incoming.threads.map(row => compactionOrderRef.current.accept(row, compactionStamp)) };
    acceptedActiveThreadsSeqRef.current = seq;
    setActiveThreadsStale(false);
    if (sameActiveThreads(activeThreadsRef.current, next)) return;
    activeThreadsRef.current = next;
    setActiveThreads(next);
  }, []);

  const refreshActiveThreads = useCallback(async () => {
    if (!mountedRef.current) return;
    if (activeRefreshInFlightRef.current) {
      activeRefreshDirtyRef.current = true;
      return;
    }
    activeRefreshInFlightRef.current = true;
    activeRefreshDirtyRef.current = false;
    activeRefreshedAtRef.current = Date.now();
    const seq = ++activeThreadsSeqRef.current;
    const compactionStamp = compactionOrderRef.current.issue();
    // OWNED, so teardown can abandon it. This read has no queue and no
    // conversation behind it, so what it settles into is a state publication
    // and a `finally` that arms the next one -- and both of those outlived the
    // tree that asked for them.
    const controller = new AbortController();
    activeRefreshControllerRef.current = controller;
    try {
      const next = await boundedRequest(
        (signal) => api.activeThreads(anySignal(signal, controller.signal)),
        THREAD_READ_TIMEOUT_MS,
      );
      if (!mountedRef.current || controller.signal.aborted) return;
      acceptActiveThreads(next, seq, compactionStamp);
    } catch {
      if (!mountedRef.current || controller.signal.aborted) return;
      // The one read whose FAILURE is itself information. The section keeps
      // its cards and says they are last known, because going quiet here would
      // read as "nothing is running".
      setActiveThreadsStale(true);
    } finally {
      if (activeRefreshControllerRef.current === controller) {
        activeRefreshControllerRef.current = null;
      }
      activeRefreshInFlightRef.current = false;
      // Consumed either way: a torn-down console owes nobody the trailing read
      // its dirty bit stands for.
      const dirty = activeRefreshDirtyRef.current;
      activeRefreshDirtyRef.current = false;
      if (dirty) invalidateActiveThreadsRef.current();
    }
  }, [acceptActiveThreads]);

  /**
   * Something happened that could have changed what is running.
   *
   * At most one read in flight and at most one per
   * {@link ACTIVE_THREADS_REFRESH_INTERVAL_MS}; everything that arrives while
   * one is out is answered by a SINGLE trailing read. Events name no agent and
   * a turn on an agent this tab has never opened still changes this listing, so
   * every one of them reaches here regardless of what is selected.
   */
  const invalidateActiveThreads = useCallback(() => {
    // A read that settles after the tree is gone comes back through here. The
    // cleanup below clears the timer pending AT teardown; this is what stops
    // the one that would be armed after it.
    if (!mountedRef.current) return;
    if (activeRefreshInFlightRef.current) {
      activeRefreshDirtyRef.current = true;
      return;
    }
    if (activeRefreshTimerRef.current !== null) return;
    const waited = Date.now() - activeRefreshedAtRef.current;
    if (waited >= ACTIVE_THREADS_REFRESH_INTERVAL_MS) {
      void refreshActiveThreads();
      return;
    }
    activeRefreshTimerRef.current = window.setTimeout(() => {
      activeRefreshTimerRef.current = null;
      void refreshActiveThreads();
    }, ACTIVE_THREADS_REFRESH_INTERVAL_MS - waited);
  }, [refreshActiveThreads]);
  // Assigned during render, like `noteHeldRunStateRef` above: the stream
  // handler is built once, and an effect would leave it a commit behind.
  invalidateActiveThreadsRef.current = invalidateActiveThreads;
  useEffect(() => () => {
    // The read still on the wire goes with the timer. Its `catch` published
    // staleness and its `finally` invalidated, so a console the operator had
    // already closed put one more request on the wire and then kept the
    // interval going.
    activeRefreshControllerRef.current?.abort();
    activeRefreshControllerRef.current = null;
    activeRefreshDirtyRef.current = false;
    if (activeRefreshTimerRef.current === null) return;
    window.clearTimeout(activeRefreshTimerRef.current);
    activeRefreshTimerRef.current = null;
  }, []);

  /**
   * Apply what a `turn.changed` says about a conversation this listing carries.
   *
   * The refresh the same event schedules settles membership and the counts;
   * this is what makes the card's status line move while that read is still on
   * the wire. It never INSERTS: a conversation that has only just started
   * running is the listing's to add, not this event's -- adding it here would
   * put a card on screen with no agent, no count and no place in the order.
   */
  const patchActiveThreadRun = useCallback((threadId: string, runState: RunState) => {
    const current = activeThreadsRef.current;
    if (current === null || !current.threads.some((item) => item.id === threadId)) return;
    const next: ActiveThreads = {
      ...current,
      threads: current.threads.map((item) =>
        item.id === threadId ? { ...item, runState } : item),
    };
    activeThreadsRef.current = next;
    setActiveThreads(next);
  }, []);

  /** Disarm the pending flush. What it would have written is no longer wanted. */
  const cancelPersist = useCallback(() => {
    if (persistTimerRef.current === null) return;
    window.clearTimeout(persistTimerRef.current);
    persistTimerRef.current = null;
  }, []);
  // Assigned during render, like `scheduleRefreshRef`: the cache's commit hook
  // is created once, and an effect would leave it a commit behind.
  schedulePersistRef.current = schedulePersist;

  /**
   * Show what the cache holds for one conversation -- and nothing else.
   *
   * The ONE place `detail` is written. Every path that used to build a
   * transcript and hand it to `setDetail` now writes it to the cache and calls
   * this, so there is a single answer to "what is on screen": the projection of
   * the selected entry. A publish for a conversation that is no longer selected
   * is a no-op, which is what makes every late response inert without each of
   * them having to remember to check.
   *
   * The updater returns the CURRENT value when nothing in the entry moved, so
   * React bails out of the render rather than handing assistant-ui a new
   * container around arrays it has already converted.
   */
  const publishDetail = useCallback((threadId: string | null) => {
    if (threadId === null) {
      setDetail(null);
      return;
    }
    if (selectedThreadRef.current !== threadId) return;
    const entry = threadCacheRef.current.get(threadId);
    if (entry === undefined) {
      setDetail(null);
      return;
    }
    setDetail((current) => (current !== null
      && current.thread === entry.thread
      && current.messages === entry.messages
      && current.messagesNextCursor === entry.messagesNextCursor)
      ? current
      : projectDetail(entry));
  }, []);

  /**
   * Publish the conversation a selected-row removal resolves to.
   *
   * Finding the replacement row settles only the listing half of the move.
   * When its transcript is not cached, that read remains part of the same
   * generation-owned navigation so a failure cannot decay into an apparently
   * empty conversation after the transient action notice is dismissed.
   */
  const installReplacementSelection = useCallback((
    replacement: ThreadSummary | undefined,
    generation: number,
  ) => {
    const replacementId = replacement?.id ?? null;
    const transcriptCached = replacement !== undefined
      && threadCacheRef.current.get(replacement.id) !== undefined;
    setSelectionRequest(replacement !== undefined && !transcriptCached
      ? { kind: "thread", generation, threadId: replacement.id, direct: false }
      : null);
    setDetailLoading(replacement !== undefined && !transcriptCached);
    selectedThreadRef.current = replacementId;
    setSelectedThreadId(replacementId);
    publishDetail(replacementId);
    updateThreadRoute(replacement, true);
  }, [publishDetail, setSelectionRequest]);

  /**
   * Put what this device kept back on screen, before anything is asked for.
   *
   * The console used to open on an empty shell and a spinner: nothing could be
   * drawn until the snapshot answered, and nothing of the conversation until
   * its own read did. This draws the agents, the listing and the transcript the
   * operator was last in from the device, and marks every one of them suspect
   * -- so the reads that follow are the ordinary conditional ones, and a
   * console that has been away for ten seconds pays a status line rather than a
   * transcript.
   *
   * Everything restored is STALE by construction (see `ThreadCache.restore`).
   * Nothing here claims to be current; it claims to be worth drawing.
   */
  const hydrateFromDevice = useCallback((): Promise<void> => {
    const running = hydrationRef.current;
    if (running !== null) return running;
    const started = (async () => {
      const persistence = persistenceRef.current;
      const restored: HydratedConsole | null = persistence === null
        ? null
        : await persistence.hydrate();
      // Whatever came back, the device store may now be written: a flush from
      // here on can only delete rows this tab genuinely stopped holding.
      persistReadyRef.current = true;
      // A server read signal may have arrived while writes were gated. Pay
      // that debt even when the late snapshot below is discarded: the existing
      // scheduler writes current memory and refuses work after teardown.
      if (seenDirtyRef.current) schedulePersistRef.current();
      if (restored === null) return;
      // TOO LATE: the SERVER has spoken. Everything below would put a
      // last-visit transcript over one the server just gave -- `restore`
      // replaces the entry it names, and it always lands stale. The device is
      // not a second opinion about live data; it is what there is before there
      // is any.
      //
      // Deliberately not "the boot has finished": that is also true when the
      // boot FAILED, and a console with no server and a slow device is exactly
      // the one that needs what this holds. Discarding it there left the
      // operator on the fatal screen with everything this browser had sitting
      // unread on the device.
      if (hasServerSnapshotRef.current) return;
      hydratedHostRef.current = restored.host;
      // Before anything is drawn from what follows: the marker decides whether
      // each restored row is unread, and a row seeded by this visit would read
      // as already seen.
      unreadRef.current.restore(restored.seen);
      const cache = threadCacheRef.current;
      for (const stored of restored.threads) {
        cache.restore({
          thread: stored.thread,
          messages: stored.messages,
          ...(stored.messagesNextCursor === undefined
            ? {}
            : { messagesNextCursor: stored.messagesNextCursor }),
          ...(stored.etag === undefined ? {} : { etag: stored.etag }),
          repairedToolCallIds: new Set(stored.repairedToolCallIds),
          pagedInIds: new Set(stored.pagedInIds),
        });
      }
      // These entries ARE the stored rows, so the first flush has nothing to
      // write for them: without this every cold start rewrote all eight
      // transcripts a second after restoring them.
      persistence?.markPersisted(cache.snapshot());
      // The flag is computed over what was just restored. Removing this call
      // cannot be caught by a test, and that is a fact about the control flow
      // rather than a gap: the early return above means nothing has confirmed
      // anything when this runs, so every entry the loop wrote is `fromDevice`
      // and the answer is false either way. It stays because it is what makes
      // "false" a statement about the restored set rather than the absence of
      // one -- and because the early return is the only thing holding that
      // invariant up. What the sabotage DOES catch is the invariant itself:
      // drop `fromDevice` and the console reports a turn that ended while the
      // browser was shut.
      noteHeldRunStateRef.current();
      const agentId = selectedAgentRef.current;
      const bucket = agentId === null
        ? undefined
        : restored.buckets.find(
            (candidate) => candidate.key === threadBucketKey(agentId, showArchivedRef.current),
          );
      const snapshot = restored.snapshot;
      if (snapshot !== null) {
        setBootstrap({
          version: API_VERSION,
          console: snapshot.console,
          push: snapshot.push,
          agents: snapshot.agents,
          // One bucket, exactly as a real snapshot carries one. Deliberately
          // NOT recorded in `seededBucketsRef`: this listing is as old as the
          // last visit, and the mount snapshot is what delivers the bucket.
          threads: bucket?.threads ?? [],
          threadsSourceId: agentId,
          threadsNextCursor: bucket?.nextCursor ?? null,
          // Projects are server state this device never kept: the snapshot
          // carries none, and the agent effect below lists them fresh.
          tags: [],
          projects: [],
          projectsSourceId: agentId,
          limits: snapshot.limits,
        });
        // Honest about what this is: content on screen that no live connection
        // stands behind yet. The stream's first `ready` clears it.
        applyConnection("reconnecting");
      }
      // A cron URL is the operator's own instruction about what to open. Keep
      // that unresolved instruction explicit in the SAME batch as the
      // hydrated shell, so the shell cannot claim this is a new conversation
      // while the cron overview is still resolving the route.
      const route = cronRouteSelection();
      if (route !== undefined) {
        setSelectionRequest({
          kind: "cron",
          generation: operatorSelectionRef.current,
          sourceId: route.sourceId,
          jobId: route.jobId,
        });
        return;
      }
      if (selectedThreadRef.current !== null) return;
      const storedThreadId = agentId === null ? undefined : readPersistedThreadIds()[agentId];
      if (storedThreadId === undefined) return;
      // The same rule a snapshot applies: a selection the listing carries has
      // been confirmed by something, and one it does not is opened on trust --
      // which only a whole answer can settle. See `restoredSelectionRef`.
      const listed = (bucket?.threads ?? []).some(
        (candidate) => candidate.id === storedThreadId && candidate.archivedAt === null,
      );
      restoredSelectionRef.current = listed ? null : storedThreadId;
      selectedThreadRef.current = storedThreadId;
      cache.setSelected(storedThreadId);
      setSelectedThreadId(storedThreadId);
      const cached = cache.get(storedThreadId);
      if (cached === undefined) {
        // The id is useful even when its transcript was evicted. Owning its
        // detail read from this first hydrated commit keeps the UI honest until
        // the server confirms or rejects the persisted destination.
        setSelectionRequest({
          kind: "thread",
          generation: operatorSelectionRef.current,
          threadId: storedThreadId,
          direct: false,
        });
        setDetailLoading(true);
      } else {
        // In the SAME batch as the selection, so no commit ever draws the shell
        // with a header and no transcript under it.
        publishDetail(storedThreadId);
      }
    })();
    hydrationRef.current = started;
    return started;
  }, [applyConnection, publishDetail, setSelectionRequest]);

  /**
   * The console answering is not the console that wrote what was restored.
   *
   * Same origin, different machine behind it -- a laptop reached at the same
   * name as the one before, a service moved. None of the restored
   * conversations, and none of the restored listing, belongs to this console,
   * so all of it goes: from memory, from the device, and from the selection.
   * Checked exactly once, against the first snapshot to answer.
   */
  const discardOtherHostData = useCallback((hostName: string) => {
    const wrote = hydratedHostRef.current;
    if (wrote === null) return;
    hydratedHostRef.current = null;
    if (wrote === hostName) return;
    // Before anything else: an armed flush still describes the other console's
    // conversations, and letting it fire would write them straight back.
    cancelPersist();
    threadCacheRef.current.clear();
    compactionOrderRef.current.reset();
    noteHeldRunStateRef.current();
    selectedThreadRef.current = null;
    setDetail(null);
    // A read for the other console's copy may already be on the wire, and it
    // cannot fill what this just emptied: the snapshot is about to re-resolve
    // the selection to the SAME id, so the effect that would re-read never
    // re-runs. One debounced detail refresh is what puts this console's
    // transcript on screen -- and it quotes nothing, because there is nothing
    // left to quote.
    scheduleRefreshRef.current({ detail: true });
    // Fired rather than awaited, because the caller is `applyBootstrap` and it
    // is synchronous -- and it is safe to: the armed flush is cancelled above,
    // this clear's transaction is created before any later one, and `clearAll`
    // forgets what it believed was stored BEFORE it deletes, so a flush that
    // starts meanwhile writes its rows fresh rather than skipping them.
    void persistenceRef.current?.clearAll();
  }, [cancelPersist]);

  const evictCronTranscript = useCallback((thread: ThreadSummary) => {
    const cache = threadCacheRef.current;
    cache.evict(thread.id);
    // Keep the authoritative summary, but none of the evicted transcript or
    // validators. A running cron channel still blocks a staged build while its
    // replacement transcript is pending, including when it is not selected.
    cache.upsertFull({ thread, messages: [] });
    cache.markStale(thread.id);
    clearCronCursor(thread);
    if (selectedThreadRef.current === thread.id) {
      setDetail(null);
      scheduleRefreshRef.current({ detail: true });
    }
  }, [clearCronCursor]);

  const reconcileCronRevision = useCallback((thread: ThreadSummary) => {
    const held = threadCacheRef.current.get(thread.id);
    if (thread.trigger?.kind === "cron" && held !== undefined && thread.revision > held.thread.revision) {
      evictCronTranscript(thread);
    }
  }, [evictCronTranscript]);

  /**
   * Admit one agent's full project listing (bootstrap or `GET /projects`).
   *
   * Returned summaries obey revision guards and removal tombstones. Omitted
   * rows drop only if unchanged since this request began: a creation or update
   * received while the snapshot was in flight is newer than its absence.
   */
  const mergeTagListing = useCallback((sourceId: string, tags: readonly TagSummary[], observed: typeof tagsByAgent) => {
    loadedTagsRef.current.add(sourceId);
    const now = Date.now();
    for (const [id, until] of removedTagsRef.current) {
      if (until <= now) removedTagsRef.current.delete(id);
    }
    setTagsByAgent((current) => {
      const heldById = new Map((current[sourceId] ?? []).map((item) => [item.id, item]));
      const next: TagSummary[] = [];
      for (const incoming of tags) {
        if (incoming.sourceId !== sourceId || removedTagsRef.current.has(incoming.id)) continue;
        const held = heldById.get(incoming.id);
        next.push(held !== undefined && held.revision > incoming.revision ? held : incoming);
      }
      const returnedIds = new Set(tags.map((tag) => tag.id));
      const observedById = new Map((observed[sourceId] ?? []).map((tag) => [tag.id, tag]));
      for (const held of heldById.values()) {
        if (!returnedIds.has(held.id) && !removedTagsRef.current.has(held.id)
          && observedById.get(held.id) !== held) next.push(held);
      }
      next.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      return { ...current, [sourceId]: next };
    });
  }, []);

  const mergeProjectListing = useCallback((sourceId: string, projects: readonly ProjectSummary[], observed: typeof projectsByAgent) => {
    const now = Date.now();
    for (const [id, until] of removedProjectsRef.current) {
      if (until <= now) removedProjectsRef.current.delete(id);
    }
    setProjectsByAgent((current) => {
      const heldById = new Map((current[sourceId] ?? []).map((item) => [item.id, item]));
      const next: ProjectSummary[] = [];
      for (const incoming of projects) {
        if (incoming.sourceId !== sourceId || removedProjectsRef.current.has(incoming.id)) continue;
        const held = heldById.get(incoming.id);
        next.push(held !== undefined && held.revision > incoming.revision ? held : incoming);
      }
      const returnedIds = new Set(projects.map((project) => project.id));
      const observedById = new Map((observed[sourceId] ?? []).map((project) => [project.id, project]));
      for (const held of heldById.values()) {
        if (!returnedIds.has(held.id) && !removedProjectsRef.current.has(held.id)
          && observedById.get(held.id) !== held) next.push(held);
      }
      next.sort(byProjectRecent);
      return { ...current, [sourceId]: next };
    });
  }, []);

  const applyBootstrap = useCallback((rawNext: Bootstrap, issuedAt: number, archived: boolean, observedProjects: typeof projectsByAgent, observedTags: typeof tagsByAgent, compactionStamp: number, issueSeq: number) => {
    // Only the agent list is ordered here: it is the one part a later
    // `agents.changed` read describes wholesale (stars, pins, presence).
    const staleAgents = issueSeq < appliedAgentListSeqRef.current;
    if (!staleAgents) {
      appliedAgentListSeqRef.current = issueSeq;
      agentListEpochRef.current += 1;
      acceptedAgentListRef.current = rawNext.agents;
    }
    // BEFORE anything is read off the current selection: what a different
    // console left behind is not a selection to keep.
    discardOtherHostData(rawNext.console.hostName);
    for (const thread of rawNext.threads) reconcileCronRevision(thread);
    const previouslySelected = selectedThreadRef.current;
    // A bootstrap is a wholesale replacement, so a deleted conversation it
    // still lists is re-added, selected, and routed to. It is also the single
    // most likely response to be in flight across a delete: `refreshNow` issues
    // one on every SSE event, including the one the delete itself produced.
    const next: Bootstrap = {
      ...rawNext,
      // Membership (handoff, selection, fallback) is judged by the accepted
      // list, never by the stale one this answer happens to carry.
      agents: staleAgents ? acceptedAgentListRef.current ?? rawNext.agents : rawNext.agents,
      threads: admitThreads(removedThreadsRef.current,
        rawNext.threads, issuedAt).map(row => compactionOrderRef.current.accept(row, compactionStamp)),
    };
    // REPLACED, not added to. A bootstrap answers with one bucket and the
    // projection it lands in is a wholesale replacement, so every other bucket
    // is gone from the sidebar -- and an "already seeded" entry left behind for
    // one of them would leave that agent's sidebar empty with nothing to
    // refill it. Recorded before the state lands, because the effect that would
    // re-request this bucket runs on the commit this schedules.
    const seeded = next.threadsSourceId === null
      ? undefined
      : threadBucketKey(next.threadsSourceId, archived);
    seededBucketsRef.current = new Set(seeded === undefined ? [] : [seeded]);
    // The page came with its own cursor, so "load more" works on a
    // bootstrap-seeded bucket without a page request to learn one.
    if (seeded !== undefined) {
      setThreadCursorByBucket((current) => ({ ...current, [seeded]: next.threadsNextCursor }));
    }
    // The resolved agent's projects land with the snapshot, archived included.
    if (next.projectsSourceId !== null) mergeTagListing(next.projectsSourceId, next.tags ?? [], observedTags);
    if (next.projectsSourceId !== null) mergeProjectListing(next.projectsSourceId, next.projects, observedProjects);
    setBootstrap(staleAgents ? (current) => ({ ...next, agents: current?.agents ?? next.agents }) : next);
    // The listing is a SERVER SUMMARY for every conversation in it, so it
    // CONFIRMS the ones this tab is already holding -- and that is all it is
    // asked to do. `confirmListed` inserts nothing for an id the cache does not
    // have, adopts a row only when its revision is strictly newer than the
    // held summary's, and otherwise keeps the held summary by reference.
    //
    // The confirmation is what a restored entry is missing: a background
    // conversation restored from the device stayed unconfirmed for the whole
    // of a turn that had started before the tab was reopened, because
    // `message.delta` never reaches a conversation this tab is not subscribed
    // to and `turn.changed` fires only at the start and the finish. So
    // `hasRunningThread` read false while the sidebar drew the row as running,
    // and a staged build could reload over it -- the failure the guard exists
    // to prevent.
    //
    // NOT `patchThread`, which adopts at an equal revision. A `turn.changed`
    // that landed while this snapshot was on the wire moved the held `runState`
    // without moving its revision, and the snapshot's row undid it; and a
    // listing row is a fresh object per response, so adopting it at an equal
    // revision handed the device store a "moved" transcript to rewrite for
    // every held, listed conversation, on every bootstrap. A commit is
    // announced only when a marker flipped or a row was adopted, so the flag
    // is recomputed by the ordinary hook -- and the flush the listing itself
    // arms below finds every unmoved row exactly as it wrote it.
    for (const row of next.threads) threadCacheRef.current.confirmListed(row.id, row);
    hasBootstrapRef.current = true;
    // The listing on screen is the SERVER's from here on, whatever the device
    // seeded before it.
    hasServerSnapshotRef.current = true;
    setHasServerSnapshot(true);
    setError(null);
    setLoading(false);
    // The gate just opened. A stream that came up while the snapshot was in
    // flight -- or while it was failing -- already reported itself live and
    // will not say so again until the next event, which on a quiet fleet can
    // be hours away.
    if (streamLiveRef.current) applyConnection("live");
    // A conversation this tab has TOMBSTONED is not a selection to keep,
    // however this answer describes it: the operator asked for it to go, and
    // the automatic re-resolution to a survivor is what a failed delete then
    // owes them back. Anything else the answer merely did not list is kept.
    const live = (threadId: string | null): string | null =>
      threadId !== null && !removedThreadsRef.current.has(threadId) ? threadId : null;
    const baseSelection = resolveBootstrapSelection(
      next,
      selectedAgentRef.current,
      live(selectedThreadRef.current),
      Object.fromEntries(
        Object.entries(readPersistedThreadIds()).filter(([, threadId]) => live(threadId) !== null),
      ),
      pendingHandoffRef.current,
    );
    if (pendingHandoffRef.current !== null && next.agents.some((agent) => agent.sourceId === pendingHandoffRef.current)) {
      consumeConsoleHandoff(pendingHandoffRef.current);
      pendingHandoffRef.current = null;
    }
    const route = cronRouteSelection();
    const routeThread = route === undefined
      ? undefined
      : next.threads.find((thread) =>
          thread.sourceId === route.sourceId
          && thread.trigger?.kind === "cron"
          && thread.trigger.jobId === route.jobId);
    const heldRouteThread = route === undefined || selectedThreadRef.current === null
      ? undefined
      : threadCacheRef.current.get(selectedThreadRef.current)?.thread
        ?? detailThreadRef.current ?? undefined;
    const resolvedRouteThread = routeThread
      ?? (route !== undefined
        && heldRouteThread?.sourceId === route.sourceId
        && heldRouteThread.trigger?.kind === "cron"
        && heldRouteThread.trigger.jobId === route.jobId
        ? heldRouteThread
        : undefined);
    let ownedRouteRequest = route === undefined
      ? null
      : selectionRequestRef.current?.kind === "cron"
        && selectionRequestRef.current.generation === operatorSelectionRef.current
        && selectionRequestRef.current.sourceId === route.sourceId
        && selectionRequestRef.current.jobId === route.jobId
        ? selectionRequestRef.current
        : null;
    // A route must own the shell before its overview can name the thread. A
    // bootstrap often does not carry cron channels in its active 50-row
    // bucket, and falling back to the persisted ordinary conversation here
    // started a competing detail read and briefly rendered the wrong content.
    if (route !== undefined && resolvedRouteThread === undefined && ownedRouteRequest === null) {
      ownedRouteRequest = {
        kind: "cron",
        generation: operatorSelectionRef.current,
        sourceId: route.sourceId,
        jobId: route.jobId,
      };
      setSelectionRequest(ownedRouteRequest);
    }
    // Capability discovery describes the running agent, not the web service's
    // durable projection. A legacy or offline agent can still have a stored
    // overview and transcript, so the cron overview request is the authority
    // that resolves or rejects a source-qualified route.
    const selection = resolvedRouteThread !== undefined
      ? { agentId: resolvedRouteThread.sourceId, threadId: resolvedRouteThread.id }
      : ownedRouteRequest !== null && route !== undefined
        ? { agentId: route.sourceId, threadId: null }
        : baseSelection;
    if (resolvedRouteThread !== undefined && ownedRouteRequest !== null) {
      const cachedRoute = threadCacheRef.current.get(resolvedRouteThread.id);
      if (cachedRoute === undefined) {
        setSelectionRequest({
          kind: "thread",
          generation: ownedRouteRequest?.generation ?? operatorSelectionRef.current,
          threadId: resolvedRouteThread.id,
          direct: false,
        });
        setDetailLoading(true);
      } else {
        setSelectionRequest(null);
        publishDetail(resolvedRouteThread.id);
      }
    }
    // Only a selection this answer CHANGED can be a restore, and only when the
    // answer does not carry it. A bootstrap re-apply is routine -- one lands on
    // every `agents.changed` -- and a conversation the operator opened from
    // search or a push link is by definition absent from the active bucket, so
    // re-arming for a selection that did not move ejected them out of it the
    // moment their own read answered. A KEPT selection has already issued its
    // read; whatever that read settles, it settles.
    if (selection.threadId !== previouslySelected) {
      restoredSelectionRef.current = selection.threadId !== null
        && !next.threads.some((thread) => thread.id === selection.threadId)
        ? selection.threadId
        : null;
    }
    selectedAgentRef.current = selection.agentId;
    selectedThreadRef.current = selection.threadId;
    setSelectedAgentId(selection.agentId);
    setSelectedThreadId(selection.threadId);
    if (selection.agentId) {
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, selection.agentId);
      const selected = next.threads.find((thread) => thread.id === selection.threadId);
      // Only what the answer ACTUALLY carries is evidence about the stored
      // selection. One bucket page is not the whole bucket, so clearing it for
      // a conversation this answer merely did not list would throw away the
      // operator's place in a conversation that is still there.
      if (selection.threadId === null) persistThreadId(selection.agentId, null);
      else if (selected !== undefined) {
        persistThreadId(selection.agentId, selected.archivedAt ? null : selected.id);
      }
    }
    // A stream can register while this snapshot is still on the wire. Its
    // first `ready` records the obligation; the snapshot establishes which
    // server-confirmed selection that post-subscription read must repair.
    dischargeInitialStreamSyncRef.current();
  }, [
    applyConnection,
    discardOtherHostData,
    failOwnedSelection,
    mergeTagListing,
    mergeProjectListing,
    publishDetail,
    reconcileCronRevision,
    setSelectionRequest,
  ]);

  /**
   * The bucket a bootstrap should carry: the one this tab is showing.
   *
   * A bootstrap used to answer with every agent's conversations and the sidebar
   * re-read the single bucket it shows anyway. An agent this tab has not
   * resolved yet names none, and the server falls back the same way this store
   * does.
   */
  const bootstrapScope = useCallback((): BootstrapScope => ({
    ...(selectedAgentRef.current === null ? {} : { sourceId: selectedAgentRef.current }),
    archived: showArchivedRef.current,
    limit: threadPageLimit(),
    scope: "chats",
  }), []);

  const loadBootstrap = useCallback(async () => {
    try {
      // BEFORE the first request goes out -- but never for longer than
      // {@link HYDRATION_DEADLINE_MS}, and never twice. What this device kept is
      // on screen while this read is on the wire, and the entries it restored
      // are what make the conversation read that follows a conditional one; an
      // `indexedDB.open` that never answers must not be able to hold the whole
      // console at a spinner, and `retry()` must not pay that wait again for a
      // device that has already failed to answer once.
      if (!hydrationDeadlineSpentRef.current) {
        hydrationDeadlineSpentRef.current =
          await withHydrationDeadline(hydrateFromDevice()) === "deadline";
      }
      // Bounded like every other read. See `THREAD_READ_TIMEOUT_MS`: the
      // tombstone's lifetime is only an upper bound on late responses while
      // the responses themselves have one.
      const issuedAt = removedThreadsRef.current.epoch();
      const scope = bootstrapScope();
      const compactionStamp = compactionOrderRef.current.issue();
      // Claimed BEFORE the request, like every other fenced read: what this
      // answer says is running describes the fleet as of now, not as of
      // whenever it happens to land.
      const projectionSeq = ++activeThreadsSeqRef.current;
      const observedTags = tagsByAgentRef.current;
      const observedProjects = projectsByAgentRef.current;
      const issueSeq = ++bootstrapIssueSeqRef.current;
      const next = await boundedRequest((signal) => api.bootstrap(signal, scope), THREAD_READ_TIMEOUT_MS);
      applyBootstrap(next, issuedAt, scope.archived === true, observedProjects, observedTags, compactionStamp, issueSeq);
      acceptActiveThreads(next.activeThreads, projectionSeq, compactionStamp);
      applyConnection("live");
    } catch (loadError) {
      setError(errorMessage(loadError));
      setLoading(false);
      applyConnection(navigator.onLine ? "reconnecting" : "offline");
    } finally {
      initialBootstrapRef.current = "answered";
    }
  }, [acceptActiveThreads, applyBootstrap, applyConnection, bootstrapScope, hydrateFromDevice]);

  useEffect(() => {
    void loadBootstrap();
  }, [loadBootstrap]);

  useEffect(() => {
    const onPopState = () => {
      setNavigationScope(
        cronRouteSelection() === undefined ? "chats" : "automations",
      );
      setRouteRevision((value) => value + 1);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [setNavigationScope]);

  /**
   * One page of one (agent, archived) bucket, and the rows it surfaced.
   *
   * `mode` decides what happens to the rows the page does NOT carry.
   *
   * - `"replace"` is the authoritative fill: the bucket becomes exactly this
   *   page, so a conversation the server no longer lists disappears with it,
   *   and the page's cursor becomes the bucket's.
   * - `"merge"` is a REVALIDATION. It refreshes the rows it returns and keeps
   *   every other row, because it is answering an event that named a
   *   conversation this tab does not hold -- and replacing would cut a
   *   bootstrap-seeded window down to one page to do it. It keeps an existing
   *   cursor too: its page starts at the top of the bucket, so its own cursor
   *   would walk rows it has just refreshed rather than the older ones the
   *   bucket is already pointing at. It DOES adopt one when the bucket has no
   *   cursor to page FROM -- absent, or `null` for "nothing older, as of the
   *   answer that said so" -- which is how a bucket whose window has since
   *   grown past one page learns that there is anything older to reach at all.
   */
  const loadThreadBucket = useCallback(async (
    sourceId: string,
    archived: boolean,
    before?: string,
    mode: "replace" | "merge" = "replace",
  ): Promise<readonly ThreadSummary[]> => {
    const key = threadBucketKey(sourceId, archived);
    const read = async (): Promise<readonly ThreadSummary[]> => {
      const issuedAt = removedThreadsRef.current.epoch();
      const compactionStamp = compactionOrderRef.current.issue();
      const page = await boundedRequest(
        (signal) => api.threads(sourceId, archived, before, signal, threadPageLimit()),
        THREAD_READ_TIMEOUT_MS,
      );
      const admitted = admitThreads(removedThreadsRef.current,
        page.threads, issuedAt).map(row => compactionOrderRef.current.accept(row, compactionStamp));
      // A page is a server summary for every row in it, exactly as a bootstrap's
      // listing is -- and a bootstrap carries ONE bucket, so a conversation held
      // for any other agent is confirmed by nothing until that agent's bucket is
      // read. Without this a running conversation restored for the agent the
      // operator was not looking at stayed `fromDevice` for its whole turn, and
      // switching to that agent did not fix it. The same write as
      // `applyBootstrap`, under the same rules: never inserts, adopts only a
      // strictly newer row, confirms either way.
      for (const row of admitted) {
        reconcileCronRevision(row);
        threadCacheRef.current.confirmListed(row.id, row);
      }
      // The authoritative fill DELIVERS this bucket, exactly as a bootstrap does,
      // so the sidebar effect must not buy it again -- an agent switch back and
      // forth, or an archive toggle, otherwise re-read the same page every time.
      // A revalidation does not count (it merges into rows already held) and
      // neither does a page walk (it carries the older window, not the bucket).
      // `applyBootstrap` REPLACES this set, so a new snapshot re-arms every other
      // bucket for the read that fills it.
      if (before === undefined && mode === "replace") seededBucketsRef.current.add(key);
      setBootstrap((current) => {
        if (current === null) return current;
        const retained = before === undefined && mode === "replace"
          ? current.threads.filter((thread) =>
              thread.sourceId !== sourceId || Boolean(thread.archivedAt) !== archived)
          : current.threads;
        return { ...current, threads: mergeThreads(retained, admitted) };
      });
      setThreadCursorByBucket((current) => mode === "merge" && typeof current[key] === "string"
        ? current
        : { ...current, [key]: page.nextCursor ?? null });
      return admitted;
    };

    // Only the authoritative first page has compatible replacement semantics.
    // Revalidation merges and cursor pages answer different questions and must
    // keep their own request ordering.
    if (before !== undefined || mode !== "replace") return read();
    const inFlight = bucketReadsRef.current.get(key);
    if (inFlight !== undefined) return inFlight;
    let request!: Promise<readonly ThreadSummary[]>;
    request = read().finally(() => {
      if (bucketReadsRef.current.get(key) === request) bucketReadsRef.current.delete(key);
    });
    bucketReadsRef.current.set(key, request);
    return request;
  }, [reconcileCronRevision]);

  const hasBootstrap = bootstrap !== null;
  useEffect(() => {
    // `loading` is still true until the first bootstrap has been applied or has
    // failed; fetching before then races the answer that seeds this bucket.
    //
    // A bootstrap that FAILED no longer leaves nothing behind -- the device may
    // have seeded a projection, and `hasBootstrap` is then true -- so the guard
    // that used to be implicit is explicit: a page request into the server that
    // just refused the snapshot is one more failure to show for nothing. The
    // operator's retry, or the next successful refresh, is what fills the
    // sidebar.
    if (selectedAgentId === null || loading || !hasBootstrap || error !== null) return;
    // Already delivered by a bootstrap -- see `seededBucketsRef`.
    if (seededBucketsRef.current.has(threadBucketKey(selectedAgentId, showArchived))) return;
    const generation = operatorSelectionGeneration;
    const request = selectionRequestRef.current;
    void loadThreadBucket(selectedAgentId, showArchived).then((page) => {
      if (operatorSelectionRef.current === generation
        && selectedAgentRef.current === selectedAgentId) {
        const failure = threadListFailureRef.current;
        if (failure?.generation === generation
          && failure.sourceId === selectedAgentId
          && failure.archived === showArchived) {
          setThreadListFailure(null);
          clearThreadListActionError(failure);
        }
      }
      // A bootstrap carries ONE bucket, so switching agents lands on rows this
      // tab has never held: `selectAgent` resolves the conversation to open
      // from what it holds and finds nothing, and this page is the first thing
      // there is to resolve from. Only when nothing is selected -- an operator
      // choice, a deep link and a restored selection all make this false, and
      // none of them is this effect's to overrule -- and never on the archive
      // shelf, which has never moved the selection.
      if (showArchived
        || operatorSelectionRef.current !== generation
        || selectedAgentRef.current !== selectedAgentId
        || selectedThreadRef.current !== null) return;
      const persistedId = readPersistedThreadIds()[selectedAgentId];
      const next = page.find((item) => item.id === persistedId && !item.archivedAt)
        ?? [...page].filter((item) => !item.archivedAt).sort(byMostRecent)[0];
      if (next === undefined) {
        if (selectionRequestRef.current === request) setSelectionRequest(null);
        return;
      }
      restoredSelectionRef.current = null;
      selectedThreadRef.current = next.id;
      setSelectedThreadId(next.id);
      const transcriptCached = threadCacheRef.current.get(next.id) !== undefined;
      setDetailLoading(!transcriptCached);
      // The page resolves WHICH conversation this navigation means, but an
      // uncached transcript is still part of the same operator selection. Keep
      // its exact request until loadThread can settle success, 404, or failure.
      // A cached transcript is already on screen and needs no such ownership.
      if (transcriptCached && selectionRequestRef.current === request) {
        setSelectionRequest(null);
      }
      persistThreadId(selectedAgentId, next.id);
      updateThreadRoute(next);
    }).catch((loadError: unknown) => {
      if (operatorSelectionRef.current !== generation
        || selectedAgentRef.current !== selectedAgentId) return;
      const ownsDestination = request?.kind === "bucket"
        && request.generation === generation
        && request.sourceId === selectedAgentId
        && selectionRequestRef.current === request;
      if (ownsDestination && failOwnedSelection(request, loadError)) return;
      const message = errorMessage(loadError);
      const failure = {
        generation,
        sourceId: selectedAgentId,
        archived: showArchived,
        message,
      } satisfies ThreadListFailure;
      setThreadListFailure(failure);
      setThreadListActionError(failure);
    });
  }, [
    error,
    hasBootstrap,
    clearThreadListActionError,
    failOwnedSelection,
    loadThreadBucket,
    loading,
    operatorSelectionGeneration,
    selectedAgentId,
    setSelectionRequest,
    setThreadListActionError,
    setThreadListFailure,
    showArchived,
    threadListRetryRevision,
  ]);

  /**
   * The conversation on screen is gone: a read of it was answered "not found".
   *
   * The same repair the `thread.changed` removal arm makes for a conversation
   * this tab holds no row for -- clear the selection, say so, and drop the
   * stored id, which is what otherwise resolves the dead conversation again on
   * every single load.
   */
  const closeMissingThread = useCallback((threadId: string) => {
    selectedThreadRef.current = null;
    setSelectedThreadId(null);
    threadCacheRef.current.evict(threadId);
    // The server has answered "not found" about this exact conversation, which
    // is a fact and not an inference from what this tab still holds -- so the
    // device is told outright rather than left to a flush that only sweeps rows
    // this instance wrote.
    unreadRef.current.forget([threadId]);
    void persistenceRef.current?.forget([threadId]).catch(() => undefined);
    setDetail(null);
    const sourceId = selectedAgentRef.current;
    if (sourceId !== null && readPersistedThreadIds()[sourceId] === threadId) {
      persistThreadId(sourceId, null);
    }
    setActionError("This conversation was deleted.");
  }, []);

  /**
   * A restored conversation the server says is archived, while this tab is
   * showing the active view.
   *
   * Archiving one HERE moves the selection to the next active row and repoints
   * the stored id -- see `archiveThread` -- so one found archived is treated
   * the same way rather than opened where the sidebar cannot list it and the
   * archive toggle says nothing about it.
   */
  const leaveRestoredArchivedThread = useCallback((thread: ThreadSummary): boolean => {
    // Only while this is still the conversation on screen. A read of a restored
    // selection can answer long after the operator has created, archived,
    // unarchived or simply opened something else, and a repair applied blind
    // then moves them off what they are actually looking at.
    if (selectedThreadRef.current !== thread.id) return false;
    // Never the conversation being left, however stale the row holding it says
    // it is -- the same exclusion `archiveThread` makes.
    const replacement = [...threadsRef.current]
      .filter((item) => item.sourceId === thread.sourceId && !item.archivedAt && item.id !== thread.id)
      .sort(byMostRecent)[0];
    installReplacementSelection(replacement, operatorSelectionRef.current);
    persistThreadId(thread.sourceId, replacement?.id ?? null);
    return true;
  }, [installReplacementSelection]);

  /** Bring an existing listing row to the selected cache's safe projection. */
  const reconcileSelectedListing = useCallback((entry: ThreadCacheEntry) => {
    setBootstrap((current) => {
      if (current === null) return current;
      const index = current.threads.findIndex((thread) => thread.id === entry.thread.id);
      if (index < 0) return current;
      const held = current.threads[index];
      if (held === undefined) return current;
      const reconciled = newerProjection(held, entry.thread);
      if (reconciled === held) return current;
      const threads = [...current.threads];
      threads[index] = reconciled;
      threads.sort(byMostRecent);
      return { ...current, threads };
    });
  }, []);

  /**
   * Apply a 304 to the conversation it was asked about.
   *
   * Nothing in the cache is replaced -- every message comes back by reference
   * -- and only the suspicion is answered. A synchronization repair may then
   * project that confirmed cache summary into the existing listing row.
   */
  const confirmConversation = useCallback((
    threadId: string,
    issuedAt: number,
    reconcileListing = false,
  ) => {
    const cache = threadCacheRef.current;
    cache.confirmFresh(threadId, issuedAt);
    // `confirmFresh` deliberately does not announce a commit -- a reconnect
    // answering eight conditional reads must not rewrite eight rows -- so what
    // the store derives from the held set is recomputed here. A 304 is what
    // turns a restored entry into a confirmed one.
    noteHeldRunStateRef.current();
    const entry = cache.get(threadId);
    if (entry?.stale === true && selectedThreadRef.current === threadId) {
      scheduleRefreshRef.current({ detail: true });
      return;
    }
    if (reconcileListing && entry !== undefined) reconcileSelectedListing(entry);
  }, [reconcileSelectedListing]);

  const noteManualCompactionResult = useCallback((threadId: string, messages: readonly WebMessage[]) => {
    const results = messages.flatMap(manualCompactionResults);
    if (!results.some(result => compactionOrderRef.current.clear(threadId, result.at, result.operationId))) return;
    const held = threadCacheRef.current.get(threadId);
    if (held !== undefined && threadCacheRef.current.patchThread(threadId,
      compactionOrderRef.current.overlay(held.thread))) publishDetail(threadId);
    setBootstrap((current) => current === null ? current : { ...current,
      threads: current.threads.map((row) => row.id === threadId
        ? compactionOrderRef.current.overlay(row) : row),
    });
  }, [publishDetail]);

  /**
   * Apply one admitted read of the selected conversation.
   *
   * Opening reads update the cache and detail only. Synchronization repairs
   * additionally update an existing listing row, but only when no event
   * overtook the request; that keeps the listing and detail aligned without
   * reintroducing an equal-revision run-state rollback.
   */
  const applySelectedThreadDetail = useCallback((
    next: ReadThreadDetail,
    observedAt: number,
    reconcileListing: boolean,
    compactionStamp: number,
  ) => {
    if (selectedThreadRef.current !== next.thread.id) return;
    noteManualCompactionResult(next.thread.id, next.messages);
    const entry = threadCacheRef.current.upsertFull({ ...next,
      thread: compactionOrderRef.current.accept(next.thread, compactionStamp) }, {
      reset: true,
      issuedAt: observedAt,
      ...(next.etag === undefined ? {} : { etag: next.etag }),
    });
    publishDetail(next.thread.id);
    if (entry?.stale === true) {
      scheduleRefreshRef.current({ detail: true });
      return;
    }
    if (!reconcileListing || entry === undefined) return;
    reconcileSelectedListing(entry);
  }, [noteManualCompactionResult, publishDetail, reconcileSelectedListing]);

  /**
   * Read one conversation in full and put it into the cache.
   *
   * `cold` is whether the operator is looking at an empty pane while this runs.
   * A conversation the cache already holds is on screen from the moment it is
   * selected, and a revalidation behind it is not something to show a spinner
   * for -- that spinner replaced a transcript the tab already had.
   */
  const loadThread = useCallback(async (
    threadId: string,
    signal: AbortSignal,
    cold: boolean,
    generation: number,
    request: SelectionRequest | null,
  ) => {
    const ownsSelection = () => operatorSelectionRef.current === generation
      && selectedThreadRef.current === threadId;
    if (cold && ownsSelection()) setDetailLoading(true);
    try {
      const issuedAt = removedThreadsRef.current.epoch();
      // The cache's own clock, quoted the same way: anything observed while
      // this read is on the wire is something it cannot have seen.
      const observedAt = threadCacheRef.current.clock();
      const compactionStamp = compactionOrderRef.current.issue();
      // CONDITIONAL when this tab already holds a copy and a validator for it.
      // Reopening a conversation a gap made suspect is the ordinary case now --
      // a gap stales everything held -- and the server answers most of them
      // with a status line. A restored selection is read unconditionally on
      // purpose: this read is the only thing that can say the conversation was
      // deleted or archived elsewhere, and a 304 about a summary from this same
      // session is not that evidence.
      const held = cold || restoredSelectionRef.current === threadId
        ? undefined
        : threadCacheRef.current.get(threadId)?.etag;
      const next = await boundedRequest(
        (deadline) => readConversation(threadId, held, anySignal(signal, deadline)),
        THREAD_READ_TIMEOUT_MS,
      );
      if (!ownsSelection()) return;
      if (next === NOT_MODIFIED) {
        // What is on screen IS the server's, and nothing is replaced.
        confirmConversation(threadId, observedAt);
        return;
      }
      // Admitted like any other projection, so a tombstone RECORDS it rather
      // than dropping it: a detail read is routinely the newest thing this tab
      // has seen about a conversation, and a failed delete has to hand that
      // back rather than a staler listing.
      if (!admitThread(removedThreadsRef.current, next.thread, issuedAt)) return;
      // This read is what confirms a RESTORED selection -- nothing else does.
      if (restoredSelectionRef.current === threadId) {
        restoredSelectionRef.current = null;
        if (next.thread.archivedAt !== null
          && !showArchivedRef.current
          && leaveRestoredArchivedThread(next.thread)) return;
      }
      // A WINDOW read: it carries the newest page of the transcript, so the
      // pages this tab walked back to survive it and anything inside the window
      // it no longer carries was deleted. See `mergeMessages`.
      applySelectedThreadDetail(next, observedAt, false, compactionStamp);
    } catch (loadError) {
      if (signal.aborted || !ownsSelection()) return;
      if (loadError instanceof ApiError
        && loadError.status === 404
        && ownsSelection()) {
        if (request !== null && selectionRequestRef.current === request) {
          setSelectionRequest(null);
        }
        setDetailLoading(false);
        restoredSelectionRef.current = null;
        closeMissingThread(threadId);
        return;
      }
      if (!failOwnedSelection(request, loadError)) setActionError(errorMessage(loadError));
    } finally {
      if (!ownsSelection()) return;
      if (request !== null && selectionRequestRef.current === request) setSelectionRequest(null);
      setDetailLoading(false);
    }
  }, [
    applySelectedThreadDetail,
    closeMissingThread,
    confirmConversation,
    failOwnedSelection,
    leaveRestoredArchivedThread,
    setSelectionRequest,
  ]);

  useEffect(() => {
    const cache = threadCacheRef.current;
    cache.setSelected(selectedThreadId);
    if (!selectedThreadId) {
      setDetail(null);
      setDetailLoading(false);
      return;
    }
    const entry = cache.get(selectedThreadId);
    if (entry !== undefined) {
      // Already held: the transcript is on screen this render, with no request
      // and no empty pane. Leaving a conversation and coming back is what the
      // cache is for, and it is what used to cost a full read every time.
      publishDetail(selectedThreadId);
      setDetailLoading(false);
    } else {
      setDetail(null);
    }
    // A RESTORED selection is one the operator did not make and one bucket page
    // could not confirm -- see `restoredSelectionRef` -- and the read is the
    // only thing that can say the conversation was deleted or archived
    // elsewhere. A cached copy of it is not that evidence.
    if (entry !== undefined
      && !entry.stale
      && restoredSelectionRef.current !== selectedThreadId) return;
    // `selectThread` opened a conversation the sidebar does not list and is
    // reading it itself. Only that read can name the
    // agent, merge the row into the listing and follow a redirect, so this one
    // would be the second copy of the same transcript.
    const selectionRequest = selectionRequestRef.current;
    if (selectionRequest?.kind === "thread"
      && selectionRequest.direct
      && selectionRequest.threadId === selectedThreadId) return;
    const controller = new AbortController();
    const ownedDetailRequest = selectionRequest?.kind === "thread"
      && !selectionRequest.direct
      && selectionRequest.threadId === selectedThreadId
      ? selectionRequest
      : selectionRequest?.kind === "bucket"
        && selectionRequest.sourceId === selectedAgentRef.current
        ? selectionRequest
        : null;
    void loadThread(
      selectedThreadId,
      controller.signal,
      entry === undefined,
      operatorSelectionGeneration,
      ownedDetailRequest,
    );
    return () => controller.abort();
  }, [loadThread, operatorSelectionGeneration, publishDetail, selectedThreadId]);

  /**
   * One refresh, fetching exactly what the events behind it invalidated.
   *
   * The scope is claimed and cleared before the first `await`, so an event that
   * arrives while this runs accumulates a NEW scope rather than being answered
   * by a request that went out before it.
   */
  const refreshNow = useCallback(async () => {
    if (refreshInFlightRef.current) {
      refreshQueuedRef.current = true;
      return;
    }
    const scope = refreshScopeRef.current;
    if (!scope.bootstrap && !scope.detail) return;
    refreshScopeRef.current = NOTHING_TO_REFRESH;
    refreshInFlightRef.current = true;
    let selectedForRefresh: string | null = null;
    try {
      const issuedAt = removedThreadsRef.current.epoch();
      const observedAt = threadCacheRef.current.clock();
      const compactionStamp = compactionOrderRef.current.issue();
      selectedForRefresh = scope.detail ? selectedThreadRef.current : null;
      const refreshThreadId = selectedForRefresh;
      const bucket = bootstrapScope();
      const projectionSeq = ++activeThreadsSeqRef.current;
      // CONDITIONAL, exactly as `loadThread` and the gap resync are: this is
      // the path a beaten 304 schedules its follow-up on, and an ordinary
      // switch to a conversation kept across a gap reaches it, so an
      // unconditional read here put a whole transcript back on the wire for a
      // conversation that had usually not moved at all.
      const heldEtag = refreshThreadId === null
        ? undefined
        : threadCacheRef.current.get(refreshThreadId)?.etag;
      const observedTags = tagsByAgentRef.current;
      const observedProjects = projectsByAgentRef.current;
      const issueSeq = scope.bootstrap ? ++bootstrapIssueSeqRef.current : 0;
      const [nextBootstrap, nextDetail] = await Promise.all([
        scope.bootstrap
          ? boundedRequest((signal) => api.bootstrap(signal, bucket), THREAD_READ_TIMEOUT_MS)
          : Promise.resolve(null),
        refreshThreadId
          ? boundedRequest(
              (signal) => readConversation(refreshThreadId, heldEtag, signal),
              THREAD_READ_TIMEOUT_MS,
            )
          : Promise.resolve(null),
      ]);
      if (nextBootstrap !== null) {
        applyBootstrap(nextBootstrap, issuedAt, bucket.archived === true, observedProjects, observedTags, compactionStamp, issueSeq);
        acceptActiveThreads(nextBootstrap.activeThreads, projectionSeq, compactionStamp);
      }
      if (nextDetail === NOT_MODIFIED) {
        if (selectedForRefresh !== null) {
          confirmConversation(selectedForRefresh, observedAt, !scope.bootstrap);
        }
      } else if (
        nextDetail
        && admitThread(removedThreadsRef.current, nextDetail.thread, issuedAt)
        && selectedThreadRef.current === nextDetail.thread.id
      ) {
        // A detail read paired with a bootstrap cannot order its summary
        // against that snapshot, so only a detail-only synchronization repair
        // may reconcile the existing listing row too.
        applySelectedThreadDetail(nextDetail, observedAt, !scope.bootstrap, compactionStamp);
      }
    } catch (refreshError) {
      if (refreshError instanceof ApiError
        && refreshError.status === 404
        && selectedForRefresh !== null
        && selectedThreadRef.current === selectedForRefresh) {
        restoredSelectionRef.current = null;
        closeMissingThread(selectedForRefresh);
        return;
      }
      if (scope.retryDetailOnFailure
        && !scope.bootstrap
        && selectedForRefresh !== null
        && selectedThreadRef.current === selectedForRefresh
        && threadCacheRef.current.get(selectedForRefresh) !== undefined) {
        // The old dedicated gap reader kept one recovery attempt silent while
        // the network was coming back. Re-queue without the retry bit so a
        // second failure is surfaced and this can never become a loop.
        scheduleRefreshRef.current({ detail: true });
        return;
      }
      setActionError(errorMessage(refreshError));
    } finally {
      refreshInFlightRef.current = false;
      if (refreshQueuedRef.current) {
        refreshQueuedRef.current = false;
        scheduleRefreshRef.current({});
      }
    }
  }, [
    acceptActiveThreads,
    applyBootstrap,
    applySelectedThreadDetail,
    bootstrapScope,
    closeMissingThread,
    confirmConversation,
  ]);

  const scheduleRefresh = useCallback((scope: Partial<RefreshScope>) => {
    // A refresh that settles after the tree is gone re-queues through the
    // scope above, and a torn-down console has no business putting another
    // request on the wire. The stream effect's cleanup clears the timer that is
    // pending AT teardown; this is the one that would be armed after it.
    if (!mountedRef.current) return;
    refreshScopeRef.current = {
      bootstrap: refreshScopeRef.current.bootstrap || scope.bootstrap === true,
      detail: refreshScopeRef.current.detail || scope.detail === true,
      retryDetailOnFailure: refreshScopeRef.current.retryDetailOnFailure
        || scope.retryDetailOnFailure === true,
    };
    if (refreshInFlightRef.current) {
      refreshQueuedRef.current = true;
      return;
    }
    if (refreshTimerRef.current !== null) return;
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      void refreshNow();
    }, currentDataMode() === "lean" ? LEAN_REFRESH_DEBOUNCE_MS : REFRESH_DEBOUNCE_MS);
  }, [refreshNow]);
  // Assigned during render: `refreshNow` re-queues through this ref, and an
  // effect would leave it pointing at the previous commit's closure.
  scheduleRefreshRef.current = scheduleRefresh;

  /** Spend the first-ready obligation only against a server-confirmed view. */
  const dischargeInitialStreamSync = useCallback(() => {
    if (!initialStreamSyncOwedRef.current || !hasServerSnapshotRef.current) return;
    initialStreamSyncOwedRef.current = false;
    const threadId = selectedThreadRef.current;
    if (threadId === null) return;
    // This also fences an opening read that went out before the subscription
    // existed. The bounded refresh below is issued afterwards and therefore
    // can authoritatively close the snapshot/SSE gap.
    threadCacheRef.current.markStale(threadId);
    scheduleRefresh({ detail: true });
  }, [scheduleRefresh]);
  // Assigned during render because `applyBootstrap` is declared before this
  // callback and may settle in the same task as the first stream frame.
  dischargeInitialStreamSyncRef.current = dischargeInitialStreamSync;

  /**
   * Everything this tab knows is stale: the listing, the selection it resolves
   * to, and the open conversation. Reserved for the cases where the console
   * genuinely cannot say what changed -- a reconnect, coming back online, a
   * delete whose outcome could not be established.
   */
  const queueRefresh = useCallback(
    () => {
      // The refresh re-reads the OPEN conversation. Every other one this tab is
      // keeping missed the same window and has nothing to say it is current, so
      // opening one has to pay for a read rather than show what it held.
      threadCacheRef.current.markAllStale();
      scheduleRefresh({ bootstrap: true, detail: true });
    },
    [scheduleRefresh],
  );

  /** Only the open conversation's messages. */
  const refreshSelectedThread = useCallback(
    () => { scheduleRefresh({ detail: true }); },
    [scheduleRefresh],
  );

  /** Only the agent list and the listing that comes with it. */
  const loadAgents = useCallback(
    () => { scheduleRefresh({ bootstrap: true }); },
    [scheduleRefresh],
  );

  const rememberUnlistedThread = useCallback((key: string) => {
    const remembered = unlistedThreadsRef.current;
    // Re-inserted so a repeat sighting counts as recent. Insertion order is
    // chronological, so the oldest entry is always the first one out.
    remembered.delete(key);
    remembered.add(key);
    while (remembered.size > UNLISTED_THREAD_MEMORY) {
      const oldest = remembered.values().next().value;
      if (oldest === undefined) break;
      remembered.delete(oldest);
    }
  }, []);

  /**
   * Re-read the selected bucket for the events that carry no summary and name
   * a conversation this tab does not hold. Its own, slower debounce -- see
   * {@link THREAD_LIST_REVALIDATE_DEBOUNCE_MS} -- and a MERGE, so answering
   * one cannot truncate the sidebar the operator is looking at.
   *
   * `threadId` is what the revalidation is being asked about. Anything the page
   * does not surface is not in THAT BUCKET -- most often because it belongs to
   * another agent, which these events do not name -- and is remembered against
   * the bucket that answered, so the next event about it costs nothing there
   * and still costs a page everywhere else. See {@link UNLISTED_THREAD_MEMORY}
   * and {@link unlistedThreadKey}.
   */
  const revalidateBucket = useCallback((threadId?: string) => {
    if (threadId !== undefined) pendingRevalidationRef.current.add(threadId);
    if (threadListTimerRef.current !== null) return;
    threadListTimerRef.current = window.setTimeout(() => {
      threadListTimerRef.current = null;
      const sourceId = selectedAgentRef.current;
      const archived = showArchivedRef.current;
      const asked = [...pendingRevalidationRef.current];
      pendingRevalidationRef.current.clear();
      if (sourceId === null) return;
      void loadThreadBucket(sourceId, archived, undefined, "merge")
        .then((surfaced) => {
          const listed = new Set(surfaced.map((thread) => thread.id));
          for (const id of asked) {
            if (!listed.has(id)) rememberUnlistedThread(unlistedThreadKey(sourceId, archived, id));
          }
        })
        .catch((loadError: unknown) => {
          setActionError(errorMessage(loadError));
        });
    }, THREAD_LIST_REVALIDATE_DEBOUNCE_MS);
  }, [loadThreadBucket, rememberUnlistedThread]);

  /**
   * A `ready` with a gap behind it.
   *
   * The events that would have told this tab what changed are exactly the ones
   * the gap lost, so NOTHING it is keeping can say it is current -- and there
   * is no cheaper evidence available. A listing summary cannot stand in for it:
   * `writeMessageParts` moves a transcript without touching the conversation
   * row at all (every mid-turn flush), so a page that reports
   * an unchanged summary is silent about writes the console actually missed.
   *
   * So: everything held is suspect, and each conversation pays when it is
   * OPENED -- one conditional GET, which is a 304 whenever nothing moved. The
   * open one is revalidated now, the sidebar is refreshed with one merge page,
   * and the snapshot is bought only when there is none. That is still far short
   * of the full bootstrap AND full conversation read a reconnect used to cost.
   */
  const resyncAfterGap = useCallback(() => {
    // The mount load failed or was never made, so there is no projection for
    // anything else here to refine.
    if (!hasBootstrapRef.current) {
      loadAgents();
      return;
    }
    // Before the reads below, so their own `clock()` is quoted afterwards and a
    // 304 can clear the suspicion this just raised.
    threadCacheRef.current.markAllStale();
    if (staleBucketRef.current) {
      staleBucketRef.current = false;
      revalidateBucket();
    }
    const threadId = selectedThreadRef.current;
    if (threadId === null) return;
    // Also observes an unheld selection, making a cold read already on the wire
    // land stale and go round once more rather than settling before the gap.
    // For a held entry this is the claim that it is not current until a 200 or
    // 304 answers; `confirmFresh` clears it after the latter.
    threadCacheRef.current.markStale(threadId);
    // The same single-flight queue pays the initial synchronization debt and
    // every later gap. A reconnect during an active repair therefore records
    // at most one trailing read instead of opening a parallel request.
    scheduleRefreshRef.current({ detail: true, retryDetailOnFailure: true });
  }, [loadAgents, revalidateBucket]);

  /**
   * Apply the run state a `turn.changed` already carries.
   *
   * Patches rows that are already listed and the open conversation; it never
   * inserts, so a tombstoned conversation cannot come back through it.
   */
  const patchRunState = useCallback((threadId: string, runState: RunState) => {
    setBootstrap((current) => current === null
      || !current.threads.some((item) => item.id === threadId)
      ? current
      : {
          ...current,
          threads: current.threads.map((item) =>
            item.id === threadId ? { ...item, runState } : item),
        });
    // On the CACHED entry, not just the one on screen: a conversation the
    // operator switched away from keeps the run state its event carried, so
    // coming back to it shows what is running there without a read.
    if (threadCacheRef.current.patchRunState(threadId, runState)) publishDetail(threadId);
    // And on the fleet listing, which is neither: it can be holding a card for
    // a conversation no page lists and no transcript is kept for.
    patchActiveThreadRun(threadId, runState);
  }, [patchActiveThreadRun, publishDetail]);

  /**
   * Re-read ONE message, because the console cannot say what it now holds.
   *
   * The answer to every gap: a delta whose base is not the version held, a
   * `message.changed` naming a message this tab already has, a replay these
   * parts cannot mean. Four assistant-row write paths -- notification
   * reconciliation, cron-run reconciliation, the process-job card,
   * activity -- bump a message's version with NO delta and arrive as a hint, so
   * the mismatch is the ordinary, intended signal rather than an error.
   *
   * One read per (conversation, message) at a time. A turn rewrites its message
   * every ~50 ms, so a copy that has fallen behind sees a gap on every frame
   * until this answers; without the join, one missed write would buy a request
   * per frame for the rest of the turn.
   */
  const repairMessage = useCallback((
    threadId: string,
    messageId: string,
    /** The version the caller knows about, when it knows one. */
    wantedSeq?: number,
  ): Promise<void> => {
    const key = `${threadId}\u0000${messageId}`;
    const running = messageRepairsRef.current.get(key);
    if (running !== undefined) {
      // JOINED, but not swallowed. The read already on the wire was issued
      // before this version was known, so its answer may not carry it; record
      // what is now wanted and let the read that lands decide whether it has
      // to go again.
      if (wantedSeq === undefined) running.dirty = true;
      else running.wantedSeq = Math.max(running.wantedSeq, wantedSeq);
      return running.promise;
    }
    const pending: MessageRepair = {
      promise: Promise.resolve(),
      wantedSeq: wantedSeq ?? Number.NEGATIVE_INFINITY,
      dirty: wantedSeq === undefined,
    };
    pending.promise = (async () => {
      try {
        // Each round answers everything observed BEFORE it went out, so the
        // wants are cleared here and anything recorded during the read is what
        // sends it round again.
        for (;;) {
          pending.dirty = false;
          pending.wantedSeq = Number.NEGATIVE_INFINITY;
          const issuedAt = threadCacheRef.current.clock();
          const message = await boundedRequest(
            (signal) => api.message(threadId, messageId, signal),
            THREAD_READ_TIMEOUT_MS,
          );
          const cache = threadCacheRef.current;
          if (!cache.accepts(threadId, issuedAt)) return;
          if (cache.get(threadId) === undefined) {
            // The conversation was evicted or removed while this was out, so
            // there is nowhere for the answer to land -- `upsertMessage` would
            // return false and the request would have been spent for nothing.
            //
            // The observation is recorded for the reads that CANNOT see it any
            // other way: one already on the wire for this conversation quotes a
            // clock from before it and so lands stale. It does nothing for a
            // read issued afterwards, which quotes a later clock and lands
            // fresh -- and needs to, because opening a conversation this tab no
            // longer holds is a cold read either way.
            cache.markStale(threadId);
            return;
          }
          noteManualCompactionResult(threadId, [message]);
          if (cache.upsertMessage(threadId, message)) publishDetail(threadId);
          const landedSeq = message.seq ?? Number.NEGATIVE_INFINITY;
          if (!pending.dirty && pending.wantedSeq <= landedSeq) return;
        }
      } catch {
        // The message read failed, so this conversation's transcript is not
        // what this tab is showing -- and saying nothing would leave a stale
        // one on screen looking settled. The whole-conversation read is the
        // fallback, and it is the very thing the delta stream exists to avoid,
        // so it is reached only when the cheap repair could not answer.
        // Nothing is put in front of the operator. A message that has been
        // DELETED answers 404 here, which is not a fault, and a frame of a
        // running turn is not something they can act on either way -- the
        // conversation read above is what settles both.
        threadCacheRef.current.markStale(threadId);
        if (threadId === selectedThreadRef.current) refreshSelectedThread();
      } finally {
        if (messageRepairsRef.current.get(key) === pending) messageRepairsRef.current.delete(key);
      }
    })();
    messageRepairsRef.current.set(key, pending);
    return pending.promise;
  }, [noteManualCompactionResult, publishDetail, refreshSelectedThread]);

  /**
   * Publishes what the batched deltas have already written into the cache.
   *
   * Idempotent and safe to call from either end -- the tick, or the write that
   * ends a turn -- so a finish can never be drawn behind a pending tick.
   */
  const flushDeltaPublishes = useCallback(() => {
    const pending = deltaPublishRef.current;
    if (pending.timer !== null) {
      window.clearTimeout(pending.timer);
      pending.timer = null;
    }
    if (pending.threads.size === 0) return;
    const threads = [...pending.threads];
    pending.threads.clear();
    for (const id of threads) publishDetail(id);
  }, [publishDetail]);

  /**
   * One persisted parts write, applied rather than asked about.
   *
   * The whole point of the delta stream: a streamed answer costs its own text
   * and nothing else. Anything this cannot apply for certain re-reads the ONE
   * message -- never the conversation, and never a guess.
   */
  /**
   * Records that the stream moved a transcript, for the pollers to give way to.
   *
   * Only where something actually MOVED: a delta this tab could not apply, or a
   * hint for a conversation it does not hold, tells a poller nothing.
   */
  const noteTranscriptWrite = useCallback((threadId: string) => {
    transcriptWriteRef.current = { threadId, at: Date.now() };
  }, []);

  const transcriptMovedAt = useCallback((threadId: string): number => {
    const write = transcriptWriteRef.current;
    return write?.threadId === threadId ? write.at : 0;
  }, []);

  const applyMessageDeltaEvent = useCallback((threadId: string, delta: MessageDelta) => {
    const cache = threadCacheRef.current;
    if (threadId !== selectedThreadRef.current) {
      // The stream only sends deltas for the conversation a connection names,
      // so this is a downgrade or a subscription that has not caught up. Either
      // way the transcript is not on screen: remember that it moved and read it
      // when the operator opens it.
      cache.markStale(threadId);
      return;
    }
    switch (cache.applyDelta(threadId, delta)) {
      case "applied": {
        noteTranscriptWrite(threadId);
        // The cache is already written, in order. What is batched is only when
        // the operator's screen is redrawn -- and only for a turn still running,
        // because a turn that has FINISHED must read as finished at once.
        if (currentDataMode() !== "lean" || delta.status !== "running") {
          flushDeltaPublishes();
          publishDetail(threadId);
          return;
        }
        const pending = deltaPublishRef.current;
        pending.threads.add(threadId);
        pending.timer ??= window.setTimeout(() => {
          pending.timer = null;
          flushDeltaPublishes();
        }, LEAN_DELTA_BATCH_MS);
        return;
      }
      // Already at or past the version this produces: applying it again would
      // walk the transcript backwards, and reading for it would buy a request
      // for a write this tab already has.
      case "stale":
        return;
      case "unheld":
        // Nothing to apply it to and nowhere for a message read to LAND -- the
        // cold read of this conversation is on the wire, or is about to be.
        // Spending a request here bought an answer `upsertMessage` then dropped
        // on the floor; the observation is what makes that conversation read
        // land stale and read once more instead.
        cache.markStale(threadId);
        return;
      default:
        void repairMessage(threadId, delta.messageId, delta.seq);
    }
  }, [flushDeltaPublishes, noteTranscriptWrite, publishDetail, repairMessage]);

  // The newest agent-access projection per thread and turn is kept in
  // `agent-access.ts` for every reader; a newer one re-renders them. Only an
  // admitted snapshot is noted, so a removed conversation never comes back.
  const [agentAccessTick, setAgentAccessTick] = useState(0);
  const applyThreadUpdate = useCallback((incoming: ThreadSummary, issuedAt: number, live = false) => {
    // A response can outlive the conversation it describes: the migration's
    // read, an optimistic rollback, any write already in flight when the
    // operator deleted the thread. `mergeThreads` would re-add it, so the
    // sidebar showed a conversation the server had already destroyed.
    //
    // `issuedAt` is the admission epoch the producing request went out under.
    // A LOCAL decision -- an optimistic edit, a rollback, the repair a refused
    // delete owes -- is being made now and quotes the current epoch.
    if (!admitThread(removedThreadsRef.current, incoming, issuedAt)) return;
    if (noteAgentAccess(incoming)) setAgentAccessTick(value => value + 1);
    const nextThread = live ? compactionOrderRef.current.accept(incoming) : compactionOrderRef.current.overlay(incoming);
    const held = threadCacheRef.current.get(nextThread.id);
    const membershipChanged = held !== undefined && nextThread.revision >= held.thread.revision
      && held.thread.projectId !== nextThread.projectId;
    if (membershipChanged) {
      threadCacheRef.current.markStale(nextThread.id);
      if (nextThread.id === selectedThreadRef.current) scheduleRefreshRef.current({ detail: true, retryDetailOnFailure: true });
    }
    reconcileCronRevision(nextThread);
    setBootstrap((current) =>
      current ? { ...current, threads: mergeThreads(current.threads, [nextThread]) } : current,
    );
    if (threadCacheRef.current.patchThread(nextThread.id, nextThread)) {
      publishDetail(nextThread.id);
    }
  }, [publishDetail, reconcileCronRevision]);

  /**
   * Apply one project summary carried by `projects.changed`.
   *
   * Revision-guarded like the thread listing: at an equal revision the
   * incoming summary wins, so an optimistic edit made at the revision it
   * patches still lands.
   */
  const applyTagUpdate = useCallback((tag: TagSummary) => {
    // A tombstoned deletion wins over a late event carrying the same id.
    if (removedTagsRef.current.has(tag.id)) return;
    setTagsByAgent((current) => {
      const list = current[tag.sourceId] ?? [];
      const held = list.find((item) => item.id === tag.id);
      if (held !== undefined && held.revision > tag.revision) return current;
      const next = held === undefined
        ? [...list, tag]
        : list.map((item) => item.id === tag.id ? tag : item);
      next.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      return { ...current, [tag.sourceId]: next };
    });
  }, []);

  const removeTag = useCallback((id: string) => {
    removedTagsRef.current.set(id, Date.now() + REMOVED_THREAD_TTL_MS);
    setTagsByAgent((current) => Object.fromEntries(Object.entries(current).map(([sourceId, tags]) =>
      [sourceId, tags.filter((tag) => tag.id !== id)])));
  }, []);

  const applyProjectUpdate = useCallback((project: ProjectSummary) => {
    // A tombstoned deletion wins over a late event carrying the same id.
    if (removedProjectsRef.current.has(project.id)) return;
    setProjectsByAgent((current) => {
      const list = current[project.sourceId] ?? [];
      const held = list.find((item) => item.id === project.id);
      if (held !== undefined && held.revision > project.revision) return current;
      const next = held === undefined
        ? [...list, project]
        : list.map((item) => item.id === project.id ? project : item);
      next.sort(byProjectRecent);
      return { ...current, [project.sourceId]: next };
    });
  }, []);

  /** Drop one removed project everywhere and close its page when it is open. */
  const removeProject = useCallback((projectId: string) => {
    removedProjectsRef.current.set(projectId, Date.now() + REMOVED_THREAD_TTL_MS);
    setProjectsByAgent((current) => {
      let changed = false;
      const next: Record<string, readonly ProjectSummary[]> = {};
      for (const [sourceId, list] of Object.entries(current)) {
        if (list.some((project) => project.id === projectId)) {
          changed = true;
          next[sourceId] = list.filter((project) => project.id !== projectId);
        } else {
          next[sourceId] = list;
        }
      }
      return changed ? next : current;
    });
    if (openProjectIdRef.current === projectId) {
      openProjectIdRef.current = null;
      setOpenProjectId(null);
      setProjectMemberState(EMPTY_PROJECT_MEMBERS);
      setProjectMembersCursor(null);
      setProjectMembersError(null);
    }
  }, []);

  /**
   * Keep the open member page truthful from the thread events the server
   * already emits for membership changes: adopt fresh rows, drop rows that
   * archived or moved to another project, and admit rows that just joined the
   * open project.
   *
   * ONE updater over the member state: membership and summaries derive from
   * the projection `newerProjection` keeps, never from the incoming one alone,
   * so a stale event cannot detach what a newer summary still attaches.
   */
  const syncProjectMember = useCallback((thread: ThreadSummary) => {
    const openId = openProjectIdRef.current;
    setProjectMemberState((current) => {
      const held = current.byId[thread.id];
      if (held === undefined) {
        if (!(openId !== null && thread.projectId === openId && thread.archivedAt === null)) return current;
        return {
          ids: [thread.id, ...current.ids],
          byId: { ...current.byId, [thread.id]: thread },
        };
      }
      const next = newerProjection(held, thread);
      if (!(openId !== null && next.projectId === openId && next.archivedAt === null)) {
        const byId = { ...current.byId };
        delete byId[thread.id];
        return { ids: current.ids.filter((id) => id !== thread.id), byId };
      }
      return {
        ids: current.ids.includes(thread.id) ? current.ids : [thread.id, ...current.ids],
        byId: next === held ? current.byId : { ...current.byId, [thread.id]: next },
      };
    });
  }, []);

  /** Forget one removed conversation on the member page as well as the listing. */
  const dropProjectMember = useCallback((threadId: string) => {
    setProjectMemberState((current) => {
      if (current.byId[threadId] === undefined && !current.ids.includes(threadId)) return current;
      const byId = { ...current.byId };
      delete byId[threadId];
      return { ids: current.ids.filter((id) => id !== threadId), byId };
    });
  }, []);

  /**
   * One agent's projects, archived included, with one flight per agent.
   *
   * A listing merges rather than replaces: every returned summary passes the
   * same revision guard as events, and tombstoned ids stay removed, so a late
   * page can neither resurrect a deleted project nor revert a newer summary.
   * Omitted rows drop only when unchanged since this request began.
   *
   * Resolves with the list so `openProjectById` can proceed in the same tick;
   * background refreshes report failures as action errors rather than throwing.
   */
  const loadTags = useCallback(async (sourceId: string): Promise<readonly TagSummary[]> => {
    const inFlight = tagReadsRef.current.get(sourceId);
    if (inFlight !== undefined) return inFlight;
    const observedTags = tagsByAgentRef.current;
    const request = boundedRequest(
      (signal) => api.listTags(sourceId, signal),
      THREAD_READ_TIMEOUT_MS,
    ).then((tags) => {
      mergeTagListing(sourceId, tags, observedTags);
      return tags;
    });
    tagReadsRef.current.set(sourceId, request);
    try {
      return await request;
    } catch (error) {
      setActionError(errorMessage(error));
      throw error;
    } finally {
      if (tagReadsRef.current.get(sourceId) === request) tagReadsRef.current.delete(sourceId);
    }
  }, [mergeTagListing]);

  const loadProjects = useCallback(async (sourceId: string): Promise<readonly ProjectSummary[]> => {
    const inFlight = projectReadsRef.current.get(sourceId);
    if (inFlight !== undefined) return inFlight;
    const observedProjects = projectsByAgentRef.current;
    const request = boundedRequest(
      (signal) => api.projects(sourceId, signal),
      THREAD_READ_TIMEOUT_MS,
    ).then((projects) => {
      mergeProjectListing(sourceId, projects, observedProjects);
      return projects;
    });
    projectReadsRef.current.set(sourceId, request);
    try {
      return await request;
    } catch (error) {
      setActionError(errorMessage(error));
      throw error;
    } finally {
      if (projectReadsRef.current.get(sourceId) === request) projectReadsRef.current.delete(sourceId);
    }
  }, [mergeProjectListing]);

  /**
   * Read one page of the open project's members.
   *
   * Member rows merge into the canonical listing (tombstone-checked, exactly
   * like every other insertion path) and into the page's own summary map, so
   * the page survives a bootstrap replacing the bucket window a member had
   * fallen outside of.
   */
  const loadProjectMembers = useCallback(async (projectId: string, reset = false): Promise<void> => {
    const project = Object.values(projectsByAgentRef.current)
      .flatMap((list) => list)
      .find((item) => item.id === projectId);
    if (project === undefined) return;
    if (reset) {
      setProjectMemberState(EMPTY_PROJECT_MEMBERS);
      setProjectMembersCursor(null);
      setProjectMembersError(null);
    }
    // Fenced like the selection requests: overlapping opens race, and the
    // loser must not write another project's ids, cursor, or loading state.
    const generation = ++projectMembersGenerationRef.current;
    setProjectMembersLoading(true);
    try {
      const before = reset ? undefined : projectMembersCursorRef.current ?? undefined;
      const compactionStamp = compactionOrderRef.current.issue();
      const issuedAt = removedThreadsRef.current.epoch();
      const page = await boundedRequest(
        (signal) => api.projectThreads(project.sourceId, projectId, before, signal, threadPageLimit()),
        THREAD_READ_TIMEOUT_MS,
      );
      if (projectMembersGenerationRef.current !== generation
        || openProjectIdRef.current !== projectId) return;
      const admitted = admitThreads(removedThreadsRef.current,
        page.threads, issuedAt).map(row => compactionOrderRef.current.accept(row, compactionStamp));
      for (const row of admitted) {
        reconcileCronRevision(row);
        threadCacheRef.current.confirmListed(row.id, row);
        applyThreadUpdate(row, issuedAt);
      }
      setProjectMemberState((current) => {
        const base = reset ? EMPTY_PROJECT_MEMBERS : current;
        const byId = { ...base.byId };
        const ids = reset ? [] as string[] : [...base.ids];
        for (const row of admitted) {
          const held = byId[row.id];
          byId[row.id] = held === undefined ? row : newerProjection(held, row);
          if (row.projectId === projectId && row.archivedAt === null && !ids.includes(row.id)) ids.push(row.id);
        }
        return { ids, byId };
      });
      projectMembersCursorRef.current = page.nextCursor ?? null;
      setProjectMembersCursor(page.nextCursor ?? null);
      setProjectMembersError(null);
    } catch (error) {
      if (projectMembersGenerationRef.current !== generation
        || openProjectIdRef.current !== projectId) return;
      setProjectMembersError(errorMessage(error));
    } finally {
      // Per active request: a superseded page must not clear the newer one's
      // loading state.
      if (projectMembersGenerationRef.current === generation) setProjectMembersLoading(false);
    }
  }, [applyThreadUpdate, reconcileCronRevision]);

  const closeProject = useCallback(() => {
    openProjectIdRef.current = null;
    setOpenProjectId(null);
    setProjectMemberState(EMPTY_PROJECT_MEMBERS);
    setProjectMembersCursor(null);
    projectMembersCursorRef.current = null;
    setProjectMembersError(null);
  }, []);

  const createTag = useCallback(async (name: string, sourceId?: string, color?: TagColor): Promise<TagSummary> => {
    const agentId = sourceId ?? selectedAgentId;
    if (agentId === null) throw new Error("Select an agent before creating a tag.");
    try {
      const tag = await boundedRequest(
        (signal) => api.createTag(agentId, { name, ...(color === undefined ? {} : { color }) }, signal),
        THREAD_WRITE_TIMEOUT_MS,
      );
      applyTagUpdate(tag);
      setActionError(null);
      return tag;
    } catch (error) {
      setActionError(errorMessage(error));
      throw error;
    }
  }, [applyTagUpdate, selectedAgentId]);

  const patchTag = useCallback(async (id: string, patch: { readonly name?: string; readonly color?: TagColor }): Promise<TagSummary> => {
    try {
      const tag = await boundedRequest((signal) => api.patchTag(id, patch, signal), THREAD_WRITE_TIMEOUT_MS);
      applyTagUpdate(tag); setActionError(null); return tag;
    } catch (error) { setActionError(errorMessage(error)); throw error; }
  }, [applyTagUpdate]);

  const deleteTag = useCallback(async (id: string): Promise<void> => {
    try {
      await boundedRequest((signal) => api.deleteTag(id, signal), THREAD_WRITE_TIMEOUT_MS);
      removeTag(id); setActionError(null);
    } catch (error) { setActionError(errorMessage(error)); throw error; }
  }, [removeTag]);

  useEffect(() => {
    if (selectedAgentId === null || loading || !hasBootstrap || error !== null) return;
    if (!loadedTagsRef.current.has(selectedAgentId)) void loadTags(selectedAgentId).catch(() => undefined);
  }, [selectedAgentId, loading, hasBootstrap, error, tagsByAgent, loadTags]);

  useEffect(() => {
    if (streamGeneration <= 1 || selectedAgentId === null || loading || !hasBootstrap || error !== null) return;
    void loadTags(selectedAgentId).catch(() => undefined);
  }, [streamGeneration, selectedAgentId, loading, hasBootstrap, error, loadTags]);

  const createProject = useCallback(async (name: string, context?: string, sourceId?: string, color?: ProjectColor): Promise<ProjectSummary> => {
    const agentId = sourceId ?? selectedAgentId;
    if (agentId === null) throw new Error("Select an agent before creating a project.");
    try {
      const project = await boundedRequest(
        (signal) => api.createProject(agentId, { name, ...(color === undefined ? {} : { color }), ...(context === undefined ? {} : { context }) }, signal),
        THREAD_WRITE_TIMEOUT_MS,
      );
      applyProjectUpdate(project);
      setActionError(null);
      return project;
    } catch (error) {
      setActionError(errorMessage(error));
      throw error;
    }
  }, [applyProjectUpdate, selectedAgentId]);

  const patchProject = useCallback(async (
    projectId: string,
    patch: { readonly name?: string; readonly context?: string; readonly archived?: boolean; readonly color?: ProjectColor },
  ): Promise<ProjectSummary> => {
    try {
      const project = await boundedRequest(
        (signal) => api.patchProject(projectId, patch, signal),
        THREAD_WRITE_TIMEOUT_MS,
      );
      applyProjectUpdate(project);
      // Archiving hides the navigation entry: an open page of it must close.
      if (project.archivedAt !== null && openProjectIdRef.current === project.id) closeProject();
      setActionError(null);
      return project;
    } catch (error) {
      setActionError(errorMessage(error));
      throw error;
    }
  }, [applyProjectUpdate, closeProject]);

  const archiveProject = useCallback(async (projectId: string): Promise<void> => {
    await patchProject(projectId, { archived: true });
  }, [patchProject]);

  const deleteProject = useCallback(async (projectId: string): Promise<void> => {
    try {
      await boundedRequest(
        (signal) => api.deleteProject(projectId, signal),
        THREAD_WRITE_TIMEOUT_MS,
      );
      // The server's detached thread summaries and removal land over SSE; apply
      // the removal locally now so the page closes without waiting for it.
      removeProject(projectId);
      setActionError(null);
    } catch (error) {
      setActionError(errorMessage(error));
      throw error;
    }
  }, [removeProject]);

  useEffect(() => {
    // The bootstrap seeds one agent's projects; every other agent lists them
    // on first selection, exactly once per tab per agent. Single-flighted, so
    // the mount burst shares one request with the bucket fill.
    if (selectedAgentId === null || loading || !hasBootstrap || error !== null) return;
    if (projectsByAgent[selectedAgentId] !== undefined) return;
    void loadProjects(selectedAgentId).catch(() => undefined);
  }, [error, hasBootstrap, loadProjects, loading, projectsByAgent, selectedAgentId]);

  useEffect(() => {
    // A rebuilt stream may have missed project events behind its gap, so the
    // selected agent's listing is re-read rather than trusted. Skipped until a
    // snapshot has landed; the mount burst above owns the first read.
    if (selectedAgentId === null || loading || !hasBootstrap || error !== null) return;
    if (streamGeneration === 0) return;
    void loadProjects(selectedAgentId).catch(() => undefined);
  }, [error, hasBootstrap, loadProjects, loading, selectedAgentId, streamGeneration]);

  /**
   * Follow the selection with the stream's subscription.
   *
   * The server fixes a `?thread=` subscription at connect time, so this is a
   * new socket -- hence {@link STREAM_SUBSCRIPTION_DEBOUNCE_MS}. A conversation
   * the operator opens and leaves inside that window never moves the
   * subscription at all, and the FIRST subscription is made immediately
   * because there is no live one being torn down.
   */
  useEffect(() => {
    // The seeded guess stands until the first snapshot resolves a selection:
    // re-pointing at nothing in between would spend two sockets on every load.
    if (!hasBootstrap && selectedThreadId === null) return;
    if (selectedThreadId === subscribedThreadId) return;
    if (subscribedThreadId === null) {
      setSubscribedThreadId(selectedThreadId);
      return;
    }
    const timer = window.setTimeout(
      () => setSubscribedThreadId(selectedThreadId),
      STREAM_SUBSCRIPTION_DEBOUNCE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [hasBootstrap, selectedThreadId, subscribedThreadId]);

  // The debounce and the resume both re-run the stream effect, and its cleanup
  // used to clear these two timers -- which turned every conversation switch
  // into a dropped refresh, because the refs stayed set and `scheduleRefresh`
  // then believed a timer was still armed. They belong to the tab, not to one
  // socket, so they are cleared once, at teardown.
  useEffect(() => () => {
    if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
    if (threadListTimerRef.current !== null) window.clearTimeout(threadListTimerRef.current);
    if (persistTimerRef.current !== null) window.clearTimeout(persistTimerRef.current);
    const pendingDeltas = deltaPublishRef.current;
    if (pendingDeltas.timer !== null) window.clearTimeout(pendingDeltas.timer);
    pendingDeltas.timer = null;
    pendingDeltas.threads.clear();
    refreshTimerRef.current = null;
    threadListTimerRef.current = null;
    persistTimerRef.current = null;
    // A connection held open blocks another tab's delete or upgrade. NOT a
    // disable: StrictMode tears this down and sets it back up on the same
    // instance, and the next call simply reopens.
    persistenceRef.current?.close();
  }, []);

  useEffect(() => {
    // Any stream after the first is a REBUILD, and the round trip between
    // closing one socket and the next one registering is a gap like any other.
    // The resync it provokes quotes a validator that was fresh moments ago, so
    // it is a 304 almost every time.
    const rebuilt = streamOpenedBeforeRef.current;
    streamOpenedBeforeRef.current = true;
    if (rebuilt) resyncOnReadyRef.current = true;
    // Never blank: an empty `?thread=` is a console asking for a conversation
    // and being given none, which the server refuses with a 400.
    const events = new EventSource(subscribedThreadId === null
      ? "/api/v1/events"
      : `/api/v1/events?thread=${encodeURIComponent(subscribedThreadId)}`);
    /**
     * Whether THIS stream has reported an error the browser has not recovered
     * from.
     *
     * `readyState` alone is not enough: an automatic retry leaves an
     * `EventSource` CONNECTING for as long as it keeps failing, and a suspended
     * one can read OPEN with nothing behind it.
     */
    let errored = false;
    /**
     * One event, one decision.
     *
     * Every event used to fall through to `queueRefresh()`, which re-read the
     * whole bootstrap AND the whole open conversation -- for any type, for any
     * agent, for any conversation, including ones this tab is not showing. A
     * running turn emits several events a second, so watching one cost the
     * entire projection over and over on whatever link the operator is on.
     *
     * Each event now names what it invalidated and nothing else is re-read.
     * Anything the payload already carries is applied locally.
     */
    let previousUpkeep: { threadId: string; signature: string | undefined } | undefined;
    const handleEvent = (event: Event) => {
      const frame = (event as MessageEvent<unknown>).data;
      // The delta stream is a real cost on a metered link -- the whole reason
      // the deltas exist is that they are cheaper than re-reading -- and it is
      // the one transfer resource timing cannot report, so it is counted here.
      //
      // EXACT for the frame, and only for the frame. Reassembled byte for byte
      // as the service formats it (`formatSse`): the `id:` and `event:` lines,
      // the field names and the newlines that terminate them are all bytes on
      // the wire, and counting `data` alone under-reported every frame by around
      // forty of them. What this cannot see is everything that is not a frame --
      // the connection's own response headers, and the `: heartbeat` comments,
      // which no browser API exposes to a page. So the stream's total is a
      // per-frame exact count plus a fixed, uncounted overhead, not an estimate
      // of each frame.
      if (typeof frame === "string") {
        const message = event as MessageEvent<string>;
        recordDataUsage(new TextEncoder().encode(
          `id: ${message.lastEventId}\nevent: ${message.type}\ndata: ${frame}\n\n`,
        ).byteLength);
      }
      let webEvent: WebEvent | undefined;
      try {
        const parsed = JSON.parse((event as MessageEvent<string>).data) as WebEvent;
        if (parsed.version !== 1) return;
        normalizeBrowserCosts(parsed);
        recordServerTime(parsed.at);
        webEvent = parsed;
      } catch {
        // A ready ping without JSON still proves the stream is alive.
      }
      // A frame is proof this socket is alive, whatever it last reported.
      errored = false;
      resumeInFlightRef.current = false;
      lastEventAtRef.current = Date.now();
      applyConnection("live");
      if (webEvent === undefined) return;
      const payload = (webEvent.payload ?? {}) as {
        readonly thread?: ThreadSummary;
        readonly threadId?: string;
        readonly messageId?: string;
        readonly removed?: boolean;
        readonly sourceId?: string;
        readonly pinned?: boolean;
        readonly iconVersion?: string;
        readonly turn?: RunState;
        readonly project?: ProjectSummary;
        readonly projectId?: string;
      };
      const threadId = webEvent.threadId ?? payload.threadId;
      if ((webEvent.type === "thread.changed" || webEvent.type === "threads.changed") && payload.thread !== undefined) {
        // The Inbox compares this against the rows it draws and re-reads only
        // for a title, archive or explicit-read change -- never per event.
        const { id, title, archivedAt, readRevision } = payload.thread;
        window.dispatchEvent(new CustomEvent<InboxThreadSignal>(INBOX_THREAD_EVENT, { detail: {
          id, title, archived: archivedAt !== null && archivedAt !== undefined, ...(readRevision === undefined ? {} : { readRevision }),
        } }));
      }
      switch (webEvent.type) {
        case "console.appearance.changed":
          scheduleRefreshRef.current({ bootstrap: true });
          return;

        case "push.pending":
          window.dispatchEvent(
            new CustomEvent("mono-agent:push-pending", { detail: webEvent.payload }),
          );
          return;

        case "inbox.changed":
          // A content-free hint: the Inbox re-reads its own first page.
          window.dispatchEvent(new CustomEvent(INBOX_CHANGED_EVENT));
          return;

        case "browser.changed":
          // The browser session card owns this state; the store only relays it.
          window.dispatchEvent(new CustomEvent(BROWSER_CHANGED_EVENT, { detail: webEvent.payload }));
          return;

        case "ready": {
          // The stream does not replay, so a connection that has just been
          // established has to re-establish what is running as well.
          invalidateActiveThreadsRef.current();
          // ...and whatever reached the Inbox during the gap.
          window.dispatchEvent(new CustomEvent(INBOX_CHANGED_EVENT));
          // Sent once per connection, and never as a keepalive.
          //
          // A `ready` with a GAP behind it -- the link dropped, the app was
          // suspended -- may have missed anything, and `resyncAfterGap` buys
          // only what the gap could have invalidated. It used to cost a full
          // bootstrap AND a full read of the open conversation, every time.
          //
          // EVERY stream after the first has a gap behind it, a re-point
          // included: closing one socket and registering the next loses a round
          // trip of events, and `thread.changed` is broadcast to every
          // connection. The FIRST `ready` buys one conditional read of the
          // selected conversation after the subscription exists. If the mount snapshot is still pending, the
          // obligation waits until that snapshot establishes the selection.
          const firstReady = !initialStreamReadyRef.current;
          if (firstReady) {
            initialStreamReadyRef.current = true;
            initialStreamSyncOwedRef.current = true;
          }
          // A change can land between the initial bootstrap and subscription,
          // or while this tab was disconnected. Compare the presentation only.
          if (payload.iconVersion !== undefined && payload.iconVersion !== persistedSnapshotRef.current?.console.iconVersion) {
            scheduleRefreshRef.current({ bootstrap: true });
          }
          const gapped = resyncOnReadyRef.current;
          const refreshCronAfterRecovery = staleBucketRef.current;
          resyncOnReadyRef.current = false;
          if (gapped) resyncAfterGap();
          else if (initialBootstrapRef.current === "answered" && !hasBootstrapRef.current) {
            queueRefresh();
          }
          if (firstReady) dischargeInitialStreamSyncRef.current();
          // No skills bump. A dropped stream takes `connection` off "live",
          // which is a dependency of the skills effect, so coming back to
          // "live" refetches the registry on its own -- and a registry marked
          // "stale" by that same transition made a "refetch only when it is not
          // ready" guard true every single time, putting two requests on the
          // wire per reconnect with the first aborted mid-flight.
          // Re-pointing the stream at another conversation also produces a
          // later `ready`, but cannot invalidate this agent-wide overview.
          // `staleBucketRef` distinguishes a real drop/resume from that normal
          // subscription change, while both still reconcile their transcript.
          if (refreshCronAfterRecovery && (
            navigationDestinationRef.current === "automations"
            || selectedCronJobIdRef.current !== undefined
          )) {
            setCronRefreshToken((value) => value + 1);
          }
          return;
        }

        case "agents.changed": {
          // Discovery decides which agents' rows the Inbox can open.
          window.dispatchEvent(new CustomEvent(INBOX_CHANGED_EVENT));
          // A PIN names itself. Applying one boolean locally is the whole of
          // what this event means, so it costs nothing -- the tab that pinned
          // already applied the PATCH response and re-applies the same value.
          const { sourceId, pinned } = payload;
          if (sourceId !== undefined && pinned !== undefined) {
            setBootstrap((current) => current === null
              ? current
              : {
                  ...current,
                  agents: sortAgentsPinnedFirst(
                    current.agents.map((item) => item.sourceId === sourceId
                      ? { ...item, pinned }
                      : item),
                  ),
                });
            return;
          }
          // Payload-less: emitted only when discovery actually saw a change --
          // an agent appeared or went away, or one of them advertises something
          // different. Discovery decides membership of the running listing and
          // every per-agent count in it, so both are re-read.
          // The provider catalog is keyed on the generation the bootstrap
          // carries, so replacing the snapshot is what invalidates the model
          // pages.
          invalidateActiveThreadsRef.current();
          loadAgents();
          setSkillRefreshToken((value) => value + 1);
          setCronRefreshToken((value) => value + 1);
          return;
        }

        case "cron.changed":
          // Every agent's cron scheduler emits these; only the one being
          // watched has an overview on screen to update.
          if (payload.sourceId !== selectedAgentRef.current) return;
          setCronRefreshToken((value) => value + 1);
          if (selectedCronJobIdRef.current !== undefined) refreshSelectedThread();
          return;

        case "threads.changed":
          // Before every early return below. These events name no agent, and a
          // turn on one this tab has never opened is exactly what the fleet
          // listing exists to show -- so what the SELECTED bucket does with
          // this event is a separate question from what the listing does.
          invalidateActiveThreadsRef.current();
          if (payload.thread !== undefined) {
            applyThreadUpdate(payload.thread, removedThreadsRef.current.epoch(), true);
            syncProjectMember(payload.thread);
            // The summary is applied above at no cost; the MESSAGES are not in
            // it. A turn that started, a cron page that reconciled and a
            // notification that landed all move a transcript and say so only
            // here, so a conversation this tab is KEEPING has to be told it can
            // no longer answer from what it holds.
            if (payload.thread.id !== selectedThreadRef.current) {
              threadCacheRef.current.markStale(payload.thread.id);
            }
            return;
          }
          // The removal is the `thread.changed` half's business: it holds the
          // tombstone and the selection repair, and it arrives with this one.
          // Read as a bare listing event, this bought a page of the bucket to
          // go looking for a conversation the same event said was gone.
          if (payload.removed === true) {
            // A deleted conversation's rows leave the Inbox with it.
            window.dispatchEvent(new CustomEvent(INBOX_CHANGED_EVENT));
            return;
          }
          if (threadId !== undefined) {
            // A conversation this tab already lists needs nothing from the
            // listing: whatever changed about it arrives as its own
            // `thread.changed` or `turn.changed`.
            if (threadId !== selectedThreadRef.current) {
              threadCacheRef.current.markStale(threadId);
            }
            if (threadsRef.current.some((item) => item.id === threadId)) return;
            // Asked about once already, and the page of THIS bucket that
            // answered did not carry it. These events name no agent, so every
            // turn on a BACKGROUND agent emits two of them for a conversation
            // this tab will never list; without this each one bought another
            // page. The bucket is part of the key -- see `unlistedThreadKey`.
            const bucketSourceId = selectedAgentRef.current;
            if (
              bucketSourceId !== null
              && unlistedThreadsRef.current.has(
                unlistedThreadKey(bucketSourceId, showArchivedRef.current, threadId),
              )
            ) return;
            revalidateBucket(threadId);
            return;
          }
          revalidateBucket();
          return;

        case "thread.changed":
          // Starts, finishes, job transitions, edits and removals all arrive
          // here for every agent; each of them can change what is running.
          invalidateActiveThreadsRef.current();
          if (payload.thread !== undefined) {
            // The summary IS the sidebar row, and applying it is the whole of
            // what this event means now. It used to re-read the whole
            // conversation for the transcript, because a finished turn, a
            // reconciled cron run and an appended notification all ended here
            // and nothing else said the transcript had moved. Every one of
            // those writes now names its message -- as a `message.delta` or as
            // a `message.changed` -- so the transcript arrives through the
            // paths built for it, and a turn finish costs no conversation read
            // at all.
            applyThreadUpdate(payload.thread, removedThreadsRef.current.epoch(), true);
            syncProjectMember(payload.thread);
            if (payload.thread.id !== selectedThreadRef.current) {
              threadCacheRef.current.markStale(payload.thread.id);
            }
            return;
          }
          if (payload.removed === true && threadId !== undefined) {
            // This tab's OWN delete already owns this row: it tombstoned before
            // the request went out and finishes the local cleanup when the
            // answer lands. Re-remembering here would replace the entry its
            // reconciliation depends on.
            if (removedThreadsRef.current.has(threadId)) return;
            // Removed by someone else -- another tab, another client, a purge.
            // The open conversation's own summary counts: it outlives the row
            // in a listing that has moved past it.
            const known = threadsRef.current.find((item) => item.id === threadId)
              ?? (detailThreadRef.current?.id === threadId ? detailThreadRef.current : undefined);
            if (known !== undefined) {
              // TOMBSTONED, not merely dropped. A bootstrap or a bucket page
              // issued before this event is still in flight and still lists the
              // conversation, and nothing re-reads afterwards -- so without a
              // tombstone that response walks a destroyed conversation back
              // into the sidebar and it stays there. The server has confirmed
              // the removal, so this tombstone is never owed a rollback; it
              // expires on its own TTL.
              removedThreadsRef.current.remember(threadId, known);
              dropProjectMember(threadId);
              completeThreadRemovalRef.current(known, threadId);
              return;
            }
            // Nothing to name it with, so nothing to tombstone -- but if it is
            // the conversation ON SCREEN, leaving it selected shows the
            // operator something the server has destroyed. Clearing the
            // selection also makes a detail read still in flight for it inert:
            // `loadThread` only applies what the selection still points at.
            threadCacheRef.current.evict(threadId);
            unreadRef.current.forget([threadId]);
    void persistenceRef.current?.forget([threadId]).catch(() => undefined);
            dropProjectMember(threadId);
            if (threadId === selectedThreadRef.current) {
              // The authoritative removal settles any direct selection read
              // still on the wire. Invalidating its generation keeps its late
              // success or failure from reviving a conversation the event says
              // is gone, or installing a retry failure on an empty selection.
              beginOperatorSelection();
              restoredSelectionRef.current = null;
              selectedThreadRef.current = null;
              setSelectedThreadId(null);
              setDetail(null);
              setDetailLoading(false);
              setActionError("This conversation was deleted.");
            }
            return;
          }
          // A revision bump or a message id, and no summary to apply.
          if (threadId === undefined) return;
          if (threadId === selectedThreadRef.current) refreshSelectedThread();
          else threadCacheRef.current.markStale(threadId);
          return;

        case "tags.changed": {
          const payload = (webEvent.payload ?? {}) as { readonly tag?: TagSummary; readonly tagId?: string; readonly removed?: boolean };
          if (payload.tag !== undefined) applyTagUpdate(payload.tag);
          else if (payload.removed === true && payload.tagId !== undefined) removeTag(payload.tagId);
          return;
        }
        case "projects.changed": {
          // The fresh summary travels with the event, so applying it IS the
          // whole of what this event means -- no listing is re-read. A removal
          // carries no summary and closes the page when it names the open one.
          const eventProject = (webEvent.payload ?? {}) as {
            readonly project?: ProjectSummary;
            readonly projectId?: string;
            readonly removed?: boolean;
          };
          if (eventProject.project !== undefined) {
            applyProjectUpdate(eventProject.project);
            // An archived project hides its navigation entry: a remote archive
            // closes the open page exactly like the local archive action does.
            if (eventProject.project.archivedAt !== null
              && openProjectIdRef.current === eventProject.project.id) {
              closeProject();
            }
            return;
          }
          if (eventProject.removed === true && eventProject.projectId !== undefined) {
            removeProject(eventProject.projectId);
          }
          return;
        }

        case "message.delta": {
          if (threadId === undefined) return;
          const delta = readMessageDelta(webEvent.payload);
          // A frame this console cannot read is never applied as a partial
          // reading. Re-reading the conversation is the honest answer, and it
          // is what every event used to cost.
          if (delta === undefined) {
            if (threadId === selectedThreadRef.current) refreshSelectedThread();
            else threadCacheRef.current.markStale(threadId);
            return;
          }
          applyMessageDeltaEvent(threadId, delta);
          return;
        }

        case "message.changed": {
          if (threadId === undefined) return;
          notifyThreadUsageChanged(threadId);
          if (threadId !== selectedThreadRef.current) {
            // Not on screen: remember that its transcript moved, and read it
            // when the operator opens it rather than now.
            threadCacheRef.current.markStale(threadId);
            return;
          }
          // A hint that names a message this tab ALREADY HOLDS is one message
          // to re-read, not a conversation. One that names an unknown message
          // is a row this transcript does not have at all -- a new turn, an
          // appended notification -- and only the conversation read can place
          // it.
          noteTranscriptWrite(threadId);
          const { messageId } = payload;
          if (messageId !== undefined
            && threadCacheRef.current.holdsMessage(threadId, messageId)) {
            void repairMessage(threadId, messageId);
            return;
          }
          refreshSelectedThread();
          return;
        }

        case "turn.changed":
          // Membership and the counts are the listing's to settle; the run
          // state below moves the card that is already on screen.
          invalidateActiveThreadsRef.current();
          // The run state IS the payload, so there is nothing to go and ask
          // for.
          if (threadId === undefined || payload.turn === undefined) return;
          if (threadId === selectedThreadRef.current) {
            const signature = JSON.stringify(payload.turn.activity?.upkeep);
            if (previousUpkeep?.threadId !== threadId || previousUpkeep.signature !== signature) {
              // Refresh only an open usage popover on accounting changes, not
              // on every text/tool delta. Legacy runs keep their existing path.
              if (signature !== undefined) notifyThreadUsageChanged(threadId, true);
              previousUpkeep = { threadId, signature };
            }
          }
          patchRunState(threadId, payload.turn);
          return;

        case "attachment.changed":
          // An attachment's state is shown through the message that owns it,
          // and that message arrives with its own `message.changed`.
          return;

        default:
          return;
      }
    };
    const eventTypes: WebEvent["type"][] = [
      "ready",
      "console.appearance.changed",
      "agents.changed",
      "cron.changed",
      "threads.changed",
      "thread.changed",
      "tags.changed",
      "projects.changed",
      "message.changed",
      "message.delta",
      "turn.changed",
      "attachment.changed",
      "push.pending",
      "inbox.changed",
      "browser.changed",
    ];
    events.onopen = () => {
      errored = false;
      resumeInFlightRef.current = false;
      // Same as `ready`: this transition back to "live" IS what refetches the
      // registry, through the skills effect's own dependency on `connection`.
      applyConnection("live");
    };
    events.onmessage = handleEvent;
    for (const type of eventTypes) events.addEventListener(type, handleEvent);
    events.onerror = () => {
      errored = true;
      // This socket answered -- with a failure. A resume may build another.
      resumeInFlightRef.current = false;
      // Whatever the browser's own retry does next, this stream has a gap in
      // it, and the `ready` that ends the gap is what pays for it.
      //
      // The listing is invalidated HERE and in `resume`, and deliberately not
      // by a re-point: a drop or a suspension can be arbitrarily long and the
      // sidebar it left behind is worth one merge page, while a re-point's gap
      // is a single round trip and a page per conversation switch would be
      // waste. The transcripts are handled the same way either way -- every
      // `ready` with a gap stales all of them, and each pays a conditional read
      // when it is opened.
      resyncOnReadyRef.current = true;
      staleBucketRef.current = true;
      applyConnection(navigator.onLine ? "reconnecting" : "offline");
    };

    /** A socket this console can PROVE is gone, rather than merely quiet. */
    const streamProvenDown = (): boolean => events.readyState === STREAM_CLOSED || errored;

    /**
     * Whether this stream is dead, or merely quiet because nothing happened.
     *
     * A tab the operating system suspended comes back with a socket that reads
     * OPEN and carries nothing, and a read-only stream never writes, so the
     * browser may never find out. Only ever judged across a HIDDEN period --
     * see {@link STREAM_SILENCE_LIMIT_MS} -- because a console in the
     * foreground is quiet when nothing is happening.
     */
    const streamIsDown = (hiddenSince: number | null): boolean => streamProvenDown()
      || (hiddenSince !== null
        && Date.now() - hiddenSince >= STREAM_SILENCE_LIMIT_MS
        && lastEventAtRef.current < hiddenSince);

    /**
     * The app came back. Rebuild the stream if it did not come back with it.
     *
     * `force` is for the cases where the socket's own state proves nothing: a
     * page restored from the back-forward cache, and coming back online after
     * a suspension that never produced an error.
     */
    const resume = (force = false): void => {
      // NEVER while the tab is in the background. A socket rebuilt there is one
      // more thing the system is about to suspend again, and the hidden marker
      // this resume is judged against is still accruing. RECORDED, though: the
      // next `visibilitychange` owes this resume, and takes it FORCED, because
      // by then the only evidence for it -- an `online` that fired while hidden
      // -- is gone.
      if (document.visibilityState !== "visible") {
        resumeOwedRef.current = true;
        return;
      }
      const hiddenSince = hiddenSinceRef.current;
      if (!force && !streamIsDown(hiddenSince)) {
        hiddenSinceRef.current = null;
        return;
      }
      if (!navigator.onLine) {
        // The marker is deliberately NOT spent here: nothing has been rebuilt,
        // so the silence this resume could not act on is the same silence the
        // next one (on `online`) has to judge. Clearing it here left a
        // suspended-but-OPEN socket looking healthy for the rest of the
        // session.
        applyConnection("offline");
        return;
      }
      hiddenSinceRef.current = null;
      resumeOwedRef.current = false;
      // The socket this is about to build has not opened or failed yet, so
      // nothing else may decide it is dead and build another over it.
      resumeInFlightRef.current = true;
      resyncOnReadyRef.current = true;
      // ANY gap, proven or inferred. A socket the system suspended lost exactly
      // the same events a socket that errored did, and the sidebar is one merge
      // page -- around a kilobyte compressed -- against a listing that would
      // otherwise be as old as the suspension.
      staleBucketRef.current = true;
      // The transcript keeps rendering: the operator watched a turn stream and
      // then switched apps, and blanking it would be the one thing worse than
      // showing a version that is a few frames behind. It simply cannot claim
      // to be current until the conditional read answers -- and a 304 is what
      // answers it, at the cost of a status line.
      const threadId = selectedThreadRef.current;
      if (threadId !== null) threadCacheRef.current.markStale(threadId);
      applyConnection("reconnecting");
      setStreamGeneration((value) => value + 1);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") {
        // Left alone deliberately: iOS kills it anyway, and closing it here
        // would forfeit the events a briefly-backgrounded tab still receives.
        hiddenSinceRef.current = Date.now();
        return;
      }
      const owed = resumeOwedRef.current;
      resumeOwedRef.current = false;
      resume(owed);
    };
    const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) resume(true); };
    const onOnline = () => {
      // No skills bump and no `queueRefresh`. The reconnect's `ready` resyncs
      // the open conversation conditionally, and the transition back to "live"
      // is what refetches the registry -- once.
      //
      // FORCED, unless this console is already live. The worst case is the iOS
      // one: the system suspended the socket, no `onerror` ever fired, and
      // `readyState` still reads OPEN -- so every signal available says
      // "healthy" and declaring it live left the banner hidden and the composer
      // enabled over a dead stream. One conditional read (usually a 304) is
      // what that costs instead.
      // A resume is already building one. `online` can land between the bump
      // and the new socket's first byte, when every signal still describes the
      // socket that was closed -- and forcing there tore down the replacement
      // before it had a chance to open.
      if (resumeInFlightRef.current) return;
      if (connectionRef.current === "live" && !streamIsDown(hiddenSinceRef.current)) return;
      resume(true);
    };
    const onOffline = () => applyConnection("offline");
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      events.close();
      for (const type of eventTypes) events.removeEventListener(type, handleEvent);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, [
    applyMessageDeltaEvent,
    applyTagUpdate,
    removeTag,
    applyProjectUpdate,
    applyThreadUpdate,
    beginOperatorSelection,
    closeProject,
    dropProjectMember,
    loadAgents,
    patchRunState,
    queueRefresh,
    refreshSelectedThread,
    removeProject,
    repairMessage,
    resyncAfterGap,
    revalidateBucket,
    streamGeneration,
    subscribedThreadId,
    syncProjectMember,
  ]);

  const agents = useMemo(
    () => sortAgentsPinnedFirst(bootstrap?.agents ?? []),
    [bootstrap?.agents],
  );
  /**
   * The fleet listing plus the one fact the wire cannot carry: whether it is a
   * statement about NOW.
   *
   * A projection is only current while a live stream is behind it -- the events
   * that would invalidate it are precisely what a dropped stream misses -- and
   * only while the last read of it answered. Everything else is last known, and
   * has to be drawn as last known.
   */
  const activeThreadsState = useMemo<ActiveThreadsState | null>(
    () => activeThreads === null
      ? null
      : { ...activeThreads, authoritative: connection === "live" && !activeThreadsStale },
    [activeThreads, activeThreadsStale, connection],
  );
  const threads = bootstrap?.threads ?? [];
  // Assigned during render, like `catalogScopeRef` below: the SSE handler reads
  // it when an event fires, and an effect would leave it a commit behind.
  threadsRef.current = threads;
  tagsByAgentRef.current = tagsByAgent;
  projectsByAgentRef.current = projectsByAgent;
  openProjectIdRef.current = openProjectId;
  projectMembersCursorRef.current = projectMembersCursor;
  /**
   * The open project, or null while its summary is unknown: an id without a
   * summary draws the Dashboard, never a half-named page.
   */
  const openProject = openProjectId === null
    ? null
    : Object.values(projectsByAgent)
      .flatMap((list) => list)
      .find((project) => project.id === openProjectId) ?? null;
  /**
   * The open project's member rows: the page's own membership over the
   * canonical summaries, newest first like every other listing.
   */
  const projectMembers = useMemo(() => {
    if (projectMemberState.ids.length === 0) return [];
    const byId = new Map(threads.map((thread) => [thread.id, thread]));
    const ordered: ThreadSummary[] = [];
    for (const id of projectMemberState.ids) {
      const held = byId.get(id) ?? projectMemberState.byId[id];
      if (held !== undefined) ordered.push(held);
    }
    // Already loaded relatives can straddle the project's own page boundary.
    const loaded = new Set(ordered.map(row => row.id));
    const parents = new Set(ordered.map(row => row.parentThreadId ?? row.id));
    for (const row of threads) {
      if (!loaded.has(row.id) && parents.has(row.parentThreadId ?? row.id) && !row.archivedAt
        && row.projectId === openProjectId) ordered.push(row);
    }
    return ordered.sort(byMostRecentThenId);
  }, [openProjectId, projectMemberState, threads]);
  const hasMoreProjectMembers = projectMembersCursor !== null;
  const selectedAgent =
    agents.find((agent) => agent.sourceId === selectedAgentId) ?? null;
  selectedAgentCronReadRef.current = selectedAgent?.cron?.read === true;
  navigationDestinationRef.current = navigationDestination;
  // The catalog cache is per agent AND per agent PROCESS. A source id outlives
  // the process behind it: reconfigure an agent and restart it and the next
  // generation advertises a different catalog under the same id. Keyed on the
  // id alone, a tab kept offering the retired generation's models until it was
  // reloaded, and `startTurn` rejected every turn that used one. The browser
  // had nothing generation-shaped to watch until `AgentSummary.generation`.
  const catalogScopes = useMemo(() => new Map(agents.map(agent => [
    agent.sourceId, JSON.stringify([agent.sourceId, agent.generation]),
  ])), [agents]);
  // In-flight page walks must see the latest generation before committing.
  catalogScopesRef.current = catalogScopes;
  const catalogBySource = useMemo(() => Object.fromEntries([...catalogScopes].flatMap(([source, scope]) => {
    const catalog = catalogByScope.get(scope);
    return catalog ? [[source, catalog] as const] : [];
  })), [catalogByScope, catalogScopes]);
  const catalogByProvider = (selectedAgentId && catalogBySource[selectedAgentId]) || EMPTY_PROVIDER_CATALOG;
  useEffect(() => {
    const currentScopes = new Set(catalogScopes.values());
    setCatalogByScope(previous => {
      const current = new Map([...previous].filter(([scope]) => currentScopes.has(scope)));
      return current.size === previous.size ? previous : current;
    });
  }, [catalogScopes]);
  const skillRegistry = skillRegistryState.sourceId === selectedAgentId
    ? skillRegistryState.registry
    : { status: "loading" as const, items: [] as const };
  const { visibleAgents, hiddenOfflineAgentCount } = useMemo(
    () => agentVisibility(agents, selectedAgentId, showOfflineAgents),
    [agents, selectedAgentId, showOfflineAgents],
  );
  /**
   * Every conversation this console has been TOLD about, once each.
   *
   * What the unread marker can speak for: the loaded page, the fleet listing,
   * and the conversation on screen. Deliberately not the transcript cache --
   * an entry the device restored carries the revision of the last visit, and
   * seeding from it would make a conversation that moved since then read.
   */
  const observedActiveThreads = activeThreads?.threads;
  const observedDetailThread = detail?.thread;
  const observedThreads = useMemo(() => {
    const byId = new Map<string, ThreadSummary>();
    const observe = (thread: ThreadSummary) => {
      const watermark = byId.get(thread.id)?.readRevision;
      // Detail still owns the displayed summary, but a stale detail must not
      // hide a stronger explicit read signal already carried by the listing.
      byId.set(thread.id, watermark !== undefined && watermark > (thread.readRevision ?? 0)
        ? { ...thread, readRevision: watermark }
        : thread);
    };
    for (const thread of threads) observe(thread);
    for (const thread of observedActiveThreads ?? []) observe(thread);
    if (observedDetailThread !== undefined) observe(observedDetailThread);
    return [...byId.values()];
  }, [observedActiveThreads, observedDetailThread, threads]);
  /**
   * Which conversations have moved since this device saw them, recomputed
   * whenever the console is told about any of them.
   *
   * The MARK-SEEN rule lives here too, and it is stricter than "selected": the
   * conversation has to be on screen. On a phone the chat screen is behind the
   * dashboard for most of a session -- present in the tree, `inert`, and
   * showing nobody anything -- and a console that cleared the marker for it
   * would clear every conversation the operator ever opened without their ever
   * having looked at one of them again.
   */
  useEffect(() => {
    if (!mountedRef.current) return;
    const marker = unreadRef.current;
    // First sight seeds, and only seeds: a fresh console where the whole fleet
    // is unread is a console whose unread marker means nothing.
    let moved = marker.note(observedThreads);
    if (conversationVisible && selectedThreadId !== null) {
      const selected = observedThreads.find((thread) => thread.id === selectedThreadId);
      if (selected !== undefined) {
        moved = marker.see(selected) || moved;
        // The Inbox keeps its own device-local record of what was ON SCREEN;
        // the sidebar's first-sight seeding is not a reading of a row.
        noteInboxConversationViewed(selected.id, selected.revision);
      }
    }
    // The device is still the reader. Only this explicit server signal may
    // clear another device's dot, and it never lowers local memory. First
    // sight seeds before adoption; observed summaries retain the highest signal.
    moved = marker.adoptReadWatermarks(observedThreads) || moved;
    const unread = marker.unreadIds(observedThreads);
    setUnreadThreadIds((current) => sameThreadIds(current, unread) ? current : unread);
    const counts = unreadCountsBySource(observedThreads, unread);
    setUnreadCountByAgent((current) => sameUnreadCounts(current, counts) ? current : counts);
    if (moved) {
      seenDirtyRef.current = true;
      schedulePersistRef.current();
    }
  }, [adoptedSeenEpoch, conversationVisible, observedThreads, selectedThreadId]);
  /**
   * What another tab on this device has seen, adopted as it is stored.
   *
   * Two tabs are two readings of ONE device's memory. Without this they only
   * agreed on a reload: reading a conversation on the laptop's second tab left
   * the first still showing it unread, and each of them wrote its own reading
   * back. The write is now a merge, and this is the live half of the same rule
   * -- adopted upward only, and never marked dirty, because the tab that sent
   * it is the one that stored it.
   */
  useEffect(() => {
    const persistence = persistenceRef.current;
    if (persistence === null) return undefined;
    return persistence.subscribeSeen((seen) => {
      if (!mountedRef.current) return;
      if (!unreadRef.current.adopt(seen)) return;
      setAdoptedSeenEpoch((epoch) => epoch + 1);
    });
  }, []);
  const listedSelection = threads.find((thread) => thread.id === selectedThreadId);
  const selectedSummary = listedSelection ?? detail?.thread ?? null;
  // Detail can settle a same-revision hint without replacing unrelated sidebar
  // fields. Use the ordered hint even if this bucket still holds the old row.
  const projectedSelectedThread = selectedSummary === null ? null : compactionOrderRef.current.overlay(selectedSummary);
  const selectedPendingRunOverrides = projectedSelectedThread === null
    ? undefined : pendingRunOverrides[projectedSelectedThread.id];
  const selectedThread = useMemo(() => {
    const thread = withPendingRunOverrides(projectedSelectedThread, selectedPendingRunOverrides);
    if (thread === null || pendingTagChanges.length === 0) return thread;
    const changes = pendingTagChanges.filter((change) => change.threadId === thread.id);
    if (changes.length === 0) return thread;
    return { ...thread, tagIds: changes.reduce<readonly string[]>(applyTagChange, thread.tagIds ?? []) };
  }, [projectedSelectedThread, selectedPendingRunOverrides, pendingTagChanges]);
  const revokeAgentAccess = useCallback(async (threadId: string, send: () => ReturnType<typeof api.stopAgentAccess>) => {
    // Only the server's answer changes the live projection. Apply the result
    // under the original epoch so a late answer cannot resurrect a chat.
    const issuedAt = removedThreadsRef.current.epoch();
    const result = await send();
    if (result.thread.id === threadId) applyThreadUpdate(result.thread, issuedAt, true);
    return result.stopped;
  }, [applyThreadUpdate]);
  const stopAgentAccess = useCallback((threadId: string, turnId: string, capability: "browser" | "computer") =>
    revokeAgentAccess(threadId, () => api.stopAgentAccess(threadId, turnId, capability)), [revokeAgentAccess]);
  const browserRevoke = useMemo(() => {
    const failed = (threadId: string) => {
      if (selectedThreadRef.current === threadId) setActionError("Couldn’t confirm the browser stop. Try again or stop the response.");
    };
    return bootstrap?.browserExtension?.chromeEntryVersion === 1
      ? { off: (threadId: string) => { void revokeAgentAccess(threadId, () => api.browserOff(threadId)).catch(() => failed(threadId)); } }
      : { legacyStop: (threadId: string, turnId: string) => { void stopAgentAccess(threadId, turnId, "browser").catch(() => failed(threadId)); } };
  }, [bootstrap?.browserExtension?.chromeEntryVersion, revokeAgentAccess, stopAgentAccess]);
  const browserChoice = useBrowserChoice(selectedAgentId, selectedThreadId,
    !listedSelection && selectedThread ? [selectedThread, ...threads] : threads, browserRevoke);
  const computerChoice = useComputerChoice(selectedAgentId, selectedThreadId, threads);
  const { birth: browserOnlyBirth, forget: forgetBrowserOnly } = browserChoice;
  const { birth: computerBirth, forget: forgetComputer } = computerChoice;
  // One lifecycle for both per-chat choices: a new chat inherits both, and a
  // removed or archived chat forgets both.
  const forgetBrowser = useCallback((thread: ThreadSummary) => { forgetBrowserOnly(thread); forgetComputer(thread); }, [forgetBrowserOnly, forgetComputer]);
  const browserBirth = useCallback((sourceId: string) => {
    const browser = browserOnlyBirth(sourceId), computer = computerBirth(sourceId);
    return (created: ThreadSummary) => { browser(created); computer(created); };
  }, [browserOnlyBirth, computerBirth]);
  /** Whether the console and this live agent support agent-started access. */
  const agentEntrySupported = bootstrap?.browserExtension?.agentEntryVersion === 1 && selectedAgent?.agentEntry?.version === 1
    && typeof selectedAgent.browserIntentInstance === "string" && selectedAgent.status === "online";
  const chromeEntry = bootstrap?.browserExtension?.chromeEntryVersion === 1 && selectedAgent?.chromeEntry?.version === 1;
  const composerSend = useMemo<BrowserSend>(() => {
    const base: BrowserSend = computerChoice.on
      ? { mode: "off", computer: true, instance: selectedAgent?.browserIntentInstance } : { mode: "off" };
    if (!agentEntrySupported) return base;
    const entry = agentEntrySend(
      browserChoice.neutral ? chromeEntry ? "auto-with-chrome" : "auto" : "off",
      !computerChoice.on && selectedAgent?.computerUse?.configured === true ? (computerChoice.state === "off" ? "off" : "auto") : undefined,
    );
    return { ...base, instance: selectedAgent?.browserIntentInstance, agentEntry: entry };
  }, [agentEntrySupported, browserChoice.neutral, chromeEntry, computerChoice.on,
    computerChoice.state, selectedAgent?.browserIntentInstance, selectedAgent?.computerUse?.configured]);
  const browserTargets = useRef(agents);
  browserTargets.current = agents;
  const selectedCronOverview = cronOverviewSourceId === selectedAgentId
    ? cronOverview
    : null;
  // Assigned during render, like `threadsRef`: a removal event has to be able
  // to name a conversation the listing has moved past.
  detailThreadRef.current = detail?.thread ?? null;
  const visibleThreads = useMemo(
    () =>
      [...threads]
        .filter(
          (thread) =>
            thread.sourceId === selectedAgentId
            && thread.trigger?.kind !== "cron"
            && Boolean(thread.archivedAt) === showArchived,
        )
        .sort(byMostRecent),
    [selectedAgentId, showArchived, threads],
  );
  const activeBucketKey = selectedAgentId === null
    ? undefined
    : threadBucketKey(selectedAgentId, showArchived);
  const activeBucketCursor = activeBucketKey === undefined
    ? undefined
    : threadCursorByBucket[activeBucketKey];
  const hasMoreThreads = typeof activeBucketCursor === "string";
  // Assigned during render, like `threadsRef`: the flush runs between commits
  // and has to write the listing and the snapshot the operator is looking at.
  persistedSnapshotRef.current = bootstrap === null
    ? undefined
    : {
        agents: bootstrap.agents,
        console: bootstrap.console,
        limits: bootstrap.limits,
        push: bootstrap.push,
      };
  persistedBucketRef.current = activeBucketKey === undefined
    ? undefined
    : {
        key: activeBucketKey,
        threads: visibleThreads,
        nextCursor: typeof activeBucketCursor === "string" ? activeBucketCursor : null,
      };
  // The listing and the snapshot move through state rather than through the
  // cache, so they arm the same throttle themselves and land in the same
  // transaction as whatever the cache changed.
  useEffect(() => {
    schedulePersist();
  }, [activeBucketKey, bootstrap, schedulePersist, threadCursorByBucket]);
  const selectedCronJobId = selectedThread?.trigger?.kind === "cron"
    ? selectedThread.trigger.jobId
    : undefined;
  const selectedCronThreadId = selectedCronJobId === undefined ? undefined : selectedThread?.id;
  selectedCronJobIdRef.current = selectedCronJobId;
  const selectedCronChannelKey = selectedAgentId === null || selectedCronJobId === undefined
    ? undefined
    : cronChannelKey(selectedAgentId, selectedCronJobId);
  const hasOlderMessages = detail?.messagesNextCursor !== undefined
    || (selectedAgent?.cron?.read === true
      && selectedCronChannelKey !== undefined
      && typeof cronRunCursorByChannel[selectedCronChannelKey] === "string");

  const loadMoreThreads = useCallback(async () => {
    if (selectedAgentId === null) return;
    const cursor = threadCursorByBucket[threadBucketKey(selectedAgentId, showArchived)];
    if (typeof cursor !== "string") return;
    await loadThreadBucket(selectedAgentId, showArchived, cursor);
  }, [loadThreadBucket, selectedAgentId, showArchived, threadCursorByBucket]);

  const loadOlderMessages = useCallback(async () => {
    const current = detail;
    if (current === null) return;
    const issuedAt = threadCacheRef.current.clock();
    if (current.messagesNextCursor !== undefined) {
      const page = await api.messages(
        current.thread.id,
        current.messagesNextCursor,
        undefined,
        currentDataMode() === "lean" ? LEAN_MESSAGE_PAGE_LIMIT : MESSAGE_PAGE_LIMIT,
      );
      if (!threadCacheRef.current.accepts(current.thread.id, issuedAt)) return;
      // Into the CACHE, which is what makes a walked-back transcript survive
      // the next refresh: a window read keeps everything older than its own
      // window rather than dropping the pages the operator scrolled to.
      threadCacheRef.current.prependOlder(current.thread.id, {
        messages: page.messages,
        ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
      });
      publishDetail(current.thread.id);
      return;
    }
    if (
      selectedAgent?.cron?.read !== true
      || selectedAgentId === null
      || selectedCronJobId === undefined
      || selectedCronThreadId !== current.thread.id
      || selectedCronChannelKey === undefined
    ) return;
    const cursor = cronRunCursorByChannel[selectedCronChannelKey];
    if (typeof cursor !== "string") return;
    const page = await api.cronRuns(selectedAgentId, selectedCronJobId, cursor);
    if (!threadCacheRef.current.accepts(current.thread.id, issuedAt)) return;
    setCronRunCursorByChannel((latest) => ({
      ...latest,
      [selectedCronChannelKey]: page.nextCursor ?? null,
    }));
    const older = page.messages ?? [];
    // The agent-owned run page carries no message cursor of its own; the
    // channel's cursor above is what walks it, so this only adds rows.
    threadCacheRef.current.prependOlder(current.thread.id, {
      messages: older,
      ...(current.messagesNextCursor === undefined
        ? {}
        : { nextCursor: current.messagesNextCursor }),
    });
    publishDetail(current.thread.id);
  }, [
    cronRunCursorByChannel,
    detail,
    publishDetail,
    selectedAgent?.cron?.read,
    selectedAgentId,
    selectedCronChannelKey,
    selectedCronJobId,
    selectedCronThreadId,
  ]);

  const refreshCron = useCallback(async () => {
    const sourceId = selectedAgentRef.current;
    const jobId = selectedCronJobIdRef.current;
    const route = cronRouteSelection();
    const shouldRead = sourceId !== null && (
      selectedAgentCronReadRef.current
      || navigationDestinationRef.current === "automations"
      || jobId !== undefined
      || route?.sourceId === sourceId
    );
    const requestGeneration = ++cronRequestGenerationRef.current;
    if (!shouldRead || sourceId === null) {
      setCronOverview(null);
      setCronOverviewSourceId(null);
      setCronError(null);
      const request = selectionRequestRef.current;
      if (hasBootstrapRef.current
        && request?.kind === "cron"
        && request.sourceId === sourceId) {
        failOwnedSelection(request, new Error(
          sourceId === null
            ? "The agent for this cron conversation was not found."
            : "This cron conversation is unavailable.",
        ));
      }
      return;
    }
    setCronLoading(true);
    setCronError(null);
    try {
      // The overview and, for a cron channel, its run page. Neither the bucket
      // listing nor the open conversation is re-read here: this used to pull a
      // whole 200-row page AND a full thread detail alongside the overview, on
      // every `ready` and every `cron.changed` of every agent. The listing is
      // the bootstrap's, and the conversation is refreshed by the event that
      // actually changed it -- see the `cron.changed` arm of the event table.
      const overview = await api.cronOverview(sourceId);
      if (requestGeneration !== cronRequestGenerationRef.current
        || selectedAgentRef.current !== sourceId) return;
      setCronOverviewSourceId(sourceId);
      setCronOverview(overview);
      if (jobId !== undefined) {
        const threadId = overview.jobs.find((job) => job.jobId === jobId)?.threadId;
        const issuedAt = threadCacheRef.current.clock();
        const page = await api.cronRuns(sourceId, jobId);
        if (requestGeneration !== cronRequestGenerationRef.current
          || selectedAgentRef.current !== sourceId
          || (threadId !== undefined && !threadCacheRef.current.accepts(threadId, issuedAt))) return;
        const channelKey = cronChannelKey(sourceId, jobId);
        setCronRunCursorByChannel((current) => Object.prototype.hasOwnProperty.call(current, channelKey)
          ? current
          : { ...current, [channelKey]: page.nextCursor ?? null });
      }
    } catch (cronError) {
      if (requestGeneration !== cronRequestGenerationRef.current
        || selectedAgentRef.current !== sourceId) return;
      const message = errorMessage(cronError);
      setCronError(message);
      const request = selectionRequestRef.current;
      if (request?.kind === "cron" && request.sourceId === sourceId) {
        failOwnedSelection(request, cronError);
      }
    } finally {
      if (requestGeneration === cronRequestGenerationRef.current) setCronLoading(false);
    }
  }, [failOwnedSelection]);

  useEffect(() => {
    const sourceId = selectedAgentId;
    const jobId = selectedCronJobId;
    const threadId = selectedCronThreadId;
    if (sourceId === null || jobId === undefined || threadId === undefined) return;
    const generation = ++cronRunCursorRequestGenerationRef.current;
    const issuedAt = threadCacheRef.current.clock();
    void api.cronRuns(sourceId, jobId).then((page) => {
      if (generation !== cronRunCursorRequestGenerationRef.current
        || selectedAgentRef.current !== sourceId
        || selectedCronJobIdRef.current !== jobId
        || !threadCacheRef.current.accepts(threadId, issuedAt)) return;
      const channelKey = cronChannelKey(sourceId, jobId);
      setCronRunCursorByChannel((current) => Object.prototype.hasOwnProperty.call(current, channelKey)
        ? current
        : { ...current, [channelKey]: page.nextCursor ?? null });
    }).catch(() => {
      // The selected transcript still has its ordinary persisted message page.
      // The next explicit overview refresh or cron event retries this cursor.
    });
    return () => { cronRunCursorRequestGenerationRef.current += 1; };
  }, [selectedAgentId, selectedCronJobId, selectedCronThreadId]);

  const loadCronRunActivity = useCallback(async (runId: string) => {
    const sourceId = selectedAgentId;
    const jobId = selectedCronJobId;
    const threadId = selectedCronThreadId;
    if (sourceId === null || jobId === undefined || threadId === undefined) return;
    setCronLoading(true);
    setCronError(null);
    try {
      const issuedAt = threadCacheRef.current.clock();
      const message = await api.cronRun(sourceId, jobId, runId);
      if (!threadCacheRef.current.accepts(threadId, issuedAt)) return;
      // REPLACED, not merged: the operator asked for this run's activity and
      // the answer is the same row at the same version with the detail filled
      // in, which a version comparison would read as nothing new.
      if (threadCacheRef.current.upsertMessage(threadId, message, { replace: true })) {
        publishDetail(threadId);
      }
    } catch (loadError) {
      if (loadError instanceof ApiError && loadError.status === 404 && loadError.code === "cron_run_not_visible") {
        const thread = threadCacheRef.current.get(threadId)?.thread ?? threadsRef.current.find((item) => item.id === threadId);
        if (thread !== undefined) evictCronTranscript(thread);
        return;
      }
      setCronError(errorMessage(loadError));
    } finally {
      setCronLoading(false);
    }
  }, [evictCronTranscript, publishDetail, selectedAgentId, selectedCronJobId, selectedCronThreadId]);

  const refreshReplyAttachmentAccess = useCallback(
    async (partId: string): Promise<ReplyAttachmentMessagePart> => {
      const threadId = selectedThreadRef.current;
      if (threadId === null) throw new Error("No conversation is open.");
      const message = threadCacheRef.current.get(threadId)?.messages.find((candidate) =>
        candidate.parts.some((part) => part.type === "attachment" && part.id === partId));
      if (message === undefined) throw new Error("This conversation no longer holds that file.");
      // Bounded like every other read: a wedged transport must not leave a tile
      // waiting on a promise that never settles. The answer is NOT written into
      // the cache -- the capability expires, and the part that asked for it is
      // the only thing that should hold one.
      return await boundedRequest(
        (signal) => api.replyAttachmentAccess(threadId, message.id, partId, signal),
        THREAD_READ_TIMEOUT_MS,
      );
    },
    [],
  );

  // Deliberately stable: this is handed to the transcript through a context, and
  // a new identity on every streamed token would re-render every tool row for
  // the whole of a running turn.
  const loadFullToolCall = useCallback(async (toolCallId: string): Promise<boolean> => {
    const cache = threadCacheRef.current;
    const threadId = selectedThreadRef.current;
    if (threadId === null) return false;
    const message = cache.get(threadId)?.messages.find((candidate) =>
      holdsToolCall(candidate, toolCallId));
    if (message === undefined) return false;
    // Bounded like every other read. Unbounded, a wedged transport left the
    // row's notice on "Loading..." for good: nothing settles the promise it is
    // waiting on, so it can neither report the failure nor offer the button
    // again. See {@link THREAD_READ_TIMEOUT_MS}.
    const part = await boundedRequest(
      (signal) => api.toolCallPart(threadId, message.id, toolCallId, signal),
      THREAD_READ_TIMEOUT_MS,
    );
    // Straight into the cache, which is the console's own copy of the server
    // and is written synchronously. Two repairs in one message -- two clicks on
    // a cluster, two subagent steps -- used to each substitute a message built
    // from a pre-commit snapshot, so the first silently reverted to its preview
    // while both reported success; the second one now reads the first.
    //
    // The cache also REMEMBERS the call, so the untruncated body survives a
    // later write of that slot instead of reverting to the preview the delta
    // carries. See `ThreadCacheEntry.repairedToolCallIds`.
    const replaced = cache.repairToolCall(threadId, message.id, toolCallId, part);
    if (!replaced) return false;
    // The round trip is not instant and the operator can leave the conversation
    // during it. The repair is kept either way -- it is the server's answer, and
    // coming back to this conversation should not have to ask again -- but the
    // boolean answers for the row that asked, and that row is gone.
    if (selectedThreadRef.current !== threadId) return false;
    publishDetail(threadId);
    return true;
  }, [publishDetail]);

  /**
   * Drop this tab's cache and attempt to empty the shared device store. Keep
   * the transcript on screen rather than making the operator fetch it again.
   * This tab cancels its pending writes; ordinary use and other tabs can save
   * to the device store again.
   */
  const clearCachedData = useCallback(async (): Promise<CacheClearResult> => {
    // Pictures the retention window is holding for nobody are cached data like
    // any other. Only those: a blob an on-screen <img> is pointing at would
    // blank the picture in front of the operator, which is not what they asked
    // to lose -- the same rule the open conversation is kept by below.
    clearRetainedReplyImages();
    // The armed flush FIRST. It carries the snapshot, the listing and every
    // entry held as of a moment ago, so leaving it to fire wrote all of it back
    // a second after the "Cleared…" toast. The cache goes next, so anything a
    // frame arriving DURING the clear arms can only describe what is left --
    // and the second cancel drops even that.
    cancelPersist();
    threadCacheRef.current.clear(selectedThreadRef.current ?? undefined);
    noteHeldRunStateRef.current();
    // What this device had seen is cached data too, and `clearAll` empties the
    // row it lives in -- so the in-memory mirror goes with it, or the next
    // flush would write the whole map straight back.
    unreadRef.current.restore([]);
    seenDirtyRef.current = false;
    setUnreadThreadIds(NO_UNREAD_THREADS);
    setUnreadCountByAgent(NO_UNREAD_COUNTS);
    try { return await persistenceRef.current?.clearAll() ?? { status: "failed", retryable: true }; }
    finally { cancelPersist(); }
  }, [cancelPersist]);

  useEffect(() => {
    // A source-qualified cron URL can name its agent before bootstrap has
    // supplied that agent's capability row. Keep that unresolved shell
    // distinct from a resolved legacy/offline agent: an early overview read
    // may fail before bootstrap creates the route-owned selection request, and
    // the resolved row must get one retry so the route can settle honestly.
    const cronReadState = selectedAgent == null
      ? "unknown"
      : selectedAgent.cron?.read === true ? "read" : "stored";
    const signature = `${selectedAgentId ?? ""}\0${cronReadState}\0${cronRefreshToken}`;
    if (cronEffectSignatureRef.current === signature) return;
    cronEffectSignatureRef.current = signature;
    void refreshCron();
  }, [
    cronRefreshToken,
    refreshCron,
    selectedAgent?.cron?.read,
    selectedAgent?.sourceId,
    selectedAgentId,
  ]);

  useEffect(() => {
    const generation = ++skillRequestGenerationRef.current;
    const sourceId = selectedAgentId;
    const prior = skillRegistryStateRef.current;
    const retainAsStale = (): SkillRegistryState => {
      if (
        prior.sourceId === sourceId
        && (prior.registry.status === "ready" || prior.registry.status === "stale")
      ) {
        return {
          status: "stale",
          items: prior.registry.items,
          total: prior.registry.total,
          ...(prior.registry.truncated === true ? { truncated: true } : {}),
        };
      }
      return selectedAgent?.status === "offline"
        ? { status: "offline", items: [] }
        : { status: "loading", items: [] };
    };

    if (sourceId === null) {
      setSkillRegistryState({ sourceId: null, registry: { status: "loading", items: [] } });
      return;
    }
    // The validator survives every one of these transitions: it describes the
    // ANSWER this tab is holding, not the connection that fetched it, and a
    // reconnect is exactly when it is worth quoting.
    const held = prior.sourceId === sourceId ? prior.etag : undefined;
    const retained = held === undefined ? {} : { etag: held };
    if (selectedAgent?.status === "offline" || connection !== "live") {
      setSkillRegistryState({ sourceId, registry: retainAsStale(), ...retained });
      return;
    }
    const controller = new AbortController();
    setSkillRegistryState({
      sourceId,
      registry: prior.sourceId === sourceId
        && (prior.registry.status === "ready" || prior.registry.status === "stale")
        ? retainAsStale()
        : { status: "loading", items: [] },
      ...retained,
    });
    // Only ever one, and only after a 304 this tab could not act on.
    let retried = false;
    // CONDITIONAL when this tab holds a validator for this agent's registry.
    // The registry changes when the agent's advertisement does, which is rare;
    // the reads are not, because every transition back to "live" buys one.
    const readRegistry = async (quoted: string | undefined): Promise<void> => {
      const answer = await api.agentSkills(sourceId, controller.signal, quoted);
      if (controller.signal.aborted || generation !== skillRequestGenerationRef.current) return;
      if (answer !== NOT_MODIFIED) {
        const { etag, ...rest } = answer;
        const next = rest as SkillRegistryState;
        setSkillRegistryState({
          sourceId,
          registry: next,
          // ONLY a READY answer's validator, which is the invariant the field
          // is declared with. The server answers 200 with `unsupported` and
          // `offline` payloads too and Express mints an ETag for those; stored,
          // one of those validators later answered 304 for a registry
          // `retainAsStale` cannot lift back to "ready", and the console sat at
          // "Loading skills…" for the rest of the session -- re-quoting the
          // same poisoned validator on every reconnect. A 200 that carries no
          // ETag DROPS the one held, rather than keeping a validator that
          // describes an older answer.
          ...(next.status === "ready" && etag !== undefined ? { etag } : {}),
        });
        return;
      }
      // What this tab holds IS the agent's registry: the "stale" a disconnect
      // marked it with is simply lifted.
      const current = skillRegistryStateRef.current;
      if (current.sourceId === sourceId && current.registry.status === "stale") {
        setSkillRegistryState({
          ...current,
          registry: { ...current.registry, status: "ready" },
        });
        return;
      }
      // A 304 for a registry there is no stale copy to lift. Either the
      // validator and the copy this tab holds have come apart, or this read is
      // simply one commit ahead of the ref it checks -- `skillRegistryStateRef`
      // is assigned by an effect, so a 304 that lands before React has
      // committed the "stale" this effect just set finds the PREVIOUS registry
      // here. Neither is something to leave the operator inside: read once more
      // without a validator rather than sit at a registry that never resolves.
      if (retried) return;
      retried = true;
      await readRegistry(undefined);
    };
    void readRegistry(held).catch(() => {
      if (controller.signal.aborted || generation !== skillRequestGenerationRef.current) return;
      setSkillRegistryState({
        sourceId,
        registry: prior.sourceId === sourceId
          && (prior.registry.status === "ready" || prior.registry.status === "stale")
          ? retainAsStale()
          : { status: "error", items: [] },
        ...retained,
      });
    });
    return () => controller.abort();
  }, [connection, selectedAgent?.status, selectedAgentId, skillRefreshToken]);

  const selectAgent = useCallback(
    (sourceId: string) => {
      const generation = beginOperatorSelection();
      // Whatever this resolves to is the operator's, never a provisional
      // restore. See `restoredSelectionRef`.
      restoredSelectionRef.current = null;
      selectedAgentRef.current = sourceId;
      setSelectedAgentId(sourceId);
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, sourceId);
      const persistedId = readPersistedThreadIds()[sourceId];
      const persisted = threads.find(
        (thread) =>
          thread.id === persistedId && thread.sourceId === sourceId && !thread.archivedAt,
      );
      const recent = persisted ?? [...threads]
        .filter((thread) => thread.sourceId === sourceId && !thread.archivedAt)
        .sort(byMostRecent)[0];
      const bucketSeeded = seededBucketsRef.current.has(threadBucketKey(sourceId, false));
      if (recent === undefined && !bucketSeeded) {
        setSelectionRequest({ kind: "bucket", generation, sourceId });
      } else if (recent !== undefined && threadCacheRef.current.get(recent.id) === undefined) {
        setSelectionRequest({
          kind: "thread",
          generation,
          threadId: recent.id,
          direct: false,
        });
      }
      setDetailLoading(recent !== undefined && threadCacheRef.current.get(recent.id) === undefined);
      selectedThreadRef.current = recent?.id ?? null;
      setSelectedThreadId(recent?.id ?? null);
      // In the SAME batch as the selection. Publishing the cached transcript
      // from the selection effect instead puts them in different commits, so
      // the header, the composer and the run controls switch a frame before the
      // transcript does and the conversation being left flashes under the new
      // one. A conversation the cache does not hold publishes as empty, which
      // is also what the operator should see while it is read.
      publishDetail(recent?.id ?? null);
      // Only a row this tab HOLDS is evidence. With one bucket per bootstrap,
      // holding none for an agent means its bucket has not been fetched yet --
      // not that the operator's last conversation there is gone -- and clearing
      // the stored id here would throw away what the page is about to open on.
      if (recent !== undefined) persistThreadId(sourceId, recent.id);
      updateThreadRoute(recent);
      setShowArchived(false);
      setActionError(null);
      // An agent switch closes the open project page; the newly selected
      // agent's projects list fresh below.
      closeProject();
      void loadProjects(sourceId).catch(() => undefined);
    },
    [beginOperatorSelection, closeProject, loadProjects, publishDetail, setSelectionRequest, threads],
  );

  const setAgentPinned = useCallback(async (sourceId: string, pinned: boolean, options?: { readonly localFeedback?: boolean }) => {
    try {
      const agent = await api.patchAgent(sourceId, pinned);
      setBootstrap((current) => current
        ? {
            ...current,
            agents: sortAgentsPinnedFirst(
              current.agents.map((item) => item.sourceId === sourceId
                ? { ...item, pinned: agent.pinned }
                : item),
            ),
          }
        : current);
      if (!options?.localFeedback) setActionError(null);
      // No refresh: the PATCH answered with the agent row it just wrote and it
      // is applied above. Re-reading every agent and every conversation to
      // learn one boolean this tab already holds is the whole cost that used to
      // follow a pin.
    } catch (pinError) {
      if (!options?.localFeedback) setActionError(errorMessage(pinError));
      throw pinError;
    }
  }, []);

  // The visible list is only one bucket. References can also point into
  // another agent's loaded page, fleet activity or a previously opened chat.
  // No read is initiated until the operator explicitly selects the chip.
  const referenceThreads = useMemo(() => {
    const known = new Map<string, ThreadSummary>();
    for (const row of projectMembers) known.set(row.id.toLowerCase(), row);
    for (const row of observedThreads) known.set(row.id.toLowerCase(), row);
    return known;
  }, [observedThreads, projectMembers]);
  const resolveThreadReference = useCallback((id: string) =>
    referenceThreads.get(id) ?? threadCacheRef.current.get(id)?.thread, [referenceThreads]);
  const listThreadReferences = useCallback(() => {
    const known = new Map(referenceThreads);
    for (const { thread } of threadCacheRef.current.snapshot()) {
      if (!known.has(thread.id.toLowerCase())) known.set(thread.id.toLowerCase(), thread);
    }
    return [...known.values()];
  }, [referenceThreads]);

  const selectThread = useCallback(
    (threadId: string) => {
      const generation = beginOperatorSelection();
      restoredSelectionRef.current = null;
      const thread = threads.find((candidate) => candidate.id === threadId);
      const direct = thread === undefined;
      if (direct || threadCacheRef.current.get(threadId) === undefined) {
        setSelectionRequest({ kind: "thread", generation, threadId, direct });
      }
      setDetailLoading(threadCacheRef.current.get(threadId) === undefined);
      if (thread) {
        setNavigationScope(navigationDestinationForThread(thread));
        selectedAgentRef.current = thread.sourceId;
        setSelectedAgentId(thread.sourceId);
        localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, thread.sourceId);
        if (!thread.archivedAt) persistThreadId(thread.sourceId, thread.id);
        updateThreadRoute(thread);
      }
      selectedThreadRef.current = threadId;
      setSelectedThreadId(threadId);
      // See `selectAgent`: same batch, so a cached conversation is on screen in
      // the commit that selects it rather than the one after.
      publishDetail(threadId);
      setActionError(null);
      if (thread === undefined) {
        const issuedAt = removedThreadsRef.current.epoch();
        // The cache's clock, quoted the way `loadThread` quotes it. A push deep
        // link and a search hit both open a conversation this tab holds no row
        // for, and that read goes out from HERE rather than from the selection
        // effect -- so without this it was the one read a write landing during
        // it could overtake silently.
        const observedAt = threadCacheRef.current.clock();
        const compactionStamp = compactionOrderRef.current.issue();
        // Claimed BEFORE the request, so the selection effect this commit is
        // about to run sees it: the two used to read the same conversation
        // twice on every deep link and every search hit.
        setDetailLoading(true);
        const request = selectionRequestRef.current;
        void boundedRequest(
          (signal) => api.thread(threadId, signal),
          THREAD_READ_TIMEOUT_MS,
        ).then((next) => {
          if (operatorSelectionRef.current !== generation
            || selectionRequestRef.current !== request) return;
          // Deleted while this fetch was outstanding: selecting it now would
          // re-add it, route to it, and persist it as this agent's selection.
          if (!admitThread(removedThreadsRef.current, next.thread, issuedAt)) return;
          const canonical = compactionOrderRef.current.accept(next.thread, compactionStamp);
          setBootstrap((current) => current === null
            ? current
            : { ...current, threads: mergeThreads(current.threads, [canonical]) });
          const entry = threadCacheRef.current.upsertFull(
            { ...next, thread: canonical },
            {
              reset: true,
              issuedAt: observedAt,
              ...(next.etag === undefined ? {} : { etag: next.etag }),
            },
          );
          selectedAgentRef.current = canonical.sourceId;
          selectedThreadRef.current = canonical.id;
          setNavigationScope(navigationDestinationForThread(canonical));
          setSelectedAgentId(canonical.sourceId);
          setSelectedThreadId(canonical.id);
          localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, canonical.sourceId);
          publishDetail(canonical.id);
          // Overtaken while it was on the wire: one more read, exactly as
          // `loadThread` does, rather than a transcript that looks settled.
          if (entry?.stale === true) scheduleRefreshRef.current({ detail: true });
          if (!canonical.archivedAt) persistThreadId(canonical.sourceId, canonical.id);
          updateThreadRoute(canonical, true);
        }).catch((selectionError: unknown) => {
          // The read this selection owns did not answer, so nothing else will:
          // the effect stood aside for it. Reported, and the spinner cleared.
          if (operatorSelectionRef.current !== generation
            || selectionRequestRef.current !== request) return;
          if (selectionError instanceof ApiError
            && selectionError.status === 404
            && selectedThreadRef.current === threadId) {
            closeMissingThread(threadId);
            return;
          }
          if (!failOwnedSelection(request, selectionError)) {
            setActionError(errorMessage(selectionError));
          }
        }).finally(() => {
          if (operatorSelectionRef.current !== generation) return;
          if (selectionRequestRef.current === request) setSelectionRequest(null);
          setDetailLoading(false);
        });
      }
    },
    [
      beginOperatorSelection,
      closeMissingThread,
      failOwnedSelection,
      publishDetail,
      setNavigationScope,
      setSelectionRequest,
      threads,
    ],
  );

  const selectCronJob = useCallback((sourceId: string, jobId: string, threadId: string) => {
    setNavigationScope("automations");
    updateCronRoute(sourceId, jobId);
    selectThread(threadId);
  }, [selectThread, setNavigationScope]);

  const setNavigationDestination = useCallback((destination: ConsoleNavigationDestination) => {
    setNavigationScope(destination);
    if (destination === "automations" && !selectedAgentCronReadRef.current) {
      setCronRefreshToken((revision) => revision + 1);
    }
    if (destination === "chats" && cronRouteSelection() !== undefined) {
      updateThreadRoute(undefined);
    }
  }, [setNavigationScope]);

  const retrySelection = useCallback(() => {
    const failure = selectionFailureRef.current;
    if (failure === null) return;
    if (failure.request.kind === "bucket") {
      selectAgent(failure.request.sourceId);
      return;
    }
    if (failure.request.kind === "thread") {
      selectThread(failure.request.threadId);
      return;
    }
    const generation = beginOperatorSelection();
    setSelectionRequest({ ...failure.request, generation });
    setCronRefreshToken((revision) => revision + 1);
  }, [beginOperatorSelection, selectAgent, selectThread, setSelectionRequest]);

  const retryThreadList = useCallback(() => {
    if (currentThreadListFailure === null) return;
    clearThreadListActionError(currentThreadListFailure);
    setThreadListFailure(null);
    setThreadListRetryRevision((revision) => revision + 1);
  }, [clearThreadListActionError, currentThreadListFailure, setThreadListFailure]);

  useEffect(() => {
    const route = cronRouteSelection();
    if (route === undefined) return;
    if (route.sourceId !== selectedAgentId || selectedCronOverview === null) return;
    const job = selectedCronOverview.jobs.find(
      (candidate) => candidate.jobId === route.jobId,
    );
    const request = selectionRequestRef.current;
    const ownsRoute = request?.kind === "cron"
      && request.generation === operatorSelectionRef.current
      && request.sourceId === route.sourceId
      && request.jobId === route.jobId;
    if (!ownsRoute) {
      // Nothing owns this route: the operator navigated browser history back
      // onto a cron URL the overview already names. Follow it as before; a job
      // the overview does not carry has no request to fail either.
      if (job !== undefined && selectedThreadRef.current !== job.threadId) selectThread(job.threadId);
      return;
    }
    if (job === undefined) {
      failOwnedSelection(request, new Error(
        selectedCronOverview.jobsTruncated
          ? "This cron conversation is not in the jobs loaded by the console. Retry after the cron overview changes."
          : "This cron conversation was not found.",
      ));
      return;
    }
    if (selectedThreadRef.current !== job.threadId) selectThread(job.threadId);
  }, [failOwnedSelection, routeRevision, selectThread, selectedAgentId, selectedCronOverview]);

  const createThread = useCallback(async (projectId?: string, owner?: {
    readonly isCurrent: () => boolean;
    readonly onSelectionInstalled: (proof: { readonly generation: number; readonly thread: ThreadSummary }) => void;
  }) => {
    if (!selectedAgentId) throw new Error("Select an agent before starting a conversation.");
    const transferBrowser = selectedThreadRef.current === null ? browserBirth(selectedAgentId) : undefined;
    if (!owner || owner.isCurrent()) setNavigationScope("chats");
    const unresolved = selectionRequestRef.current;
    const supersedesRestoredRead = unresolved?.kind === "thread"
      && restoredSelectionRef.current === unresolved.threadId;
    // A restored read is not an operator choice. Keep the long-standing
    // programmatic escape hatch that lets an explicit create replace it; UI
    // entry points remain disabled by `selectionLoading`, while operator-owned
    // bucket/thread/cron navigation still has to settle first.
    if (!supersedesRestoredRead && (!owner || owner.isCurrent())) requireResolvedSelection();
    const request: CreateThreadRequest = {
      generation: operatorSelectionRef.current,
      sourceId: selectedAgentId,
    };
    if (!owner || owner.isCurrent()) setCreateThreadRequest(request);
    try {
      const issuedAt = removedThreadsRef.current.epoch();
      const draftPreferenceKey = preferenceKeyForThread(selectedAgentId, null);
      const catalog = Object.fromEntries(Object.entries(catalogByProvider).map(([provider, state]) => [provider, state.models]));
      const draft = validateRunPreference(selectedAgent, {
        model: modelByContext[draftPreferenceKey] ?? "", effort: effortByContext[draftPreferenceKey] ?? "",
        ...(Object.hasOwn(context1MByContext, draftPreferenceKey) ? { context1M: context1MByContext[draftPreferenceKey] } : {}),
      }, selectedAgent?.providers?.map((provider) => provider.id), catalog,
      Object.hasOwn(modelByContext, draftPreferenceKey) ? undefined : selectedAgent?.runSettings.effective.model);
      const selected = (modelByContext[draftPreferenceKey] && selectedAgent ? effectiveModelForAgent(selectedAgent, modelByContext[draftPreferenceKey]!) : Object.hasOwn(modelByContext, draftPreferenceKey)
        ? selectedAgent?.defaultModel : selectedAgent?.runSettings.effective.model) ?? selectedAgent?.defaultModel;
      const eligible = (selectedAgent?.modelOptions?.[selected ?? ""] ?? findCatalogModel(catalog, selected ?? ""))?.supportsContext1M === true;
      // A pinned model inherits its own configured policy, not another model's web default.
      const contextSelection = Object.hasOwn(context1MByContext, draftPreferenceKey) ? draft.context1M ?? null
        : Object.hasOwn(modelByContext, draftPreferenceKey) && selectedAgent?.runSettings.override?.context1M !== undefined ? null : undefined;
      const runConfig = {
        ...(Object.hasOwn(modelByContext, draftPreferenceKey)
          ? { model: modelByContext[draftPreferenceKey] || null }
          : {}),
        ...(eligible && contextSelection !== undefined ? { context1M: contextSelection } : {}),
        ...(Object.hasOwn(effortByContext, draftPreferenceKey)
          ? { effort: effortByContext[draftPreferenceKey] || null }
          : {}),
      };
      const thread = await boundedRequest(
        (signal) => api.createThread(selectedAgentId, runConfig, signal, projectId),
      );
      // The server commits and emits `threads.changed` before this POST
      // answers, so by the time it does the console may have admitted this
      // conversation from an SSE refresh -- and the operator may have deleted
      // it. Prepending the response blind therefore either listed it twice or
      // undid the delete. Every other insertion path was routed through the
      // tombstone and `mergeThreads`; this one was not.
      if (!admitThread(removedThreadsRef.current, thread, issuedAt)) {
        throw new Error("This conversation was deleted.");
      }
      setBootstrap((current) =>
        current ? { ...current, threads: mergeThreads(current.threads, [thread]) } : current,
      );
      threadCacheRef.current.upsertFull({ thread, messages: [] });
      // A project birth joins its page immediately; its summary counts arrive
      // over project events from the server.
      if (thread.projectId !== null && thread.projectId === openProjectIdRef.current) {
        setProjectMemberState((current) => current.ids.includes(thread.id) ? current : {
          ids: [thread.id, ...current.ids],
          byId: { ...current.byId, [thread.id]: thread },
        });
      }
      // Listing/cache/project membership describe a committed server thread.
      // Draft consumption and selection are user-owned: a cancelled attachment
      // operation has no authority over anything authored after cancellation.
      // Unowned creation retains its ordinary draft-transfer semantics.
      if (owner?.isCurrent() ?? true) {
        transferComposerDraft(selectedAgentId, null, thread.id);
        setModelByContext((current) => {
          if (current[draftPreferenceKey] === undefined) return current;
          const next = { ...current };
          delete next[draftPreferenceKey];
          return next;
        });
        setEffortByContext((current) => {
          if (current[draftPreferenceKey] === undefined) return current;
          const next = { ...current };
          delete next[draftPreferenceKey];
          return next;
        });
        setContext1MByContext((current) => { const next = { ...current }; delete next[draftPreferenceKey]; return next; });
        if (operatorSelectionRef.current === request.generation
          && selectedAgentRef.current === request.sourceId) {
          transferBrowser?.(thread);
          beginOperatorSelection();
          // An owned birth replaces only its own restored read.
          restoredSelectionRef.current = null;
          selectedThreadRef.current = thread.id;
          // Publish the exact installed identity synchronously, before React can
          // observe the keyed handoff or the awaiting caller resumes.
          owner?.onSelectionInstalled({ generation: operatorSelectionRef.current, thread });
          setSelectedThreadId(thread.id);
          persistThreadId(selectedAgentId, thread.id);
          setShowArchived(false);
          updateThreadRoute(thread);
          publishDetail(thread.id);
          setActionError(null);
        }
      }
      return thread;
    } catch (createError) {
      if (operatorSelectionRef.current === request.generation
        && selectedAgentRef.current === request.sourceId
        && (owner?.isCurrent() ?? true)) {
        setActionError(errorMessage(createError));
      }
      throw createError;
    } finally {
      // A superseded request may finish after a newer create has taken
      // ownership. Object identity keeps that late completion from clearing
      // the newer request's pending UI.
      if (createThreadRequestRef.current === request) setCreateThreadRequest(null);
    }
  }, [
    beginOperatorSelection,
    browserBirth,
    catalogByProvider,
    selectedAgent,
    context1MByContext,
    effortByContext,
    modelByContext,
    publishDetail,
    requireResolvedSelection,
    selectedAgentId,
    setCreateThreadRequest,
    setNavigationScope,
  ]);

  const cronReplyState = useCallback((sourceId: string, jobId: string, runId: string) =>
    cronReplyStates[cronReplyKey(sourceId, jobId, runId)] ?? { status: "idle" }, [cronReplyStates]);

  const consumeComposerFocus = useCallback((threadId: string) => {
    setComposerFocusThreadId((current) => current === threadId ? null : current);
  }, []);

  const replyToCronRun = useCallback((source: CronReplySource): Promise<void> => {
    const key = cronReplyKey(source.sourceId, source.jobId, source.runId);
    const running = cronReplyInFlightRef.current.get(key);
    if (running !== undefined) return running.promise;

    const operation = (async (): Promise<void> => {
      const recovered = findCronReplyRecoveryReference(source.sourceId, source.jobId, source.runId);
      const reference: CronReplyRecoveryReference = recovered ?? {
        ...source,
        operationId: crypto.randomUUID(),
      };
      if (connection !== "live") {
        const message = "The agent is offline. Reply was not started.";
        setCronReplyStates((current) => ({
          ...current,
          [key]: { status: recovered === undefined ? "error" : "retry", message },
        }));
        throw new Error(message);
      }

      // Persist the identity before the request. A reload may offer an explicit
      // retry, but it never replays this operation automatically.
      rememberCronReplyRecoveryReference(reference);
      setCronReplyStates((current) => ({ ...current, [key]: { status: "importing" } }));
      const issuedAt = removedThreadsRef.current.epoch();
      try {
        const receipt = await boundedRequest((signal) => api.cronReply(
          source.sourceId,
          source.jobId,
          source.runId,
          { operationId: reference.operationId, snapshotKind: reference.snapshotKind },
          signal,
        ));
        if (receipt.operationId !== reference.operationId
          || receipt.sourceId !== source.sourceId
          || receipt.jobId !== source.jobId
          || receipt.runId !== source.runId
          || receipt.thread.sourceId !== source.sourceId
          || receipt.messages.length !== 1
          || receipt.messages.some((message) => message.threadId !== receipt.thread.id)) {
          throw new Error("Cron Reply returned a mismatched conversation receipt.");
        }
        if (!admitThread(removedThreadsRef.current, receipt.thread, issuedAt)) {
          forgetCronReplyRecoveryReference(reference.operationId);
          const message = "This imported conversation was deleted.";
          setCronReplyStates((current) => ({ ...current, [key]: { status: "error", message } }));
          throw new ApiError(message, 410, "cron_reply_gone");
        }

        // This is one captured-source transition. It deliberately supersedes
        // navigation that happened while the import was pending: Reply targets
        // the exact row activated, never whichever agent is selected later.
        beginOperatorSelection();
        restoredSelectionRef.current = null;
        selectedAgentRef.current = receipt.thread.sourceId;
        selectedThreadRef.current = receipt.thread.id;
        detailThreadRef.current = receipt.thread;
        showArchivedRef.current = false;
        const mergedThreads = mergeThreads(threadsRef.current, [receipt.thread]);
        threadsRef.current = mergedThreads;
        setBootstrap((current) => current === null
          ? current
          : { ...current, threads: mergeThreads(current.threads, [receipt.thread]) });
        threadCacheRef.current.upsertFull(
          { thread: receipt.thread, messages: receipt.messages },
          { reset: true },
        );
        threadCacheRef.current.setSelected(receipt.thread.id);
        forgetComposerDraft(receipt.thread.sourceId, receipt.thread.id);
        setNavigationScope(navigationDestinationForThread(receipt.thread));
        setSelectedAgentId(receipt.thread.sourceId);
        setSelectedThreadId(receipt.thread.id);
        setShowArchived(false);
        localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, receipt.thread.sourceId);
        persistThreadId(receipt.thread.sourceId, receipt.thread.id);
        updateThreadRoute(receipt.thread);
        publishDetail(receipt.thread.id);
        setComposerFocusThreadId(receipt.thread.id);
        setActionError(null);
        forgetCronReplyRecoveryReference(reference.operationId);
        setCronReplyStates((current) => ({ ...current, [key]: { status: "idle" } }));
      } catch (replyError) {
        const currentReference = findCronReplyRecoveryReference(source.sourceId, source.jobId, source.runId);
        const pendingOperationId = replyError instanceof ApiError
          && replyError.code === "cron_reply_pending"
          && typeof replyError.details?.operationId === "string"
          ? replyError.details.operationId
          : undefined;
        if (pendingOperationId !== undefined) {
          forgetCronReplyRecoveryReference(reference.operationId);
          rememberCronReplyRecoveryReference({ ...reference, operationId: pendingOperationId });
        }
        const preflightUnavailable = replyError instanceof ApiError
          && (replyError.code === "cron_reply_agent_offline"
            || replyError.code === "cron_reply_unsupported");
        // Offline/unsupported proves a new operation was never reserved, but it
        // does not settle an operation recovered from an earlier unknown POST.
        // That earlier request may still complete, so retain and retry its exact
        // identity rather than allowing the next click to create a duplicate.
        const unresolvedPreflight = preflightUnavailable
          && (recovered !== undefined || pendingOperationId !== undefined);
        const definitiveCode = replyError instanceof ApiError
          && !unresolvedPreflight
          && (replyError.code === "cron_reply_agent_offline"
            || replyError.code === "cron_reply_conflict"
            || replyError.code === "cron_reply_failed"
            || replyError.code === "cron_reply_gone"
            || replyError.code === "cron_reply_operation_conflict"
            || replyError.code === "cron_reply_run_not_found"
            || replyError.code === "cron_reply_unavailable"
            || replyError.code === "cron_reply_detail_unavailable"
            || replyError.code === "cron_reply_unsupported");
        // A transport failure, local deadline, malformed success receipt, or
        // generic server failure cannot prove whether canonical import landed.
        // Keep the same durable operation for an explicit retry.
        const retryable = unresolvedPreflight || (!definitiveCode && (!(replyError instanceof ApiError)
          || replyError.code === "cron_reply_outcome_unknown"
          || replyError.code === "cron_reply_pending"
          || replyError.status >= 500));
        if (retryable) {
          const message = cronReplyPendingMessage(replyError) ?? errorMessage(replyError);
          setCronReplyStates((current) => ({ ...current, [key]: { status: "retry", message } }));
        } else if (currentReference?.operationId === reference.operationId) {
          forgetCronReplyRecoveryReference(reference.operationId);
          setCronReplyStates((current) => ({
            ...current,
            [key]: { status: "error", message: errorMessage(replyError) },
          }));
        }
        throw replyError;
      }
    })();
    cronReplyInFlightRef.current.set(key, { source, promise: operation });
    void operation.finally(() => {
      if (cronReplyInFlightRef.current.get(key)?.promise === operation) {
        cronReplyInFlightRef.current.delete(key);
      }
    }).catch(() => undefined);
    return operation;
  }, [beginOperatorSelection, connection, publishDetail, setActionError, setNavigationScope]);

  /**
   * A run-defaults answer says what THAT write committed, and only about run
   * settings. It never replaces the rest of the summary (stars, pins, logo),
   * and once a newer agent list has reached this tab it is not applied at
   * all: the bootstrap that list came from, or the reconcile scheduled here,
   * is the authority.
   */
  const applyRunSettingsUpdate = useCallback((agent: AgentSummary, epoch: number) => {
    if (agentListEpochRef.current !== epoch) {
      scheduleRefreshRef.current({ bootstrap: true });
      return;
    }
    setBootstrap((current) => current === null
      ? current
      : {
          ...current,
          agents: current.agents.map((item) => item.sourceId === agent.sourceId ? { ...item, runSettings: agent.runSettings } : item),
        });
  }, []);

  // Feedback belongs to the Settings source/visit, not the Dashboard's global action toast.
  const updateAgentLogo = useCallback(async (sourceId: string, previousUrl: string | undefined, file: File | null) => {
    const { logoUrl } = await (file === null ? api.deleteAgentLogo(sourceId) : api.putAgentLogo(sourceId, file));
    // Do not replace the rest of the agent summary or roll back a newer SSE snapshot.
    setBootstrap((current) => current === null ? current : {
      ...current, agents: current.agents.map((item) => item.sourceId === sourceId && item.logoUrl === previousUrl
        ? { ...item, logoUrl } : item),
    });
    if (connection !== "live") scheduleRefreshRef.current({ bootstrap: true });
  }, [connection]);

  const setAgentRunDefaults = useCallback(async (sourceId: string, model: string | null, effort: string | null, context1M?: boolean | null) => {
    const epoch = agentListEpochRef.current;
    const agent = await api.setAgentRunDefaults(sourceId, { model, effort, ...(context1M === undefined ? {} : { context1M }) });
    applyRunSettingsUpdate(agent, epoch);
  }, [applyRunSettingsUpdate]);

  const clearAgentRunDefaults = useCallback(async (sourceId: string) => {
    const epoch = agentListEpochRef.current;
    const agent = await api.clearAgentRunDefaults(sourceId);
    applyRunSettingsUpdate(agent, epoch);
  }, [applyRunSettingsUpdate]);

  const setAgentRunPreset = useCallback(async (sourceId: string, action: "star" | "unstar", preset: RunPreset) => {
    const epoch = agentListEpochRef.current;
    try {
      const agent = await api.patchAgentRunPresets(sourceId, { action, preset });
      // The answer is the list as THIS write committed it. Another device can
      // have starred since, so it is applied only while no newer agent list
      // reached this tab, and only its presets: never a whole older summary.
      if (agentListEpochRef.current === epoch && agent.runPresets !== undefined) {
        const runPresets = agent.runPresets;
        setBootstrap((current) => current === null ? current : {
          ...current,
          agents: current.agents.map((item) => item.sourceId === sourceId ? { ...item, runPresets } : item),
        });
      }
    } finally {
      // Success or failure, the bootstrap is the authority: it converges on
      // other devices' edits and drops the stars a server without the route
      // (an older console behind a stale tab) never had.
      loadAgents();
    }
  }, [loadAgents]);

  const fetchThreadSummary = useCallback(async (threadId: string): Promise<ThreadSummary> => {
    const known = threads.find((candidate) => candidate.id === threadId) ??
      (detail?.thread.id === threadId ? detail.thread : undefined);
    if (known !== undefined) return known;
    const issuedAt = removedThreadsRef.current.epoch();
    const fetched = await boundedRequest(
      (signal) => api.thread(threadId, signal),
      THREAD_READ_TIMEOUT_MS,
    );
    if (!admitThread(removedThreadsRef.current, fetched.thread, issuedAt)) {
      throw new Error("This conversation was deleted.");
    }
    setBootstrap((current) => current === null
      ? current
      : { ...current, threads: mergeThreads(current.threads, [fetched.thread]) });
    return fetched.thread;
  }, [detail, threads]);

  // A flat cursor page can split a family in either direction. Fill only
  // those holes, without moving the cursor, opening a transcript, or treating
  // a child event as a new revision of the parent. Parent totals are hints:
  // deletions may leave them high until the next authoritative page read.
  const missingFamilies = useMemo(() => {
    const groups = groupBranches(threads);
    const byId = new Map(threads.map(row => [row.id, row]));
    const missing = new Map<string, "parent" | "children">();
    for (const row of selectedThread ? [selectedThread, ...threads] : threads) {
      if (row.sourceId !== selectedAgentId) continue;
      if (row.parentThreadId && !byId.has(row.parentThreadId)) missing.set(row.parentThreadId, "parent");
      if (row.branches && row.branches.total > (groups.get(row.id)?.length ?? 0)) missing.set(row.id, "children");
    }
    return missing;
  }, [threads, selectedAgentId, selectedThread]);
  type FamilyRead = { kind: "parent" | "children"; controller: AbortController; retry?: number };
  const familyReads = useRef(new Map<string, FamilyRead>());
  const familyQueue = useRef(Promise.resolve());
  useEffect(() => {
    const reads = familyReads.current;
    return () => {
      for (const read of reads.values()) {
        clearTimeout(read.retry);
        read.controller.abort();
      }
      reads.clear();
    };
  }, []);
  useEffect(() => {
    const reads = familyReads.current;
    // A dropped stream can leave the browser online. Cancel both queued and
    // in-flight work, including exhausted slots, so a live stream gets a fresh
    // attempt for any family still split across pages after resync.
    for (const [id, read] of reads) {
      if (connection === "live" && missingFamilies.get(id) === read.kind) continue;
      clearTimeout(read.retry);
      read.controller.abort();
      reads.delete(id);
    }
    if (connection !== "live") return;
    for (const [id, kind] of missingFamilies) {
      if (reads.has(id)) continue;
      const read: FamilyRead = { kind, controller: new AbortController() };
      reads.set(id, read);
      // A parent lookup returns a transcript page as well as a summary. Don't
      // fan those reads out across an entire bucket or retain the messages.
      const load = async () => {
        if (reads.get(id) !== read) return;
        const issuedAt = removedThreadsRef.current.epoch();
        const rows = await boundedRequest(async deadline => {
          const signal = anySignal(read.controller.signal, deadline);
          return kind === "parent" ? [(await api.thread(id, signal)).thread] : (await api.branches(id, signal)).threads;
        }, THREAD_READ_TIMEOUT_MS);
        if (reads.get(id) !== read) return;
        const admitted = admitThreads(removedThreadsRef.current, rows, issuedAt)
          .filter(row => !threadsRef.current.some(held => held.id === row.id && held.revision >= row.revision));
        if (!admitted.length) return;
        setBootstrap(current => current && { ...current, threads: mergeThreads(current.threads, admitted) });
        for (const row of admitted) syncProjectMember(row);
      };
      // Keep the slot during backoff so SSE churn can't multiply retries. A
      // successful read with a stale total is not a reason to poll again.
      const enqueue = (attempt: number) => {
        familyQueue.current = familyQueue.current.then(load).catch(() => {
          if (reads.get(id) !== read) return;
          if (attempt < 2) {
            read.retry = window.setTimeout(() => enqueue(attempt + 1), 500 * 4 ** attempt);
            return;
          }
          const selectedId = selectedThreadRef.current;
          const selected = threadsRef.current.find(row => row.id === selectedId) ?? detailThreadRef.current;
          if (selectedId === id || (kind === "parent" && selected?.id === selectedId && selected.parentThreadId === id)) {
            setActionError("Some branches could not be loaded. Reconnect to refresh them.");
          }
        });
      };
      enqueue(0);
    }
  }, [connection, missingFamilies, setActionError, syncProjectMember]);

  const enqueueThreadWrite = useCallback(<T,>(
    threadId: string,
    run: (signal: AbortSignal) => Promise<T>,
    timeoutMs?: number,
  ): Promise<T> => threadWriteChainRef.current.enqueue(threadId, run, timeoutMs), []);

  const settleThreadWrites = useCallback(
    async (threadId: string): Promise<void> => threadWriteChainRef.current.settle(threadId),
    [],
  );

  /**
   * Open one project's page: point at its agent in the chats scope and read
   * its first member page. Unknown ids are re-listed once before giving up, so
   * a project created in another tab still opens.
   */
  const openProjectById = useCallback((projectId: string) => {
    const find = (): ProjectSummary | undefined => Object.values(projectsByAgentRef.current)
      .flatMap((list) => list)
      .find((item) => item.id === projectId);
    const open = (project: ProjectSummary): void => {
      if (project.sourceId !== selectedAgentRef.current) selectAgent(project.sourceId);
      setNavigationScope("chats");
      setShowArchived(false);
      openProjectIdRef.current = project.id;
      setOpenProjectId(project.id);
      setProjectMemberState(EMPTY_PROJECT_MEMBERS);
      setProjectMembersCursor(null);
      projectMembersCursorRef.current = null;
      setProjectMembersError(null);
      void loadProjectMembers(project.id, true).catch(() => undefined);
    };
    const found = find();
    if (found !== undefined) {
      open(found);
      return;
    }
    const sourceId = selectedAgentRef.current;
    if (sourceId === null) return;
    void loadProjects(sourceId).then((projects) => {
      const reloaded = projects.find((project) => project.id === projectId);
      if (reloaded !== undefined && openProjectIdRef.current !== projectId) open(reloaded);
    }).catch(() => undefined);
  }, [loadProjectMembers, loadProjects, selectAgent, setNavigationScope, setShowArchived]);

  const setThreadTag = useCallback(async (threadId: string, tagId: string, checked: boolean): Promise<void> => {
    const change = { threadId, tagId, checked };
    setPendingTagChanges((pending) => [...pending, change]);
    setActionError(null);
    try {
      const target = await fetchThreadSummary(threadId);
      const issuedAt = removedThreadsRef.current.epoch();
      const thread = await enqueueThreadWrite(threadId, async (signal) => {
        // PATCH replaces the whole list. Compose only with confirmed changes,
        // including the preceding write even if React hasn't rendered it yet.
        const listed = threadsRef.current.find((item) => item.id === threadId);
        const cached = threadCacheRef.current.get(threadId)?.thread;
        const latest = [listed, cached, tagWriteResultsRef.current.get(threadId)].reduce<ThreadSummary>(newerProjection, target);
        const tagIds = applyTagChange(latest.tagIds ?? [], change);
        const saved = await api.patchThread(threadId, { tagIds }, signal);
        tagWriteResultsRef.current.set(threadId, saved);
        return saved;
      });
      applyThreadUpdate(thread, issuedAt);
      syncProjectMember(thread);
    } catch (error) {
      setActionError(errorMessage(error));
      throw error;
    } finally {
      setPendingTagChanges((pending) => pending.filter((item) => item !== change));
    }
  }, [applyThreadUpdate, enqueueThreadWrite, fetchThreadSummary, setActionError, syncProjectMember]);

  const setThreadProject = useCallback(async (threadId: string, projectId: string | null): Promise<void> => {
    try {
      const target = await fetchThreadSummary(threadId);
      const issuedAt = removedThreadsRef.current.epoch();
      const thread = await enqueueThreadWrite(target.id, (signal) =>
        api.patchThread(target.id, { projectId }, signal));
      applyThreadUpdate(thread, issuedAt);
      syncProjectMember(thread);
      setActionError(null);
    } catch (error) {
      setActionError(errorMessage(error));
      throw error;
    }
  }, [applyThreadUpdate, enqueueThreadWrite, fetchThreadSummary, syncProjectMember]);

  const loadMoreProjectMembers = useCallback(async (): Promise<void> => {
    const projectId = openProjectIdRef.current;
    if (projectId === null || projectMembersCursorRef.current === null) return;
    await loadProjectMembers(projectId);
  }, [loadProjectMembers]);

  const renameThread = useCallback(async (threadId: string, title: string) => {
    const trimmed = title.trim();
    if (!trimmed) return;
    try {
      const target = await fetchThreadSummary(threadId);
      const issuedAt = removedThreadsRef.current.epoch();
      // Queued and bounded like every other write to this conversation. Rename,
      // archive and the override writes all PATCH the same row and all apply
      // the COMPLETE thread the server returns, so two in flight together let
      // the older response overwrite the newer state: holding a rename until an
      // archive had completed put `archivedAt` back to null.
      const thread = await enqueueThreadWrite(target.id, (signal) =>
        api.patchThread(target.id, { title: trimmed }, signal));
      applyThreadUpdate(thread, issuedAt);
    } catch (renameError) {
      setActionError(errorMessage(renameError));
      throw renameError;
    }
  }, [applyThreadUpdate, enqueueThreadWrite, fetchThreadSummary]);

  const branchAction = useCallback(async (id: string, action: import("./branches").BranchAction) => {
    const issuedAt = removedThreadsRef.current.epoch();
    const generation = operatorSelectionRef.current;
    try {
      const thread = await enqueueThreadWrite(id, signal => api.branchAction(id, action, signal));
      if (!admitThread(removedThreadsRef.current, thread, issuedAt)) return;
      applyThreadUpdate(thread, issuedAt);
      syncProjectMember(thread);
      if (action.kind === "create" && generation === operatorSelectionRef.current && selectedThreadRef.current === id) {
        selectThread(thread.id);
      }
    } catch (error) {
      // No completed turn to branch from is an answer, not a failure: the
      // branch scope records it and says so quietly.
      const nothing = error instanceof ApiError && error.code === "nothing_to_branch";
      if (selectedThreadRef.current === id && !nothing) setActionError(errorMessage(error));
      throw error;
    }
  }, [applyThreadUpdate, enqueueThreadWrite, selectThread, syncProjectMember]);

  const archiveThread = useCallback(
    async (threadId: string) => {
      try {
        const target = await fetchThreadSummary(threadId);
        const issuedAt = removedThreadsRef.current.epoch();
        const thread = await enqueueThreadWrite(target.id, (signal) =>
          api.patchThread(target.id, { archived: true }, signal));
        forgetBrowser(thread);
        applyThreadUpdate(thread, issuedAt);
        if (selectedThreadRef.current === target.id || selectedThreadRef.current === threadId) {
          const generation = beginOperatorSelection();
          restoredSelectionRef.current = null;
          const replacement = visibleThreads.find((item) => item.id !== target.id && item.parentThreadId !== target.id);
          installReplacementSelection(replacement, generation);
          persistThreadId(thread.sourceId, replacement?.id ?? null);
        } else if (readPersistedThreadIds()[thread.sourceId] === target.id) {
          persistThreadId(thread.sourceId, null);
        }
        if (thread.trigger === undefined && thread.messageCount === 0) {
          try {
            await deleteThreadRef.current(thread.id, { emptyOnly: true });
          } catch (emptyDeleteError) {
            if (emptyDeleteError instanceof ApiError && emptyDeleteError.code === "thread_not_empty") {
              // The summary was stale or activity arrived after the archive.
              // The server kept the conversation, which is the successful
              // archive outcome the operator was promised for nonempty work.
              setActionError(null);
              return;
            }
            throw emptyDeleteError;
          }
        }
      } catch (archiveError) {
        setActionError(errorMessage(archiveError));
        throw archiveError;
      }
    },
    [
      applyThreadUpdate,
      beginOperatorSelection,
      enqueueThreadWrite,
      fetchThreadSummary,
      forgetBrowser,
      installReplacementSelection,
      visibleThreads,
    ],
  );

  const unarchiveThread = useCallback(async (threadId: string) => {
    try {
      const target = await fetchThreadSummary(threadId);
      const issuedAt = removedThreadsRef.current.epoch();
      const thread = await enqueueThreadWrite(target.id, (signal) =>
        api.patchThread(target.id, { archived: false }, signal));
      applyThreadUpdate(thread, issuedAt);
      if (selectedThreadRef.current === target.id || selectedThreadRef.current === threadId) {
        const generation = beginOperatorSelection();
        restoredSelectionRef.current = null;
        const replacement = visibleThreads.find((item) => item.id !== target.id);
        installReplacementSelection(replacement, generation);
      }
    } catch (unarchiveError) {
      setActionError(errorMessage(unarchiveError));
      throw unarchiveError;
    }
  }, [
    applyThreadUpdate,
    beginOperatorSelection,
    enqueueThreadWrite,
    fetchThreadSummary,
    installReplacementSelection,
    visibleThreads,
  ]);

  /**
   * Everything a CONFIRMED delete leaves this tab to clean up.
   *
   * Shared by the success path and by a failure whose reconciliation proved the
   * server applied it anyway, because both end in the same place: the
   * conversation does not exist. Deliberately unreachable from an UNCONFIRMED
   * failure -- dropping the run preference of a conversation that still exists
   * is the one-way door the previous round shipped.
   */
  const completeThreadRemoval = useCallback((thread: ThreadSummary, requestedId: string) => {
    // Nothing can write to it again, so its write generation is dead weight.
    overrideWriteRef.current.delete(thread.id);
    forgetBrowser(thread);
    forgetComposerDraft(thread.sourceId, thread.id);
    forgetComposerDraft(thread.sourceId, requestedId);
    const preferenceKey = preferenceKeyForThread(thread.sourceId, thread.id);
    setModelByContext((current) => {
      const next = { ...current };
      delete next[preferenceKey];
      return next;
    });
    setEffortByContext((current) => {
      const next = { ...current };
      delete next[preferenceKey];
      return next;
    });
    setContext1MByContext((current) => { const next = { ...current }; delete next[preferenceKey]; return next; });
    setBootstrap((current) => current
      ? { ...current, threads: current.threads.filter((item) => item.id !== thread.id) }
      : current);
    threadCacheRef.current.evict(thread.id);
    threadCacheRef.current.evict(requestedId);
    // The device is told OUTRIGHT, not left to infer it from a flush: a sweep
    // only removes rows this tab wrote, and a conversation the operator deleted
    // has to go whoever wrote its row.
    unreadRef.current.forget([thread.id, requestedId]);
    void persistenceRef.current?.forget([thread.id, requestedId]).catch(() => undefined);
    if (selectedThreadRef.current === thread.id || selectedThreadRef.current === requestedId) {
      const replacement = visibleThreads.find((item) => item.id !== thread.id && item.parentThreadId !== thread.id);
      const generation = beginOperatorSelection();
      restoredSelectionRef.current = null;
      installReplacementSelection(replacement, generation);
    }
    if (readPersistedThreadIds()[thread.sourceId] === thread.id) {
      persistThreadId(thread.sourceId, null);
    }
    setActionError(null);
  }, [beginOperatorSelection, forgetBrowser, installReplacementSelection, visibleThreads]);
  // Assigned during render: it changes with the visible listing, and putting it
  // in the SSE effect's dependencies would tear down and reopen the event
  // stream every time a conversation moved.
  completeThreadRemovalRef.current = completeThreadRemoval;

  /**
   * The deletes this tab has on the wire, by the conversation they remove.
   *
   * KEYED BY THE ID THE CALLER ASKED FOR, which is the conversation:
   * `fetchThreadSummary` resolves a summary BY id, so the row it hands back is
   * always the row that was asked for.
   */
  const deletesInFlightRef = useRef(new Map<string, Promise<void>>());

  /** Everything one delete of one conversation does -- see {@link deleteThread}. */
  const runThreadDelete = useCallback(async (
    threadId: string,
    options: { readonly emptyOnly?: boolean } = {},
  ) => {
    try {
      const thread = await fetchThreadSummary(threadId);
      // Tombstoned BEFORE the round trip, and reversed if the round trip proves
      // the server refused it. Recorded afterwards, every response that arrived
      // DURING the delete -- the bootstrap `refreshNow` issues on the delete's
      // own SSE event, a queued write's result -- was admitted, and the
      // conversation came back.
      //
      // Deliberately NOT queued behind this conversation's other writes, unlike
      // every other mutation. A delete produces no thread snapshot for a later
      // response to overwrite, and the tombstone already makes every earlier
      // response inert, so ordering buys nothing here -- while queueing would
      // make the operator wait out a stalled write's full deadline before a
      // conversation they asked to remove disappeared. It is still bounded.
      const wasSelected = selectedThreadRef.current === thread.id
        || selectedThreadRef.current === threadId;
      const selectionAtRequest = operatorSelectionRef.current;
      removedThreadsRef.current.remember(thread.id, thread);
      // `startBoundedRequest`, not `boundedRequest`: the reconciliation needs
      // the request's REAL settlement, not the caller's. See
      // `reconcileFailedDelete` -- a read issued while this DELETE is still on
      // the wire cannot order itself against it.
      const attempt = startBoundedRequest((signal) =>
        api.deleteThread(thread.id, signal, options.emptyOnly === true));
      try {
        await attempt.result;
      } catch (deleteRequestError) {
        // A rejection says the ANSWER did not arrive. Restoring on every one of
        // them treated it as proof the request was never applied, and the
        // server commits the row deletion before it awaits attachment cleanup
        // and emits its invalidations -- so a dropped answer or this console's
        // own deadline resurrected a conversation the server no longer had,
        // over an authoritative refresh that had already removed it.
        const outcome = await reconcileFailedDelete(thread.id, attempt.landed);
        if (outcome.verdict === "applied") {
          // Confirmed gone: either the abandoned request landed after the
          // caller gave up, or a read issued once it had settled was answered
          // "not found". The operator asked for exactly this, so the tombstone
          // stands and the local cleanup runs. Not a failure reported as a
          // success -- a postcondition that was CHECKED rather than assumed.
          completeThreadRemoval(thread, threadId);
          return;
        }
        if (outcome.thread === undefined) {
          // Nothing was even OBSERVED: the reconciling read failed too, or
          // there was never a point to read from. Neither assumption is
          // available -- restoring may resurrect a deleted conversation, and
          // keeping the tombstone hides a live one for the rest of its
          // lifetime. So stop asserting anything -- drop the tombstone, keep
          // the local projection as the last thing the server actually said,
          // and ask it again. Nothing that a confirmed delete cleans up is
          // touched.
          //
          // FORGOTTEN, not released: the delete may well have been applied, so
          // the fence stays and a response issued before it still cannot put
          // the conversation back. Only what the refresh below returns can.
          removedThreadsRef.current.forget(thread.id);
          queueRefresh();
          throw deleteRequestError;
        }
        // A read issued once the DELETE had settled still found the
        // conversation, so whatever happened to the request there is a row to
        // put back, and the server's own answer is the thing to put back.
        //
        // The FENCE is the entire difference between the two ways of arriving
        // here, and it turns on whether the server ANSWERED.
        //
        // RELEASED on a refusal: the server told us it applied nothing, so a
        // response issued before the delete is no longer stale about whether
        // the conversation exists and must not be fenced out. A pre-delete
        // bootstrap answering after this repair would otherwise drop the row
        // straight back out of a sidebar with no refresh coming.
        //
        // FORGOTTEN on anything else: a rejection that was not an answer leaves
        // the DELETE possibly still running, so the sighting above is a
        // sighting and not a promise. The row is restored -- it is the freshest
        // thing the server has said -- while the fence stays, because a
        // response ISSUED BEFORE the delete is still no evidence the row
        // survived, and dropping the fence on a delete that then commits let
        // exactly such a response walk the conversation back into the sidebar
        // over the refresh that had just removed it.
        //
        // Either way this is not undoing the delete. Every response that
        // answered while the tombstone stood -- the bootstrap `refreshNow`
        // issues on the delete's own SSE event above all -- has already
        // filtered this conversation out of the projection, and nothing else
        // puts it back: the shipped test only proved that a LATER refresh
        // eventually would. The tombstone hands back the newest projection it
        // suppressed, so the repair happens here, where the failure is.
        const suppressed = outcome.verdict === "refused"
          ? removedThreadsRef.current.release(thread.id)
          : removedThreadsRef.current.forget(thread.id);
        const restored = newerProjection(suppressed ?? thread, outcome.thread);
        applyThreadUpdate(restored, removedThreadsRef.current.epoch());
        // A sighting is not a settlement, so an unknown verdict still ASKS. The
        // row above is the best projection this tab has and the operator gets
        // it back immediately; the refresh is what converges if the delete this
        // console could not account for turns out to have committed after all.
        if (outcome.verdict !== "refused") queueRefresh();
        // A bootstrap that answered while it was tombstoned also re-resolved
        // the selection over a sidebar this conversation was missing from, so
        // restoring the row without the selection left the operator staring at
        // an empty pane. Only when the OPERATOR has not chosen somewhere else
        // since -- see `operatorSelectionRef`; an automatic re-resolution is
        // not a choice, and a deliberate move to another agent is. The agent
        // comes back with it, because the automatic re-resolution can move that
        // too, and a conversation restored under another agent is targeted by
        // run actions the console is showing someone else's capabilities for.
        if (wasSelected && operatorSelectionRef.current === selectionAtRequest) {
          selectedAgentRef.current = restored.sourceId;
          setSelectedAgentId(restored.sourceId);
          localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, restored.sourceId);
          selectedThreadRef.current = restored.id;
          setSelectedThreadId(restored.id);
          // In the same batch as the selection -- see `selectAgent`. A bootstrap
          // that answered while this was tombstoned moved the selection to a
          // survivor, so without this the survivor's transcript sat under the
          // restored conversation's header for a frame.
          publishDetail(restored.id);
          persistThreadId(restored.sourceId, restored.archivedAt ? null : restored.id);
          updateThreadRoute(restored, true);
        }
        throw deleteRequestError;
      }
      completeThreadRemoval(thread, threadId);
    } catch (deleteError) {
      setActionError(errorMessage(deleteError));
      throw deleteError;
    }
  }, [
    applyThreadUpdate,
    completeThreadRemoval,
    fetchThreadSummary,
    publishDetail,
    queueRefresh,
  ]);

  /**
   * One conversation, one delete.
   *
   * The delete button stays enabled while its request is outstanding -- which
   * is precisely when an operator clicks it again -- and every re-entry took
   * out a SECOND tombstone for the same row. `remember` REPLACES the entry it
   * finds, so the second ask threw away the newest projection the first had
   * recorded, and whichever ask reconciled first then released or forgot a
   * tombstone the other was still relying on: a response arriving in that
   * window walked the conversation back into the sidebar with its delete still
   * on the wire. Two requests also give the server two different questions to
   * answer about one row, and the console no way to say which answer was about
   * which.
   *
   * Asking twice is one intent, so it gets one request and one answer. Not a
   * disabled button: a button is one caller of several, and the invariant is
   * about the conversation, not about the widget the operator used.
   *
   * The entry is released once the delete SETTLES, never before and never
   * later. A delete the server refused leaves a conversation that is still
   * there and still deletable, and an entry that outlived its request would
   * answer that next ask with a promise for a request that is over.
   */
  const deleteThread = useCallback((
    threadId: string,
    options: { readonly emptyOnly?: boolean } = {},
  ): Promise<void> => {
    const inFlight = deletesInFlightRef.current;
    const running = inFlight.get(threadId);
    if (running !== undefined) return running;
    const attempt = runThreadDelete(threadId, options);
    inFlight.set(threadId, attempt);
    const release = () => {
      // Only its own entry: a later delete of the same conversation owns the
      // slot by then.
      if (inFlight.get(threadId) === attempt) inFlight.delete(threadId);
    };
    // `then(release, release)` rather than `finally`, whose promise rejects in
    // turn: nothing is listening to it, so a failed delete no caller awaited
    // would surface as an unhandled rejection.
    void attempt.then(release, release);
    return attempt;
  }, [runThreadDelete]);
  deleteThreadRef.current = deleteThread;

  const selectedCatalogScope = selectedAgentId === null ? undefined : catalogScopes.get(selectedAgentId);
  const ensureProviderCatalog = useCallback(async (provider: string, sourceId = selectedAgentId) => {
    if (!sourceId || !provider) return;
    const scope = sourceId === selectedAgentId ? selectedCatalogScope : catalogScopesRef.current.get(sourceId);
    if (scope === undefined || scope !== catalogScopesRef.current.get(sourceId)) return;
    const key = JSON.stringify([scope, provider]);
    if (catalogInFlightRef.current.has(key)) return;
    const stillCurrent = () => catalogScopesRef.current.get(sourceId) === scope;
    const existing = catalogByScopeRef.current.get(scope)?.[provider];
    // Revalidate rather than trust forever. An `"error"` entry always refetches;
    // a `"loaded"` one refetches once it is older than `CATALOG_TTL_MS`, which
    // is the only thing that can notice a catalog changing under a live
    // process. A `"loading"` entry is already being fetched.
    const fresh = existing !== undefined
      && existing.status !== "error"
      && (existing.status === "loading"
        || Date.now() - (existing.fetchedAt ?? 0) < CATALOG_TTL_MS);
    if (fresh) return;
    catalogInFlightRef.current.add(key);
    const update = (state: (prior: ProviderCatalogState | undefined) => ProviderCatalogState) => {
      setCatalogByScope(current => {
        if (!stillCurrent()) return current;
        const providers = current.get(scope);
        return new Map(current).set(scope, { ...providers, [provider]: state(providers?.[provider]) });
      });
    };
    update(prior => ({ models: prior?.models ?? [], status: "loading" }));
    try {
      // Follow the cursor instead of treating the first page as the whole
      // catalog. A provider whose `maxAdvertisedModels` exceeds the 100-row
      // page size otherwise shows only its first page, with the rest silently
      // unreachable. Bounded so a large or misbehaving producer cannot make the
      // picker fetch forever; the agent caps what it advertises anyway.
      const collected: CatalogModel[] = [];
      let cursor: string | undefined;
      let lastCursor: string | undefined;
      for (let page = 0; page < CATALOG_PAGE_LIMIT; page += 1) {
        const result = await api.agentModels(sourceId, provider, cursor);
        if (!stillCurrent()) return;
        collected.push(...result.models);
        // A producer that repeats a cursor would loop forever; stop instead.
        if (result.nextCursor === undefined || result.nextCursor === lastCursor) {
          cursor = undefined;
          break;
        }
        lastCursor = result.nextCursor;
        cursor = result.nextCursor;
      }
      // Replace the page so revalidation can drop retired models.
      const deduped = new Map(collected.map((catalog) => [catalog.id, catalog]));
      const fetchedAt = Date.now();
      update(() => ({ models: [...deduped.values()], status: "loaded", fetchedAt }));
    } catch {
      update(prior => ({ models: prior?.models ?? [], status: "error" }));
    } finally {
      catalogInFlightRef.current.delete(key);
    }
  }, [selectedAgentId, selectedCatalogScope]);

  // The fetched catalog pages flattened to what the effort helpers consume.
  // Every effort decision below reads this same projection, so the picker rows,
  // the validated stored preference, and the ladder a model switch re-checks
  // against cannot disagree about what a catalog-only model supports.
  const catalogModels = useMemo<Readonly<Record<string, readonly CatalogModel[]>>>(
    () => Object.fromEntries(
      Object.entries(catalogByProvider).map(([provider, state]) => [provider, state.models]),
    ),
    [catalogByProvider],
  );

  const modelOptions = selectedAgent?.models ?? [];
  const preferenceKey = selectedAgentId
    ? preferenceKeyForThread(selectedAgentId, selectedThreadId)
    : "";
  const localModelPresent = preferenceKey !== "" && Object.hasOwn(modelByContext, preferenceKey);
  const localEffortPresent = preferenceKey !== "" && Object.hasOwn(effortByContext, preferenceKey);
  // Overrides live on the thread (persisted by the server). Browser-local
  // prefs survive only for threads that have not been migrated yet, which keeps
  // the one-time PATCH that adopts them from ever overriding a real server
  // value.
  const serverOverrideActive =
    selectedThread !== null &&
    ((selectedThread.runModel ?? null) !== null || (selectedThread.runEffort ?? null) !== null || selectedThread.runContext1M != null);
  const storedPreference = serverOverrideActive
    ? { model: selectedThread?.runModel ?? "", effort: selectedThread?.runEffort ?? "", context1M: selectedThread?.runContext1M }
    : {
        model: modelByContext[preferenceKey] ?? "",
        effort: effortByContext[preferenceKey] ?? "",
        ...(Object.hasOwn(context1MByContext, preferenceKey) ? { context1M: context1MByContext[preferenceKey] } : {}),
      };
  // A provider advertised by the agent can own persisted catalog-only models
  // before this tab has fetched its first page. Catalog keys remain included
  // for compatibility with older agent payloads that do not expose providers.
  const advertisedProviders = [
    ...(selectedAgent?.providers?.map((provider) => provider.id) ?? []),
    ...Object.keys(catalogByProvider),
  ];
  const validatedPreference = validateRunPreference(
    selectedAgent,
    storedPreference,
    advertisedProviders,
    catalogModels,
    selectedThread === null && !localModelPresent ? selectedAgent?.runSettings.effective.model : undefined,
  );
  const model = validatedPreference.model;
  const configModel = selectedAgent ? effectiveModelForAgent(selectedAgent, "") ?? "" : "";
  const draftInheritsWebModel = selectedThread === null && !localModelPresent;
  const inheritedModel = draftInheritsWebModel
    ? selectedAgent?.runSettings.effective.model ?? configModel
    : configModel;
  const effectiveModel = model || inheritedModel;
  const effortOptions = effortLevelsForAgentModel(
    selectedAgent,
    effectiveModel,
    findCatalogModel(catalogModels, effectiveModel),
  );
  const effort = validatedPreference.effort;
  const configEffort = selectedAgent?.defaultEffort ?? "";
  const draftInheritsWebEffort = selectedThread === null && !localEffortPresent;
  const inheritedEffort = draftInheritsWebEffort
    ? selectedAgent?.runSettings.effective.effort ?? configEffort
    : configEffort;
  const effectiveEffort = effort || (selectedAgent === null
    ? inheritedEffort
    : inheritedEffortForModel(
        selectedAgent,
        effectiveModel,
        findCatalogModel(catalogModels, effectiveModel),
        inheritedEffort || undefined,
      ) ?? "");
  // An override is what the operator chose for THIS conversation, as opposed to
  // whatever the agent would otherwise start with.
  const contextAdvertisement = selectedAgent?.modelOptions?.[effectiveModel] ?? findCatalogModel(catalogModels, effectiveModel);
  const inheritsWebContext = draftInheritsWebModel && !Object.hasOwn(context1MByContext, preferenceKey)
    && (!selectedAgent?.runSettings.override?.model || selectedAgent.runSettings.override.context1M != null);
  const context1M = contextAdvertisement?.supportsContext1M === true
    ? validatedPreference.context1M ?? (inheritsWebContext
      ? selectedAgent?.runSettings.effective.context1M : contextAdvertisement.context1M) ?? false
    : undefined;
  const hasRunOverride = selectedThread === null
    ? localModelPresent || localEffortPresent || Object.hasOwn(context1MByContext, preferenceKey)
    : model.length > 0 || effort.length > 0 || selectedThread?.runContext1M != null;

  useEffect(() => {
    if (!preferenceKey || serverOverrideActive) return;
    if (storedPreference.model !== validatedPreference.model) {
      setModelByContext((current) => ({
        ...current,
        [preferenceKey]: validatedPreference.model,
      }));
    }
    if (storedPreference.context1M !== validatedPreference.context1M) {
      setContext1MByContext((current) => { const next = { ...current }; delete next[preferenceKey]; return next; });
    }
    if (storedPreference.effort !== validatedPreference.effort) {
      setEffortByContext((current) => ({
        ...current,
        [preferenceKey]: validatedPreference.effort,
      }));
    }
  }, [
    preferenceKey,
    serverOverrideActive,
    storedPreference.effort,
    storedPreference.context1M,
    storedPreference.model,
    validatedPreference.effort,
    validatedPreference.context1M,
    validatedPreference.model,
  ]);

  // One-time adoption of a browser-local override into the thread's server
  // fields. A server value always wins, and a reset can never resurrect a
  // migrated key because the local copy is dropped once patched.
  //
  // Two windows have to stay closed here:
  //
  // 1. `selectedThread` falls back to `detail?.thread` when the selected id
  //    resolves to nothing, so right after switching to an agent that has no
  //    conversation it still points at the PREVIOUS agent's thread while
  //    `preferenceKey` already names the new one. Patching then wrote one
  //    agent's local override onto another agent's thread. The projection must
  //    therefore be the thread `preferenceKey` was built from.
  // 2. The projection can also be stale -- another tab or device may have set
  //    an override this tab has not observed -- so the decision is re-checked
  //    against a fresh read immediately before patching, and abandoned if the
  //    operator changed model or effort inside that round trip. Their choice
  //    already went to the server and is newer than the value being adopted.
  useEffect(() => {
    if (!selectedThread || !preferenceKey) return;
    if (selectedThread.id !== selectedThreadId || selectedThread.sourceId !== selectedAgentId) return;
    if (migratedKeysRef.current.has(preferenceKey)) return;
    if (
      (selectedThread.runModel ?? null) !== null ||
      (selectedThread.runEffort ?? null) !== null || selectedThread.runContext1M != null
    ) return;
    const local = {
      model: modelByContext[preferenceKey] ?? "",
      effort: effortByContext[preferenceKey] ?? "",
      // Preserve legacy route adoption; only sanitize the new context policy.
      ...(validatedPreference.context1M == null ? {} : { context1M: validatedPreference.context1M }),
    };
    if (local.model === "" && local.effort === "" && local.context1M == null) return;
    const threadId = selectedThread.id;
    // Already tombstoned: do not start, and above all do not MARK. The delete
    // owns this conversation's preference key from here -- it removes it when
    // it lands and leaves it alone when it fails -- and marking on the way past
    // would spend the one-time adoption on a conversation that may be coming
    // back.
    if (removedThreadsRef.current.has(threadId)) return;
    const writeGeneration = overrideWriteRef.current.get(threadId) ?? 0;
    migratedKeysRef.current.add(preferenceKey);
    const dropLocal = () => {
      setContext1MByContext((current) => { const next = { ...current }; delete next[preferenceKey]; return next; });
      setModelByContext((current) => {
        const nextMap = { ...current };
        delete nextMap[preferenceKey];
        return nextMap;
      });
      setEffortByContext((current) => {
        const nextMap = { ...current };
        delete nextMap[preferenceKey];
        return nextMap;
      });
    };
    // Queued like any other write to this conversation, so an operator choice
    // made while it runs is sent after it rather than racing it. The body
    // reports its own failures, so nothing here can reject.
    const migrationIssuedAt = removedThreadsRef.current.epoch();
    void enqueueThreadWrite(threadId, async (signal) => {
      try {
        const fresh = await api.thread(threadId, signal);
        if (removedThreadsRef.current.has(threadId)) {
          // RECORD it on the way past. This read is a projection like any
          // other, and a delete that then fails has to hand back the newest
          // one this tab saw.
          removedThreadsRef.current.suppress(threadId, fresh.thread);
          // Tombstoned while this read was out. DEFER, do not complete: the
          // adoption never happened, so dropping the operator's browser-local
          // choice here destroyed the only remaining copy of it. The delete
          // itself removes this conversation's preference key when it lands,
          // and when it FAILS the conversation is still theirs and so is the
          // preference -- which a completed migration had already erased,
          // leaving the server override unset, the local copy gone and the key
          // marked migrated, unrecoverable by reload.
          migratedKeysRef.current.delete(preferenceKey);
          return;
        }
        if (
          (fresh.thread.runModel ?? null) !== null
          || (fresh.thread.runEffort ?? null) !== null || fresh.thread.runContext1M != null
        ) {
          // Someone set an override while this tab held a stale projection.
          // Adopt theirs and drop the local copy rather than overwriting it.
          applyThreadUpdate(fresh.thread, migrationIssuedAt);
          dropLocal();
          return;
        }
        if ((overrideWriteRef.current.get(threadId) ?? 0) !== writeGeneration) {
          // The operator picked a model or effort for THIS conversation during
          // the read. That write is already queued behind this one; adopting
          // the browser-local value now would restore what they just replaced.
          dropLocal();
          return;
        }
        // Conditional: the read above is a projection, and only the server can
        // rule on it. Another tab may have written between the two calls, and
        // an unconditional PATCH makes this tab's stale local value final.
        const next = await api.patchThread(threadId, {
          model: local.model || null,
          effort: local.effort || null,
          ...(local.context1M == null ? {} : { context1M: local.context1M }),
          ifRunConfigUnset: true,
        }, signal);
        applyThreadUpdate(next, migrationIssuedAt);
        dropLocal();
        setActionError(null);
      } catch (migrationError) {
        migratedKeysRef.current.delete(preferenceKey);
        setActionError(errorMessage(migrationError));
      }
    }).catch(() => undefined);
  }, [
    applyThreadUpdate,
    context1MByContext,
    validatedPreference.model,
    validatedPreference.effort,
    validatedPreference.context1M,
    effortByContext,
    enqueueThreadWrite,
    modelByContext,
    preferenceKey,
    selectedAgentId,
    selectedThread,
    selectedThreadId,
  ]);

  // Draft absence means inheritance; an authored empty string explicitly
  // selects the agent default. Capture intent, never the displayed labels.
  const runOverride = useMemo<Partial<StoredRunPreference>>(() => ({
    ...(serverOverrideActive ? selectedThread?.runModel != null ? { model: selectedThread.runModel } : {}
      : localModelPresent ? { model: storedPreference.model } : {}),
    ...(serverOverrideActive ? selectedThread?.runEffort != null ? { effort: selectedThread.runEffort } : {}
      : localEffortPresent ? { effort: storedPreference.effort } : {}),
    ...(storedPreference.context1M === undefined || (serverOverrideActive && storedPreference.context1M === null)
      ? {} : { context1M: storedPreference.context1M }),
  }), [serverOverrideActive, selectedThread?.runModel, selectedThread?.runEffort, localModelPresent,
    localEffortPresent, storedPreference.model, storedPreference.effort, storedPreference.context1M]);
  const [runOverrideRevision, setRunOverrideRevision] = useState(0);

  const patchThreadOverride = useCallback(async (
    patch: { model?: string | null; effort?: string | null; context1M?: boolean | null },
  ) => {
    const thread = selectedThread;
    if (!thread) return;
    // Tell this conversation's in-flight legacy-preference migration that the
    // operator has spoken since it read the thread.
    const generations = overrideWriteRef.current;
    generations.set(thread.id, (generations.get(thread.id) ?? 0) + 1);
    const issuedAt = removedThreadsRef.current.epoch();
    // Optimistic straight away, as pending intent beside the projection; the
    // write itself queues behind whatever else is already writing to this
    // conversation, so the server sees the operator's choices in the order
    // they were made.
    const id = ++pendingRunOverrideSeqRef.current;
    const threadId = thread.id;
    setPendingRunOverrides((current) => ({ ...current, [threadId]: [...current[threadId] ?? [], { id, patch }] }));
    try {
      const next = await enqueueThreadWrite(threadId, (signal) =>
        api.patchThread(threadId, patch, signal));
      applyThreadUpdate(next, issuedAt);
      setActionError(null);
    } catch (patchError) {
      // Nothing to roll back: dropping the intent below leaves the server's
      // latest answer, including any earlier write of this queue that landed.
      setRunOverrideRevision(revision => revision + 1);
      setActionError(errorMessage(patchError));
    } finally {
      setPendingRunOverrides((current) => {
        const remaining = (current[threadId] ?? []).filter((entry) => entry.id !== id);
        const next = { ...current };
        if (remaining.length === 0) delete next[threadId];
        else next[threadId] = remaining;
        return next;
      });
    }
  }, [applyThreadUpdate, enqueueThreadWrite, selectedThread]);

  const setModel = useCallback(
    (next: string) => {
      if (!selectedAgentId || !preferenceKey) return;
      setRunOverrideRevision(revision => revision + 1);
      if (selectedThread) {
        const nextEffectiveModel = selectedAgent
          ? effectiveModelForAgent(selectedAgent, next) ?? ""
          : "";
        const nextEfforts = effortLevelsForAgentModel(
          selectedAgent,
          nextEffectiveModel,
          findCatalogModel(catalogModels, nextEffectiveModel),
        );
        const currentEffort = selectedThread.runEffort ?? "";
        void patchThreadOverride({
          model: next === "" ? null : next,
          ...((selectedAgent?.modelOptions?.[nextEffectiveModel] ?? findCatalogModel(catalogModels, nextEffectiveModel))?.supportsContext1M === true || selectedThread.runContext1M == null ? {} : { context1M: null }),
          ...(currentEffort !== "" && !nextEfforts.includes(currentEffort)
            ? { effort: null }
            : {}),
        });
        return;
      }
      setModelByContext((current) => ({ ...current, [preferenceKey]: next }));
      const nextEffectiveModel = selectedAgent
        ? effectiveModelForAgent(selectedAgent, next) ?? ""
        : "";
      const nextEfforts = effortLevelsForAgentModel(
        selectedAgent,
        nextEffectiveModel,
        findCatalogModel(catalogModels, nextEffectiveModel),
      );
      if ((selectedAgent?.modelOptions?.[nextEffectiveModel] ?? findCatalogModel(catalogModels, nextEffectiveModel))?.supportsContext1M !== true) {
        setContext1MByContext((current) => Object.hasOwn(current, preferenceKey) || selectedAgent?.runSettings.effective.context1M !== undefined
          ? { ...current, [preferenceKey]: null } : current);
      }
      setEffortByContext((current) => {
        const authored = Object.hasOwn(current, preferenceKey);
        const candidate = authored
          ? current[preferenceKey] ?? ""
          : selectedAgent?.runSettings.effective.effort ?? "";
        if (candidate === "" || nextEfforts.includes(candidate)) return current;
        // Deliberately materialize explicit null only when the inherited or
        // authored effort cannot run on the newly selected draft model.
        return { ...current, [preferenceKey]: "" };
      });
    },
    [
      catalogModels,
      patchThreadOverride,
      preferenceKey,
      selectedAgent,
      selectedAgentId,
      selectedThread,
    ],
  );

  const restoreRunOverride = useCallback((previous: Partial<StoredRunPreference>) => {
    if (!preferenceKey) return;
    setRunOverrideRevision(revision => revision + 1);
    const restore = <T,>(value: T | undefined) => (current: Record<string, T>) => {
      const next = { ...current };
      if (value === undefined || selectedThread) delete next[preferenceKey];
      else next[preferenceKey] = value;
      return next;
    };
    setModelByContext(restore<string>(previous.model));
    setEffortByContext(restore<string>(previous.effort));
    setContext1MByContext(restore<boolean | null>(previous.context1M));
    if (selectedThread) {
      void patchThreadOverride({ model: previous.model || null, effort: previous.effort || null, context1M: previous.context1M ?? null });
    }
  }, [patchThreadOverride, preferenceKey, selectedThread]);
  const resetRunOverride = useCallback(() => restoreRunOverride({}), [restoreRunOverride]);

  const applyRunPreset = useCallback((application: RunPresetApplication): boolean => {
    if (!selectedAgentId || !preferenceKey) return false;
    const { model: nextModel, effort: nextEffort, context1M: nextContext } = application;
    if (!selectedThread) {
      // A draft is checked by the same rule thread creation uses, so a tuple
      // that would be normalized on the way to the server is refused instead.
      const catalog = Object.fromEntries(Object.entries(catalogByProvider).map(([provider, state]) => [provider, state.models]));
      const checked = validateRunPreference(selectedAgent, { model: nextModel, effort: nextEffort ?? "", context1M: nextContext },
        [...selectedAgent?.providers?.map((provider) => provider.id) ?? [], ...Object.keys(catalogByProvider)], catalog);
      if (checked.model !== nextModel || checked.effort !== (nextEffort ?? "") || (checked.context1M ?? null) !== nextContext) {
        setActionError("This starred preset can't run on this agent right now.");
        return false;
      }
    }
    setRunOverrideRevision(revision => revision + 1);
    if (selectedThread) {
      // One PATCH, one override revision, through the same queue and pending
      // intent as every other run-setting write. Three setters would each
      // re-derive the others from the model they replace.
      void patchThreadOverride({ model: nextModel, effort: nextEffort, context1M: nextContext });
      return true;
    }
    setModelByContext((current) => ({ ...current, [preferenceKey]: nextModel }));
    setEffortByContext((current) => ({ ...current, [preferenceKey]: nextEffort ?? "" }));
    setContext1MByContext((current) => ({ ...current, [preferenceKey]: nextContext }));
    return true;
  }, [catalogByProvider, patchThreadOverride, preferenceKey, selectedAgent, selectedAgentId, selectedThread]);

  const setContext1M = useCallback((enabled: boolean) => {
    if (!preferenceKey || !selectedAgentId || contextAdvertisement?.supportsContext1M !== true) return;
    setRunOverrideRevision(revision => revision + 1);
    if (selectedThread) { void patchThreadOverride({ context1M: enabled }); return; }
    setContext1MByContext((current) => ({ ...current, [preferenceKey]: enabled }));
  }, [contextAdvertisement, patchThreadOverride, preferenceKey, selectedAgentId, selectedThread]);

  const setEffort = useCallback(
    (next: string) => {
      if (!selectedAgentId || !preferenceKey) return;
      setRunOverrideRevision(revision => revision + 1);
      if (selectedThread) {
        void patchThreadOverride({ effort: next === "" ? null : next });
        return;
      }
      setEffortByContext((current) => ({ ...current, [preferenceKey]: next }));
    },
    [patchThreadOverride, preferenceKey, selectedAgentId, selectedThread],
  );

  const sendTurn = useCallback(
    async (input: StartTurnInput, onThreadResolved?: (threadId: string) => void) => {
      requireResolvedSelection();
      let thread = selectedThread;
      if (!thread) thread = await createThread();
      if (thread.archivedAt) throw new Error("Unarchive this conversation before sending.");
      onThreadResolved?.(thread.id);
      try {
        // The override the operator just set -- or just CLEARED -- can still be
        // in flight. A blank selection is omitted from this POST, and the
        // server then falls back to the conversation's persisted override, so
        // reset-then-send ran the very override the reset was clearing. Every
        // write issued before this send must reach the server before the send
        // asks the server what to run on.
        await settleThreadWrites(thread.id);
        const issuedAt = removedThreadsRef.current.epoch();
        const result = await api.startTurn(thread.id, {
          ...input,
        });
        applyThreadUpdate(result.thread, issuedAt);
        setActionError(null);
        // The POST already returned the conversation's new summary, applied
        // above; only its messages have to be read back.
        refreshSelectedThread();
      } catch (turnError) {
        setActionError(errorMessage(turnError));
        throw turnError;
      }
    },
    [
      applyThreadUpdate,
      createThread,
      refreshSelectedThread,
      requireResolvedSelection,
      selectedThread,
      settleThreadWrites,
    ],
  );

  const cancelTurn = useCallback(async (origin: "user-stop" | "api" = "user-stop") => {
    if (!selectedThreadId) return;
    try {
      const result = await api.cancelTurn(selectedThreadId, origin);
      if (threadCacheRef.current.patchThread(result.thread.id, result.thread)) {
        publishDetail(result.thread.id);
      }
      // The sidebar row carries the "responding" marker, and it used to be
      // cleared by the bootstrap this cancel triggered. The cancel's own answer
      // already says the run is over, so apply it rather than wait for an event
      // that may never arrive on a stream that is down.
      patchRunState(result.thread.id, result.thread.runState);
      refreshSelectedThread();
    } catch (cancelError) {
      setActionError(errorMessage(cancelError));
      throw cancelError;
    }
  }, [patchRunState, publishDetail, refreshSelectedThread, selectedThreadId]);

  const sendLiveInput = useCallback(async (text: string) => {
    requireResolvedSelection();
    const threadId = selectedThreadId;
    if (!threadId) throw new Error("Select a conversation before sending a follow-up.");
    try {
      // A forced steer can be queued into an idle conversation and promoted as
      // an ordinary turn. Hold it behind any route write the operator issued
      // first, exactly as sendTurn does, and keep its destination even if the
      // operator changes conversations while this wait is outstanding.
      await settleThreadWrites(threadId);
      const receipt = await api.liveInput(threadId, text);
      // Merged by version like any other projection. `replace` is for an answer
      // that is authoritative WITHOUT being newer -- the cron activity read --
      // and this is not one: a repair that landed while this receipt was on the
      // wire is a later version of the same row, and forcing this one over it
      // walked the transcript backwards.
      if (threadCacheRef.current.upsertMessage(threadId, receipt.message)) {
        publishDetail(threadId);
      }
      setActionError(null);
      if (selectedThreadRef.current === threadId) refreshSelectedThread();
    } catch (liveInputError) {
      setActionError(errorMessage(liveInputError));
      throw liveInputError;
    }
  }, [publishDetail, refreshSelectedThread, requireResolvedSelection, selectedThreadId, settleThreadWrites]);

  const applySubmissionReceipt = useCallback((receipt: SubmissionReceipt): string | undefined => {
    // Exact-turn fallback only for consoles that predate thread-wide Off.
    const pending = pendingSubmissionPayloadsRef.current.get(receipt.threadId);
    const acceptedTurn = receipt.outcome === "turn" ? receipt.turnId ?? receipt.turn?.id : undefined;
    if (acceptedTurn && pending?.submissionId === receipt.submissionId) {
      pending.legacyBrowserAccepted?.(receipt.threadId, acceptedTurn);
    }
    if (receipt.message !== undefined
      && threadCacheRef.current.upsertMessage(receipt.threadId, receipt.message)) {
      publishDetail(receipt.threadId);
    }
    const selected = selectedThreadRef.current === receipt.threadId;
    if (selected) refreshSelectedThread();
    if (receipt.outcome !== "rejected") {
      if (selected) setActionError(null);
      return undefined;
    }
    const message = receipt.reason === "active_attachments_unsupported"
      ? "Files can be sent when this response finishes. Your draft and files are kept."
      : "The message was rejected.";
    if (selected) setActionError(message);
    return message;
  }, [publishDetail, refreshSelectedThread]);

  const clearPendingSubmission = useCallback(({ threadId, submissionId }: SubmissionRecoveryReference) => {
    if (pendingSubmissionPayloadsRef.current.get(threadId)?.submissionId === submissionId) {
      pendingSubmissionPayloadsRef.current.delete(threadId);
    }
  }, []);
  const submissionReview = useSubmissionReview(selectedThreadId, applySubmissionReceipt, clearPendingSubmission);

  const sendSubmission = useCallback(
    async (input: StartTurnInput, onThreadResolved?: (threadId: string) => void, target?: { readonly thread: ThreadSummary; readonly isCurrent: () => boolean }, attemptId?: string, onDispatch?: () => void, browser: BrowserSend = composerSend) => {
      if (target && !target.isCurrent()) throw new Error("Conversation changed. Retry from the selected conversation.");
      let thread = target?.thread ?? selectedThread;
      if (!thread) thread = await createThread();
      if (thread.archivedAt) throw new Error("Unarchive this conversation before sending.");
      const threadId = thread.id;
      onThreadResolved?.(threadId);
      const revoked = () => !!browser.agentEntry?.browser && browser.agentEntry.browser !== "off" && browserChoice.revoked();
      if (revoked()) browser = { ...browser, agentEntry: { ...browser.agentEntry, browser: "off" } };
      const positive = browser.mode !== "off" || browser.computer === true;
      // Neutral access is never a reason to refuse a send: a changed agent drops it.
      if (browser.agentEntry) {
        const agent = browserTargets.current.find(item => item.sourceId === thread.sourceId);
        if (!browser.instance || agent?.status !== "online" || agent.browserIntentInstance !== browser.instance || agent.agentEntry?.version !== 1) {
          const { agentEntry: _dropped, ...rest } = browser;
          browser = positive ? rest : { mode: rest.mode };
        }
      }
      const payload = JSON.stringify({
        ...(browser.mode === "off" ? {} : { browserMode: browser.mode }),
        ...(browser.computer ? { computerUse: true } : {}),
        ...(browser.agentEntry ? { agentEntry: browser.agentEntry } : {}),
        text: input.text ?? null,
        quote: input.quote ?? null,
        attachmentIds: input.attachmentIds ?? [],
        model: input.model ?? null,
        effort: input.effort ?? null,
        ...(input.inheritRunSettings === false ? { inheritRunSettings: false } : {}),
        ...(input.context1M == null ? {} : { context1M: input.context1M }),
      });
      const pending = pendingSubmissionPayloadsRef.current.get(threadId);
      const unresolved = submissionReview.find(threadId);
      if (!attemptId && unresolved && (unresolved.status !== "unknown" || pending?.submissionId !== unresolved.submissionId || pending.payload !== payload || pending.browserRevoked?.())) {
        throw new Error("Review the previous send before sending another message.");
      }
      const submissionId = attemptId ?? (pending?.payload === payload ? pending.submissionId : crypto.randomUUID());
      if (!attemptId) pendingSubmissionPayloadsRef.current.set(threadId, { submissionId, payload,
        ...(browser.agentEntry?.browser && browser.agentEntry.browser !== "off" ? {
          browserRevoked: pending?.browserRevoked ?? browserChoice.revoked,
          ...(browserChoice.legacyAccepted ? { legacyBrowserAccepted: browserChoice.legacyAccepted } : {}),
        } : {}) });
      const reference: SubmissionRecoveryReference = { threadId, submissionId };
      rememberSubmissionRecoveryReference(sessionStorage, reference);
      let receiptKnown = false;
      let dispatched = false;
      try {
        await settleThreadWrites(threadId);
        if (target && !target.isCurrent()) throw new Error("Conversation changed. Retry from the selected conversation.");
        let receipt: SubmissionReceipt;
        try {
          if (positive) {
            const agent = browserTargets.current.find(item => item.sourceId === thread.sourceId);
            if (!browser.instance || agent?.status !== "online" || agent.browserIntentInstance !== browser.instance
              || (browser.computer && agent.computerUse?.configured !== true)) {
              throw new ApiError(browser.mode === "off" ? "Use Computer is no longer available. Check the agent and try again."
                : browser.computer ? "Browser or Use Computer access changed. Check the agent and try again."
                  : "Browser access changed. Check the agent and try again.", 409, "browser_binding_failed");
            }
          }
          if (revoked()) throw new ApiError("Browser access changed. Review your message and send again.", 409, "browser_binding_failed");
          onDispatch?.();
          dispatched = true;
          receipt = !positive && !browser.agentEntry ? await api.submit(threadId, submissionId, input)
            : await api.submit(threadId, submissionId, input, browser);
        } catch (error) {
          if (error instanceof ApiError && error.status >= 400 && error.status < 500 && !(error.status === 409 && (!error.code || error.code === "active_attachments_unsupported"))) {
            // A pre-lookup rejection of a repeated POST cannot settle an
            // earlier lost response. Keep that identity for receipt recovery.
            receiptKnown = pending?.submissionId !== submissionId || error.code === "submission_conflict";
            if (error.status === 404 && !error.code) throw new Error("Update the console and reload before sending.");
            throw error;
          }
          receipt = await api.submission(threadId, submissionId).catch(() => { throw error; });
          if (receipt?.threadId !== threadId || receipt.submissionId !== submissionId
            || !["turn", "live-input", "rejected"].includes(receipt.outcome)) throw error;
        }
        receiptKnown = true;
        const rejection = applySubmissionReceipt(receipt);
        if (rejection !== undefined) throw new ApiError(rejection, 409, "submission_rejected");
      } catch (submissionError) {
        // The server owns admission. A missed busy event, or a stale busy hint
        // after a different rejection, needs an authoritative thread re-read.
        if ((submissionError instanceof ApiError && submissionError.code === "compaction_busy")
          || (selectedThread?.id === threadId && runningManualCompaction(selectedThread))) {
          scheduleRefreshRef.current({ detail: true, bootstrap: true });
        }
        if (selectedThreadRef.current === threadId) setActionError(errorMessage(submissionError));
        throw submissionError;
      } finally {
        if (receiptKnown || !dispatched && pending?.submissionId !== submissionId) {
          forgetSubmissionRecoveryReference(sessionStorage, reference);
          clearPendingSubmission(reference);
          submissionReview.release(reference);
        } else if (!attemptId && dispatched) {
          submissionReview.track(reference);
        }
      }
    },
    [applySubmissionReceipt, browserChoice, composerSend, clearPendingSubmission, createThread, selectedThread, settleThreadWrites, submissionReview],
  );

  const captureAttachmentSubmission = useCallback((restored?: AttachmentSubmissionSnapshot): AttachmentSubmissionSession => {
    if (!restored) requireResolvedSelection();
    const sourceId = restored?.sourceId ?? selectedAgentRef.current;
    if (!sourceId) throw new Error("Select an agent before sending.");
    const mode = restored ? browserMode(restored.browserMode) : "off";
    const computer = restored ? restored.computerUse === true : computerChoice.on;
    // Recorded sends never carry agent-started access: their recovery after a
    // reload must keep the same submission identity, and a replay grants nothing.
    const { agentEntry: _neutral, ...withoutEntry } = composerSend;
    const browser: BrowserSend = restored
      ? { mode, ...(computer ? { computer: true as const } : {}), instance: browserTargets.current.find(agent => agent.sourceId === sourceId)?.browserIntentInstance }
      : withoutEntry.mode === "off" && !withoutEntry.computer ? { mode: "off" } : withoutEntry;
    const generation = operatorSelectionRef.current;
    const visibilityGeneration = voiceVisibilityRef.current.generation;
    if (restored && !restored.threadId && selectedAgentRef.current !== sourceId) throw new Error("Select the recording’s agent before retrying.");
    let thread = restored?.threadId
      ? threadsRef.current.find(item => item.id === restored.threadId && item.sourceId === sourceId) ?? null
      : restored ? null : selectedThread;
    let operationSignal: AbortSignal | undefined;
    let preparePromise: Promise<string> | undefined;
    const submissionId = restored?.submissionId ?? crypto.randomUUID();
    const settings = restored?.settings ?? { model: effectiveModel || undefined, effort: effectiveEffort || undefined, inheritRunSettings: false, ...(context1M === undefined ? {} : { context1M }) };
    // Navigation cannot revoke an admitted Send. Selection only controls whether
    // a newly created thread may install itself into the visible conversation.
    const isCurrent = (): boolean => !operationSignal?.aborted;
    const isSelected = () => isCurrent() && selectedAgentRef.current === sourceId
      && operatorSelectionRef.current === generation && voiceVisibilityRef.current.generation === visibilityGeneration && selectedThreadRef.current === null;
    const assertCanSendAttachments = () => {
      const latest = threadsRef.current.find((item) => item.id === thread?.id) ?? thread;
      if (latest?.runState.status === "running") throw new ApiError("Wait for the running response to finish before sending attachments.", 409, "active_attachments_unsupported");
      if (latest?.archivedAt || latest?.trigger?.kind === "cron" || runningManualCompaction(latest)) throw new ApiError("This conversation cannot accept attachments right now.", 409, "attachments_unavailable");
    };
    const prepare = (signal?: AbortSignal): Promise<string> => {
      signal?.throwIfAborted();
      if (signal) operationSignal = signal;
      if (preparePromise) return preparePromise;
      preparePromise = (async () => {
        if (!thread && restored?.threadId) {
          const detail = await api.thread(restored.threadId);
          if (detail.thread.sourceId !== sourceId) throw new Error("This recording's conversation is unavailable. Remove its recovery instead.");
          thread = detail.thread;
        }
        if (!thread) thread = await createThread(undefined, { isCurrent: isSelected, onSelectionInstalled: () => undefined });
        signal?.throwIfAborted();
        return thread.id;
      })();
      void preparePromise.catch(() => { preparePromise = undefined; });
      return preparePromise;
    };
    return {
      submissionId, assertCanSendAttachments, isCurrent, prepare,
      snapshot: () => ({ sourceId, threadId: thread?.id ?? restored?.threadId ?? null, submissionId, settings, browserMode: mode, ...(computer ? { computerUse: true as const } : {}) }),
      submit: async (text, attachmentIds = [], quote, onDispatch) => {
        if (mode !== "off") throw new Error("This recording used a retired browser selection. Check the original send or remove it and send a new message.");
        const submissionSignal = operationSignal;
        const isActive = () => !submissionSignal?.aborted;
        await prepare();
        if (!thread || !isActive()) throw new Error("Audio preparation interrupted. Retry Send.");
        await sendSubmission({ text, attachmentIds, quote, ...settings }, undefined, { thread, isCurrent: isActive }, submissionId, onDispatch, browser);
      },
    };
  }, [computerChoice.on, composerSend, context1M, createThread, effectiveEffort, effectiveModel, requireResolvedSelection, selectedThread, sendSubmission]);

  const agentAccess = useCallback((thread: ThreadSummary | null | undefined) => {
    void agentAccessTick; // A new projection re-renders readers.
    return agentAccessFor(thread);
  }, [agentAccessTick]);
  const saveConsoleAppearance = useCallback(async (input: PatchWebConsoleAppearance) => {
    const identity = await boundedRequest((signal) => api.saveConsoleAppearance(input, signal), THREAD_READ_TIMEOUT_MS);
    setBootstrap((current) => current === null ? current : { ...current, console: identity });
    // Even if disconnected, re-read after admission (and after any older
    // refresh in flight). Other clients receive the same invalidation via SSE.
    scheduleRefresh({ bootstrap: true });
  }, [scheduleRefresh]);

  const value = useMemo<ConsoleStoreValue>(
    () => ({
      bootstrap,
      saveConsoleAppearance,
      selectionGeneration: operatorSelectionGeneration,
      browserChoice,
      computerChoice,
      agentEntrySupported,
      agentAccess,
      stopAgentAccess,
      submissionReview,
      captureAttachmentSubmission,
      agents,
      visibleAgents,
      threads,
      visibleThreads,
      selectedAgent,
      selectedThread,
      detail,
      selectedAgentId,
      selectedThreadId,
      loading,
      detailLoading,
      selectionLoading,
      creatingThread,
      selectionError,
      threadListError,
      error,
      actionError,
      connection,
      navigationDestination,
      showArchived,
      showOfflineAgents,
      hiddenOfflineAgentCount,
      model,
      effort,
      context1M,
      effectiveModel,
      effectiveEffort,
      hasRunOverride,
      resetRunOverride,
      runOverride,
      runOverrideRevision,
      restoreRunOverride,
      applyRunPreset,
      modelOptions,
      effortOptions,
      catalogByProvider,
      catalogBySource,
      ensureProviderCatalog,
      skillRegistry,
      cronOverview: selectedCronOverview,
      cronLoading,
      cronError,
      hasMoreThreads,
      hasRunningThread,
      cachedRunningThreads,
      activeThreads: activeThreadsState,
      unreadThreadIds,
      unreadCountByAgent,
      conversationVisible,
      setConversationVisible,
      hasOlderMessages,
      tagsByAgent,
      loadTags,
      createTag,
      patchTag,
      deleteTag,
      setThreadTag,
      projectsByAgent,
      openProjectId,
      openProject,
      projectMembers,
      projectMembersLoading,
      projectMembersError,
      hasMoreProjectMembers,
      loadProjects,
      createProject,
      patchProject,
      archiveProject,
      deleteProject,
      setThreadProject,
      openProjectById,
      closeProject,
      loadMoreProjectMembers,
      selectAgent,
      setAgentPinned,
      requestAgentRestart: api.requestAgentRestart,
      restartFromProposal: api.restartFromProposal,
      restartStatus: api.restartStatus,
      latestAgentRestart: api.latestAgentRestart,
      setAgentRunDefaults,
      clearAgentRunDefaults,
      setAgentRunPreset,
      updateAgentLogo,
      listThreadReferences,
      resolveThreadReference,
      selectThread,
      selectCronJob,
      setNavigationDestination,
      retrySelection,
      retryThreadList,
      createThread,
      branchAction,
      renameThread,
      archiveThread,
      unarchiveThread,
      deleteThread,
      sendTurn,
      sendLiveInput,
      sendSubmission,
      cancelTurn,
      setShowArchived,
      setShowOfflineAgents,
      setModel,
      setEffort,
      setContext1M,
      retry: () => {
        setLoading(true);
        setError(null);
        void loadBootstrap();
      },
      clearActionError: () => setActionError(null),
      loadMoreThreads,
      loadOlderMessages,
      refreshCron,
      loadCronRunActivity,
      cronReplyState,
      replyToCronRun,
      composerFocusThreadId,
      consumeComposerFocus,
      loadFullToolCall,
      refreshReplyAttachmentAccess,
      transcriptMovedAt,
      clearCachedData,
      hasServerSnapshot,
      clearError: () => setError(null),
    }),
    [
      actionError,
      saveConsoleAppearance,
      agents,
      archiveThread,
      clearCachedData,
      bootstrap,
      cancelTurn,
      clearAgentRunDefaults,
      setAgentRunPreset,
      updateAgentLogo,
      connection,
      createThread,
      cronLoading,
      cronError,
      selectedCronOverview,
      catalogByProvider,
      catalogBySource,
      ensureProviderCatalog,
      detail,
      detailLoading,
      selectionLoading,
      creatingThread,
      selectionError,
      threadListError,
      deleteThread,
      effort,
      context1M,
      effectiveEffort,
      effectiveModel,
      effortOptions,
      error,
      hiddenOfflineAgentCount,
      hasMoreThreads,
      hasRunningThread,
      cachedRunningThreads,
      activeThreadsState,
      unreadThreadIds,
      unreadCountByAgent,
      hasOlderMessages,
      hasServerSnapshot,
      loadBootstrap,
      loadMoreThreads,
      loadOlderMessages,
      loadCronRunActivity,
      cronReplyState,
      replyToCronRun,
      composerFocusThreadId,
      consumeComposerFocus,
      loadFullToolCall,
      refreshReplyAttachmentAccess,
      transcriptMovedAt,
      loading,
      hasRunOverride,
      model,
      modelOptions,
      resetRunOverride,
      runOverride,
      runOverrideRevision,
      restoreRunOverride,
      applyRunPreset,
      skillRegistry,
      branchAction,
      renameThread,
      retrySelection,
      retryThreadList,
      refreshCron,
      selectAgent,
      selectCronJob,
      listThreadReferences,
      resolveThreadReference,
      selectThread,
      selectedAgent,
      selectedAgentId,
      selectedThread,
      selectedThreadId,
      sendTurn,
      sendLiveInput,
      sendSubmission,
      operatorSelectionGeneration,
      browserChoice,
      computerChoice,
      agentEntrySupported,
      agentAccess,
      stopAgentAccess,
      submissionReview,
      captureAttachmentSubmission,
      conversationVisible,
      setConversationVisible,
      setEffort,
      setContext1M,
      setAgentPinned,
      setAgentRunDefaults,
      setModel,
      navigationDestination,
      showArchived,
      showOfflineAgents,
      tagsByAgent,
      loadTags,
      createTag,
      patchTag,
      deleteTag,
      setThreadTag,
      projectsByAgent,
      openProjectId,
      openProject,
      projectMembers,
      projectMembersLoading,
      projectMembersError,
      hasMoreProjectMembers,
      loadProjects,
      createProject,
      patchProject,
      archiveProject,
      deleteProject,
      setThreadProject,
      openProjectById,
      closeProject,
      loadMoreProjectMembers,
      threads,
      unarchiveThread,
      visibleAgents,
      visibleThreads,
    ],
  );

  return <ConsoleStore.Provider value={value}>{children}</ConsoleStore.Provider>;
}

export function useConsoleStore(): ConsoleStoreValue {
  const value = useContext(ConsoleStore);
  if (!value) throw new Error("useConsoleStore must be used inside ConsoleStoreProvider.");
  return value;
}

export function useUploadLimits() {
  const { bootstrap, selectedAgent, selectedThread } = useConsoleStore();
  const limits = bootstrap?.limits ?? DEFAULT_UPLOAD_LIMITS;
  if (selectedAgent?.supportsUploadStreams && !selectedThread?.trigger) return { ...limits, anyFile: true };
  return { ...limits, maxFileBytes: Math.min(limits.maxFileBytes, DEFAULT_UPLOAD_LIMITS.maxFileBytes),
    maxTurnBytes: Math.min(limits.maxTurnBytes, DEFAULT_UPLOAD_LIMITS.maxTurnBytes) };
}
