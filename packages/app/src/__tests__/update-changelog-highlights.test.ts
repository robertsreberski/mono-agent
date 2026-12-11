import { mkdtempSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { changelogHighlights, MAX_HIGHLIGHT_ENTRIES, parseChangelogSections, projectBehind, projectHighlights, releasesNewerThan } from "../service/update/changelog-highlights.js";
import { ensurePrivateUpdatesDirectory, updatePaths } from "../service/update/policy.js";
import { readUpdateStatusCache, writeUpdateStatusCache } from "../service/update/status-cache.js";
import type { UpdateCacheEntry } from "../service/update/status-cache.js";

const changelog = (sections: readonly (readonly [string, readonly string[]])[]) => ["# Release notes", "",
  ...sections.flatMap(([heading, entries]) => [heading, "", ...entries.map((entry) => `- ${entry}`), ""])].join("\n");

describe("CHANGELOG highlights", () => {
  it("parses entries per section, joining wrapped lines and ignoring sub-headings and prose", () => {
    const text = "# Notes\n\nIntro prose.\n\n## Unreleased\n\n- Add the orbit view\n  for every example.\n\n## 1.2.0 — Juniper (2030-01-01)\n\nSome prose.\n\n### Console\n\n- Fix the header.\n  - with a nested note\n\n## Not a release\n\n- Ignored.\n";
    expect(parseChangelogSections(text)).toEqual([
      { version: "unreleased", entries: ["Add the orbit view for every example."] },
      { version: "1.2.0", entries: ["Fix the header. with a nested note"] },
    ]);
  });

  it("falls back to versions newer than the installed release when the installed CHANGELOG is missing", () => {
    const target = changelog([["## Unreleased", ["Add atlas tags."]], ["## 1.3.0 — B (2030-02-01)", ["Fix orbit."]], ["## 1.2.0 — A (2030-01-01)", ["Old."]]]);
    expect(changelogHighlights({ target, installedVersion: "1.2.0" })).toEqual({ truncated: false, releases: [
      { version: "unreleased", entries: ["Add atlas tags."] }, { version: "1.3.0", entries: ["Fix orbit."] },
    ] });
    expect(changelogHighlights({ target, installedVersion: null })).toBeUndefined();
    expect(changelogHighlights({ target: "no sections here", installed: target })).toBeUndefined();
  });

  it("bounds the entries and their size, marks truncation and sanitizes untrusted text", () => {
    const many = Array.from({ length: MAX_HIGHLIGHT_ENTRIES + 15 }, (_, index) => `Add example ${String(index)}.`);
    const limited = changelogHighlights({ target: changelog([["## Unreleased", many]]), installed: "" })!;
    expect(limited.truncated).toBe(true);
    expect(limited.releases[0]!.entries).toHaveLength(MAX_HIGHLIGHT_ENTRIES);
    const long = changelogHighlights({ target: changelog([["## Unreleased", [`Add ${"x".repeat(5_000)}`, "Fix \u001b[2Jthe \u202eview."]]]), installed: "" })!;
    expect(long.releases[0]!.entries[0]!.endsWith("…")).toBe(true);
    expect(Buffer.byteLength(long.releases[0]!.entries[0]!, "utf8")).toBeLessThanOrEqual(1_210);
    expect(long.releases[0]!.entries[1]).toBe("Fix the view.");
    const heavy = Array.from({ length: 40 }, (_, index) => `${String(index)} ${"y".repeat(1_100)}`);
    const bytes = changelogHighlights({ target: changelog([["## Unreleased", heavy]]), installed: "" })!;
    expect(bytes.truncated).toBe(true);
    expect(Buffer.byteLength(bytes.releases.flatMap((release) => release.entries).join(""), "utf8")).toBeLessThanOrEqual(32 * 1024);
  });

  it("re-validates projected highlights, dropping malformed ones as a whole", () => {
    expect(projectHighlights({ releases: [{ version: "1.2.0", entries: ["Fix \u001b[31morbit\u001b[0m."] }], truncated: false }))
      .toEqual({ releases: [{ version: "1.2.0", entries: ["Fix orbit."] }], truncated: false });
    for (const broken of [null, [], { releases: "x", truncated: false }, { releases: [{ version: "v1", entries: [] }], truncated: false },
      { releases: [{ version: "1.2.0", entries: [42] }], truncated: false }, { releases: [], truncated: "no" }]) {
      expect(projectHighlights(broken)).toBeUndefined();
    }
  });
});

describe("release distance", () => {
  const changelog = ["# Changelog", "", "## Unreleased", "", "- Pending.", "",
    "## 0.30.0 — Orbit (2026-12-01)", "", "- Orbit.", "", "## 0.29.0 — Juniper (2026-11-20)", "", "- Juniper.", "",
    "## 0.28.0 — Atlas (2026-11-10)", "", "- Atlas.", ""].join("\n");

  it("counts the target's release headings newer than the installed build's version, never Unreleased", () => {
    expect(releasesNewerThan(changelog, "0.28.0")).toBe(2);
    expect(releasesNewerThan(changelog, "0.29.0")).toBe(1);
    expect(releasesNewerThan(changelog, "0.30.0")).toBe(0);
    // Older than every listed release: all of them.
    expect(releasesNewerThan(changelog, "0.1.0")).toBe(3);
    expect(releasesNewerThan(changelog, "not a version")).toBeUndefined();
  });

  it("is independent of the highlight caps", () => {
    const many = ["# Changelog", "", ...Array.from({ length: 80 }, (_, index) => [`## 1.${String(80 - index)}.0 — Release (2026-01-01)`, "",
      ...Array.from({ length: 5 }, (_unused, entry) => `- Entry ${String(entry)} of release ${String(index)}.`), ""]).flat()].join("\n");
    const highlights = changelogHighlights({ target: many, installedVersion: "1.0.0" });
    expect(highlights?.truncated).toBe(true);
    expect(highlights!.releases.length).toBeLessThan(80);
    expect(releasesNewerThan(many, "1.0.0")).toBe(80);
  });

  it("re-validates a projected distance part by part", () => {
    expect(projectBehind({ commits: 4, releases: 2 })).toEqual({ commits: 4, releases: 2 });
    expect(projectBehind({ commits: -1, releases: 2 })).toEqual({ releases: 2 });
    expect(projectBehind({ commits: "4" })).toBeUndefined();
    expect(projectBehind(null)).toBeUndefined();
  });
});

describe("status cache extras", () => {
  const homes: string[] = [];
  afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

  it("drops a malformed highlights or behind field without rejecting the cached result", async () => {
    const home = mkdtempSync(join(tmpdir(), "mono-agent-cache-"));
    homes.push(home);
    const paths = updatePaths(home);
    await ensurePrivateUpdatesDirectory(paths);
    const at = "2030-01-02T12:00:00.000Z";
    const entry: UpdateCacheEntry = {
      installKey: "install", buildKey: "build", trustKey: "trust", checkedAt: at, lastAttemptAt: at, lastError: null,
      result: {
        channel: "nightly", install: { sourceKind: "existing-checkout", packageVersion: "1.2.0", build: { state: "attested", commit: "a".repeat(40), sourceState: "clean", completedAt: at } },
        target: { channel: "nightly", ref: "main", commit: "b".repeat(40) }, relation: "behind", availability: { state: "available" },
        changes: { kind: "none" }, targetBuilt: false,
        behind: { commits: 4 }, highlights: { releases: [{ version: "unreleased", entries: ["Add orbit."] }], truncated: false },
      },
    };
    await writeUpdateStatusCache(paths, { nightly: entry });
    expect((await readUpdateStatusCache(paths)).nightly?.result).toMatchObject({ behind: { commits: 4 }, highlights: entry.result!.highlights });
    const raw = JSON.parse(await readFile(paths.statusPath, "utf8"));
    raw.entries.nightly.result.highlights = { releases: [{ version: "unreleased", entries: [{ html: "<b>" }] }], truncated: false };
    raw.entries.nightly.result.behind = { commits: -3, releases: "two" };
    await writeFile(paths.statusPath, JSON.stringify(raw), { mode: 0o600 });
    const cached = (await readUpdateStatusCache(paths)).nightly;
    expect(cached?.result).toMatchObject({ relation: "behind", targetBuilt: false });
    expect(cached?.result).not.toHaveProperty("highlights");
    expect(cached?.result).not.toHaveProperty("behind");
  });
});
