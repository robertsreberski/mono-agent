import { compareSemver, isExactSemver } from "./semver.js";
import type { UpdateHighlights } from "./types.js";
import { sanitizeUntrustedText } from "./untrusted-text.js";

/**
 * What an update brings, from the repository's user-facing CHANGELOG.md: the
 * entries present at the target but not at the installed build, grouped by
 * the target's sections (`Unreleased` first, then each release, newest
 * first). Entries are compared by normalized text, so an entry that only
 * moved from `Unreleased` into a release section between the two builds is
 * not new. Untrusted text: sanitized and bounded here, rendered as text.
 */

export const MAX_HIGHLIGHT_ENTRIES = 60;
export const MAX_HIGHLIGHT_BYTES = 32 * 1024;
/** One entry at most (a long paragraph is cut, never dropped silently). */
const MAX_ENTRY_BYTES = 1_200;
/** Sections looked at, newest first: bounds the work for a very old install. */
const MAX_SECTIONS = 40;

const RELEASE_HEADING = /^## (\S+) — .+ \(\d{4}-\d{2}-\d{2}\)$/u;
const UNRELEASED_HEADING = /^## Unreleased\s*$/u;

interface ChangelogSection {
  /** A release version, or `unreleased`. */
  readonly version: string;
  readonly entries: readonly string[];
}

/** Bullet entries per `## ` section; `### ` sub-headings and prose between bullets are not entries. */
export function parseChangelogSections(text: string): ChangelogSection[] {
  const sections: { version: string; entries: string[] }[] = [];
  let current: { version: string; entries: string[] } | undefined;
  let entry: string[] | undefined;
  const close = (): void => {
    if (current !== undefined && entry !== undefined) current.entries.push(entry.join(" "));
    entry = undefined;
  };
  for (const raw of text.replace(/\r\n?/gu, "\n").split("\n")) {
    if (raw.startsWith("## ")) {
      close();
      if (sections.length >= MAX_SECTIONS) { current = undefined; break; }
      const release = RELEASE_HEADING.exec(raw)?.[1];
      current = UNRELEASED_HEADING.test(raw) ? { version: "unreleased", entries: [] }
        : release !== undefined && isExactSemver(release) ? { version: release, entries: [] } : undefined;
      if (current !== undefined) sections.push(current);
      continue;
    }
    if (current === undefined) continue;
    if (raw.startsWith("- ") || raw.startsWith("* ")) {
      close();
      entry = [raw.slice(2).trim()];
    } else if (entry !== undefined && /^\s+\S/u.test(raw) && !raw.trimStart().startsWith("#")) {
      // A wrapped continuation (or a nested bullet) belongs to the entry above it.
      entry.push(raw.trim().replace(/^[-*] /u, ""));
    } else {
      close();
    }
  }
  close();
  return sections;
}

/** Whitespace, case and Markdown emphasis do not make an entry new. */
function normalized(entry: string): string {
  return entry.replace(/[*_`]/gu, "").replace(/\s+/gu, " ").trim().toLowerCase();
}

/**
 * `installed` undefined: the installed build's CHANGELOG could not be read;
 * then only sections newer than `installedVersion` (and `Unreleased`) count.
 * Returns undefined when nothing can be said.
 */
export function changelogHighlights(input: {
  readonly target: string;
  readonly installed?: string;
  readonly installedVersion?: string | null;
}): UpdateHighlights | undefined {
  const sections = parseChangelogSections(input.target);
  if (sections.length === 0) return undefined;
  let known: ReadonlySet<string> | undefined;
  if (input.installed !== undefined) {
    known = new Set(parseChangelogSections(input.installed).flatMap((section) => section.entries.map(normalized)));
  } else if (!isExactSemver(input.installedVersion ?? undefined)) {
    return undefined;
  }
  const releases: { version: string; entries: string[] }[] = [];
  let count = 0;
  let bytes = 0;
  let truncated = false;
  for (const section of sections) {
    if (known === undefined && section.version !== "unreleased" && compareSemver(section.version, input.installedVersion!) <= 0) continue;
    const entries: string[] = [];
    for (const entry of section.entries) {
      if (known?.has(normalized(entry)) === true) continue;
      const clean = sanitizeUntrustedText(entry, { maxBytes: MAX_ENTRY_BYTES, multiline: false });
      if (clean.text.length === 0) continue;
      const text = clean.truncated ? `${clean.text}…` : clean.text;
      const size = Buffer.byteLength(text, "utf8");
      if (count >= MAX_HIGHLIGHT_ENTRIES || bytes + size > MAX_HIGHLIGHT_BYTES) { truncated = true; break; }
      entries.push(text);
      count += 1;
      bytes += size;
    }
    if (entries.length > 0) releases.push({ version: section.version, entries });
    if (truncated) break;
  }
  return { releases, truncated };
}

/** Release headings looked at for the release distance: bounds the work for a very old install. */
const MAX_RELEASE_HEADINGS = 500;

/**
 * How many releases the target's CHANGELOG lists newer than `version` (the
 * installed build's own version): its `## <version> — …` headings, newest
 * first, up to the first one at or below it. `Unreleased` is not a release.
 * Undefined when `version` is not an exact version or the count reaches the
 * bound (then it is not exact).
 */
export function releasesNewerThan(target: string, version: string): number | undefined {
  if (!isExactSemver(version)) return undefined;
  let count = 0;
  let seen = 0;
  for (const raw of target.replace(/\r\n?/gu, "\n").split("\n")) {
    if (!raw.startsWith("## ")) continue;
    const release = RELEASE_HEADING.exec(raw)?.[1];
    if (release === undefined || !isExactSemver(release)) continue;
    if (compareSemver(release, version) <= 0) return count;
    count += 1;
    seen += 1;
    if (seen >= MAX_RELEASE_HEADINGS) return undefined;
  }
  return count;
}

/** Re-validate a cached or projected release distance; malformed parts are dropped on their own. */
export function projectBehind(value: unknown): { readonly commits?: number; readonly releases?: number } | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const count = (entry: unknown): entry is number => typeof entry === "number" && Number.isSafeInteger(entry) && entry >= 0 && entry <= 1_000_000_000;
  const behind = { ...(count(record.commits) ? { commits: record.commits } : {}), ...(count(record.releases) ? { releases: record.releases } : {}) };
  return Object.keys(behind).length === 0 ? undefined : behind;
}

/** Re-validate cached or projected highlights field by field; anything malformed is dropped as a whole. */
export function projectHighlights(value: unknown): UpdateHighlights | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.releases) || typeof record.truncated !== "boolean") return undefined;
  const releases: { version: string; entries: string[] }[] = [];
  let count = 0;
  let bytes = 0;
  let truncated = record.truncated;
  for (const release of record.releases as unknown[]) {
    if (typeof release !== "object" || release === null) return undefined;
    const { version, entries } = release as Record<string, unknown>;
    if (typeof version !== "string" || !(version === "unreleased" || isExactSemver(version)) || !Array.isArray(entries)) return undefined;
    const kept: string[] = [];
    for (const entry of entries as unknown[]) {
      if (typeof entry !== "string") return undefined;
      const text = sanitizeUntrustedText(entry, { maxBytes: MAX_ENTRY_BYTES + 3, multiline: false }).text;
      const size = Buffer.byteLength(text, "utf8");
      if (text.length === 0) continue;
      if (count >= MAX_HIGHLIGHT_ENTRIES || bytes + size > MAX_HIGHLIGHT_BYTES) { truncated = true; break; }
      kept.push(text);
      count += 1;
      bytes += size;
    }
    if (kept.length > 0) releases.push({ version, entries: kept });
    if (count >= MAX_HIGHLIGHT_ENTRIES && truncated) break;
  }
  return { releases, truncated };
}
