import { BrowserSendContext, KeepReviewDraft } from "../browser-choice";
import type { ComposerInputHandle, ComposerRange } from "../composer-input";
import { RichComposerInput } from "./RichComposerInput";
import { useComposerComputer } from "./ComposerComputer";
import { AgentAccessRow, useAgentEntry } from "./AgentAccess";
import {
  ComposerPrimitive,
  unstable_useComposerInput,
  useAuiState,
  useAui,
  useAssistantRuntime,
} from "@assistant-ui/react";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from "react";
import { canUploadInConsole } from "../capabilities";
import {
  composerDraftKey,
  noteComposerAttachments,
  readComposerDraft,
  writeComposerDraft,
} from "../composer-draft";
import { useConsoleStore } from "../console-store";
import { runningManualCompaction } from "../manual-compaction";
import { insertSkillReference, isUsableSkill } from "../skill-discovery";
import { isConversationId } from "../conversation-references";
import type { CommandActions, CommandContext, ConversationActions } from "../composer-commands";
import { useComposerRoutes } from "./composer-routes";
import { useComposerSuggestions } from "./use-composer-suggestions";
import { useRunControls } from "./run-controls";
import { useContextDisplayController } from "./context-display-controller";
import { AttachmentErrorListener, ComposerAttachments } from "./Attachments";
import { bindNotesDraft } from "../design-notes";
import { isSidePanelEmbed } from "../extension-bridge";
import { ExtensionPickIntake } from "./ExtensionPickIntake";
import { AttachmentMenu, RecordingCapture, RecordingDraft, useVoiceCapture } from "./VoiceComposer";
import { Icon } from "./Icon";
import { useRecordedAudio } from "../recorded-audio-context";
import { ComposerQuotePreview } from "./assistant-ui/Quote";
import { SkillBrowser } from "./assistant-ui/SkillPicker";
import { useBranches } from "./Branches";
import type { TagSettingsState } from "./tag/TagSettingsSheet";

export interface ComposerRunControls {
  readonly run: ReturnType<typeof useRunControls>;
  readonly display?: ReturnType<typeof useContextDisplayController>;
  /** The composer's route feedback, so a picker-applied star gets the same Undo. */
  readonly route?: CommandActions["route"];
}
interface ComposerProps {
  readonly conversation?: ConversationActions;
  readonly runSettings?: ComponentType<ComposerRunControls>;
  readonly notice?: ReactNode;
}

export function Composer(props: ComposerProps = {}) {
  return props.runSettings ? <ComposerWithControls {...props} /> : <ComposerBody {...props} />;
}

// The toolbar and slash commands consume the very same catalog and controller.
function ComposerWithControls(props: ComposerProps) {
  const run = useRunControls();
  const display = useContextDisplayController({ ...run, manualCompacting: run.manualCompacting || run.usage?.context.compaction?.running });
  return <ComposerBody {...props} run={run} display={display} />;
}

function ComposerBody({ runSettings: Settings, notice, run, display, conversation }: ComposerProps & Partial<ComposerRunControls>) {
  const store = useConsoleStore();
  const branches = useBranches();
  const {
    connection,
    selectedAgent,
    selectedAgentId,
    selectedThread,
    selectedThreadId,
  } = store;
  const composer = unstable_useComposerInput();
  const trigger = useRef<HTMLButtonElement>(null);
  const browseRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<ComposerInputHandle>(null);
  const [selection, setSelection] = useState<ComposerRange>({ start: composer.value.length, end: composer.value.length });
  const savedBrowseSelection = useRef(selection);
  const isRunning = useAuiState((state) => state.thread.isRunning);
  const selectionUnavailable = store.selectionLoading || store.selectionError !== null;
  const canUpload = !selectionUnavailable
    && canUploadInConsole(connection, selectedAgent, selectedThread);
  // The conversation a picked element must belong to before it lands here.
  const pickComposerKey = useMemo(() => ({ sourceId: selectedAgentId ?? null, threadId: selectedThreadId ?? null }), [selectedAgentId, selectedThreadId]);
  // Server admission rejects both a new turn and live input during compaction.
  const compacting = runningManualCompaction(selectedThread);
  const canSend = useAuiState((state) => state.composer.canSend);
  const picker = useRef<HTMLButtonElement>(null);
  const capture = useVoiceCapture();
  const voiceBusy = !!capture && capture.phase !== "idle";
  const unattachedRecording = !!capture?.retryAttachment;
  const recorded = useRecordedAudio();
  const incompleteRecording = useAuiState((state) => recorded?.adapter.hasIncompleteRecording(state.composer.attachments) ?? false);
  const hasRecordedDraft = useAuiState((state) => recorded?.adapter.hasRecordings(state.composer.attachments) ?? false);
  const wasVoiceBusy = useRef(voiceBusy);
  useLayoutEffect(() => {
    const root = inputRef.current?.element.closest(".composer-root");
    if (wasVoiceBusy.current && !voiceBusy && store.conversationVisible !== false
      && (document.activeElement === document.body || root?.contains(document.activeElement))) {
      trigger.current?.focus({ preventScroll: true });
    }
    wasVoiceBusy.current = voiceBusy;
  }, [voiceBusy]);
  const attachmentCount = useAuiState((state) => state.composer.attachments.length);
  const statusText =
    selectedAgent?.status === "offline"
      ? `${selectedAgent.label} is offline`
      : selectedThread?.archivedAt
        ? "Conversation archived"
        : undefined;
  const draftContextKey = composerDraftKey(selectedAgentId, selectedThreadId);
  /**
   * Which conversation the assistant-ui runtime itself is on.
   *
   * The console store selects a conversation immediately; the runtime follows
   * only once that conversation's detail resolves. Between the two, the visible
   * composer still belongs to the PREVIOUS conversation: restoring into it wrote
   * one conversation's text into another's composer, and the runtime's own reset
   * -- arriving after the restore -- was then mirrored back as "the operator
   * emptied this", which deleted the draft that had just been restored.
   *
   * `remoteId` is this console's conversation id; a conversation that does not
   * exist yet has none, which is exactly the store's `null` selection.
   */
  const runtimeThreadId = useAuiState((state) => state.threadListItem?.remoteId ?? null);
  const settled = runtimeThreadId === selectedThreadId;
  const review = store.submissionReview?.current;
  // Ordinary navigation disposes editable uploads. While an earlier receipt
  // blocks Send, park completed files for this exact chat in this window.
  const keepDraft = useContext(KeepReviewDraft);
  const files = useAuiState(state => state.composer.attachments);
  const quote = useAuiState(state => state.composer.quote);
  const parked = useRef({ keepDraft, files, quote, review, settled });
  parked.current = { keepDraft, files, quote, review, settled };
  useLayoutEffect(() => () => {
    const last = parked.current;
    if (last.review && last.settled) last.keepDraft?.(last.files, last.quote);
  }, []);
  const sendable = !review && canSend && !display?.busy && !compacting && !voiceBusy && !unattachedRecording && !incompleteRecording && !(isRunning && hasRecordedDraft);
  const captureSend = useContext(BrowserSendContext);
  const computer = useComposerComputer(settled, trigger);
  const access = useAgentEntry(settled, computer.choice);
  const agentEntryMenu = access.menu;
  const aui = useAui();
  const notesComposer = useAssistantRuntime().thread.composer;
  const adapter = recorded?.adapter;
  const acceptNotes = isSidePanelEmbed() && canUpload && settled && !review && !compacting && !voiceBusy && !unattachedRecording
    && !incompleteRecording && !recorded?.busy && !recorded?.pending && !recorded?.notesBlocked
    && selectedAgent?.sourceId === selectedAgentId && !store.detailLoading && store.detail?.thread.id === selectedThreadId && store.detail?.thread.sourceId === selectedAgentId;
  useLayoutEffect(() => {
    if (!acceptNotes || !adapter || !selectedAgentId || !selectedThreadId) return;
    return bindNotesDraft({ sourceId: selectedAgentId, threadId: selectedThreadId, adapter, composer: notesComposer,
      current: () => aui.threadListItem().getState()?.remoteId === selectedThreadId,
      focus: () => {
        const input = inputRef.current;
        input?.focus({ preventScroll: true });
        // Only scroll the chip strip, not the conversation or containing panel.
        requestAnimationFrame(() => {
          if (!input || inputRef.current !== input || !input.element.isConnected) return;
          const chips = input.element.closest(".composer-root")?.querySelector(".composer-attachments");
          if (chips) chips.scrollTop = chips.scrollHeight;
        });
      } });
  }, [acceptNotes, adapter, selectedAgentId, selectedAgent?.generation, selectedThreadId, store.selectionGeneration, notesComposer, aui]);
  const restorationRef = useRef<{ readonly key: string | null; readonly text: string } | null>(null);
  useLayoutEffect(() => {
    if (!settled) return;
    const text = readComposerDraft(selectedAgentId, selectedThreadId);
    restorationRef.current = { key: draftContextKey, text };
    if (composer.value !== text) inputRef.current?.setText(text);
    setSelection({ start: text.length, end: text.length });
    savedBrowseSelection.current = { start: text.length, end: text.length };
  }, [draftContextKey, settled]);

  useEffect(() => {
    noteComposerAttachments(attachmentCount > 0);
  }, [attachmentCount]);

  // The layout restoration must be observed before passive mirroring starts;
  // otherwise assistant-ui's previous context value can overwrite the saved
  // target draft during a rapid A -> B -> A switch.
  useEffect(() => {
    if (!settled) return;
    const restoration = restorationRef.current;
    if (restoration !== null && restoration.key === draftContextKey) {
      if (composer.value !== restoration.text) return;
      restorationRef.current = null;
    }
    writeComposerDraft(selectedAgentId, selectedThreadId, composer.value);
  }, [composer.value, draftContextKey, selectedAgentId, selectedThreadId, settled]);

  useEffect(() => {
    if (selectedThreadId === null || store.composerFocusThreadId !== selectedThreadId) return;
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus({ preventScroll: true });
      store.consumeComposerFocus(selectedThreadId);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [selectedThreadId, store.composerFocusThreadId, store.consumeComposerFocus]);

  const captureSelection = useCallback(() => {
    const next = inputRef.current?.getSelection();
    if (!next) return;
    setSelection(next);
    savedBrowseSelection.current = next;
  }, []);

  const insertSkill = useCallback((name: string) => {
    if (store.skillRegistry.status !== "ready") return;
    const skill = store.skillRegistry.items.find((candidate) => candidate.name === name);
    if (skill === undefined || !isUsableSkill(skill)) return;
    const input = inputRef.current;
    if (!input) return;
    const currentText = input.text;
    const range = savedBrowseSelection.current;
    const inserted = insertSkillReference(
      currentText,
      range.start,
      range.end,
      skill.reference,
    );
    const suffixLength = currentText.length - range.end;
    input.replaceRange(range, inserted.text.slice(range.start, inserted.text.length - suffixLength));
    // Keep focus in the browser's user-activation gesture on mobile.
    input.focus();
    input.restoreSelection({ start: inserted.selectionStart, end: inserted.selectionEnd }, {
      onRestore: captureSelection,
    });
  }, [captureSelection, store.skillRegistry]);

  const ready = settled && !selectionUnavailable && !!selectedAgent && selectedAgent.sourceId === selectedAgentId;
  // The header tag control's data and actions, bound to the selected conversation.
  const tagThread = conversation && selectedThread?.id === selectedThreadId && selectedThread?.sourceId === selectedAgentId
    ? selectedThread : undefined;
  const [tagsLoading, setTagsLoading] = useState<string>();
  const { loadTags, setThreadTag } = store;
  const tagSource = tagThread?.sourceId;
  const openTags = useCallback(() => {
    if (!tagSource) return;
    setTagsLoading(tagSource);
    void loadTags(tagSource).catch(() => undefined)
      .finally(() => setTagsLoading(current => current === tagSource ? undefined : current));
  }, [tagSource, loadTags]);
  const tagActions = tagThread && {
    toggle: (tagId: string, checked: boolean) => { void setThreadTag(tagThread.id, tagId, checked).catch(() => undefined); },
    create: () => {
      const detail: TagSettingsState = { mode: "create", sourceId: tagThread.sourceId, threadId: tagThread.id };
      window.dispatchEvent(new CustomEvent("mono-agent:tag-settings", { detail }));
    },
  };
  const context: CommandContext = {
    scope: JSON.stringify([draftContextKey, store.selectionGeneration, selectedAgent?.generation, selectedThread?.runState.id]),
    settled: ready,
    running: isRunning || selectedThread?.runState.status === "running",
    voiceBusy, canUpload,
    recordingBlocked: !capture ? "Recording isn’t available here" : adapter?.publishing() ? "Wait for the upload to finish" : capture.blocked,
    browser: access.browser,
    computer: computer.choice && { state: computer.choice.state, automatic: access.automatic, problem: computer.reason },
    conversation: conversation && selectedThread?.id === selectedThreadId && selectedThread?.sourceId === selectedAgentId
      ? { schedule: selectedThread.trigger === undefined, project: !selectedThread.parentThreadId, tags: true,
        branch: !branches?.create || branches.threadId !== selectedThread.id ? undefined
          : branches.creating ? "creating" : branches.history === "none" ? "empty" : "ready" } : undefined,
    canCreate: ready && !store.creatingThread && !voiceBusy && !review && !quote && !attachmentCount
      && !unattachedRecording && !incompleteRecording && !recorded?.busy && !recorded?.pending && !recorded?.notesBlocked && !adapter?.publishing(),
    hasContext: !!run?.usage, canCompact: !!run?.compactThreadId, compacting: compacting || !!display?.busy,
    hasSettings: !!run?.hasSettings, hasOverride: !!run?.hasRunOverride,
    models: run?.selectorModels ?? [], ...(run?.presets ? { presets: run.presets.rows } : {}), model: store.model, effort: store.effort, context1M: store.context1M,
    overriddenEffort: store.runOverride?.effort ?? (selectedThread ? undefined : selectedAgent?.runSettings?.effective.effort),
    overriddenWindow: store.runOverride?.context1M !== undefined || selectedThread
      ? store.runOverride?.context1M : selectedAgent?.runSettings?.effective.context1M,
    catalogStates: Object.values(run?.catalogStatusByProvider ?? {}),
    tags: tagThread && {
      loading: tagsLoading === tagThread.sourceId,
      items: (store.tagsByAgent?.[tagThread.sourceId] ?? [])
        .map(tag => ({ id: tag.id, name: tag.name, color: tag.color, applied: !!tagThread.tagIds?.includes(tag.id) })),
    },
    skills: store.skillRegistry.status === "ready" ? store.skillRegistry.items : [],
    get references() {
      const summaries = store.listThreadReferences?.() ?? store.threads ?? [];
      const currentId = selectedThreadId?.toLowerCase();
      return summaries.filter(thread => isConversationId(thread.id) && thread.id.toLowerCase() !== currentId)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map(thread => ({
          id: thread.id, title: thread.title, updatedAt: thread.updatedAt,
          agent: store.agents.find(agent => agent.sourceId === thread.sourceId)?.label ?? thread.sourceId,
        }));
    },
  };
  const routes = useComposerRoutes(store, context, run);
  const suggestions = useComposerSuggestions({
    inputRef, text: composer.value, selection, context, openCatalog: run?.openCatalog, openTags,
    actions: {
      conversation,
      tags: tagActions,
      fork: title => branches?.create?.(undefined, title),
      voice: () => capture?.start(),
      attach: () => picker.current?.click(),
      browser: access.chooseBrowser,
      computer: access.chooseComputer,
      route: routes.route,
      presetReady: id => run?.presets?.ready(id) ?? false,
      context: () => display?.changeOpen(true),
      compact: () => { void display?.compact(); },
      stop: () => { void store.cancelTurn("user-stop").catch(() => undefined); },
      create: () => { void store.createThread().catch(() => undefined); },
      browse: () => browseRef.current?.click(),
    },
  });
  return (
      <ComposerPrimitive.Root className="composer-root" onSubmitCapture={(event) => {
        const input = inputRef.current;
        if (!sendable || suggestions.pending || adapter?.publishing() || input?.composing || input?.text !== notesComposer.getState().text) event.preventDefault();
        else if (computer.allows(event)) {
          adapter?.interruptNotes();
          if (!settled || (captureSend && !captureSend(store, notesComposer.getState()))) event.preventDefault();
          else { routes.clear(); suggestions.dismiss(); input.clearHistory?.(); }
        }
      }}>
        {suggestions.popover}
        {routes.feedback}
        {access.feedback}
        {conversation?.copyFeedback === "Copied" && <div className="composer-route-feedback" role="status">Reference copied</div>}
        {conversation?.copyFeedback === "Copy failed" && <div className="composer-route-feedback" role="alert" data-tone="error">Couldn't copy the reference</div>}
        <ComposerQuotePreview />
        {notice}
        {compacting && <p className="composer-compaction-note">Compacting context — you can send when it finishes.</p>}
        <ComposerPrimitive.AttachmentDropzone
          className="composer-dropzone"
          disabled={!canUpload || voiceBusy}
        >
          <AttachmentErrorListener />
          {/* The + menu unmounts while closed. Keep its native picker primitive
              available for a synchronous command gesture, without a second tab stop. */}
          {canUpload && !voiceBusy && <ComposerPrimitive.AddAttachment hidden multiple ref={picker} />}
          <ExtensionPickIntake canUpload={canUpload && !voiceBusy} composerKey={pickComposerKey} runtimeThreadId={runtimeThreadId} inputRef={inputRef} />
          <AgentAccessRow />
          {computer.indicator && <div className="composer-choice-rows">{computer.indicator}</div>}
          <ComposerAttachments><RecordingCapture /></ComposerAttachments>
          <RecordingDraft />
          {review && <div className="submission-review" role="group" aria-label="Previous send">
            {review.status === "checking" || !recorded?.recordingsLoaded ? <span role="status">Checking the previous send…</span>
              : review.status === "accepted" ? <>
                <span role="status">The previous message arrived. Check the conversation before sending this draft again.</span>
                <button type="button" onClick={review.acknowledge}>I’ve checked</button>
              </> : <>
                <span role="status">Previous send unconfirmed. Close it if it hasn’t arrived yet. This won’t stop an accepted message or send this draft.</span>
                <button type="button" onClick={review.check}>Check receipt</button>
                <button type="button" onClick={review.close}>Close if unsent</button>
              </>}
          </div>}
          <RichComposerInput
            suggestions={suggestions}
            key={draftContextKey}
            resolveThreadReference={store.resolveThreadReference}
            selectThread={store.selectThread}
            inputRef={inputRef}
            value={composer.value}
            setText={composer.setText}
            placeholder={statusText ?? (isRunning
              ? `Message ${selectedAgent?.label ?? "the agent"} while it works…`
              : `Message ${selectedAgent?.label ?? "an agent"}…`)}
            canUpload={canUpload}
            onChange={(text, origin) => {
              if (settled) writeComposerDraft(selectedAgentId, selectedThreadId, text);
              suggestions.localEdit(text, origin);
            }}
            onSelectionChange={captureSelection}
          />
          {computer.feedback}
          <div className="composer-toolbar">
            <div className="composer-tools">
              {(canUpload || computer.menuItem || agentEntryMenu || ready) && <AttachmentMenu onCommands={ready ? suggestions.openMenu : undefined} trigger={trigger} canUpload={canUpload && !voiceBusy}>
                {(computer.menuItem || agentEntryMenu) && <>{computer.menuItem}{agentEntryMenu}</>}
              </AttachmentMenu>}
              {!voiceBusy && <SkillBrowser
                triggerRef={browseRef}
                agentLabel={selectedAgent?.label}
                registry={store.skillRegistry}
                onBeforeOpen={captureSelection}
                composerInputRef={inputRef}
                onSelect={insertSkill}
              />}
            </div>
            <div className="composer-actions">
              {Settings && run && <Settings run={run} display={display} route={routes.route} />}
                <button type="submit"
                  className="composer-send"
                  aria-label="Send message"
                  disabled={!sendable || suggestions.pending || computer.blocked}
                >
                  <Icon name="send" size={16} />
                </button>
              {isRunning && !voiceBusy && (
                <button
                  type="button"
                  onClick={() => void store.cancelTurn("user-stop").catch(() => undefined)}
                  className="composer-stop"
                  aria-label="Stop response"
                  title="Stop response"
                >
                  <Icon name="stop" size={14} />
                </button>
              )}
            </div>
          </div>
          <div className="composer-hint">
            {isRunning && hasRecordedDraft && <span className="composer-hint-status">Attachments can be sent when the response finishes.</span>}
            {statusText ? <span className="composer-hint-status">{statusText}</span> : null}
          </div>
        </ComposerPrimitive.AttachmentDropzone>
      </ComposerPrimitive.Root>
  );
}
