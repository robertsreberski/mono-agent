import { PickUploadError } from "../attachment-adapter";
import {
  AttachmentPrimitive,
  ComposerPrimitive,
  MessagePrimitive,
  useAui,
  useAssistantRuntime,
  useAuiState,
} from "@assistant-ui/react";
import { createContext, useContext, useEffect, useMemo, type ReactNode } from "react";
import { fileKind, fileSize } from "../file-labels";
import { useRecordedAudio } from "../recorded-audio-context";
import { isAudioAttachment, presentTranscripts, type TranscriptPresentation } from "../voice-transcripts";
import { VoiceNote } from "./VoiceNote";
import { type GalleryImage, ImageGrid } from "./ImageGallery";
import { FileDownloadAction, FileRow } from "./FileRow";
import { Icon } from "./Icon";
import { isReplyPdf } from "./reply-image";
import { PdfCard } from "./ReplyPdf";

const announce = (message: string) => {
  window.dispatchEvent(
    new CustomEvent("mono-agent:notice", { detail: { message, tone: "error" } }),
  );
};

export function AttachmentErrorListener() {
  // The store event drops the Error identity; subscribe to the composer
  // runtime directly so a simultaneous manual upload always keeps its notice.
  const composer = useAssistantRuntime().thread.composer;
  useEffect(() => composer.unstable_on("attachmentAddError", ({ reason, message, error }) => {
    if (error instanceof PickUploadError) return; // The panel owns this exact failure and its retry.
    announce(
      reason === "not-accepted"
        ? "That file type is not supported by this agent."
        : message || "The attachment could not be uploaded.",
    );
  }), [composer]);
  return null;
}

function AttachmentChip({ removable }: { readonly removable: boolean }) {
  const aui = useAui();
  const status = useAuiState((state) => state.attachment.status);
  const type = useAuiState((state) => state.attachment.type);
  const name = useAuiState((state) => state.attachment.name);
  const id = useAuiState((state) => state.attachment.id);
  const localFile = useAuiState((state) => state.attachment.file);
  const contentType = useAuiState((state) => state.attachment.contentType)?.split(";", 1)[0]?.trim().toLowerCase();
  const audio = isAudioAttachment(contentType);
  const recorded = useRecordedAudio();
  const captions = useContext(TranscriptContext)?.captions;
  const content = useAuiState((state) => state.attachment.content);
  const isUploading = status.type === "running";
  const isError = status.type === "incomplete";
  const progress = isUploading ? status.progress : 100;
  const isMessageAttachment = aui.attachment.source === "message";
  const image = content?.find((part) => part.type === "image");
  const file = content?.find((part) => part.type === "file");
  const href = image?.type === "image" ? image.image : file?.type === "file" ? file.data : undefined;
  // A sent image is shown full-size by `UserMessageAttachments` instead. The
  // composer keeps its chip, where the thumbnail sits beside upload progress.
  if (isMessageAttachment && type === "image") return null;
  if (audio && contentType) return <VoiceNote key={id} id={id} name={name} contentType={contentType} file={localFile}
    recorded={Boolean(recorded?.adapter.hasRecordings([{ id }]) || recorded?.adapter.hasIncompleteRecording([{ file: localFile, status }]))}
    caption={captions?.get(id)} downloadHref={isMessageAttachment ? href : undefined} uploading={isUploading ? progress : undefined} failed={isError}
    onRetry={isError && localFile ? () => {
      aui.attachment().remove();
      void aui.composer().addAttachment(localFile).catch(() => announce("Upload failed. Retry or remove the file."));
    } : undefined}
    actions={<>
      {removable && <AttachmentPrimitive.Remove className="icon-button" aria-label="Remove file"><Icon name="close" size={14} /></AttachmentPrimitive.Remove>}
    </>} />;
  // A sent file is a row of the same family as an agent's; the composer keeps its chip.
  if (isMessageAttachment) return <SentFile id={id} name={name} contentType={contentType} href={href} />;
  return (
    <AttachmentPrimitive.Root
      className={`attachment-chip${isError ? " is-error" : ""}`}
      aria-label={`${type} attachment${isUploading ? `, ${progress}% uploaded` : ""}`}
    >
      <span className="attachment-icon">
        {image?.type === "image" && href ? (
          <img src={href} alt="" loading="lazy" />
        ) : (
          <Icon name={type === "image" ? "spark" : "file"} size={15} />
        )}
      </span>
      <span className="attachment-name">
        <AttachmentPrimitive.Name />
      </span>
      {isUploading && (
        <span
          className="attachment-progress"
          style={{ "--upload-progress": `${progress}%` } as React.CSSProperties}
          aria-hidden="true"
        />
      )}
      {isError && <span className="attachment-error">Upload failed</span>}
      {isError && localFile && <button type="button" className="attachment-retry" onClick={() => {
        aui.attachment().remove();
        void aui.composer().addAttachment(localFile).catch(() => announce("Upload failed. Retry or remove the file."));
      }}>Retry upload</button>}
      {removable && (
        <AttachmentPrimitive.Remove className="icon-button attachment-remove" aria-label="Remove file">
          <Icon name="close" size={14} />
        </AttachmentPrimitive.Remove>
      )}
    </AttachmentPrimitive.Root>
  );
}

/** A file a person sent: its row, with page 1 and Open when it is a PDF. */
function SentFile({ id, name, contentType, href }: {
  readonly id: string;
  readonly name: string;
  readonly contentType: string | undefined;
  readonly href: string | undefined;
}) {
  const sizes = useAuiState((state) => (state.message.metadata.custom as { attachmentSizes?: Readonly<Record<string, unknown>> } | undefined)?.attachmentSizes);
  const declared = sizes?.[id];
  const sizeBytes = typeof declared === "number" && Number.isSafeInteger(declared) ? declared : undefined;
  if (href === undefined || !isReplyPdf(contentType)) {
    return (
      <FileRow
        label={`File attachment: ${name}`}
        title={name}
        name={name}
        meta={[fileKind(name, contentType), sizeBytes === undefined ? undefined : fileSize(sizeBytes)]}
        {...(href === undefined ? {} : { actions: <FileDownloadAction download={{ kind: "link", href }} name={name} /> })}
      />
    );
  }
  return (
    <PdfCard
      key={id}
      source={{
        key: `upload ${id}`,
        title: name,
        name,
        sizeBytes,
        read: async (signal) => {
          const response = await fetch(href, { signal });
          if (!response.ok) throw new Error("The sent file is unavailable.");
          const blob = await response.blob();
          if (sizeBytes !== undefined && blob.size !== sizeBytes) throw new Error("The sent file contradicted its size.");
          return blob;
        },
      }}
      download={{ kind: "link", href }}
    />
  );
}

export function ComposerAttachments({ children }: { readonly children?: ReactNode }) {
  return (
    <div className="composer-attachments">
      <ComposerPrimitive.Attachments>
        {() => <AttachmentChip removable />}
      </ComposerPrimitive.Attachments>
      {children}
    </div>
  );
}

function useMessageImages(): readonly GalleryImage[] {
  const attachments = useAuiState((state) => state.message.attachments);
  return (attachments ?? []).flatMap((attachment): readonly GalleryImage[] => {
    if (attachment.type !== "image") return [];
    const source = attachment.content?.find((part) => part.type === "image");
    if (source?.type !== "image") return [];
    return [{ key: attachment.id, src: source.image, name: attachment.name }];
  });
}

export function UserMessageAttachments() {
  const images = useMessageImages();
  return (
    <>
      <ImageGrid images={images} />
      <div className="message-attachments">
        <MessagePrimitive.Attachments>
          {() => <AttachmentChip removable={false} />}
        </MessagePrimitive.Attachments>
      </div>
    </>
  );
}

const TranscriptContext = createContext<TranscriptPresentation | null>(null);
export function VoiceMessagePresentation({ children }: { readonly children: ReactNode }) {
  const content = useAuiState(state => state.message.content);
  const attachments = useAuiState(state => state.message.attachments);
  const presentation = useMemo(() => {
    const texts = content.filter(part => part.type === "text");
    return texts.length === 1 ? presentTranscripts(texts[0]!.text, attachments ?? []) : null;
  }, [content, attachments]);
  return <TranscriptContext.Provider value={presentation}>{children}</TranscriptContext.Provider>;
}
export function usePresentedUserText() { return useContext(TranscriptContext); }
