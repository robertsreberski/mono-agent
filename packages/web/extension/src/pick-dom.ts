/**
 * What a pick says about an element: a unique CSS selector, a bounded and
 * redacted HTML excerpt, its visible text, and the layout details that explain
 * a visual bug (`pickDetails`). Pure DOM, so the unit tests run it in a DOM
 * implementation and the content script runs it in the page.
 *
 * Privacy: live form state (`.value`, `.checked`) is never read; value
 * attributes of fields, hidden inputs, textarea text and credential-looking
 * attribute values, URL parameters and words are replaced with `[redacted]`;
 * nearby elements are described by tag, id, classes and boxes, never their text.
 */
import {
  isSecretKey, looksSecret, PICK_DETAIL_LIMITS, PICK_DETAILS_SCHEMA, REDACTED, redactText, redactUrl,
  type PickDetails, type PickFlag, type PickNode, type PickSource,
} from "../../src/browser-pick.js";

export const PICK_HTML_MAX = 2_048;
export const PICK_TEXT_MAX = 300;
export const PICK_ATTRIBUTE_MAX = 120;
export const PICK_SELECTOR_MAX = 1_024;
/** Context around the element in a cropped screenshot, in CSS pixels. */
export const PICK_CROP_MARGIN = 24;
/** The smallest crop, in CSS pixels: a tiny element still shows where it sits. */
export const PICK_CROP_MIN = 64;

const DROPPED_ELEMENTS = "script, style, noscript, template, link[rel=stylesheet]";
const TEST_ID_ATTRIBUTES = ["data-testid", "data-test", "data-qa", "data-cy"] as const;
const DROPPED_ATTRIBUTES = new Set(["nonce", "integrity"]);
const URL_ATTRIBUTES = new Set(["href", "src", "action", "formaction", "poster", "data", "cite", "background", "ping", "xlink:href"]);
/** Input types whose `value` is a label, not something a person typed or a server filled in. */
const LABEL_INPUT_TYPES = new Set(["button", "submit", "reset", "image"]);

const PRIVATE_CONTENT = "[contenteditable], option, optgroup";
const inPrivateContent = (element: Element): boolean => element.ownerDocument.designMode === "on"
  || element.closest(PRIVATE_CONTENT) !== null || (element as HTMLElement).isContentEditable === true;

/** Never serialize an editable subtree or its page-declared metadata. */
export function pickMetadata(target: Element, view: Window, notes = false) {
  if (inPrivateContent(target) || target.querySelector("[contenteditable]") || isSensitiveField(target)) {
    return { selector: REDACTED, html: REDACTED, text: "", redactions: 1 };
  }
  const selector = redactText(uniqueSelector(target));
  const excerpt = redactedExcerpt(target, notes);
  const text = visibleTextRedacted(target);
  let details: PickDetails | undefined;
  try { details = pickDetails(target, view); } catch { details = undefined; }
  return {
    selector: selector.text, html: excerpt.html, text: text.text,
    redactions: selector.redacted + excerpt.redacted + text.redacted,
    ...(details === undefined ? {} : { details }),
  };
}

/** A CSS string literal for an attribute selector. */
function quoted(value: string): string {
  return `"${value.replace(/\\/gu, "\\\\").replace(/"/gu, "\\\"").replace(/\n/gu, "\\a ")}"`;
}

/** `CSS.escape` where the DOM has it, else a conservative identifier escape. */
function escapeIdentifier(value: string): string {
  const css = (globalThis as { CSS?: { escape?: (input: string) => string } }).CSS;
  if (typeof css?.escape === "function") return css.escape(value);
  return value.replace(/[^A-Za-z0-9_-]/gu, (char) => `\\${char}`).replace(/^(\d)/u, "\\3$1 ");
}

function isUnique(element: Element, selector: string): boolean {
  try {
    const matches = element.ownerDocument.querySelectorAll(selector);
    return matches.length === 1 && matches[0] === element;
  } catch {
    return false;
  }
}

/** A name a selector may use: short, and nothing that reads like a credential. */
const usableName = (value: string | null): value is string =>
  value !== null && value.length > 0 && value.length <= 100 && !looksSecret(value) && !/[?@#]/u.test(value);

/** Selectors that name this element by what it is, most stable first. */
function anchorCandidates(element: Element): string[] {
  const tag = element.localName;
  const candidates: string[] = [];
  if (usableName(element.id)) candidates.push(`#${escapeIdentifier(element.id)}`);
  for (const attribute of TEST_ID_ATTRIBUTES) {
    const value = element.getAttribute(attribute);
    if (usableName(value)) candidates.push(`${tag}[${attribute}=${quoted(value)}]`);
  }
  const label = element.getAttribute("aria-label");
  if (usableName(label)) candidates.push(`${tag}[aria-label=${quoted(label)}]`);
  const name = element.getAttribute("name");
  if (usableName(name) && /^(?:input|select|textarea|button|form)$/u.test(tag)) {
    candidates.push(`${tag}[name=${quoted(name)}]`);
  }
  return candidates;
}

/** `tag` when it is its parent's only child of that type, else `tag:nth-of-type(n)`. */
function positional(element: Element): string {
  const tag = element.localName;
  const parent = element.parentElement;
  if (parent === null) return tag;
  const sameType = [...parent.children].filter((child) => child.localName === tag);
  return sameType.length <= 1 ? tag : `${tag}:nth-of-type(${String(sameType.indexOf(element) + 1)})`;
}

/**
 * A CSS selector that matches exactly this element: its own id, test id,
 * accessible label or form name when one of those is unique (and does not
 * read like a credential), otherwise a `>` path from the nearest uniquely
 * named ancestor (or the root) with `:nth-of-type` steps.
 */
export function uniqueSelector(element: Element): string {
  for (const candidate of anchorCandidates(element)) if (isUnique(element, candidate)) return candidate;
  if (isUnique(element, element.localName)) return element.localName;
  const steps: string[] = [];
  let node: Element | null = element;
  while (node !== null) {
    const anchor = node === element ? undefined : anchorCandidates(node).find((candidate) => isUnique(node!, candidate));
    if (anchor !== undefined) {
      const selector = [anchor, ...steps].join(" > ");
      if (isUnique(element, selector)) return bounded(selector, element);
    }
    steps.unshift(positional(node));
    if (node !== element && isUnique(element, steps.join(" > "))) return bounded(steps.join(" > "), element);
    if (node.parentElement === null) break;
    node = node.parentElement;
  }
  return bounded(steps.join(" > "), element);
}

/** Deep pages can produce long paths; fall back to the shortest unique tail. */
function bounded(selector: string, element: Element): string {
  if (selector.length <= PICK_SELECTOR_MAX) return selector;
  const steps = selector.split(" > ");
  for (let start = steps.length - 1; start > 0; start -= 1) {
    const tail = steps.slice(start).join(" > ");
    if (tail.length > PICK_SELECTOR_MAX) break;
    if (isUnique(element, tail)) return tail;
  }
  return steps.at(-1) ?? element.localName;
}

/** The redacted form of one attribute value, or `undefined` to drop the attribute. */
function redactAttribute(element: Element, name: string, value: string): { value: string | undefined; redacted: number } {
  const lower = name.toLowerCase();
  if (/^on/iu.test(lower) || DROPPED_ATTRIBUTES.has(lower)) return { value: undefined, redacted: 0 };
  if (lower === "value" && value.length > 0) {
    const type = (element.getAttribute("type") ?? "").toLowerCase();
    if (element.localName === "input" && !LABEL_INPUT_TYPES.has(type)) return { value: REDACTED, redacted: 1 };
  }
  if (URL_ATTRIBUTES.has(lower)) {
    const result = redactUrl(value);
    return { value: result.url, redacted: result.redacted };
  }
  if (lower === "srcset" || lower === "imagesrcset") {
    let redacted = 0;
    const next = value.split(",").map((entry) => {
      const [url = "", ...descriptor] = entry.trim().split(/\s+/u);
      const result = redactUrl(url);
      redacted += result.redacted;
      return [result.url, ...descriptor].join(" ");
    }).join(", ");
    return { value: next, redacted };
  }
  if (lower === "style") {
    const result = redactCssUrls(value);
    return { value: result.text, redacted: result.redacted };
  }
  if (value.length > 0 && (looksSecret(value) || (lower.startsWith("data-") && isSecretKey(lower.slice(5)) && value.length >= 8))) {
    return { value: REDACTED, redacted: 1 };
  }
  return { value, redacted: 0 };
}

function redactCssUrls(value: string): { text: string; redacted: number } {
  let redacted = 0;
  const text = value.replace(/url\((['"]?)(.*?)\1\)/gu, (_match, quote: string, url: string) => {
    const result = redactUrl(url);
    redacted += result.redacted;
    return `url(${quote}${result.url}${quote})`;
  });
  return { text, redacted };
}

/**
 * The element's markup without scripts, styles or comments, with event
 * handlers dropped, field values and credentials redacted and long attribute
 * values shortened, cut to {@link PICK_HTML_MAX} characters.
 */
export function redactedExcerpt(element: Element, notes = false): { readonly html: string; readonly redacted: number } {
  if (inPrivateContent(element)) return { html: REDACTED, redacted: 1 };
  const clone = element.cloneNode(true) as Element;
  let redacted = 0;
  for (const privateNode of clone.querySelectorAll(PRIVATE_CONTENT)) {
    privateNode.parentNode?.removeChild(privateNode);
    redacted += 1;
  }
  for (const dropped of [...clone.querySelectorAll(DROPPED_ELEMENTS)]) dropped.remove();
  const walker = clone.ownerDocument.createTreeWalker(clone, 0x80 /* NodeFilter.SHOW_COMMENT */);
  const comments: Node[] = [];
  for (let comment = walker.nextNode(); comment !== null; comment = walker.nextNode()) comments.push(comment);
  for (const comment of comments) comment.parentNode?.removeChild(comment);
  for (const node of [clone, ...clone.querySelectorAll("*")]) {
    if (isSensitiveField(node)) {
      for (const attribute of [...node.attributes]) node.removeAttribute(attribute.name);
      node.textContent = "";
      redacted += 1;
      continue;
    }
    if (node.localName === "textarea" && (node.textContent ?? "").length > 0) {
      node.textContent = REDACTED;
      redacted += 1;
    }
    for (const attribute of [...node.attributes]) {
      // Notes carry only the validated source projection, never the
      // underlying path (which may be absolute) in the HTML excerpt.
      if (notes && /^(?:data-inspector-relative-path|data-insp-path)$/iu.test(attribute.name)) {
        node.removeAttribute(attribute.name);
        continue;
      }
      const result = redactAttribute(node, attribute.name, attribute.value);
      redacted += result.redacted;
      if (result.value === undefined) node.removeAttribute(attribute.name);
      else if (result.value.length > PICK_ATTRIBUTE_MAX) node.setAttribute(attribute.name, `${result.value.slice(0, PICK_ATTRIBUTE_MAX - 1)}…`);
      else if (result.value !== attribute.value) node.setAttribute(attribute.name, result.value);
    }
  }
  const words = redactText(clone.outerHTML.replace(/\n\s*\n+/gu, "\n"));
  const html = words.text;
  redacted += words.redacted;
  if (html.length <= PICK_HTML_MAX) return { html, redacted };
  // Cut at a tag boundary when one is near, so the excerpt reads as markup.
  const limit = PICK_HTML_MAX - 1;
  const boundary = html.lastIndexOf("<", limit);
  return { html: `${html.slice(0, boundary > limit / 2 ? boundary : limit)}…`, redacted };
}

export function htmlExcerpt(element: Element): string {
  return redactedExcerpt(element).html;
}

/** The text a user sees in the element, whitespace collapsed, credentials redacted, at most {@link PICK_TEXT_MAX} characters. */
export function visibleTextRedacted(element: Element): { readonly text: string; readonly redacted: number } {
  if (inPrivateContent(element) || element.matches("input, textarea, select")) return { text: "", redacted: 0 };
  const rendered = element.querySelector(`input, textarea, select, ${PRIVATE_CONTENT}`) === null ? (element as HTMLElement).innerText : "";
  let raw = typeof rendered === "string" && rendered.length > 0 ? rendered : "";
  if (raw.length === 0) {
    // textContent would include the text of fields; read it from a copy without them.
    const clone = element.cloneNode(true) as Element;
    for (const field of [...clone.querySelectorAll(`textarea, input, select, script, style, ${PRIVATE_CONTENT}`)]) field.parentNode?.removeChild(field);
    raw = clone.localName === "textarea" ? "" : clone.textContent ?? "";
  }
  const { text, redacted } = redactText(raw.replace(/\s+/gu, " ").trim());
  return { text: text.length <= PICK_TEXT_MAX ? text : `${text.slice(0, PICK_TEXT_MAX - 1)}…`, redacted };
}

export function visibleText(element: Element): string {
  return visibleTextRedacted(element).text;
}

const SENSITIVE_AUTOCOMPLETE = /(?:^|\s)(?:cc-[a-z-]+|one-time-code|current-password|new-password)(?:\s|$)/u;
const SENSITIVE_NAME = /pass(?:word|wd)?|card.?num|cc.?num|cvc|cvv|csc|ssn|iban|one.?time|otp|verification.?code|security.?code|pin\b/iu;

/** A field whose picture can show a secret: a password, payment card, one-time code or similar. */
export function isSensitiveField(element: Element): boolean {
  if (!/^(?:input|textarea|select)$/u.test(element.localName)) return false;
  const type = (element.getAttribute("type") ?? "").toLowerCase();
  if (type === "password") return true;
  const autocomplete = (element.getAttribute("autocomplete") ?? "").toLowerCase();
  if (SENSITIVE_AUTOCOMPLETE.test(autocomplete)) return true;
  return [element.getAttribute("name"), element.id, autocomplete, element.getAttribute("aria-label"), element.getAttribute("placeholder")].some((value) => value !== null && SENSITIVE_NAME.test(value));
}

/**
 * Why a screenshot of this crop must not be attached, if it must not: the
 * element is or contains a sensitive field, or one is inside the crop.
 */
type Crop = { x: number; y: number; width: number; height: number };

// Notes must not project the values or page-declared metadata of custom
// editors. Check actual EditContext attachment, not just HTML attributes.
const EDITOR_ROLE = /(?:^|\s)(?:textbox|searchbox|combobox|spinbutton|listbox|option|slider)(?:\s|$)/iu;
function editor(node: Element): boolean {
  return node.matches("input, textarea, select, [contenteditable], [inputmode], [aria-multiline], [aria-autocomplete], [aria-valuetext]")
    || EDITOR_ROLE.test(node.getAttribute("role") ?? "")
    || (node instanceof HTMLElement && (node.isContentEditable || (node as HTMLElement & { editContext?: unknown }).editContext != null));
}

export function inNotesEditor(node: Element): boolean {
  for (let current: Element | null = node; current; current = current.parentElement) {
    if (editor(current)) return true;
  }
  return false;
}

export function screenshotRefusal(element: Element, crop: Crop, overlay?: Element, notes = false): string | null {
  if (inPrivateContent(element) || element.querySelector("[contenteditable]")) return "The element contains editable or private content.";
  if (isSensitiveField(element)) return "The element is a password, payment or one-time-code field.";
  if ([...element.querySelectorAll("input, textarea, select")].some(isSensitiveField)) return "The element contains a password, payment or one-time-code field.";
  if (element.getRootNode() !== element.ownerDocument) return "The element is inside a shadow root.";
  return cropRefusal(element.ownerDocument, crop, overlay, notes, element);
}

/** Inspect the actual document, including nested open and closed component
 * roots. Never read field values. Repeat before and after the capture. */
export function cropRefusal(doc: Document, crop: Crop, overlay?: Element, notes = false, target?: Element): string | null {
  const uncertain = "The page could not be checked safely for private fields.";
  if (doc.designMode === "on") return uncertain;
  // The device-pixel crop rounds outwards, so allow a pixel on each edge.
  const margin = 1 / (doc.defaultView?.devicePixelRatio || 1);
  const roots: (Document | ShadowRoot)[] = [doc];
  // Walk in tree order so an editor also protects overflowing descendants,
  // and a marked container protects metadata even for hidden fields inside it.
  const privateTree = new WeakSet<Node>();
  const markedTree = new WeakSet<Node>();
  let count = 0;
  let fields = 0;
  try {
    if (notes && doc.getSelection()?.isCollapsed !== true) return "The page may contain a selection.";
    const dom = globalThis.chrome?.dom;
    if (overlay !== undefined && !dom?.openOrClosedShadowRoot) return uncertain;
    for (const root of roots) {
      const walker = doc.createTreeWalker(root, 1 /* NodeFilter.SHOW_ELEMENT */);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        if (++count > 5_000) return uncertain;
        if (node === overlay || !(node instanceof Element)) continue;
        const shadow = node instanceof HTMLElement ? dom?.openOrClosedShadowRoot?.(node) ?? node.shadowRoot : null;
        if (shadow) roots.push(shadow);
        if (notes) {
          const parent = node.parentNode ?? root;
          const marked = node === target || markedTree.has(parent);
          const sensitive = privateTree.has(parent) || editor(node) || node.matches("iframe, object, embed");
          if (marked && sensitive) return "The element contains editable or private content.";
          if (marked) { markedTree.add(node); if (shadow) markedTree.add(shadow); }
          if (!sensitive) continue;
          // A slot can render private light DOM outside its own box, and
          // display:contents editors may render text without a box at all.
          if (node instanceof HTMLSlotElement && node.assignedNodes().length) return uncertain;
          privateTree.add(node);
          if (shadow) privateTree.add(shadow);
        } else if (!(node instanceof HTMLElement) || (!node.matches("input, textarea, select, iframe, object, embed, [contenteditable]") && !node.isContentEditable)) continue;
        if (++fields > 500) return "Too many fields to check this screenshot safely.";
        const embedded = node.matches("iframe, object, embed");
        const privateContent = notes || node.localName === "select" || inPrivateContent(node);
        if (!embedded && !privateContent && !isSensitiveField(node)) continue;
        const box = node.getBoundingClientRect();
        if (box.width <= 0 || box.height <= 0) {
          if (notes && doc.defaultView?.getComputedStyle(node).display === "contents") return uncertain;
          continue;
        }
        if (box.right > crop.x - margin && box.left < crop.x + crop.width + margin && box.bottom > crop.y - margin && box.top < crop.y + crop.height + margin) {
          if (embedded) return "An embedded page is inside the screenshot.";
          if (privateContent) return "Editable or private content is inside the screenshot.";
          return "A password, payment or one-time-code field is next to the element.";
        }
      }
    }
  } catch { return uncertain; }
  return null;
}

/** The crop around an element in CSS pixels: a margin of context, at least {@link PICK_CROP_MIN} wide and high. */
export function cropRect(rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }): { x: number; y: number; width: number; height: number } {
  const width = Math.max(rect.width + 2 * PICK_CROP_MARGIN, PICK_CROP_MIN);
  const height = Math.max(rect.height + 2 * PICK_CROP_MARGIN, PICK_CROP_MIN);
  return { x: rect.x + rect.width / 2 - width / 2, y: rect.y + rect.height / 2 - height / 2, width, height };
}

/**
 * The crop of a visible-tab capture for an element: its box (already widened
 * by {@link cropRect}) in device pixels, clamped to the image.
 */
export function cropBox(
  rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  devicePixelRatio: number,
  image: { readonly width: number; readonly height: number },
  margin = 0,
): { x: number; y: number; width: number; height: number } | undefined {
  const scale = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  const left = Math.max(0, Math.floor((rect.x - margin) * scale));
  const top = Math.max(0, Math.floor((rect.y - margin) * scale));
  const right = Math.min(image.width, Math.ceil((rect.x + rect.width + margin) * scale));
  const bottom = Math.min(image.height, Math.ceil((rect.y + rect.height + margin) * scale));
  if (right <= left || bottom <= top) return undefined;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

// ---- details -----------------------------------------------------------------

/** `tag#id.class.class`, leaving out ids and classes that read like credentials. */
export function describeElement(element: Element): string {
  if (inPrivateContent(element) || isSensitiveField(element)) return REDACTED;
  let descriptor = element.localName;
  if (usableName(element.id)) descriptor += `#${element.id}`;
  const classes = [...element.classList].filter((name) => name.length <= 40 && usableName(name)).slice(0, PICK_DETAIL_LIMITS.classes);
  for (const name of classes) descriptor += `.${name}`;
  return descriptor.length <= PICK_DETAIL_LIMITS.descriptor ? descriptor : `${descriptor.slice(0, PICK_DETAIL_LIMITS.descriptor - 1)}…`;
}

const round = (value: number): number => Math.round(value * 10) / 10;
const boxOf = (element: Element): PickNode["box"] => {
  const rect = element.getBoundingClientRect();
  return { x: round(rect.x), y: round(rect.y), width: round(rect.width), height: round(rect.height) };
};

const ALWAYS_STYLES = ["display", "position", "box-sizing", "width", "height", "color", "font-size", "font-family", "line-height"] as const;
/** Computed properties reported when they differ from these values. */
const OPTIONAL_STYLES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["top", ["auto"]], ["right", ["auto"]], ["bottom", ["auto"]], ["left", ["auto"]], ["z-index", ["auto"]],
  ["min-width", ["auto", "0px"]], ["max-width", ["none"]], ["min-height", ["auto", "0px"]], ["max-height", ["none"]],
  ["overflow-x", ["visible"]], ["overflow-y", ["visible"]],
  ["flex-direction", ["row"]], ["flex-wrap", ["nowrap"]], ["flex-grow", ["0"]], ["flex-shrink", ["1"]], ["flex-basis", ["auto"]],
  ["justify-content", ["normal"]], ["align-items", ["normal"]], ["align-self", ["auto"]],
  ["row-gap", ["normal", "0px"]], ["column-gap", ["normal", "0px"]],
  ["grid-template-columns", ["none"]], ["grid-template-rows", ["none"]], ["grid-column", ["auto", "auto / auto"]], ["grid-row", ["auto", "auto / auto"]],
  ["transform", ["none"]], ["visibility", ["visible"]], ["opacity", ["1"]],
  ["font-weight", ["400", "normal"]], ["letter-spacing", ["normal"]], ["text-align", ["start", "left"]],
  ["white-space", ["normal"]], ["text-overflow", ["clip"]],
  ["background-color", ["rgba(0, 0, 0, 0)", "transparent"]], ["background-image", ["none"]], ["box-shadow", ["none"]],
];
const SIDES = ["top", "right", "bottom", "left"] as const;
const CORNERS = ["top-left", "top-right", "bottom-right", "bottom-left"] as const;

function collapsed(values: readonly string[]): string {
  const [top, right, bottom, left] = values;
  if (top === right && right === bottom && bottom === left) return top!;
  if (top === bottom && right === left) return `${top!} ${right!}`;
  return values.join(" ");
}

function boundedValue(value: string): string {
  const clean = value.replace(/\s+/gu, " ").trim();
  return clean.length <= PICK_DETAIL_LIMITS.styleValue ? clean : `${clean.slice(0, PICK_DETAIL_LIMITS.styleValue - 1)}…`;
}

function elementStyles(style: CSSStyleDeclaration, counter: { redacted: number }): Record<string, string> {
  const out: Record<string, string> = {};
  const read = (name: string): string => style.getPropertyValue(name).trim();
  for (const name of ALWAYS_STYLES) {
    const value = read(name);
    if (value.length > 0) out[name] = boundedValue(name === "font-family" && value.length > 80 ? `${value.slice(0, 79)}…` : value);
  }
  for (const [name, defaults] of OPTIONAL_STYLES) {
    let value = read(name);
    if (value.length === 0 || defaults.includes(value)) continue;
    if (name === "background-image") {
      const result = redactCssUrls(value);
      counter.redacted += result.redacted;
      value = result.text;
    }
    out[name] = boundedValue(value);
  }
  for (const box of ["margin", "padding"] as const) {
    const values = SIDES.map((side) => read(`${box}-${side}`) || "0px");
    if (values.some((value) => value !== "0px")) out[box] = collapsed(values);
  }
  const widths = SIDES.map((side) => read(`border-${side}-width`) || "0px");
  const styles = SIDES.map((side) => read(`border-${side}-style`) || "none");
  if (widths.some((value) => value !== "0px") && styles.some((value) => value !== "none")) {
    out["border-width"] = collapsed(widths);
    out["border-style"] = collapsed(styles);
    out["border-color"] = boundedValue(collapsed(SIDES.map((side) => read(`border-${side}-color`))));
  }
  const radius = CORNERS.map((corner) => read(`border-${corner}-radius`) || "0px");
  if (radius.some((value) => value !== "0px")) out["border-radius"] = collapsed(radius);
  const outline = read("outline-style");
  if (outline.length > 0 && outline !== "none") out.outline = boundedValue(`${read("outline-width")} ${outline} ${read("outline-color")}`);
  const entries = Object.entries(out).slice(0, PICK_DETAIL_LIMITS.styles);
  return Object.fromEntries(entries);
}

/** How a node lays out its children: the properties that matter for a layout bug, defaults omitted. */
function nodeLayout(style: CSSStyleDeclaration): Record<string, string> {
  const read = (name: string): string => style.getPropertyValue(name).trim();
  const out: Record<string, string> = {};
  const display = read("display");
  if (display.length > 0) out.display = display;
  const position = read("position");
  if (position.length > 0 && position !== "static") out.position = position;
  // Longhands, else the shorthand (some DOM implementations compute only what was written).
  const overflowX = read("overflow-x") || read("overflow");
  const overflowY = read("overflow-y") || read("overflow");
  if ((overflowX !== "" && overflowX !== "visible") || (overflowY !== "" && overflowY !== "visible")) out.overflow = overflowX === overflowY ? overflowX : `${overflowX} ${overflowY}`;
  if (/flex/u.test(display)) {
    for (const [name, fallback] of [["flex-direction", "row"], ["flex-wrap", "nowrap"], ["justify-content", "normal"], ["align-items", "normal"]] as const) {
      const value = read(name);
      if (value !== "" && value !== fallback) out[name] = boundedValue(value);
    }
  }
  if (/grid/u.test(display)) {
    const columns = read("grid-template-columns");
    if (columns !== "" && columns !== "none") out["grid-template-columns"] = boundedValue(columns);
  }
  if (/flex|grid/u.test(display)) {
    const gap = [read("row-gap") || read("gap"), read("column-gap")].filter((value) => value !== "" && value !== "normal" && value !== "0px");
    if (gap.length > 0) out.gap = gap.length === 2 && gap[0] === gap[1] ? gap[0]! : gap.join(" ");
  }
  const padding = SIDES.map((side) => read(`padding-${side}`) || "0px");
  if (padding.some((value) => value !== "0px")) out.padding = collapsed(padding);
  const maxWidth = read("max-width");
  if (maxWidth !== "" && maxWidth !== "none") out["max-width"] = boundedValue(maxWidth);
  return Object.fromEntries(Object.entries(out).slice(0, PICK_DETAIL_LIMITS.layout));
}

function pickNode(element: Element, view: Window): PickNode {
  return { descriptor: describeElement(element), box: boxOf(element), layout: nodeLayout(view.getComputedStyle(element)) };
}

const IMPLICIT_ROLES: Readonly<Record<string, string>> = {
  a: "link", button: "button", nav: "navigation", main: "main", header: "banner", footer: "contentinfo", aside: "complementary",
  form: "form", img: "img", ul: "list", ol: "list", li: "listitem", table: "table", select: "combobox", textarea: "textbox",
  h1: "heading", h2: "heading", h3: "heading", h4: "heading", h5: "heading", h6: "heading", dialog: "dialog", section: "region",
};

function roleOf(element: Element): string | null {
  const explicit = element.getAttribute("role");
  if (explicit !== null && explicit.trim().length > 0) return explicit.trim().split(/\s+/u)[0]!.slice(0, PICK_DETAIL_LIMITS.role);
  if (element.localName === "input") {
    const type = (element.getAttribute("type") ?? "text").toLowerCase();
    return type === "checkbox" ? "checkbox" : type === "radio" ? "radio" : LABEL_INPUT_TYPES.has(type) ? "button" : "textbox";
  }
  return IMPLICIT_ROLES[element.localName] ?? null;
}

const SOURCE_ROOTS = new Set(["src", "app", "pages", "components", "lib", "packages", "apps", "routes", "views"]);
const MAX_SOURCE_DISTANCE = 12;

/** A declared path, cut to its project-relative tail when it is absolute (an absolute path names the developer's home). */
function sourcePath(raw: string): { file: string; shortened: boolean } | undefined {
  const value = raw.trim();
  // eslint-disable-next-line no-control-regex
  if (value.length === 0 || value.length > 1_024 || /[\u0000-\u001f\u007f]/u.test(value) || /^[a-z][a-z0-9+.-]*:\/\//iu.test(value)) return undefined;
  const absolute = value.startsWith("/") || value.startsWith("\\") || /^[A-Za-z]:[\\/]/u.test(value);
  if (!absolute) return value.length <= PICK_DETAIL_LIMITS.sourcePath ? { file: value, shortened: false } : undefined;
  const segments = value.split(/[\\/]+/u).filter((segment) => segment.length > 0 && !/^[A-Za-z]:$/u.test(segment));
  const root = segments.findIndex((segment) => SOURCE_ROOTS.has(segment));
  const tail = root === -1 ? segments.slice(-3) : segments.slice(root);
  const file = tail.join("/");
  return file.length === 0 || file.length > PICK_DETAIL_LIMITS.sourcePath ? undefined : { file, shortened: true };
}

const lineNumber = (value: string | null | undefined): number | undefined => {
  if (value === null || value === undefined || !/^\d{1,7}$/u.test(value.trim())) return undefined;
  const parsed = Number(value.trim());
  return parsed >= 1 ? parsed : undefined;
};

/**
 * The source location the page's development build declares on the element
 * or its nearest ancestor: `data-inspector-relative-path` with
 * `data-inspector-line`/`-column` (react-dev-inspector) or `data-insp-path`
 * (`path:line:column[:tag]`, code-inspector-plugin). Read from attributes
 * only: no framework internals, no source maps, nothing fetched.
 */
export function sourceHint(element: Element): PickSource | null {
  let node: Element | null = element;
  for (let distance = 0; node !== null && distance <= MAX_SOURCE_DISTANCE; distance += 1, node = node.parentElement) {
    const relative = node.getAttribute("data-inspector-relative-path");
    const line = lineNumber(node.getAttribute("data-inspector-line"));
    if (relative !== null && line !== undefined) {
      const path = sourcePath(relative);
      const column = lineNumber(node.getAttribute("data-inspector-column"));
      if (path !== undefined) return { file: path.file, line, ...(column === undefined ? {} : { column }), via: "react-dev-inspector", distance, shortened: path.shortened };
    }
    const declared = node.getAttribute("data-insp-path");
    if (declared !== null) {
      const parts = declared.split(":");
      if (parts.length >= 3 && lineNumber(parts.at(-1)) === undefined) parts.pop();
      const column = lineNumber(parts.pop());
      const at = lineNumber(parts.pop());
      const path = parts.length > 0 ? sourcePath(parts.join(":")) : undefined;
      if (path !== undefined && at !== undefined) {
        return { file: path.file, line: at, ...(column === undefined ? {} : { column }), via: "code-inspector", distance, shortened: path.shortened };
      }
    }
  }
  return null;
}

const CLIPPING = /hidden|clip|auto|scroll/u;

function layoutFlags(element: Element, view: Window): PickFlag[] {
  const flags: PickFlag[] = [];
  const rect = element.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) flags.push({ kind: "zero-size" });
  let ancestor = element.parentElement;
  for (let depth = 0; ancestor !== null && depth < 12 && ancestor.localName !== "html"; depth += 1, ancestor = ancestor.parentElement) {
    const style = view.getComputedStyle(ancestor);
    const shorthand = style.getPropertyValue("overflow");
    const overflow = `${style.getPropertyValue("overflow-x") || shorthand} ${style.getPropertyValue("overflow-y") || shorthand}`.trim();
    if (!CLIPPING.test(overflow)) continue;
    const box = ancestor.getBoundingClientRect();
    if (rect.left < box.left - 1 || rect.right > box.right + 1 || rect.top < box.top - 1 || rect.bottom > box.bottom + 1) {
      const [x, y] = overflow.split(" ");
      flags.push({ kind: "clipped", by: describeElement(ancestor), overflow: x === y ? x! : overflow });
      break;
    }
  }
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  if (rect.width > 0 && rect.height > 0 && cx >= 0 && cy >= 0 && cx < view.innerWidth && cy < view.innerHeight) {
    const hit = element.ownerDocument.elementFromPoint(cx, cy);
    if (hit !== null && hit !== element && !element.contains(hit) && !hit.contains(element)) flags.push({ kind: "covered", by: describeElement(hit) });
  }
  if (rect.right > view.innerWidth + 1 || rect.left < -1 || rect.bottom < 0 || rect.top > view.innerHeight) flags.push({ kind: "outside-viewport" });
  const root = element.ownerDocument.documentElement;
  if (root.scrollWidth > root.clientWidth + 1) flags.push({ kind: "page-overflow-x", scrollWidth: root.scrollWidth, clientWidth: root.clientWidth });
  const html = element as HTMLElement;
  if (html.clientWidth > 0 && html.scrollWidth > html.clientWidth + 1) flags.push({ kind: "text-overflow", scrollWidth: html.scrollWidth, clientWidth: html.clientWidth });
  return flags.slice(0, PICK_DETAIL_LIMITS.flags);
}

/** The layout facts of one picked element, bounded by {@link PICK_DETAIL_LIMITS}. */
export function pickDetails(element: Element, view: Window): PickDetails {
  const counter = { redacted: 0 };
  const ancestors: PickNode[] = [];
  for (let node = element.parentElement; node !== null && ancestors.length < PICK_DETAIL_LIMITS.ancestors && node.localName !== "html"; node = node.parentElement) {
    ancestors.push(pickNode(node, view));
    if (node.localName === "body") break;
  }
  const before: PickNode[] = [];
  for (let node = element.previousElementSibling; node !== null && before.length < PICK_DETAIL_LIMITS.siblings; node = node.previousElementSibling) before.push(pickNode(node, view));
  const after: PickNode[] = [];
  for (let node = element.nextElementSibling; node !== null && after.length < PICK_DETAIL_LIMITS.siblings; node = node.nextElementSibling) after.push(pickNode(node, view));
  const label = element.getAttribute("aria-label");
  let name: string | null = null;
  if (label !== null && label.trim().length > 0) {
    const result = redactText(label.trim());
    counter.redacted += result.redacted;
    name = result.text.slice(0, PICK_DETAIL_LIMITS.name);
  }
  const scheme = typeof view.matchMedia === "function" && view.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  return {
    schema: PICK_DETAILS_SCHEMA,
    element: { descriptor: describeElement(element), role: roleOf(element), name, inShadowRoot: element.getRootNode() !== element.ownerDocument },
    viewport: {
      width: view.innerWidth, height: view.innerHeight, devicePixelRatio: view.devicePixelRatio || 1,
      scrollX: round(view.scrollX), scrollY: round(view.scrollY), colorScheme: scheme,
    },
    styles: elementStyles(view.getComputedStyle(element), counter),
    ancestors,
    siblings: { before, after },
    children: { count: element.children.length, first: [...element.children].slice(0, PICK_DETAIL_LIMITS.children).map(describeElement) },
    flags: layoutFlags(element, view),
    source: sourceHint(element),
    redactions: counter.redacted,
  };
}
