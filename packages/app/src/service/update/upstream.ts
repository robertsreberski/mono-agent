/**
 * Fixed upstream defaults. The checkout's `origin` must name one of the
 * trusted upstream URLs; only the owner-private policy file may replace the
 * set or the registry. Requests, arguments and environment never can.
 */
export const DEFAULT_TRUSTED_UPSTREAMS = [
  "https://github.com/robertsreberski/mono-agent.git",
  "git@github.com:robertsreberski/mono-agent.git",
  "ssh://git@github.com/robertsreberski/mono-agent.git",
] as const;
export const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";
export const APP_PACKAGE_NAME = "@mono-agent/app";

const MAX_REMOTE_LENGTH = 512;
const SCP_LIKE_REMOTE = /^([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+):(?!\/\/)(.+)$/u;

/**
 * Canonical comparison form, or undefined for a remote that must never be
 * trusted (embedded password, control characters, unsupported scheme).
 */
export function normalizeRemoteUrl(value: string): string | undefined {
  const raw = value.trim();
  if (raw.length === 0 || raw.length > MAX_REMOTE_LENGTH || /[\u0000-\u0020\u007f]/u.test(raw)) return undefined;
  let candidate = raw;
  const scp = SCP_LIKE_REMOTE.exec(raw);
  if (scp !== null) candidate = `ssh://${scp[1]}@${scp[2]}/${scp[3]!.replace(/^\/+/u, "")}`;
  else if (raw.startsWith("/")) candidate = `file://${raw}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return undefined;
  }
  if (!["https:", "ssh:", "file:"].includes(url.protocol) || url.password !== "" || url.search !== "" || url.hash !== "") {
    return undefined;
  }
  if (url.protocol === "https:" && url.username !== "") return undefined;
  let path = decodeURIComponent(url.pathname).replace(/\/+$/u, "").replace(/\.git$/u, "");
  const host = url.hostname.toLowerCase();
  // GitHub owner/repository names are case-insensitive.
  if (host === "github.com") path = path.toLowerCase();
  const user = url.protocol === "ssh:" ? `${url.username}@` : "";
  const port = url.port === "" ? "" : `:${url.port}`;
  return `${url.protocol}//${user}${host}${port}${path}`;
}

export function isTrustedRemote(remote: string, trusted: readonly string[]): boolean {
  const normalized = normalizeRemoteUrl(remote);
  if (normalized === undefined) return false;
  return trusted.some((entry) => normalizeRemoteUrl(entry) === normalized);
}

/** `owner/repo` of the first trusted GitHub upstream, for release-note lookup. */
export function githubRepositoryOf(trusted: readonly string[]): string | undefined {
  for (const entry of trusted) {
    const normalized = normalizeRemoteUrl(entry);
    const match = normalized === undefined ? null : /^(?:https:|ssh:)\/\/(?:[^@/]+@)?github\.com\/([a-z0-9-]+\/[a-z0-9._-]+)$/u.exec(normalized);
    if (match?.[1] !== undefined) return match[1];
  }
  return undefined;
}

/** A host-safe description of a remote for messages: scheme and host only. */
export function describeRemote(remote: string): string {
  const normalized = normalizeRemoteUrl(remote);
  if (normalized === undefined) return "an unsupported or credential-bearing URL";
  const match = /^([a-z]+:)\/\/(?:[^@/]+@)?([^/]*)/u.exec(normalized);
  return match === null ? "an unsupported URL" : `${match[1]}//${match[2] === "" ? "local path" : match[2]}`;
}
