/**
 * What a pick says about an element: a unique CSS selector, a bounded HTML
 * excerpt and its visible text. Pure DOM, so the unit tests run it in a DOM
 * implementation and the content script runs it in the page.
 */

export const PICK_HTML_MAX = 2_048;
export const PICK_TEXT_MAX = 300;
export const PICK_ATTRIBUTE_MAX = 120;
export const PICK_SELECTOR_MAX = 1_024;

const DROPPED_ELEMENTS = "script, style, noscript, template, link[rel=stylesheet]";
const TEST_ID_ATTRIBUTES = ["data-testid", "data-test", "data-qa", "data-cy"] as const;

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

/** Selectors that name this element by what it is, most stable first. */
function anchorCandidates(element: Element): string[] {
  const tag = element.localName;
  const candidates: string[] = [];
  if (element.id.length > 0 && element.id.length <= 100) candidates.push(`#${escapeIdentifier(element.id)}`);
  for (const attribute of TEST_ID_ATTRIBUTES) {
    const value = element.getAttribute(attribute);
    if (value !== null && value.length > 0 && value.length <= 100) candidates.push(`${tag}[${attribute}=${quoted(value)}]`);
  }
  const label = element.getAttribute("aria-label");
  if (label !== null && label.length > 0 && label.length <= 100) candidates.push(`${tag}[aria-label=${quoted(label)}]`);
  const name = element.getAttribute("name");
  if (name !== null && name.length > 0 && name.length <= 100 && /^(?:input|select|textarea|button|form)$/u.test(tag)) {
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
 * accessible label or form name when one of those is unique, otherwise a
 * `>` path from the nearest uniquely named ancestor (or the root) with
 * `:nth-of-type` steps.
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

/**
 * The element's markup without scripts, styles or comments, with long
 * attribute values shortened, cut to {@link PICK_HTML_MAX} characters.
 */
export function htmlExcerpt(element: Element): string {
  const clone = element.cloneNode(true) as Element;
  for (const dropped of [...clone.querySelectorAll(DROPPED_ELEMENTS)]) dropped.remove();
  const walker = clone.ownerDocument.createTreeWalker(clone, 0x80 /* NodeFilter.SHOW_COMMENT */);
  const comments: Node[] = [];
  for (let comment = walker.nextNode(); comment !== null; comment = walker.nextNode()) comments.push(comment);
  for (const comment of comments) comment.parentNode?.removeChild(comment);
  for (const node of [clone, ...clone.querySelectorAll("*")]) {
    for (const attribute of [...node.attributes]) {
      if (/^on/iu.test(attribute.name)) node.removeAttribute(attribute.name);
      else if (attribute.value.length > PICK_ATTRIBUTE_MAX) node.setAttribute(attribute.name, `${attribute.value.slice(0, PICK_ATTRIBUTE_MAX - 1)}…`);
    }
  }
  const html = clone.outerHTML.replace(/\n\s*\n+/gu, "\n");
  if (html.length <= PICK_HTML_MAX) return html;
  // Cut at a tag boundary when one is near, so the excerpt reads as markup.
  const limit = PICK_HTML_MAX - 1;
  const boundary = html.lastIndexOf("<", limit);
  return `${html.slice(0, boundary > limit / 2 ? boundary : limit)}…`;
}

/** The text a user sees in the element, whitespace collapsed, at most {@link PICK_TEXT_MAX} characters. */
export function visibleText(element: Element): string {
  const rendered = (element as HTMLElement).innerText;
  const text = (typeof rendered === "string" && rendered.length > 0 ? rendered : element.textContent ?? "").replace(/\s+/gu, " ").trim();
  return text.length <= PICK_TEXT_MAX ? text : `${text.slice(0, PICK_TEXT_MAX - 1)}…`;
}

/**
 * The crop of a visible-tab capture for an element: its box in device
 * pixels plus a margin, clamped to the image.
 */
export function cropBox(
  rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  devicePixelRatio: number,
  image: { readonly width: number; readonly height: number },
  margin = 8,
): { x: number; y: number; width: number; height: number } | undefined {
  const scale = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  const left = Math.max(0, Math.floor((rect.x - margin) * scale));
  const top = Math.max(0, Math.floor((rect.y - margin) * scale));
  const right = Math.min(image.width, Math.ceil((rect.x + rect.width + margin) * scale));
  const bottom = Math.min(image.height, Math.ceil((rect.y + rect.height + margin) * scale));
  if (right <= left || bottom <= top) return undefined;
  return { x: left, y: top, width: right - left, height: bottom - top };
}
