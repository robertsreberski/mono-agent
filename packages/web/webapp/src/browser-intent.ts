import { sharedBrowserToolKind } from "../../src/browser-tools.js";

/**
 * The purpose a running Browser step may show, from its optional
 * `description`.
 *
 * The description is model-written and untrusted, so it is never displayed
 * as written. It is read as a small grammar instead: one present participle
 * from {@link VERBS}, then up to seven words from {@link WORDS} (a noun there
 * may also be plural). The label is rebuilt from those vocabulary entries;
 * anything outside them (a name, a value, an address, a number, punctuation
 * inside a word) means no purpose and the step keeps its plain verb. A word
 * that is also a whole token of something typed, chosen or awaited, or of an
 * address path, query or fragment, in the response so far or in the step
 * itself, refuses the purpose too, however short or common that word is.
 */

const MAX_LENGTH = 80;
const MAX_WORDS = 8;

const VERBS = new Set([
  "adding", "applying", "booking", "browsing", "cancelling", "changing", "checking", "choosing", "clearing", "closing", "comparing",
  "completing", "confirming", "continuing", "creating", "double-checking", "editing", "entering", "exploring", "filling", "filtering",
  "finding", "finishing", "following", "gathering", "going", "listing", "loading", "looking", "moving", "navigating", "opening",
  "picking", "preparing", "previewing", "reading", "refreshing", "reloading", "removing", "renaming", "reopening", "returning",
  "reviewing", "saving", "scanning", "scrolling", "searching", "selecting", "setting", "skimming", "sorting", "starting", "submitting",
  "switching", "taking", "updating", "verifying", "viewing", "waiting",
]);

/** Linking words, kept exact. */
const LINKS = [
  "a", "an", "the", "for", "of", "to", "in", "on", "at", "by", "from", "into", "with", "and", "or", "back", "up", "down", "out",
  "this", "that", "these", "those", "its", "their", "my", "your", "our", "new", "next", "previous", "other", "more", "all", "each",
  "first", "last", "current", "latest", "available", "recent", "same", "another", "main", "existing", "remaining", "upcoming",
];

/** Everyday nouns for web tasks; a noun's plural (`-s`, `-es`) is accepted too. */
const NOUNS = [
  "account", "address", "article", "availability", "basket", "billing", "booking", "button", "calendar", "cart", "category", "change",
  "checkout", "choice", "comment", "confirmation", "contact", "content", "cost", "coupon", "date", "deadline", "delivery", "description",
  "detail", "discount", "document", "draft", "entry", "error", "event", "fee", "field", "file", "filter", "flight", "form", "guide",
  "heading", "help", "history", "home", "hotel", "inbox", "information", "invoice", "issue", "item", "label", "link", "list", "listing",
  "menu", "message", "method", "milestone", "note", "notification", "offer", "option", "order", "overview", "page", "panel", "payment",
  "plan", "policy", "preference", "price", "pricing", "product", "profile", "project", "quantity", "receipt", "record", "reservation",
  "result", "return", "review", "room", "schedule", "search", "section", "seat", "selection", "service", "setting", "shipping", "shop",
  "size", "slot", "source", "status", "step", "store", "subscription", "summary", "support", "tab", "table", "task", "team", "ticket",
  "time", "timeline", "title", "total", "tracking", "update", "view", "website", "window", "workspace", "sign-in",
];

const WORDS = new Set([...LINKS, ...NOUNS]);
const PLURALS = new Set(NOUNS.flatMap(noun => [`${noun}s`, `${noun}es`]));

/** Invisible, control and direction-changing characters. */
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/gu;

const tokens = (value: string): string[] => value.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(token => token.length > 0);

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** An address's path, query and fragment, the parts of it a purpose has no reason to repeat. */
function addressTail(value: string): string | undefined {
  try {
    const url = new URL(value);
    const tail = `${url.pathname} ${url.search} ${url.hash}`;
    return decodeURIComponent(tail.replace(/\+/gu, " "));
  } catch {
    // One bad escape can prevent decoding a private word elsewhere in the URL.
    return undefined;
  }
}

type BrowserArgsPart = { readonly toolName?: unknown; readonly args?: unknown; readonly argsTruncated?: unknown };

/**
 * Every whole token the agent typed, filled, chose or waited for in these
 * Browser calls, and of each address's path, query and fragment, lowercased.
 * `undefined` when the console cannot see all of them (an argument the server
 * cut to a preview, or one it cannot read): then no purpose is shown at all.
 */
export function browserPrivateTokens(parts: Iterable<BrowserArgsPart>): ReadonlySet<string> | undefined {
  const found = new Set<string>();
  for (const part of parts) {
    if (typeof part.toolName !== "string" || sharedBrowserToolKind(part.toolName) !== "Browser") continue;
    if (part.argsTruncated === true) return undefined;
    if (part.args === undefined) continue;
    const args = record(part.args);
    if (args === undefined) return undefined;
    const values: unknown[] = [args.text, ...(Array.isArray(args.values) ? args.values : args.values === undefined ? [] : [args.values])];
    for (const value of values) {
      if (value === undefined) continue;
      if (typeof value !== "string") return undefined;
      for (const token of tokens(value)) found.add(token);
    }
    if (args.url !== undefined) {
      if (typeof args.url !== "string") return undefined;
      const tail = addressTail(args.url);
      if (tail === undefined) return undefined;
      for (const token of tokens(tail)) found.add(token);
    }
  }
  return found;
}

/** Whether a vocabulary word repeats a private token, as written or as the same noun in the other number. */
function echoes(word: string, private_: ReadonlySet<string>): boolean {
  return word.split("-").some(part => private_.has(part) || private_.has(`${part}s`) || private_.has(`${part}es`)
    || (part.endsWith("s") && private_.has(part.slice(0, -1))) || (part.endsWith("es") && private_.has(part.slice(0, -2))));
}

/**
 * The purpose to show while a step runs, rebuilt from the vocabulary, or
 * `undefined` for the plain verb. `private_` comes from
 * {@link browserPrivateTokens}; without it nothing is shown.
 */
export function browserIntent(description: unknown, private_: ReadonlySet<string> | undefined): string | undefined {
  if (typeof description !== "string" || private_ === undefined) return undefined;
  const text = description.replace(INVISIBLE, " ").replace(/\s+/gu, " ").trim().replace(/[.…]+$/u, "").trim();
  if (text.length === 0 || text.length > MAX_LENGTH) return undefined;
  const words = text.toLowerCase().split(" ");
  if (words.length > MAX_WORDS || !VERBS.has(words[0]!)) return undefined;
  if (!words.slice(1).every(word => WORDS.has(word) || PLURALS.has(word))) return undefined;
  if (words.some(word => echoes(word, private_))) return undefined;
  const label = words.join(" ");
  return label.charAt(0).toUpperCase() + label.slice(1);
}
