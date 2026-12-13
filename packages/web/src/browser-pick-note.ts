import type { PickDetails, PickFlag, PickNode } from "./browser-pick.js";

/** Internal projection used by Quick Pick and the design brief. */
export interface PickEvidence {
  readonly page: { readonly url: string; readonly title: string; readonly sharedHere?: boolean };
  readonly element: {
    readonly selector: string;
    readonly html: string;
    readonly text: string;
    readonly rect?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
    readonly details?: PickDetails;
    /** The extension sent details this console could not accept. */
    readonly detailsInvalid?: true;
  };
  readonly redactions?: number;
  readonly screenshotOmitted?: string;
}

const longestBacktickRun = (content: string): number =>
  Math.max(0, ...[...content.matchAll(/`+/gu)].map(([run]) => run.length));

/** A fence longer than any backtick run inside the content it wraps. */
export function fence(content: string): string {
  return "`".repeat(Math.max(3, longestBacktickRun(content) + 1));
}

function inlineCode(content: string): string {
  const ticks = "`".repeat(longestBacktickRun(content) + 1);
  return `${ticks} ${content.replace(/[\r\n]+/gu, " ")} ${ticks}`;
}

const round = (value: number): string => String(Math.round(value));
const boxText = (box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }): string =>
  `${round(box.width)}×${round(box.height)} at (${round(box.x)}, ${round(box.y)})`;
const layoutText = (layout: Readonly<Record<string, string>>): string =>
  Object.entries(layout).map(([name, value]) => `${name}: ${value}`).join("; ");
const nodeText = (node: PickNode): string => {
  const layout = layoutText(node.layout);
  return `${inlineCode(node.descriptor)} — ${boxText(node.box)}${layout.length > 0 ? `; ${layout}` : ""}`;
};
const ordinal = (value: number): string => value === 1 ? "parent" : value === 2 ? "2nd ancestor" : value === 3 ? "3rd ancestor" : `${String(value)}th ancestor`;

function flagText(flag: PickFlag): string {
  switch (flag.kind) {
    case "clipped": return `Clipped by ${inlineCode(flag.by)} (overflow: ${flag.overflow})`;
    case "covered": return `Covered at its centre by ${inlineCode(flag.by)}`;
    case "outside-viewport": return "Partly or wholly outside the viewport";
    case "page-overflow-x": return `The page is wider than the viewport: ${round(flag.scrollWidth)}px of content in ${round(flag.clientWidth)}px`;
    case "text-overflow": return `Its content overflows it: ${round(flag.scrollWidth)}px in ${round(flag.clientWidth)}px`;
    case "zero-size": return "It has zero width or height";
  }
}

/** The note's sections for one pick, so a later brief can number several picks. */
export function pickNoteSections(pick: PickEvidence): string[] {
  const title = pick.page.title.replace(/[\r\n]+/gu, " ").trim();
  const details = pick.element.details;
  const lines = [
    `- Page: ${title.length > 0 ? `${title} — ` : ""}<${pick.page.url}>`,
  ];
  if (details !== undefined) {
    const about = [details.element.role, details.element.name === null ? null : `“${details.element.name.replace(/[\r\n]+/gu, " ")}”`].filter((item) => item !== null);
    lines.push(`- Element: ${inlineCode(details.element.descriptor)}${about.length > 0 ? ` (${about.join(", ")})` : ""}${details.element.inShadowRoot ? ", inside a shadow root" : ""}`);
  }
  lines.push(`- Selector: ${inlineCode(pick.element.selector)}`);
  if (pick.element.rect !== undefined) {
    const viewport = details?.viewport;
    lines.push(`- Box: ${boxText(pick.element.rect)}${viewport === undefined ? "" : ` · viewport ${round(viewport.width)}×${round(viewport.height)} at ${String(Math.round(viewport.devicePixelRatio * 100) / 100)}× · scrolled to (${round(viewport.scrollX)}, ${round(viewport.scrollY)}) · ${viewport.colorScheme} scheme`}`);
  }
  if (details !== undefined) {
    const source = details.source;
    lines.push(source === null
      ? "- Source: not declared by this page. (Development builds that add react-dev-inspector or code-inspector-plugin attributes name a file and line.)"
      : `- Source hint: ${inlineCode(`${source.file}:${String(source.line)}${source.column === undefined ? "" : `:${String(source.column)}`}`)} — declared ${source.distance === 0 ? "on the element" : `on its ${ordinal(source.distance)}`} by the page's development build (${source.via}${source.shortened ? ", absolute path shortened" : ""}); not verified.`);
  } else if (pick.element.detailsInvalid === true) {
    lines.push("- Element details were invalid and omitted.");
  }
  if (pick.page.sharedHere !== undefined) {
    lines.push(pick.page.sharedHere
      ? "- Tab: shared with this conversation (BrowserStatus lists it; select it before acting on it)."
      : "- Tab: not shared with this conversation. The agent cannot use it unless the user shares it from the side panel.");
  }
  if (pick.screenshotOmitted !== undefined) lines.push(`- Screenshot: omitted. ${pick.screenshotOmitted.replace(/[\r\n]+/gu, " ")}`);
  const redactions = pick.redactions ?? 0;
  if (redactions > 0) lines.push(`- Redacted: ${String(redactions)} ${redactions === 1 ? "value" : "values"} (form fields, hidden values or credentials) replaced with [redacted].`);
  const sections = [lines.join("\n")];
  if (details !== undefined) {
    if (details.flags.length > 0) sections.push(["## Layout flags", "", ...details.flags.map((flag) => `- ${flagText(flag)}`)].join("\n"));
    const styles = Object.entries(details.styles).map(([name, value]) => `${name}: ${value};`).join("\n");
    if (styles.length > 0) {
      const cssFence = fence(styles);
      sections.push(["## Computed styles", "", `${cssFence}css`, styles, cssFence].join("\n"));
    }
    if (details.ancestors.length > 0) sections.push(["## Parent chain (nearest first)", "", ...details.ancestors.map((node, index) => `${String(index + 1)}. ${nodeText(node)}`)].join("\n"));
    const neighbours = [
      ...details.siblings.before.map((node) => `- Before: ${nodeText(node)}`),
      ...details.siblings.after.map((node) => `- After: ${nodeText(node)}`),
      ...(details.children.count > 0 ? [`- Children: ${String(details.children.count)} (${details.children.first.map(inlineCode).join(", ")}${details.children.count > details.children.first.length ? ", …" : ""})`] : []),
    ];
    if (neighbours.length > 0) sections.push(["## Neighbours", "", ...neighbours].join("\n"));
  }
  const text = pick.element.text.trim();
  if (text.length > 0) {
    const textFence = fence(text);
    sections.push(["## Text", "", `${textFence}text`, text, textFence].join("\n"));
  }
  if (pick.element.html.length > 0) {
    const htmlFence = fence(pick.element.html);
    sections.push(["## HTML excerpt", "", `${htmlFence}html`, pick.element.html, htmlFence].join("\n"));
  }
  return sections;
}
