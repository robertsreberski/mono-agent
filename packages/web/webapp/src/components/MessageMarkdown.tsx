import { useMessagePartText } from "@assistant-ui/react";
import { MarkdownTextPrimitive } from "@assistant-ui/react-markdown";
import type { ComponentProps } from "react";
import remarkGfm from "remark-gfm";
import { remarkConversationReferences } from "../conversation-references";
import { remarkAsWritten } from "../markdown-as-written";
import {
  blockReferences,
  REPLY_BLOCK_PROPERTY,
  REPLY_CHIP_PROPERTY,
  REPLY_CHIP_TITLE_PROPERTY,
  remarkReplyReferences,
} from "../reply-parts-inline";
import { remarkShownLength, WholeTextLength } from "../shown-text";
import { ConversationReferenceChip } from "./ConversationReference";
import { MarkdownPre } from "./ReplyDiagram";
import { InlineReplyBlock, InlineReplyChip } from "./InlineReplyPart";

type MarkdownComponents = NonNullable<ComponentProps<typeof MarkdownTextPrimitive>["components"]>;

// The wrapper owns the horizontal scroll and the rounded border that
// `border-collapse: collapse` defeats on the table itself, so the table keeps
// `display: table` and real column widths.
function MarkdownTable({ node: _node, ...props }: ComponentProps<"table"> & { readonly node?: unknown }) {
  return (
    <div className="markdown-table" tabIndex={0}>
      <table {...props} />
    </div>
  );
}

/**
 * Whether following `href` would leave the console: a written `http(s):` URL,
 * as before, or anything that resolves to another origin. The second half is
 * decided the way the browser will decide it, so `//host/path`, `/\host` and
 * whatever else resolves away from here cannot pass for a relative link.
 */
export function leavesConsole(href: string | undefined, base = document.baseURI, origin = window.location.origin): boolean {
  if (href === undefined) return false;
  if (/^https?:/i.test(href)) return true;
  try {
    const target = new URL(href, base);
    return /^https?:$/.test(target.protocol) && target.origin !== origin;
  } catch {
    return false;
  }
}

/** Schemes a written link may open: the usual web ones, and apps that take a link. */
const OPENABLE_SCHEME = /^(?:https?|ircs?|mailto|xmpp|tel|obsidian|bear)$/iu;

/** Keeps a URL without a scheme or with one that may open; anything else becomes empty. */
export function markdownUrl(url: string, key: string): string {
  const end = url.search(/[:/?#]/u);
  if (end === -1 || url[end] !== ":") return url;
  const scheme = url.slice(0, end);
  // A file link is kept only to say that the file was not sent.
  return OPENABLE_SCHEME.test(scheme) || (key === "href" && /^file$/iu.test(scheme)) ? url : "";
}

/**
 * Whether `href` names a file on the agent's computer. The console has no page
 * there: following one would load the console again.
 */
export function namesLocalFile(href: string): boolean {
  if (/^file:/iu.test(href)) return true;
  return !/^(?:[a-z][a-z\d+.-]*:|\/?(?:[#?]|$)|\/api\/)/iu.test(href) && !leavesConsole(href);
}

// GFM autolinks make every bare URL clickable, and the console is installable as
// a standalone PWA with no back affordance, so external targets open elsewhere.
function MarkdownLink({ node: _node, href, ...props }: ComponentProps<"a"> & { readonly node?: unknown }) {
  // An empty link would load the console again too.
  if (!href) return <span>{props.children}</span>;
  if (namesLocalFile(href)) return <span className="unsent-file">{props.children}<small> (file not sent)</small></span>;
  return <a {...props} href={href} {...(leavesConsole(href) ? { target: "_blank", rel: "noreferrer noopener" } : {})} />;
}

// Both stay module-level so streaming re-renders reuse the same identities: the
// primitive memoizes its component map on `components`, and react-markdown
// rebuilds its processor from `remarkPlugins`.
const MARKDOWN_REMARK_PLUGINS = [remarkGfm, remarkConversationReferences, remarkShownLength];
// A message's own text also places its reply files in the answer.
const MESSAGE_REMARK_PLUGINS = [remarkGfm, remarkConversationReferences, remarkReplyReferences, remarkShownLength];
// No reference chips: a chip would put a looked-up title where an ID was written.
const AS_WRITTEN_REMARK_PLUGINS = [remarkGfm, remarkAsWritten];
const MARKDOWN_COMPONENTS: MarkdownComponents = {
  a: MarkdownLink,
  table: MarkdownTable,
  pre: MarkdownPre,
  div: ({ node, ...props }) => {
    const raw = node?.properties[REPLY_BLOCK_PROPERTY];
    return raw === undefined ? <div {...props} /> : <InlineReplyBlock references={blockReferences(raw)} />;
  },
  span: ({ node, ...props }) => {
    const raw = node?.properties.dataConversationReference;
    if (typeof raw === "string") return <ConversationReferenceChip raw={raw} />;
    const destination = node?.properties[REPLY_CHIP_PROPERTY];
    const title = node?.properties[REPLY_CHIP_TITLE_PROPERTY];
    return typeof destination === "string"
      ? <InlineReplyChip reference={{ destination, title: typeof title === "string" ? title : "" }} />
      : <span {...props} />;
  },
};

/**
 * `asWritten`: for text the owner reads before approving it. Every word that
 * was written stays on screen, nothing is fetched and nothing is looked up;
 * see {@link remarkAsWritten}.
 *
 * `replyFiles`: for a message's own text. `![Title](reply-part:<id>)` shows
 * that message's file in place; see {@link remarkReplyReferences}.
 */
export function MessageMarkdown({ className = "markdown", asWritten = false, replyFiles = false, ...props }: Omit<
  ComponentProps<typeof MarkdownTextPrimitive>, "components" | "remarkPlugins"
> & { readonly asWritten?: boolean; readonly replyFiles?: boolean }) {
  const { text } = useMessagePartText();
  const wholeLength = (props.preprocess === undefined ? text : props.preprocess(text)).length;
  return (
    <WholeTextLength.Provider value={wholeLength}>
      <MarkdownTextPrimitive {...props} className={className} components={MARKDOWN_COMPONENTS} urlTransform={markdownUrl}
        remarkPlugins={asWritten ? AS_WRITTEN_REMARK_PLUGINS : replyFiles ? MESSAGE_REMARK_PLUGINS : MARKDOWN_REMARK_PLUGINS} />
    </WholeTextLength.Provider>
  );
}
