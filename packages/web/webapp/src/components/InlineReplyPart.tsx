import { useAuiState } from "@assistant-ui/react";
import {
  parseReplyReference,
  type ReplyReferenceFailureCode,
} from "@mono-agent/contracts/reply-references";
import type { ReactNode } from "react";
import type { InlineReference } from "../reply-parts-inline";
import { referenceKind } from "../../../src/reply-reference-text.js";
import type { MessagePart } from "../types";
import { Icon } from "./Icon";
import { ReplyImageRow } from "./ImageGallery";
import { isReplyImage, isReplyVisual } from "./reply-image";
import { ReplyVisual, VisualChip } from "./ReplyVisual";
import { ReplyAttachment, replyAttachmentFrom } from "./ReplyParts";

type ReplyAttachmentPart = Extract<MessagePart, { readonly type: "attachment" }>;

/** What one in-place reference shows, once this message has been asked. */
type Resolved =
  | {
    readonly kind: "attachment";
    readonly title: string;
    readonly part: ReplyAttachmentPart;
    readonly picture: boolean;
    /** An HTML file: a live page in place, a chip that opens it in a sentence. */
    readonly visual: boolean;
  }
  | { readonly kind: "failure"; readonly title: string; readonly code: ReplyReferenceFailureCode }
  | { readonly kind: "pending"; readonly title: string }
  | { readonly kind: "title"; readonly title: string };

const FAILURE_REASONS: Readonly<Record<ReplyReferenceFailureCode, string>> = {
  not_found: "file not found",
  private: "the file is private",
  too_large: "the file is too large",
  limit: "this reply has too many files",
  failed: "it could not be published",
};

/** `Couldn't show “Title”: file not found`, as the quiet failure line reads. */
const failureText = (title: string, code: ReplyReferenceFailureCode): string =>
  `Couldn’t show ${title.trim() ? `“${title.trim()}”` : "a file"}: ${FAILURE_REASONS[code]}`;

/**
 * Resolves references against THIS message's own reply files only. An id from
 * another message, a forged id or an id with no file shows as its title: a
 * reference grants nothing by itself.
 */
function useResolveReference(): (reference: InlineReference) => Resolved {
  const replyParts = useAuiState((state) => state.message.metadata.custom?.replyParts) as
    Readonly<Record<string, unknown>> | undefined;
  const running = useAuiState((state) => state.message.status?.type === "running");
  return ({ destination, title }) => {
    if (referenceKind(destination) === "local") return running ? { kind: "pending", title } : { kind: "title", title };
    const reference = parseReplyReference(destination);
    if (reference?.kind === "failure") return { kind: "failure", title, code: reference.code };
    const part = reference === undefined || replyParts === undefined || !Object.hasOwn(replyParts, reference.partId)
      ? undefined
      : replyAttachmentFrom(replyParts[reference.partId]);
    return part === undefined
      ? { kind: "title", title }
      : { kind: "attachment", title, part, picture: isReplyImage(part.mediaType), visual: isReplyVisual(part.mediaType) };
  };
}

function FailureLine({ title, code }: { readonly title: string; readonly code: ReplyReferenceFailureCode }) {
  return (
    <div className="file-row reply-failed" role="note">
      <Icon name="alert" size={14} />
      <span>{failureText(title, code)}</span>
    </div>
  );
}

/**
 * A paragraph of nothing but references, drawn where the agent wrote it.
 * Adjacent pictures share one row; a lone picture stands at its own size; a
 * file is its card; a failure is one quiet line.
 */
export function InlineReplyBlock({ references }: { readonly references: readonly InlineReference[] }) {
  const resolve = useResolveReference();
  const resolved = references.map(resolve);
  const blocks: ReactNode[] = [];
  for (let index = 0; index < resolved.length;) {
    const item = resolved[index]!;
    if (item.kind === "attachment" && item.picture) {
      let end = index + 1;
      while (end < resolved.length && resolved[end]!.kind === "attachment"
        && (resolved[end] as Extract<Resolved, { kind: "attachment" }>).picture) end += 1;
      const pictures = resolved.slice(index, end) as Extract<Resolved, { kind: "attachment" }>[];
      blocks.push(pictures.length === 1
        ? <div key={index} className="reply-picture"><ReplyAttachment part={item.part} title={item.title} /></div>
        : (
          <ReplyImageRow key={index}>
            {pictures.map((picture, offset) =>
              <ReplyAttachment key={offset} part={picture.part} title={picture.title} />)}
          </ReplyImageRow>
        ));
      index = end;
      continue;
    }
    blocks.push(
      // Keyed by the file itself: another attachment in this place is a new
      // page, while a refreshed address for the same file is not.
      item.kind === "attachment" && item.visual ? <ReplyVisual key={`${index}:${item.part.id}:${item.part.integrityId}`} part={item.part} title={item.title} />
        : item.kind === "attachment" ? <ReplyAttachment key={index} part={item.part} title={item.title} />
        : item.kind === "failure" ? <FailureLine key={index} title={item.title} code={item.code} />
          : item.kind === "pending" ? (
            <div key={index} className="reply-pending" role="img" aria-busy="true" aria-label={`Preparing ${item.title}`}>
              <span>{item.title}</span>
            </div>
          )
            : <p key={index} className="reply-title">{item.title}</p>,
    );
    index += 1;
  }
  return <div className="reply-block">{blocks}</div>;
}

/** A reference inside a sentence, a list item or a table cell: phrasing content only. */
export function InlineReplyChip({ reference }: { readonly reference: InlineReference }) {
  const item = useResolveReference()(reference);
  switch (item.kind) {
    case "attachment":
      return item.visual
        ? <VisualChip key={`${item.part.id}:${item.part.integrityId}`} part={item.part} title={item.title} />
        : <ReplyAttachment part={item.part} title={item.title} layout="compact" />;
    case "failure":
      return (
        <span className="reply-chip is-failed" role="note">
          <Icon name="alert" size={13} />
          <span>{failureText(item.title, item.code)}</span>
        </span>
      );
    case "pending":
      return <span className="reply-chip is-pending" aria-busy="true">{item.title}</span>;
    case "title":
      return <span className="reply-title">{item.title}</span>;
  }
}
