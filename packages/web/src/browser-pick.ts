/**
 * What an element pick says beyond its selector, text and HTML: the layout
 * facts that explain a visual bug (bounded computed styles, geometry, the
 * nearby DOM, clipping and covering), and a source location only when the
 * page's own development build declares one.
 *
 * Dependency-free and DOM-free: the extension's content script and worker
 * build these records, and the console validates them again before it writes
 * the Markdown note. Every string is bounded here, and every value that may
 * carry a secret is redacted where it is captured (see `redactUrl` and
 * `looksSecret`).
 */

export const PICK_DETAILS_SCHEMA = 1;
export const REDACTED = "[redacted]";

export const PICK_DETAIL_LIMITS = Object.freeze({
  styles: 56,
  styleName: 40,
  styleValue: 200,
  descriptor: 80,
  classes: 6,
  role: 40,
  name: 120,
  ancestors: 4,
  siblings: 2,
  children: 6,
  layout: 12,
  flags: 8,
  sourcePath: 300,
  /** Bound on the whole serialized record. */
  totalJson: 16_384,
});

export interface PickBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** One element near the pick: what it is, where it is, how it lays out its children. */
export interface PickNode {
  /** `tag#id.class.class`, never text content. */
  readonly descriptor: string;
  readonly box: PickBox;
  readonly layout: Readonly<Record<string, string>>;
}

export type PickFlag =
  | { readonly kind: "clipped"; readonly by: string; readonly overflow: string }
  | { readonly kind: "covered"; readonly by: string }
  | { readonly kind: "outside-viewport" }
  | { readonly kind: "page-overflow-x"; readonly scrollWidth: number; readonly clientWidth: number }
  | { readonly kind: "text-overflow"; readonly scrollWidth: number; readonly clientWidth: number }
  | { readonly kind: "zero-size" };

export type PickSourceVia = "react-dev-inspector" | "code-inspector";

/** A source location the page's development build declares on the element or an ancestor; never verified or fetched. */
export interface PickSource {
  readonly file: string;
  readonly line: number;
  readonly column?: number;
  readonly via: PickSourceVia;
  /** 0 on the element itself, n for its n-th ancestor. */
  readonly distance: number;
  /** An absolute path was cut down to its project-relative tail. */
  readonly shortened: boolean;
}

export interface PickDetails {
  readonly schema: typeof PICK_DETAILS_SCHEMA;
  readonly element: { readonly descriptor: string; readonly role: string | null; readonly name: string | null; readonly inShadowRoot: boolean };
  readonly viewport: {
    readonly width: number; readonly height: number; readonly devicePixelRatio: number;
    readonly scrollX: number; readonly scrollY: number; readonly colorScheme: "light" | "dark";
  };
  readonly styles: Readonly<Record<string, string>>;
  /** Nearest first; stops at `body`. */
  readonly ancestors: readonly PickNode[];
  readonly siblings: { readonly before: readonly PickNode[]; readonly after: readonly PickNode[] };
  readonly children: { readonly count: number; readonly first: readonly string[] };
  readonly flags: readonly PickFlag[];
  readonly source: PickSource | null;
  /** How many values capture replaced with {@link REDACTED}. */
  readonly redactions: number;
}

const SECRET_PREFIX = /^(?:sk|pk|rk|ghp|gho|ghs|ghu|xox[abprs]|AKIA|ASIA|AIza)[-_A-Za-z0-9]{8,}/u;
const JWT = /^ey[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\./u;
const LONG_TOKEN = /^[A-Za-z0-9+/_=-]{32,}$/u;

/** A value that reads like a credential: a JWT, a known key prefix, or a long opaque token with letters and digits. */
export function looksSecret(value: string): boolean {
  const text = value.trim();
  if (text.length < 12) return false;
  if (JWT.test(text) || SECRET_PREFIX.test(text)) return true;
  return LONG_TOKEN.test(text) && /\d/u.test(text) && /[A-Za-z]/u.test(text);
}

const SECRET_KEY_PARTS = new Set([
  "token", "secret", "password", "passwd", "pass", "pwd", "auth", "authorization", "session", "sid", "key", "apikey",
  "code", "sig", "signature", "state", "jwt", "bearer", "cred", "creds", "credential", "credentials", "otp", "nonce", "ticket",
]);

/** A query or form key whose value is a credential by name (`access_token`, `apiKey`, `code`, `sig`…). */
export function isSecretKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (/token|secret|passw|apikey|api_key|accesskey|private/u.test(lower)) return true;
  const parts = key.replace(/([a-z])([A-Z])/gu, "$1 $2").toLowerCase().split(/[^a-z0-9]+/u).filter((part) => part.length > 0);
  return parts.some((part) => SECRET_KEY_PARTS.has(part));
}

/** Replace credential-looking words in free text. */
export function redactText(text: string): { readonly text: string; readonly redacted: number } {
  let redacted = 0;
  const out = text
    .replace(/(?:https?:)?\/\/[^\s"'<>]+/giu, (url) => {
      const result = redactUrl(url);
      redacted += result.redacted;
      return result.url;
    })
    .replace(/ey[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]*/gu, () => {
      redacted += 1;
      return REDACTED;
    })
    .replace(/[A-Za-z0-9+_=-]{12,}/gu, (word) => {
      if (!looksSecret(word)) return word;
      redacted += 1;
      return REDACTED;
    });
  return { text: out, redacted };
}

/**
 * A URL with its credentials removed: no user info, `[redacted]` for query
 * values whose key names a credential or whose value looks like one, and the
 * fragment replaced when it carries parameters (OAuth tokens travel there).
 * `data:`, `blob:` and `javascript:` URLs keep only their scheme. Works on
 * the text, so relative URLs keep the shape the page wrote.
 */
export function redactUrl(raw: string): { readonly url: string; readonly redacted: number } {
  const value = raw.trim();
  const scheme = /^([a-z][a-z0-9+.-]*):/iu.exec(value)?.[1]?.toLowerCase();
  if (scheme === "data" || scheme === "blob" || scheme === "javascript") return { url: `${scheme}:${REDACTED}`, redacted: 1 };
  let redacted = 0;
  const hashAt = value.indexOf("#");
  const beforeHash = hashAt === -1 ? value : value.slice(0, hashAt);
  let hash = hashAt === -1 ? "" : value.slice(hashAt);
  const queryAt = beforeHash.indexOf("?");
  let base = queryAt === -1 ? beforeHash : beforeHash.slice(0, queryAt);
  let search = queryAt === -1 ? "" : beforeHash.slice(queryAt);
  const userInfo = /^((?:[a-z][a-z0-9+.-]*:)?\/\/)([^/?#]*@)/iu.exec(base);
  if (userInfo !== null) {
    base = `${userInfo[1]!}${base.slice(userInfo[0].length)}`;
    redacted += 1;
  }
  if (search.length > 1) {
    let changed = false;
    const next = search.slice(1).split("&").map((part) => {
      const equals = part.indexOf("=");
      const rawKey = equals === -1 ? part : part.slice(0, equals);
      const rawValue = equals === -1 ? "" : part.slice(equals + 1);
      let key = rawKey;
      let decoded = rawValue;
      try { key = decodeURIComponent(rawKey.replace(/\+/gu, " ")); } catch { /* keep raw */ }
      try { decoded = decodeURIComponent(rawValue.replace(/\+/gu, " ")); } catch { /* keep raw */ }
      if (decoded.length > 0 && (isSecretKey(key) || looksSecret(decoded))) {
        changed = true;
        redacted += 1;
        return `${rawKey}=${REDACTED}`;
      }
      return part;
    });
    if (changed) search = `?${next.join("&")}`;
  }
  if (hash.length > 1 && (/[=&]/u.test(hash) || hash.length > 65 || looksSecret(hash.slice(1)))) {
    hash = `#${REDACTED}`;
    redacted += 1;
  }
  return redacted === 0 ? { url: value, redacted: 0 } : { url: `${base}${search}${hash}`, redacted };
}

// ---- validation -------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const text = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.length <= max && !CONTROL.test(value) ? value : undefined;
const finite = (value: unknown, min = -1e7, max = 1e7): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : undefined;

function parseBox(value: unknown): PickBox | undefined {
  if (!isRecord(value)) return undefined;
  const x = finite(value.x);
  const y = finite(value.y);
  const width = finite(value.width, 0);
  const height = finite(value.height, 0);
  return x === undefined || y === undefined || width === undefined || height === undefined ? undefined : { x, y, width, height };
}

function parseStringMap(value: unknown, maxEntries: number): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length > maxEntries) return undefined;
  const out: Record<string, string> = {};
  for (const [key, item] of entries) {
    if (!/^-?[a-z][a-z0-9-]{0,39}$/u.test(key)) return undefined;
    const parsed = text(item, PICK_DETAIL_LIMITS.styleValue);
    if (parsed === undefined) return undefined;
    out[key] = parsed;
  }
  return out;
}

function parseNode(value: unknown): PickNode | undefined {
  if (!isRecord(value)) return undefined;
  const descriptor = text(value.descriptor, PICK_DETAIL_LIMITS.descriptor);
  const box = parseBox(value.box);
  const layout = parseStringMap(value.layout, PICK_DETAIL_LIMITS.layout);
  return descriptor === undefined || descriptor.length === 0 || box === undefined || layout === undefined ? undefined : { descriptor, box, layout };
}

function parseNodes(value: unknown, max: number): PickNode[] | undefined {
  if (!Array.isArray(value) || value.length > max) return undefined;
  const nodes = value.map(parseNode);
  return nodes.every((node): node is PickNode => node !== undefined) ? nodes : undefined;
}

function parseFlag(value: unknown): PickFlag | undefined {
  if (!isRecord(value)) return undefined;
  switch (value.kind) {
    case "clipped": {
      const by = text(value.by, PICK_DETAIL_LIMITS.descriptor);
      const overflow = text(value.overflow, 40);
      return by === undefined || overflow === undefined ? undefined : { kind: "clipped", by, overflow };
    }
    case "covered": {
      const by = text(value.by, PICK_DETAIL_LIMITS.descriptor);
      return by === undefined ? undefined : { kind: "covered", by };
    }
    case "outside-viewport":
    case "zero-size":
      return { kind: value.kind };
    case "page-overflow-x":
    case "text-overflow": {
      const scrollWidth = finite(value.scrollWidth, 0);
      const clientWidth = finite(value.clientWidth, 0);
      return scrollWidth === undefined || clientWidth === undefined ? undefined : { kind: value.kind, scrollWidth, clientWidth };
    }
    default:
      return undefined;
  }
}

function parseSource(value: unknown): PickSource | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  const file = text(value.file, PICK_DETAIL_LIMITS.sourcePath);
  const line = finite(value.line, 1, 1_000_000);
  const column = value.column === undefined ? undefined : finite(value.column, 0, 100_000);
  const distance = finite(value.distance, 0, 64);
  if (file === undefined || file.length === 0 || /^[a-z][a-z0-9+.-]*:\/\//iu.test(file) || line === undefined || !Number.isInteger(line)
    || (value.column !== undefined && (column === undefined || !Number.isInteger(column))) || distance === undefined
    || (value.via !== "react-dev-inspector" && value.via !== "code-inspector") || typeof value.shortened !== "boolean") return undefined;
  return { file, line, ...(column === undefined ? {} : { column }), via: value.via, distance, shortened: value.shortened };
}

/**
 * A validated, bounded copy of a pick's details, or `undefined` for anything
 * that is not exactly one (the pick then travels without them).
 */
export function parsePickDetails(value: unknown): PickDetails | undefined {
  if (!isRecord(value) || value.schema !== PICK_DETAILS_SCHEMA) return undefined;
  let size: number;
  try { size = JSON.stringify(value).length; } catch { return undefined; }
  if (size > PICK_DETAIL_LIMITS.totalJson) return undefined;
  const element = value.element;
  const viewport = value.viewport;
  const siblings = value.siblings;
  const children = value.children;
  if (!isRecord(element) || !isRecord(viewport) || !isRecord(siblings) || !isRecord(children)) return undefined;
  const descriptor = text(element.descriptor, PICK_DETAIL_LIMITS.descriptor);
  const role = element.role === null ? null : text(element.role, PICK_DETAIL_LIMITS.role);
  const name = element.name === null ? null : text(element.name, PICK_DETAIL_LIMITS.name);
  if (descriptor === undefined || descriptor.length === 0 || role === undefined || name === undefined || typeof element.inShadowRoot !== "boolean") return undefined;
  const width = finite(viewport.width, 0, 100_000);
  const height = finite(viewport.height, 0, 100_000);
  const devicePixelRatio = finite(viewport.devicePixelRatio, 0.01, 16);
  const scrollX = finite(viewport.scrollX);
  const scrollY = finite(viewport.scrollY);
  if (width === undefined || height === undefined || devicePixelRatio === undefined || scrollX === undefined || scrollY === undefined
    || (viewport.colorScheme !== "light" && viewport.colorScheme !== "dark")) return undefined;
  const styles = parseStringMap(value.styles, PICK_DETAIL_LIMITS.styles);
  const ancestors = parseNodes(value.ancestors, PICK_DETAIL_LIMITS.ancestors);
  const before = parseNodes(siblings.before, PICK_DETAIL_LIMITS.siblings);
  const after = parseNodes(siblings.after, PICK_DETAIL_LIMITS.siblings);
  const count = finite(children.count, 0, 1_000_000);
  const first = Array.isArray(children.first) && children.first.length <= PICK_DETAIL_LIMITS.children
    ? children.first.map((item) => text(item, PICK_DETAIL_LIMITS.descriptor)) : undefined;
  if (styles === undefined || ancestors === undefined || before === undefined || after === undefined || count === undefined || !Number.isInteger(count)
    || first === undefined || !first.every((item): item is string => item !== undefined && item.length > 0)) return undefined;
  if (!Array.isArray(value.flags) || value.flags.length > PICK_DETAIL_LIMITS.flags) return undefined;
  const flags = value.flags.map(parseFlag);
  if (!flags.every((flag): flag is PickFlag => flag !== undefined)) return undefined;
  const source = parseSource(value.source);
  const redactions = finite(value.redactions, 0, 100_000);
  if (source === undefined || redactions === undefined || !Number.isInteger(redactions)) return undefined;
  return {
    schema: PICK_DETAILS_SCHEMA,
    element: { descriptor, role, name, inShadowRoot: element.inShadowRoot },
    viewport: { width, height, devicePixelRatio, scrollX, scrollY, colorScheme: viewport.colorScheme },
    styles, ancestors, siblings: { before, after }, children: { count, first }, flags, source, redactions,
  };
}
