import { MarkdownTextPrimitive } from "@assistant-ui/react-markdown";
import type { ComponentProps } from "react";
import remarkGfm from "remark-gfm";
import { remarkConversationReferences } from "../conversation-references";
import { remarkAsWritten } from "../markdown-as-written";
import { ConversationReferenceChip } from "./ConversationReference";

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

// GFM autolinks make every bare URL clickable, and the console is installable as
// a standalone PWA with no back affordance, so external targets open elsewhere.
function MarkdownLink({ node: _node, href, ...props }: ComponentProps<"a"> & { readonly node?: unknown }) {
  const external = href !== undefined && /^https?:/i.test(href);
  return <a {...props} href={href} {...(external ? { target: "_blank", rel: "noreferrer noopener" } : {})} />;
}

// Both stay module-level so streaming re-renders reuse the same identities: the
// primitive memoizes its component map on `components`, and react-markdown
// rebuilds its processor from `remarkPlugins`.
const MARKDOWN_REMARK_PLUGINS = [remarkGfm, remarkConversationReferences];
const AS_WRITTEN_REMARK_PLUGINS = [remarkGfm, remarkAsWritten, remarkConversationReferences];
const MARKDOWN_COMPONENTS: MarkdownComponents = {
  a: MarkdownLink,
  table: MarkdownTable,
  span: ({ node, ...props }) => {
    const raw = node?.properties.dataConversationReference;
    return typeof raw === "string" ? <ConversationReferenceChip raw={raw} /> : <span {...props} />;
  },
};

/**
 * `asWritten`: for text the owner reads before approving it. Source that
 * Markdown would draw nothing for stays visible and images are not fetched;
 * see {@link remarkAsWritten}.
 */
export function MessageMarkdown({ className = "markdown", asWritten = false, ...props }: Omit<
  ComponentProps<typeof MarkdownTextPrimitive>, "components" | "remarkPlugins"
> & { readonly asWritten?: boolean }) {
  return <MarkdownTextPrimitive {...props} className={className} components={MARKDOWN_COMPONENTS}
    remarkPlugins={asWritten ? AS_WRITTEN_REMARK_PLUGINS : MARKDOWN_REMARK_PLUGINS} />;
}
