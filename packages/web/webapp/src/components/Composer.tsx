import { KeepReviewDraft } from "../browser-choice";
import { useComposerBrowser } from "./ComposerBrowser";
import { useComposerComputer } from "./ComposerComputer";
import {
  ComposerPrimitive,
  unstable_useComposerInput,
  useAuiState,
  useAui,
  useAssistantRuntime,
} from "@assistant-ui/react";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { canUploadInConsole } from "../capabilities";
import {
  composerDraftKey,
  noteComposerAttachments,
  readComposerDraft,
  writeComposerDraft,
} from "../composer-draft";
import { useConsoleStore } from "../console-store";
import { runningManualCompaction } from "../manual-compaction";
import {
  detectSkillQuery,
  insertSkillReference,
  isUsableSkill,
  rankSkills,
} from "../skill-discovery";
import { AttachmentErrorListener, ComposerAttachments } from "./Attachments";
import { bindNotesDraft } from "../design-notes";
import { isSidePanelEmbed } from "../extension-bridge";
import { ExtensionPickIntake } from "./ExtensionPickIntake";
import {
  ComposerTriggerPopover,
  type ComposerTriggerCommand,
} from "./assistant-ui/ComposerTriggerPopover";
import { AttachmentMenu, RecordingCapture, RecordingDraft, useUnattachedRecording, useVoiceBusy } from "./VoiceComposer";
import { Icon } from "./Icon";
import { useRecordedAudio } from "../recorded-audio-context";
import { ComposerQuotePreview } from "./assistant-ui/Quote";
import { SkillAutocomplete, SkillBrowser } from "./assistant-ui/SkillPicker";

interface BuildComposerCommandsOptions {
  readonly attachmentCount: number;
  readonly hasAgent: boolean;
  readonly hasRunSettings: boolean;
  readonly isRunning: boolean;
  readonly createConversation: () => void;
  readonly openRunSettings: () => void;
  readonly stopResponse: () => void;
}

export const buildComposerCommands = ({
  attachmentCount,
  hasAgent,
  hasRunSettings,
  isRunning,
  createConversation,
  openRunSettings,
  stopResponse,
}: BuildComposerCommandsOptions): readonly ComposerTriggerCommand[] => [
  ...(!isRunning && hasRunSettings
    ? [{
        id: "settings",
        label: "Run settings",
        description: "Choose the model and reasoning effort",
        icon: "settings",
        execute: openRunSettings,
      }]
    : []),
  ...(isRunning
    ? [{
        id: "stop",
        label: "Stop response",
        description: "Cancel the current agent run",
        icon: "stop",
        execute: stopResponse,
      }]
    : []),
  ...(!isRunning && hasAgent && attachmentCount === 0
    ? [{
        id: "new",
        label: "New conversation",
        description: "Start a clean conversation with this agent",
        icon: "new",
        execute: createConversation,
      }]
    : []),
];

export function Composer({ runSettings, notice, openChromeSettings }: {
  readonly openChromeSettings?: () => void;
  readonly runSettings?: ReactNode;
  readonly notice?: ReactNode;
} = {}) {
  const store = useConsoleStore();
  const {
    connection,
    selectedAgent,
    selectedAgentId,
    selectedThread,
    selectedThreadId,
  } = store;
  const composer = unstable_useComposerInput();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [selection, setSelection] = useState({ start: composer.value.length, end: composer.value.length });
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
  const voiceBusy = useVoiceBusy();
  const unattachedRecording = useUnattachedRecording();
  const recorded = useRecordedAudio();
  const incompleteRecording = useAuiState((state) => recorded?.adapter.hasIncompleteRecording(state.composer.attachments) ?? false);
  const hasRecordedDraft = useAuiState((state) => recorded?.adapter.hasRecordings(state.composer.attachments) ?? false);
  const wasVoiceBusy = useRef(voiceBusy);
  useLayoutEffect(() => {
    const root = inputRef.current?.closest(".composer-root");
    if (wasVoiceBusy.current && !voiceBusy && store.conversationVisible !== false
      && (document.activeElement === document.body || root?.contains(document.activeElement))) {
      browser.trigger.current?.focus({ preventScroll: true });
    }
    wasVoiceBusy.current = voiceBusy;
  }, [voiceBusy]);
  const attachmentCount = useAuiState((state) => state.composer.attachments.length);
  const commands = useMemo(() => buildComposerCommands({
    attachmentCount,
    hasAgent: selectedAgent !== null && !selectionUnavailable,
    hasRunSettings: store.modelOptions.length > 0 || store.effortOptions.length > 0,
    isRunning,
    createConversation: () => void store.createThread().catch(() => undefined),
    openRunSettings: () => window.dispatchEvent(new Event("mono-agent:run-settings")),
    stopResponse: () => void store.cancelTurn().catch(() => undefined),
  }), [attachmentCount, isRunning, selectedAgent, store]);
  const statusText =
    selectedAgent?.status === "offline"
      ? `${selectedAgent.label} is offline`
      : selectedThread?.archivedAt
        ? "Conversation archived"
        : undefined;
  const skillQuery = useMemo(
    () => detectSkillQuery(composer.value, selection.start, selection.end),
    [composer.value, selection.end, selection.start],
  );
  const autocompleteSkills = useMemo(
    () => store.skillRegistry.status === "ready" && skillQuery !== null
      ? rankSkills(store.skillRegistry.items, skillQuery.query)
      : [],
    [skillQuery, store.skillRegistry],
  );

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
  const sendable = !review && canSend && !compacting && !voiceBusy && !unattachedRecording && !incompleteRecording && !(isRunning && hasRecordedDraft);
  const browser = useComposerBrowser(settled, sendable, openChromeSettings);
  const computer = useComposerComputer(settled, browser.trigger);
  const aui = useAui();
  const notesComposer = useAssistantRuntime().thread.composer;
  const adapter = recorded?.adapter;
  const acceptNotes = isSidePanelEmbed() && canUpload && settled && !review && !compacting && !voiceBusy && !unattachedRecording
    && !incompleteRecording && !browser.checking && !recorded?.busy && !recorded?.pending && !recorded?.notesBlocked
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
          if (!input || inputRef.current !== input || !input.isConnected) return;
          const chips = input.closest(".composer-root")?.querySelector(".composer-attachments");
          if (chips) chips.scrollTop = chips.scrollHeight;
        });
      } });
  }, [acceptNotes, adapter, selectedAgentId, selectedAgent?.generation, selectedThreadId, store.selectionGeneration, notesComposer, aui]);
  const restorationRef = useRef<{ readonly key: string | null; readonly text: string } | null>(null);
  useLayoutEffect(() => {
    if (!settled) return;
    const text = readComposerDraft(selectedAgentId, selectedThreadId);
    restorationRef.current = { key: draftContextKey, text };
    if (composer.value !== text) composer.setText(text);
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

  const captureSelection = useCallback((input = inputRef.current) => {
    if (input === null) return;
    const next = {
      start: input.selectionStart ?? input.value.length,
      end: input.selectionEnd ?? input.value.length,
    };
    setSelection(next);
    savedBrowseSelection.current = next;
  }, []);

  const restoreSelection = useCallback((start: number, end: number) => {
    window.requestAnimationFrame(() => {
      const input = inputRef.current;
      if (input === null) return;
      if (document.activeElement !== input) input.focus({ preventScroll: true });
      input.setSelectionRange(start, end);
      setSelection({ start, end });
      savedBrowseSelection.current = { start, end };
    });
  }, []);

  const insertSkill = useCallback((name: string, source: "autocomplete" | "browse") => {
    if (store.skillRegistry.status !== "ready") return;
    const skill = store.skillRegistry.items.find((candidate) => candidate.name === name);
    if (skill === undefined || !isUsableSkill(skill)) return;
    const currentText = composer.value;
    let range = source === "browse"
      ? savedBrowseSelection.current
      : {
          start: inputRef.current?.selectionStart ?? selection.start,
          end: inputRef.current?.selectionEnd ?? selection.end,
        };
    if (source === "autocomplete") {
      const currentQuery = detectSkillQuery(currentText, range.start, range.end);
      if (
        currentQuery === null
        || !rankSkills(store.skillRegistry.items, currentQuery.query)
          .some((candidate) => candidate.name === name)
      ) return;
      range = { start: currentQuery.offset, end: currentQuery.cursor };
    }
    const inserted = insertSkillReference(
      currentText,
      range.start,
      range.end,
      skill.reference,
    );
    composer.setText(inserted.text);
    if (source === "browse") {
      // WebKit only raises/retains the software keyboard when focus() runs in
      // the selection's user-activation handler, not in requestAnimationFrame.
      inputRef.current?.focus();
    }
    // The controlled textarea receives the new text on React's next commit;
    // restore its caret then, without deferring the browse focus until that frame.
    restoreSelection(inserted.selectionStart, inserted.selectionEnd);
  }, [composer, restoreSelection, selection.end, selection.start, store.skillRegistry]);

  return (
    <ComposerPrimitive.Unstable_TriggerPopoverRoot>
      <ComposerPrimitive.Root className="composer-root" onSubmitCapture={(event) => {
        if (!sendable || adapter?.publishing()) event.preventDefault();
        else if (computer.allows(event)) {
          adapter?.interruptNotes();
          browser.submit(event);
        }
      }}>
        <ComposerTriggerPopover commands={commands} />
        {skillQuery !== null && autocompleteSkills.length > 0 && (
          <SkillAutocomplete
            skills={store.skillRegistry.items}
            query={skillQuery.query}
            cursor={skillQuery.cursor}
            onSelect={(name) => insertSkill(name, "autocomplete")}
          />
        )}
        <ComposerQuotePreview />
        {notice}
        {compacting && <p className="composer-compaction-note">Compacting context — you can send when it finishes.</p>}
        <ComposerPrimitive.AttachmentDropzone
          className="composer-dropzone"
          disabled={!canUpload || voiceBusy}
        >
          <AttachmentErrorListener />
          <ExtensionPickIntake canUpload={canUpload && !voiceBusy} composerKey={pickComposerKey} runtimeThreadId={runtimeThreadId} inputRef={inputRef} />
          {(browser.indicator || computer.indicator) && <div className="composer-choice-rows">{browser.indicator}{computer.indicator}</div>}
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
          <div className="composer-input-row">
            <ComposerPrimitive.Input
              ref={inputRef}
              id="composer-input"
              className="composer-input"
              placeholder={statusText ?? (isRunning
                ? `Message ${selectedAgent?.label ?? "the agent"} while it works…`
                : `Message ${selectedAgent?.label ?? "an agent"}…`)}
              aria-label="Message"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={false}
              rows={1}
              addAttachmentOnPaste={canUpload}
              submitMode="ctrlEnter"
              cancelOnEscape={false}
              unstable_focusOnRunStart={false}
              unstable_focusOnScrollToBottom={false}
              unstable_focusOnThreadSwitched={false}
              onChange={(event) => {
                if (settled) writeComposerDraft(selectedAgentId, selectedThreadId, event.currentTarget.value);
                captureSelection(event.currentTarget);
              }}
              onSelect={(event) => captureSelection(event.currentTarget)}
              onKeyUp={(event) => captureSelection(event.currentTarget)}
              onClick={(event) => captureSelection(event.currentTarget)}
            />
          </div>
          {browser.feedback}
          {computer.feedback}
          <div className="composer-toolbar">
            <div className="composer-tools">
              {(canUpload || browser.menu || computer.menuItem) && <AttachmentMenu onOpenChange={browser.onOpenChange} trigger={browser.trigger} canUpload={canUpload && !voiceBusy}>
                {browser.menu}
                {computer.menuItem}
              </AttachmentMenu>}
              {!voiceBusy && <SkillBrowser
                agentLabel={selectedAgent?.label}
                registry={store.skillRegistry}
                onBeforeOpen={() => captureSelection()}
                composerInputRef={inputRef}
                onSelect={(name) => insertSkill(name, "browse")}
              />}
            </div>
            <div className="composer-actions">
              {runSettings}
                <button type="submit"
                  className="composer-send"
                  aria-label="Send message"
                  disabled={!sendable || browser.checking || browser.blocked || computer.blocked}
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
            {/* Keyboard affordances are meaningless on the phone layout, where the row
                only costs vertical space; styles.css hides it below the mobile breakpoint. */}
            <span className="composer-hint-keys">
              {/Mac|iPhone|iPad|iPod/i.test(navigator.platform) ? "⌘↵" : "Ctrl+↵"} to send · / commands · $ skills
            </span>
          </div>
        </ComposerPrimitive.AttachmentDropzone>
      </ComposerPrimitive.Root>
    </ComposerPrimitive.Unstable_TriggerPopoverRoot>
  );
}
