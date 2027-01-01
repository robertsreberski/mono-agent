import { BranchList, BranchScope, InitialBranches, confirmCascade, useBranches, useForkJump } from "./Branches";
import { BranchOrigin } from "./BranchOrigin";
import { PdfExportNotice, usePdfExport } from "./PdfExport";
import { ConsoleVoiceScope } from "./ConsoleVoiceScope";
import { ConversationTags } from "./tag/ConversationTags";
import { ProjectBadge } from "./project/ProjectIdentity";
import { ThreadPrimitive, useAui, useAuiState } from "@assistant-ui/react";
import { Menu } from "@base-ui/react/menu";
import { type Ref, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type ConnectionState, useConsoleStore } from "../console-store";
import { copyTextWithFallback } from "../clipboard";
import { findComposerInput } from "../composer-input";
import { composerDraftKey } from "../composer-draft";
import { ContextDisplay } from "./assistant-ui/ContextDisplay";
import { ManualCompactionMarker } from "./ManualCompactionMarker";
import { ModelSelector, type ModelSelectorPresets } from "./assistant-ui/ModelSelector";
import { SelectionToolbar } from "./assistant-ui/Quote";
import {
  AskReconciliationProvider,
  AssistantMessage,
  SystemMessage,
  UserMessage,
} from "./Messages";
import { Composer, type ComposerRunControls } from "./Composer";
import { CronChannelHeader } from "./CronChannelHeader";
import { BrowserSessionCard } from "./BrowserActivity";
import { Icon } from "./Icon";
import { ProcessJobStack } from "./ProcessJobStack";
import { WakeScheduleEditor } from "./WakeScheduleEditor";
import { WakeScheduleStatus } from "./WakeScheduleStatus";
import { ConversationErrorFallback, RenderErrorBoundary } from "./RenderErrorBoundary";
import { useRecordedAudio } from "../recorded-audio-context";
import { conversationRenderContext } from "./render-error-diagnostics";
import { useRunControls } from "./run-controls";

const runLabel: Record<string, string> = {
  idle: "Ready",
  running: "Working",
  complete: "Ready",
  failed: "Failed",
  cancelled: "Stopped",
  interrupted: "Interrupted",
};

export const CONNECTION_NOTICE_DELAY_MS = 5_000;
const BOTTOM_TOLERANCE_PX = 1;

function useConversationBottomFollow(selectedThreadId: string | null) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const { jump, readingFork, followKey, resumeFollow } = useForkJump(contentRef, selectedThreadId);
  const shouldStickToBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const lastScrollHeightRef = useRef(0);
  const selectedThreadIdRef = useRef(selectedThreadId);
  selectedThreadIdRef.current = selectedThreadId;

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return;

    const effectThreadId = selectedThreadId;
    let active = true;
    let frame: number | null = null;
    shouldStickToBottomRef.current = !readingFork;

    const rememberGeometry = () => {
      lastScrollTopRef.current = viewport.scrollTop;
      lastScrollHeightRef.current = viewport.scrollHeight;
    };
    const isAtBottom = () =>
      Math.abs(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop)
        <= BOTTOM_TOLERANCE_PX;
    const scrollToBottom = () => {
      if (
        !active
        || selectedThreadIdRef.current !== effectThreadId
        || viewportRef.current !== viewport
        || contentRef.current !== content
        || !viewport.isConnected
        || !content.isConnected
        || !shouldStickToBottomRef.current
      ) return;

      viewport.scrollTop = viewport.scrollHeight;
      rememberGeometry();
    };
    const scheduleScrollToBottom = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        scrollToBottom();
      });
    };
    const handleScroll = () => {
      const scrollTop = viewport.scrollTop;
      const scrollHeight = viewport.scrollHeight;
      if (isAtBottom()) {
        if (readingFork) resumeFollow();
        else shouldStickToBottomRef.current = true;
      } else if (
        // Height changes can clamp scrollTop; only stable geometry proves an upward operator scroll.
        scrollHeight === lastScrollHeightRef.current
        && scrollTop < lastScrollTopRef.current
      ) {
        shouldStickToBottomRef.current = false;
      }
      lastScrollTopRef.current = scrollTop;
      lastScrollHeightRef.current = scrollHeight;
    };

    rememberGeometry();
    viewport.addEventListener("scroll", handleScroll, { passive: true });
    const resizeObserver = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(() => {
        rememberGeometry();
        if (shouldStickToBottomRef.current) scheduleScrollToBottom();
      });
    resizeObserver?.observe(content);
    resizeObserver?.observe(viewport);
    scheduleScrollToBottom();

    return () => {
      active = false;
      viewport.removeEventListener("scroll", handleScroll);
      resizeObserver?.disconnect();
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
    // `followKey`: an explicit return to the latest re-arms the follow even
    // when the conversation and the reading state are unchanged.
  }, [selectedThreadId, readingFork, resumeFollow, followKey]);

  return { viewportRef, contentRef, jump, readingFork };
}

export function ConnectionBanner({ connection }: { readonly connection: ConnectionState }) {
  const [visible, setVisible] = useState(connection === "offline");

  useEffect(() => {
    if (connection === "live") {
      setVisible(false);
      return;
    }
    if (connection === "offline") {
      setVisible(true);
      return;
    }
    setVisible(false);
    const timer = window.setTimeout(() => setVisible(true), CONNECTION_NOTICE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [connection]);

  if (!visible || connection === "live") return null;
  return (
    <div className="connection-banner" role="status">
      <span className="connection-pulse" />
      {connection === "offline"
        ? "You’re offline. Existing conversations remain readable; you can send again after reconnecting."
        : "Live updates are reconnecting. The agent keeps working on the server."}
    </div>
  );
}

type CopyReference = {
  readonly copy: () => void;
  readonly copyFromComposer: () => void;
  readonly fromComposer: boolean;
  readonly feedback: "Copied" | "Copy failed" | null;
};

function useCopyReference(threadId: string | null): CopyReference | null {
  const [result, setResult] = useState<{ id: string; fromComposer: boolean; feedback: CopyReference["feedback"] } | null>(null);
  useEffect(() => {
    if (!result) return;
    const timer = window.setTimeout(() => setResult(null), 2000);
    return () => window.clearTimeout(timer);
  }, [result]);
  if (!threadId) return null;
  const copy = (fromComposer: boolean) => {
    void copyTextWithFallback(`web:${threadId}`).then(
      () => setResult({ id: threadId, fromComposer, feedback: "Copied" }),
      () => setResult({ id: threadId, fromComposer, feedback: "Copy failed" }),
    );
  };
  return {
    feedback: result?.id === threadId ? result.feedback : null,
    fromComposer: result?.id === threadId && result.fromComposer,
    copy: () => copy(false),
    copyFromComposer: () => copy(true),
  };
}

// Returning focus should not open a software keyboard on phones.
const commandFocusTarget = () => window.matchMedia("(pointer: fine)").matches ? findComposerInput()?.element : undefined;

function ConversationTitle({ reference, renameRef }: { readonly reference: CopyReference | null; readonly renameRef: Ref<() => void> }) {
  const {
    selectedThread,
    renameThread,
    selectionLoading,
    creatingThread,
    selectionError,
  } = useConsoleStore();
  const [editing, setEditing] = useState<"header" | "composer" | false>(false);
  useImperativeHandle(renameRef, () => () => {
    if (selectedThread && !selectionLoading) setEditing("composer");
  });
  const returnFocus = useRef<HTMLElement | undefined>(undefined);
  useLayoutEffect(() => {
    if (!editing) {
      returnFocus.current?.focus({ preventScroll: true });
      returnFocus.current = undefined;
    }
  }, [editing]);
  const [title, setTitle] = useState(selectedThread?.title ?? "New conversation");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setTitle(selectedThread?.title ?? "New conversation");
    setEditing(false);
  }, [selectedThread?.id, selectedThread?.title]);

  useEffect(() => {
    if (editing) inputRef.current?.select();
  }, [editing]);

  const commit = () => {
    setEditing(false);
    if (!selectedThread) return;
    const next = title.trim();
    if (!next) {
      setTitle(selectedThread.title);
      return;
    }
    if (next !== selectedThread.title) {
      void renameThread(selectedThread.id, next).catch(() => undefined);
    }
  };

  const triggerBadge = selectedThread?.trigger ? (
    <span className="trigger-badge trigger-badge-header" aria-label={`${selectedThread.trigger.kind} notification`}>
      {selectedThread.trigger.kind}
    </span>
  ) : null;

  if (editing && selectedThread) {
    return (
      <div className="conversation-title-group">
        <input
          ref={inputRef}
          className="title-input"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          onBlur={event => {
            if (editing === "composer" && !event.relatedTarget) returnFocus.current = commandFocusTarget();
            commit();
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
            if (event.key === "Escape") {
              if (editing === "composer") returnFocus.current = commandFocusTarget();
              setTitle(selectedThread.title);
              setEditing(false);
            }
          }}
          maxLength={120}
          aria-label="Conversation title"
        />
        {triggerBadge}
      </div>
    );
  }

  return (
    <div className="conversation-title-group">
      <button
        type="button"
        className="conversation-title"
        onClick={() => selectedThread && setEditing("header")}
        disabled={!selectedThread || selectionLoading}
        title={selectedThread ? "Rename conversation" : undefined}
      >
        {selectionError !== null
          ? "Conversation unavailable"
          : creatingThread
            ? "Creating conversation…"
            : selectionLoading
            ? "Loading conversation…"
            : selectedThread?.title ?? "New conversation"}
      </button>
      {reference && (
        <button type="button" className="icon-button copy-reference" aria-label="Copy conversation reference"
          data-feedback={reference.feedback ?? undefined}
          title={reference.feedback ?? "Copy conversation reference"} onClick={reference.copy}>
          <Icon name={reference.feedback === "Copied" ? "check" : reference.feedback ? "alert" : "copy"} size={15} />
        </button>
      )}
      {triggerBadge}
    </div>
  );
}

export function ModelControls() {
  return <RunSettings run={useRunControls()} />;
}

export function RunSettings({ run, display, route }: ComposerRunControls) {
  const {
    usage, providerUsage, compactThreadId, compactBlocked, manualCompacting, threadId, detail, running, contextLoading, selectorModels, model, effort, context1M, setContext1M, setModel, setEffort,
    agentDefaultModel, hasRunOverride, resetRunOverride, disabled, hasSettings,
    catalogStatusByProvider, openCatalog, requestProvider, agentProviders,
    showModelChangeHint, presets,
  } = run;
  const [settingsOpen, setSettingsOpen] = useState(false);
  // A compaction this tab requested blocks a star exactly as `/model` does.
  const compactionPending = display?.busy === true;
  const selectorPresets = useMemo<ModelSelectorPresets | undefined>(() => {
    if (!presets) return undefined;
    const applyBlocked = presets.applyBlocked ?? (compactionPending ? "Available after compaction" : undefined);
    return {
      rows: presets.rows,
      starred: presets.starred,
      ...(presets.starBlocked === undefined ? {} : { starBlocked: presets.starBlocked }),
      ...(applyBlocked === undefined ? {} : { applyBlocked }),
      onStarCurrent: presets.starCurrent,
      onRemove: presets.remove,
      // Through the composer's route feedback when there is one, so a star
      // applied here offers the same Undo as `/model`. False keeps the picker
      // open: the row now explains itself (for example while revalidating).
      onApply: (row) => {
        if (applyBlocked !== undefined || !presets.ready(row.id)) return false;
        if (route) return route("preset", { value: row.id, label: row.name, detail: `Starred · ${row.detail}`, preset: true }) === true;
        return presets.apply(row.id);
      },
    };
  }, [compactionPending, presets, route]);

  return (
    <div className="model-controls" aria-label="Next turn settings">
      {usage && (
        <ContextDisplay
          key={threadId ?? "context-only"}
          controller={display}
          threadId={threadId}
          detail={detail}
          running={running}
          contextLoading={contextLoading}
          compactThreadId={compactThreadId}
          compactBlocked={compactBlocked}
          manualCompacting={manualCompacting}
          context={usage.context}
          providerUsage={providerUsage}
        />
      )}
      {hasSettings && (
        <ModelSelector
          models={selectorModels}
          agentProviders={agentProviders}
          value={model}
          effort={effort}
          onValueChange={setModel}
          onEffortChange={setEffort}
          context1M={context1M}
          onContext1MChange={setContext1M}
          open={settingsOpen}
          onOpenChange={(next) => {
            setSettingsOpen(next);
            // Fetch the shortlist providers' first catalog pages so the groups
            // and chips are useful the moment the picker opens.
            if (next) openCatalog();
          }}
          disabled={disabled}
          conciseValue
          side="top"
          align="end"
          agentDefaultId={agentDefaultModel}
          providerStatus={catalogStatusByProvider}
          onProviderRequest={requestProvider}
          showModelChangeHint={showModelChangeHint}
          nextTurnFeedback
          {...(selectorPresets === undefined ? {} : { presets: selectorPresets })}
          {...(hasRunOverride ? { onReset: resetRunOverride } : {})}
        />
      )}
    </div>
  );
}

export function ModelChangeNotice() {
  const { changeNotice } = useRunControls();
  if (changeNotice === null) return null;
  return (
    <div className="composer-model-notice" role="status" aria-live="polite">
      Model changed — the next reply rebuilds this conversation&apos;s context from its text history.
    </div>
  );
}

function ProjectPickerItems({ threadId, sourceId, currentProjectId }: {
  readonly threadId: string;
  readonly sourceId: string;
  readonly currentProjectId: string | null;
}) {
  const { projectsByAgent, setThreadProject } = useConsoleStore();
  const projects = (projectsByAgent[sourceId] ?? []).filter((project) => project.archivedAt === null);
  return (
    <>
      {projects.length === 0 && (
        <div className="conversation-menu-empty">No projects yet</div>
      )}
      {projects.map((project) => (
        <Menu.Item
          key={project.id}
          className="conversation-menu-item"
          onClick={() => {
            if (project.id !== currentProjectId) {
              void setThreadProject(threadId, project.id).catch(() => undefined);
            }
          }}
        >
          <Icon name={project.id === currentProjectId ? "check" : "folder"} size={16} />
          <span>{project.name}</span>
        </Menu.Item>
      ))}
    </>
  );
}

type ConversationPanel = "schedule" | "project" | "actions";
function ConversationActions({ reference, openRef }: {
  readonly reference: CopyReference | null;
  readonly openRef: Ref<(panel: ConversationPanel) => void>;
}) {
  // A change of selection closes the panel instead of retargeting it.
  const [panel, setPanel] = useState<{ thread: string; kind: ConversationPanel }>();
  const actionsTriggerRef = useRef<HTMLButtonElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const {
    selectedThread,
    selectedAgent,
    archiveThread,
    unarchiveThread,
    deleteThread,
    loadProjects,
    projectsByAgent,
    setThreadProject,
  } = useConsoleStore();
  const selectedThreadId = selectedThread?.id ?? null;
  const scope = useBranches();
  const pdfExport = usePdfExport(selectedThreadId);
  useEffect(() => {
    if (panel && panel.thread !== selectedThreadId) setPanel(undefined);
  }, [panel, selectedThreadId]);
  const open = (kind: ConversationPanel, fromComposer = false) => {
    if (!selectedThread) return;
    if (kind === "schedule" && selectedThread.trigger !== undefined) return;
    // A branch follows its parent's project; the server refuses a separate one.
    if (kind === "project" && selectedThread.parentThreadId) return;
    if (kind !== "schedule") void loadProjects(selectedThread.sourceId).catch(() => undefined);
    returnFocusRef.current = (fromComposer && commandFocusTarget()) || actionsTriggerRef.current;
    setPanel({ thread: selectedThread.id, kind });
  };
  useImperativeHandle(openRef, () => kind => open(kind, true));
  const active = panel?.thread === selectedThreadId ? panel.kind : undefined;
  if (selectedThread === null) return null;
  const archived = selectedThread.archivedAt !== null;
  const canDelete = archived
    && (selectedThread.trigger?.kind !== "cron" || selectedThread.trigger.configured === false);
  // Membership survives archiving (storage keeps it; the context still
  // reaches a restored member), so the menu says where the chat is either way.
  const memberProjectId = selectedThread.projectId;
  const memberProjectName = memberProjectId === null
    ? null
    : (projectsByAgent[selectedThread.sourceId] ?? []).find((project) => project.id === memberProjectId)?.name ?? null;

  const projectActions = <>
    <Menu.Item
      className="conversation-menu-item is-accent"
      onClick={() => {
        window.dispatchEvent(new CustomEvent("mono-agent:project-settings", {
          detail: { mode: "create", sourceId: selectedThread.sourceId, threadId: selectedThread.id },
        }));
      }}
    >
      <Icon name="new" size={16} />
      <span>New project from this chat</span>
    </Menu.Item>
    {memberProjectId !== null && (
      <Menu.Item
        className="conversation-menu-item"
        onClick={() => {
          void setThreadProject(selectedThread.id, null).catch(() => undefined);
        }}
      >
        <Icon name="close" size={16} />
        <span>Remove from project</span>
      </Menu.Item>
    )}
  </>;
  const projectLabel = memberProjectId === null ? "Add to project" : "Move to project";
  const projects = <ProjectPickerItems threadId={selectedThread.id} sourceId={selectedThread.sourceId} currentProjectId={memberProjectId} />;
  return (
    <>
    <Menu.Root open={active === "actions" || active === "project"}
      onOpenChange={show => {
        if (show) open("actions");
        else setPanel(previous => previous?.kind === "schedule" ? previous : undefined);
      }}>
      <Menu.Trigger
        ref={actionsTriggerRef}
        type="button"
        className="icon-button header-more"
        aria-label="Conversation actions"
        title="Conversation actions"
      >
        <Icon name="more" size={19} />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner className="conversation-menu-positioner" side="bottom" align="end" sideOffset={5}>
          {active === "project" ? <Menu.Popup className="conversation-menu-popup conversation-project-picker" aria-label={projectLabel} finalFocus={returnFocusRef}>
            <div className="conversation-menu-label">{projectLabel}</div>
            {projects}
            <Menu.Separator className="tag-menu-separator" />
            {projectActions}
          </Menu.Popup> : <Menu.Popup className="conversation-menu-popup" aria-label="Conversation actions" finalFocus={returnFocusRef}>
            {scope?.create && <Menu.Item className="conversation-menu-item" disabled={scope.creating}
              onClick={() => scope.create?.()}><Icon name="branch" size={16} /><span>Branch conversation</span></Menu.Item>}
            {/* A branch follows its parent’s project, never a separate pick. */}
            {!selectedThread.parentThreadId && <>
            <Menu.SubmenuRoot>
              <Menu.SubmenuTrigger className="conversation-menu-item">
                <Icon name="folder" size={16} />
                <span>{projectLabel}</span>
                {memberProjectName !== null && (
                  <span className="conversation-menu-hint">{memberProjectName}</span>
                )}
                <Icon name="chevron" size={14} className="conversation-menu-chevron" />
              </Menu.SubmenuTrigger>
              <Menu.Portal>
                <Menu.Positioner className="conversation-menu-positioner" side="bottom" align="end" sideOffset={4}>
                  <Menu.Popup className="conversation-menu-popup" aria-label={projectLabel}>
                    {projects}
                  </Menu.Popup>
                </Menu.Positioner>
              </Menu.Portal>
            </Menu.SubmenuRoot>
            {projectActions}
            </>}
            {selectedThread.trigger === undefined && <Menu.Item className="conversation-menu-item is-wake"
              onClick={() => open("schedule")}>
              <Icon name="clock" size={16} />
              <span className="wake-menu-copy">
                <span>{selectedThread.wakeSchedule === undefined ? "Schedule wake-up" : "Edit wake-up schedule"}</span>
                <WakeScheduleStatus thread={selectedThread} />
              </span>
            </Menu.Item>}
            {reference && (
              <Menu.Item className="conversation-menu-item" onClick={reference.copy}>
                <Icon name="copy" size={16} />
                <span>Copy reference</span>
              </Menu.Item>
            )}
            <Menu.Item className="conversation-menu-item" disabled={pdfExport.state.kind === "pending"}
              onClick={() => { void pdfExport.start(); }}>
              <Icon name="download" size={16} />
              <span>{pdfExport.state.kind === "pending" ? "Exporting PDF…" : "Export as PDF"}</span>
            </Menu.Item>
            <Menu.Item
              className="conversation-menu-item"
              onClick={() => {
                if (archived) {
                  void unarchiveThread(selectedThread.id).catch(() => undefined);
                  return;
                }
                void confirmCascade(selectedThread, false, scope?.branches ?? []).then(confirmed => {
                  if (confirmed) void archiveThread(selectedThread.id).catch(() => undefined);
                });
              }}
            >
              <Icon name={archived ? "restore" : "archive"} size={16} />
              <span>{archived ? "Restore conversation" : "Archive conversation"}</span>
            </Menu.Item>
            {canDelete && (
              <Menu.Item
                className="conversation-menu-item is-danger"
                onClick={() => {
                  void confirmCascade(selectedThread, true, scope?.branches ?? []).then(confirmed => {
                    if (confirmed) void deleteThread(selectedThread.id).catch(() => undefined);
                  });
                }}
              >
                <Icon name="trash" size={16} />
                <span>Permanently delete</span>
              </Menu.Item>
            )}
          </Menu.Popup>}
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
    <PdfExportNotice state={pdfExport.state} onDismiss={pdfExport.dismiss} />
    {active === "schedule" && <WakeScheduleEditor key={selectedThread.id} thread={selectedThread}
      supportsManualCompaction={selectedAgent?.supportsManualCompaction === true} returnFocusRef={returnFocusRef} onClose={() => setPanel(undefined)} />}
    </>
  );
}

function EmptyConversation() {
  const {
    selectedAgent,
    createThread,
    retrySelection,
    selectedThread,
    selectionLoading,
    creatingThread,
    selectionError,
  } = useConsoleStore();
  const cron = selectedThread?.trigger?.kind === "cron";
  return (
    <ThreadPrimitive.Empty>
      <div className="chat-empty" role={selectionError === null ? undefined : "alert"}>
        <div className="empty-orbit" aria-hidden="true">
          <span />
          <Icon name="spark" size={22} />
        </div>
        <span className="eyebrow">
          {selectionError === null ? selectedAgent?.label ?? "mono-agent" : "Conversation unavailable"}
        </span>
        <h2>
          {selectionError !== null
            ? "Conversation could not be loaded"
            : creatingThread
            ? "Creating conversation…"
            : selectionLoading
            ? "Loading conversation…"
            : cron
              ? "No cron runs recorded yet"
              : selectedThread
                ? "What should we work on?"
                : "Start a new conversation"}
        </h2>
        <p>
          {selectionError !== null
            ? selectionError
            : creatingThread
            ? "Preparing an empty conversation."
            : selectionLoading
            ? "Resolving the conversation you selected."
            : cron
            ? "Runs will appear here chronologically after the agent admits them."
            : selectedAgent
            ? "Messages, reasoning, tool calls, and files stay together in this conversation."
            : "No agents have been discovered yet. Start an agent and it will appear here automatically."}
        </p>
        {selectionError !== null ? (
          <button type="button" className="primary-button" onClick={retrySelection}>
            Retry conversation
          </button>
        ) : selectedAgent && !selectedThread && !cron && !selectionLoading && !creatingThread && (
          <button
            type="button"
            className="primary-button"
            onClick={() => void createThread().catch(() => undefined)}
          >
            <Icon name="new" size={16} />
            New conversation
          </button>
        )}
      </div>
    </ThreadPrimitive.Empty>
  );
}

const MESSAGE_COMPONENTS = { UserMessage, AssistantMessage, SystemMessage };

/**
 * The rows, listed again on every Chat render. `ThreadPrimitive.Messages` is
 * memoized and waits for the runtime's notification, which can arrive a task
 * after its message list already changed. A store, branch or recording update
 * in between re-renders rows that read a context, and one whose message or
 * attachment is gone throws `useClientLookup: Index … out of bounds`. Listing
 * here, above the rows and in the same render, unmounts removed rows first,
 * and keying by message keeps a row's contents with its message when earlier
 * ones load. Do not memoize this component.
 */
function Transcript() {
  // The contexts rows read that can change without rendering Chat.
  useBranches();
  useRecordedAudio();
  const messages = useAuiState((state) => state.thread.messages);
  return <>{messages.map(({ id }) =>
    <ThreadPrimitive.Unstable_MessageById key={id} messageId={id} components={MESSAGE_COMPONENTS} />)}</>;
}

export function Chat({ onBack, openChromeSettings }: { readonly onBack: () => void; readonly openChromeSettings?: () => void }) {
  const aui = useAui();
  const {
    detail,
    loading,
    selectedAgent,
    selectedThread,
    selectedThreadId,
    connection,
    detailLoading,
    selectionLoading,
    creatingThread,
    selectionError,
    unarchiveThread,
    hasOlderMessages,
    loadOlderMessages,
  } = useConsoleStore();
  // The external adapter follows console selection in a passive effect. Key
  // the viewport to that adapter's snapshot, not to the earlier selection:
  // otherwise new index-bound rows mount on the old transcript and survive
  // into the shorter target transcript with invalid part indices.
  const runtimeThreadId = useAuiState((state) =>
    (state.thread.extras as { selectedThreadId?: string | null } | undefined)?.selectedThreadId ?? null);
  const { viewportRef, contentRef, jump, readingFork } = useConversationBottomFollow(runtimeThreadId);
  const renameRef = useRef<() => void>(null);
  const openRef = useRef<(panel: ConversationPanel) => void>(null);
  const reference = useCopyReference(selectionLoading || creatingThread || selectionError !== null
    ? null : selectedThread?.id ?? null);
  const runStatus = selectedThread?.runState.status;
  const runNeedsAttention =
    runStatus === "running" ||
    runStatus === "failed" ||
    runStatus === "cancelled" ||
    runStatus === "interrupted";
  const status =
    selectionError !== null
      ? "Error"
      : selectionLoading
      ? "Loading"
      : selectedAgent?.status === "offline"
      ? "Offline"
      : connection === "offline"
        ? "Browser offline"
        : connection === "reconnecting"
          ? "Reconnecting"
          : runNeedsAttention && runStatus
            ? runLabel[runStatus]
            : selectedAgent?.status === "degraded"
              ? "Degraded"
              : selectedThread
                ? runLabel[selectedThread.runState.status]
                : "Ready";
  const statusTone =
    status === "Ready" ? "ready" : status === "Working" ? "working" : status.toLowerCase();

  return (
    <BranchScope jump={jump}>
    <main className="chat-panel">
      <header className="chat-header">
        {/* On a phone this conversation is a screen pushed over the Dashboard,
            and this is the way back -- at the left edge, before the title,
            where a phone keeps it. */}
        <div className="mobile-navigation">
          <button type="button" className="icon-button mobile-back" onClick={onBack} aria-label="Back to dashboard">
            <Icon name="chevron-left" size={22} />
          </button>
        </div>
        <div className="chat-title-block">
          <div className="chat-metadata-row">
            <ProjectBadge />
            <ConversationTags />
          </div>
          <div className="chat-title-row">
            <ConversationTitle reference={reference} renameRef={renameRef} />
            <span className="sr-only" role="status" aria-live="polite">
              {reference?.fromComposer ? null : reference?.feedback === "Copied" ? "Reference copied" : reference?.feedback}
            </span>
            <span className={`chat-status is-${statusTone}`}>
              <i />
              {status}
            </span>
          </div>
        </div>
        <div className="chat-header-actions">
          <BranchList key={selectedThreadId} />
          <ConversationActions reference={reference} openRef={openRef} />
        </div>
      </header>
      <ConnectionBanner connection={connection} />
      <CronChannelHeader />
      <RenderErrorBoundary
        scope="conversation"
        resetKey={`${selectedAgent?.sourceId ?? "none"}:${selectedThreadId ?? "new"}`}
        getDiagnosticContext={() => {
          const runtime = aui.thread().getState();
          const item = aui.threadListItem().getState();
          return conversationRenderContext({
            selectedThreadId,
            detailThreadId: detail?.thread.id ?? null,
            runtimeAdapterThreadId: (runtime.extras as { selectedThreadId?: string | null } | undefined)?.selectedThreadId ?? null,
            runtimeThreadId: item?.id ?? null,
            runtimeRemoteId: item?.remoteId ?? null,
            loading, detailLoading, selectionLoading, creatingThread,
            runtimeLoading: runtime.isLoading,
            messages: detail?.messages ?? [],
            runtimeMessages: runtime.messages,
          });
        }}
        fallback={(props) => <ConversationErrorFallback {...props} />}
      >
        <ConsoleVoiceScope>
        <AskReconciliationProvider>
          <ThreadPrimitive.Root className="thread-root">
            <SelectionToolbar />
            <ThreadPrimitive.Viewport
              key={runtimeThreadId ?? "no-thread"}
              ref={viewportRef}
              className="thread-viewport"
              autoScroll={!readingFork}
              scrollToBottomOnInitialize={!readingFork}
              scrollToBottomOnRunStart={!readingFork}
              scrollToBottomOnThreadSwitch={!readingFork}
            >
              <div ref={contentRef} className="message-column">
                {runtimeThreadId === selectedThreadId && <InitialBranches />}
                <EmptyConversation />
                {selectedThread?.branch && detail?.thread.id === selectedThreadId && detail.messagesNextCursor &&
                  !detail.messages.some(row => row.parts.some(part => part.type === "branch-origin")) && <BranchOrigin key={selectedThreadId} />}
                {hasOlderMessages && (
                  <button
                    type="button"
                    className="message-history-more"
                    onClick={() => void loadOlderMessages().catch(() => undefined)}
                  >
                    Load earlier messages
                  </button>
                )}
                <Transcript />
                <ManualCompactionMarker thread={selectedThread} detail={detail} />
              </div>
              {/* The dock: what the operator acts on lives with the input, not
                  at the end of the transcript. Background jobs are the surface
                  a running turn keeps updating, so they ride above the composer
                  and the scroll control anchors to whatever the dock's top edge
                  currently is. */}
              <ThreadPrimitive.ViewportFooter className="thread-footer">
                <ThreadPrimitive.ScrollToBottom className="scroll-bottom" aria-label="Scroll to latest message">
                  <Icon name="arrow-down" size={16} />
                </ThreadPrimitive.ScrollToBottom>
                <ProcessJobStack />
                <BrowserSessionCard runtimeThreadId={runtimeThreadId} openSettings={openChromeSettings} />
                {selectionError !== null ? (
                  <div className="cron-readonly-footer" role="status">
                    Retry this conversation or choose another one before sending.
                  </div>
                ) : creatingThread ? (
                  <div className="cron-readonly-footer" role="status">
                    Creating conversation…
                  </div>
                ) : selectionLoading ? (
                  <div className="cron-readonly-footer" role="status">
                    Loading the selected conversation…
                  </div>
                ) : selectedThread?.archivedAt ? (
                  <div className="archived-footer">
                    <span>This conversation is archived.</span>
                    <button
                      type="button"
                      onClick={() => void unarchiveThread(selectedThread.id).catch(() => undefined)}
                    >
                      Restore to continue
                    </button>
                  </div>
                ) : selectedThread?.branch && selectedThread.branch.state !== "ready" ? (
                  <div className="cron-readonly-footer">{selectedThread.branch.state === "failed" || selectedThread.branch.state === "unknown"
                    ? "Choose how to prepare this branch before sending." : "You can send a message once the context is ready."}</div>
                ) : selectedThread?.trigger?.kind === "cron" ? (
                  <div className="cron-readonly-footer" role="status">
                    Cron channels are read-only. Use Reply on a finished run to start a separate conversation.
                  </div>
                ) : (
                  <Composer
                    key={composerDraftKey(selectedAgent?.sourceId ?? null, selectedThreadId) ?? "no-agent"}
                    conversation={reference ? {
                      copyReference: reference.copyFromComposer,
                      copyFeedback: reference.fromComposer ? reference.feedback : null,
                      rename: () => renameRef.current?.(),
                      schedule: () => openRef.current?.("schedule"),
                      project: () => openRef.current?.("project"),
                    } : undefined}
                    runSettings={RunSettings}
                    notice={<ModelChangeNotice />}
                  />
                )}
              </ThreadPrimitive.ViewportFooter>
            </ThreadPrimitive.Viewport>
            {(selectionLoading || (detailLoading && selectedThread)) && (
              <div
                className="detail-loading"
                role="status"
                aria-label={creatingThread ? "Creating conversation" : "Loading conversation"}
              >
                <span />
              </div>
            )}
          </ThreadPrimitive.Root>
        </AskReconciliationProvider>
        </ConsoleVoiceScope>
      </RenderErrorBoundary>
    </main>
    </BranchScope>
  );
}
