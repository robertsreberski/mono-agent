import { dirname } from "node:path";

import { match } from "path-to-regexp";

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

/** The literal text before a pattern's first route syntax, case-folded. */
function literalPrefix(path: string): string {
  const key = webhookEndpointRouteKey(path);
  const index = key.search(ROUTE_SYNTAX);
  return index < 0 ? key : key.slice(0, index);
}

/**
 * The listener's own matcher for one registered endpoint path: Express 5
 * registers `app.post(path)` through path-to-regexp with the router defaults
 * (case-insensitive, whole path, optional trailing slash, trailing slashes of
 * the registered path removed). Undefined when the path cannot be compiled.
 */
function listenerRoute(path: string): ((request: string) => boolean) | undefined {
  try {
    const test = match(path === "/" ? path : path.replace(/\/+$/u, ""), { sensitive: false, end: true, trailing: true, decode: false });
    return (request) => { try { return test(request) !== false; } catch { return true; } };
  } catch { return undefined; }
}

/** Whether the listener can register this endpoint path without opening a socket. */
export function isRoutableWebhookEndpointPath(path: string): boolean {
  try { return listenerRoute(normalizePath(path)) !== undefined; } catch { return false; }
}

/**
 * Whether one request could reach both paths. Literal paths overlap only when
 * their route keys are equal. A literal path accepts itself and its
 * trailing-slash form in any case, so a pattern overlaps it exactly when the
 * listener's matcher for that pattern accepts either form; an optional group
 * such as `/hooks/{:id}` reaches `/hooks/`, and so overlaps `/hooks`. Two
 * patterns are compared by their literal prefixes. Conservative: true when a
 * path cannot be read or a pattern cannot be analysed.
 */
export function webhookEndpointPathsMayOverlap(a: string, b: string): boolean {
  let left: string, right: string;
  try { left = normalizePath(a); right = normalizePath(b); } catch { return true; }
  const leftPattern = isWebhookPathPattern(left), rightPattern = isWebhookPathPattern(right);
  if (!leftPattern && !rightPattern) return left.toLowerCase() === right.toLowerCase();
  if (leftPattern && rightPattern) {
    const [x, y] = [literalPrefix(left), literalPrefix(right)];
    return x.startsWith(y) || y.startsWith(x);
  }
  const [pattern, literal] = leftPattern ? [left, right] : [right, left];
  const matches = listenerRoute(pattern);
  return matches === undefined || [literal, `${literal}/`].some(matches);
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
