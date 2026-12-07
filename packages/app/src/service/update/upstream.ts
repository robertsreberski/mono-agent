/**
 * Fixed upstream defaults and structural remote matching.
 *
 * Threat model: the checkout's `origin` and the owner-private policy file
 * belong to the owner, but what the check fetches and compares must be exactly
 * an owner-approved endpoint. Trust is therefore decided on a structural
 * parse, and the fetch always targets the approved trusted-set entry the
 * origin matched — never the raw origin string. Only the policy file may
 * replace the trusted set or the registry; requests, arguments and the
 * environment never can.
 */
export const DEFAULT_TRUSTED_UPSTREAMS = [
  "https://github.com/robertsreberski/mono-agent.git",
  "git@github.com:robertsreberski/mono-agent.git",
  "ssh://git@github.com/robertsreberski/mono-agent.git",
] as const;
export const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";
export const APP_PACKAGE_NAME = "@mono-agent/app";

export type RemoteTransport = "https" | "ssh" | "file";

interface RemoteEndpoint {
  readonly transport: RemoteTransport;
  readonly user: string | null;
  readonly host: string | null;
  readonly port: string | null;
  /** Literal path; `absolute` is false only for scp-like home-relative paths. */
  readonly path: string;
  readonly absolute: boolean;
}

const MAX_REMOTE_LENGTH = 512;
// No whitespace/controls, no percent-encoding (no ambiguous alternative
// spellings), no backslashes, queries or fragments.
const FORBIDDEN_CHARACTERS = /[\u0000-\u0020\u007f%\\?#]/u;
const HOST_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/u;
const USER_PATTERN = /^[A-Za-z0-9._-]+$/u;
const SEGMENT_PATTERN = /^[A-Za-z0-9._~+-]+$/u;
const SCP_PATTERN = /^(?:([A-Za-z0-9._-]+)@)?([A-Za-z0-9.-]+):(.+)$/u;
const DEFAULT_PORTS: Readonly<Record<string, string>> = { https: "443", ssh: "22" };

/** Total structural parse: undefined for anything unsupported or ambiguous. */
function parseRemote(raw: string): RemoteEndpoint | undefined {
  if (raw.length === 0 || raw.length > MAX_REMOTE_LENGTH || FORBIDDEN_CHARACTERS.test(raw)) return undefined;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//u.exec(raw)?.[1];
  if (scheme !== undefined) {
    const rest = raw.slice(scheme.length + 3);
    if (scheme === "file") {
      const path = validPath(rest, false);
      return path === undefined ? undefined : { transport: "file", user: null, host: null, port: null, path, absolute: true };
    }
    if (scheme !== "https" && scheme !== "ssh") return undefined;
    const slash = rest.indexOf("/");
    if (slash <= 0) return undefined;
    const authority = rest.slice(0, slash);
    const path = validPath(rest.slice(slash), false);
    if (path === undefined) return undefined;
    let user: string | null = null;
    let hostPort = authority;
    const at = authority.lastIndexOf("@");
    if (at >= 0) {
      if (scheme === "https") return undefined; // userinfo/credentials are never trusted over HTTPS
      user = authority.slice(0, at);
      hostPort = authority.slice(at + 1);
      if (!USER_PATTERN.test(user)) return undefined;
    }
    const portMatch = /^(.*):([1-9][0-9]{0,4})$/u.exec(hostPort);
    const host = portMatch?.[1] ?? hostPort;
    let port = portMatch?.[2] ?? null;
    if (!HOST_PATTERN.test(host) || (port !== null && Number(port) > 65_535)) return undefined;
    if (port === DEFAULT_PORTS[scheme]) port = null;
    return { transport: scheme, user, host: host.toLowerCase(), port, path, absolute: true };
  }
  if (raw.startsWith("/")) {
    const path = validPath(raw, false);
    return path === undefined ? undefined : { transport: "file", user: null, host: null, port: null, path, absolute: true };
  }
  // scp-like `[user@]host:path`: git treats it so only when ':' precedes any '/'.
  const colon = raw.indexOf(":");
  const slash = raw.indexOf("/");
  if (colon < 0 || (slash >= 0 && slash < colon)) return undefined;
  const scp = SCP_PATTERN.exec(raw);
  if (scp === null || !HOST_PATTERN.test(scp[2]!)) return undefined;
  const absolute = scp[3]!.startsWith("/");
  const path = validPath(scp[3]!, !absolute);
  if (path === undefined) return undefined;
  return { transport: "ssh", user: scp[1] ?? null, host: scp[2]!.toLowerCase(), port: null, path, absolute };
}

function validPath(path: string, relative: boolean): string | undefined {
  const body = relative ? path : path.startsWith("/") ? path.slice(1) : undefined;
  if (body === undefined || body.length === 0) return undefined;
  const segments = body.split("/");
  if (segments.some((segment) => !SEGMENT_PATTERN.test(segment) || segment === "." || segment === "..")) return undefined;
  return path;
}

/**
 * Comparison key. Case and `.git` aliases and the scp/absolute equivalence
 * apply only to github.com, which guarantees them; every other host and
 * every local path compares literally.
 */
function endpointKey(endpoint: RemoteEndpoint): string {
  if (endpoint.transport === "file") return `file:${endpoint.path}`;
  const user = endpoint.user ?? "";
  if (endpoint.host === "github.com" && endpoint.port === null) {
    const repository = githubPath(endpoint);
    if (repository !== undefined) return `${endpoint.transport}:${user}@github.com:${repository}`;
  }
  return `${endpoint.transport}:${user}@${endpoint.host ?? ""}:${endpoint.port ?? ""}:${endpoint.absolute ? "abs" : "rel"}:${endpoint.path}`;
}

function githubPath(endpoint: RemoteEndpoint): string | undefined {
  const path = endpoint.path.replace(/^\//u, "").replace(/\.git$/u, "").toLowerCase();
  return /^[a-z0-9-]+\/[a-z0-9._-]+$/u.test(path) ? path : undefined;
}

export function isSupportedRemote(value: string): boolean {
  return parseRemote(value) !== undefined;
}

export interface ApprovedEndpoint {
  /** The exact trusted-set entry to fetch. */
  readonly url: string;
  readonly transport: RemoteTransport;
  /** True for the built-in public defaults: no credentials are ever needed. */
  readonly publicDefault: boolean;
}

/** The trusted-set entry the origin structurally matches, if any. */
export function matchTrustedRemote(origin: string, trusted: readonly string[]): ApprovedEndpoint | undefined {
  const parsed = parseRemote(origin);
  if (parsed === undefined) return undefined;
  const key = endpointKey(parsed);
  for (const entry of trusted) {
    const candidate = parseRemote(entry);
    if (candidate !== undefined && endpointKey(candidate) === key) {
      return {
        url: entry,
        transport: candidate.transport,
        publicDefault: (DEFAULT_TRUSTED_UPSTREAMS as readonly string[]).includes(entry),
      };
    }
  }
  return undefined;
}

/** `owner/repo` of the first trusted GitHub upstream, for release-note lookup. */
export function githubRepositoryOf(trusted: readonly string[]): string | undefined {
  for (const entry of trusted) {
    const parsed = parseRemote(entry);
    if (parsed?.host === "github.com" && parsed.port === null) {
      const repository = githubPath(parsed);
      if (repository !== undefined) return repository;
    }
  }
  return undefined;
}

/** A host-safe description of a remote for messages: transport and host only. */
export function describeRemote(remote: string): string {
  const parsed = parseRemote(remote);
  if (parsed === undefined) return "an unsupported or credential-bearing remote";
  return parsed.transport === "file" ? "a local path" : `${parsed.transport}://${parsed.host ?? ""}`;
}
