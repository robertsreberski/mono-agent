import { dirname } from "node:path";

import { normalizePath, webhookStatusBasePath } from "./server.js";

/**
 * Route syntax the listener's router (Express 5, path-to-regexp 8) reads in a
 * registered path: parameters (`:id`), wildcards (`*rest`), optional groups
 * (`{…}`), escapes (`\`) and the reserved characters it refuses. `?` and `#`
 * are already refused by {@link normalizePath}.
 */
const ROUTE_SYNTAX = /[:*{}()[\]+?!\\]/u;
/** One literal segment: RFC 3986 unreserved characters, which never need encoding. */
const LITERAL_SEGMENT = /^[A-Za-z0-9._~-]+$/u;
const MAX_PATH_BYTES = 255;

/**
 * The key the listener routes a request by. Express matches registered paths
 * case-insensitively and ignores a trailing slash, so two endpoint paths that
 * differ only in case or trailing slashes reach the same route.
 */
export function webhookEndpointRouteKey(path: string): string {
  return normalizePath(path).toLowerCase();
}

/** Whether a path uses route syntax: it is a pattern the router expands, not one literal route. */
export function isWebhookPathPattern(path: string): boolean {
  return ROUTE_SYNTAX.test(path);
}

/**
 * Whether a path is literal segments only, already in the listener's
 * normalized form: absolute, no trailing slash or surrounding space, no empty,
 * `.` or `..` segment, unreserved characters and at most 255 bytes.
 */
export function isLiteralWebhookPath(path: string): boolean {
  let normalized: string;
  try { normalized = normalizePath(path); } catch { return false; }
  if (normalized !== path || Buffer.byteLength(path, "utf8") > MAX_PATH_BYTES) return false;
  const segments = path.split("/").slice(1);
  return segments.length > 0 && segments.every((segment) => LITERAL_SEGMENT.test(segment) && segment !== "." && segment !== "..");
}

/** The literal text before a pattern's first route syntax, case-folded; the whole key for a literal path. */
function literalPrefix(path: string): { readonly prefix: string; readonly pattern: boolean } {
  const key = webhookEndpointRouteKey(path);
  const index = key.search(ROUTE_SYNTAX);
  return index < 0 ? { prefix: key, pattern: false } : { prefix: key.slice(0, index), pattern: true };
}

/**
 * Whether one request could reach both paths. Literal paths overlap only when
 * their route keys are equal. A pattern can match any path that begins with its
 * literal prefix, so an overlap with a pattern is ruled out only when neither
 * prefix starts the other. Conservative: true unless an overlap is ruled out.
 */
export function webhookEndpointPathsMayOverlap(a: string, b: string): boolean {
  let left, right;
  try { left = literalPrefix(a); right = literalPrefix(b); } catch { return true; }
  if (!left.pattern && !right.pattern) return left.prefix === right.prefix;
  if (left.pattern && right.pattern) return left.prefix.startsWith(right.prefix) || right.prefix.startsWith(left.prefix);
  const [pattern, literal] = left.pattern ? [left.prefix, right.prefix] : [right.prefix, left.prefix];
  return literal.startsWith(pattern);
}

/**
 * Whether a path sits where the listener answers request-status lookups
 * (`GET <base>/:requestId` for each endpoint's status base). Endpoints accept
 * only POST, so the two never share a request; a console still keeps new
 * endpoint paths out of those lookup routes so a status URL names one thing.
 */
export function isWebhookStatusRoute(path: string, endpointPaths: readonly string[]): boolean {
  let parent: string;
  try { parent = dirname(webhookEndpointRouteKey(path)); } catch { return true; }
  return endpointPaths.some((other) => {
    try { return webhookEndpointRouteKey(webhookStatusBasePath(normalizePath(other))) === parent; } catch { return true; }
  });
}
