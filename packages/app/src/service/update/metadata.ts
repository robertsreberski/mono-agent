/**
 * Bounded HTTPS metadata reads: the npm `latest` dist-tag and a GitHub
 * release body. Both are untrusted inputs; callers validate the version and
 * sanitize the notes. Tests inject a fake {@link UpdateMetadataFetcher}.
 */

export interface UpdateMetadataFetcher {
  /** Registry dist-tag `latest` for the package; throws on transport/HTTP failure. */
  readonly latestVersion: (input: { readonly registry: string; readonly packageName: string }) => Promise<unknown>;
  /** Release body for the tag, or undefined when the release does not exist. Throws when unreachable. */
  readonly releaseNotes: (input: { readonly repository: string; readonly tag: string }) => Promise<string | undefined>;
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_DIST_TAGS_BYTES = 64 * 1024;
const MAX_RELEASE_BYTES = 1024 * 1024;
const USER_AGENT = "mono-agent-update-check";

export function createHttpsMetadataFetcher(
  fetchImpl: FetchLike = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  cancel?: AbortSignal,
): UpdateMetadataFetcher {
  const signal = (): AbortSignal => cancel === undefined
    ? AbortSignal.timeout(timeoutMs)
    : AbortSignal.any([AbortSignal.timeout(timeoutMs), cancel]);
  return {
    async latestVersion({ registry, packageName }) {
      const base = new URL(registry.endsWith("/") ? registry : `${registry}/`);
      if (base.protocol !== "https:") throw new Error("The npm registry must use HTTPS.");
      const url = new URL(`-/package/${encodeURIComponent(packageName)}/dist-tags`, base);
      const body = await boundedJson(fetchImpl, url.href, signal(), MAX_DIST_TAGS_BYTES, {
        accept: "application/json",
      });
      if (body.status !== 200) throw new Error(`The npm registry answered HTTP ${String(body.status)}.`);
      const tags = body.value;
      if (typeof tags !== "object" || tags === null || Array.isArray(tags)) {
        throw new Error("The npm registry returned malformed dist-tags.");
      }
      return (tags as Record<string, unknown>).latest;
    },
    async releaseNotes({ repository, tag }) {
      if (!/^[a-z0-9-]+\/[a-z0-9._-]+$/u.test(repository) || !/^v[0-9A-Za-z.-]+$/u.test(tag)) {
        throw new Error("Release-note lookup received an invalid repository or tag.");
      }
      const url = `https://api.github.com/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`;
      const body = await boundedJson(fetchImpl, url, signal(), MAX_RELEASE_BYTES, {
        accept: "application/vnd.github+json",
      });
      if (body.status === 404) return undefined;
      if (body.status !== 200) throw new Error(`GitHub answered HTTP ${String(body.status)}.`);
      const release = body.value as { readonly body?: unknown } | null;
      return typeof release?.body === "string" ? release.body : undefined;
    },
  };
}

async function boundedJson(
  fetchImpl: FetchLike,
  url: string,
  signal: AbortSignal,
  maxBytes: number,
  headers: Readonly<Record<string, string>>,
): Promise<{ readonly status: number; readonly value: unknown }> {
  const response = await fetchImpl(url, {
    method: "GET",
    headers: { ...headers, "user-agent": USER_AGENT },
    redirect: "error",
    signal,
  });
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    return { status: response.status, value: undefined };
  }
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error("The metadata response had no body.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error("The metadata response exceeded its size limit.");
    }
    chunks.push(value);
  }
  try {
    return { status: 200, value: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown };
  } catch {
    throw new Error("The metadata response was not valid JSON.");
  }
}
