import { describe, expect, it } from "vitest";

import { extractChangelogSection } from "../service/update/changelog-section.js";
import { compareSemver, isExactSemver } from "../service/update/semver.js";
import { sanitizeUntrustedText } from "../service/update/untrusted-text.js";
import { DEFAULT_TRUSTED_UPSTREAMS, githubRepositoryOf, isTrustedRemote, normalizeRemoteUrl } from "../service/update/upstream.js";

describe("update primitives", () => {
  it("matches only the trusted upstream remotes", () => {
    for (const remote of [
      "https://github.com/robertsreberski/mono-agent.git",
      "https://github.com/RobertSreberski/mono-agent",
      "git@github.com:robertsreberski/mono-agent.git",
      "ssh://git@github.com/robertsreberski/mono-agent",
    ]) expect(isTrustedRemote(remote, DEFAULT_TRUSTED_UPSTREAMS)).toBe(true);
    for (const remote of [
      "https://github.com/someone-else/mono-agent.git",
      "https://token:x@github.com/robertsreberski/mono-agent.git",
      "https://github.com.example.invalid/robertsreberski/mono-agent.git",
      "-oProxyCommand=evil",
      "http://github.com/robertsreberski/mono-agent.git",
    ]) expect(isTrustedRemote(remote, DEFAULT_TRUSTED_UPSTREAMS)).toBe(false);
    expect(normalizeRemoteUrl("/home/morgan/upstream.git")).toBe("file:///home/morgan/upstream");
    expect(githubRepositoryOf(DEFAULT_TRUSTED_UPSTREAMS)).toBe("robertsreberski/mono-agent");
    expect(githubRepositoryOf(["/home/morgan/upstream.git"])).toBeUndefined();
  });

  it("compares exact SemVer, including prereleases", () => {
    expect(isExactSemver("0.27.1")).toBe(true);
    expect(isExactSemver("v0.27.1")).toBe(false);
    expect(isExactSemver("^0.27.1")).toBe(false);
    expect(compareSemver("0.27.1", "0.28.0")).toBeLessThan(0);
    expect(compareSemver("0.28.0", "0.28.0")).toBe(0);
    expect(compareSemver("1.0.0-rc.1", "1.0.0")).toBeLessThan(0);
    expect(compareSemver("1.0.0-rc.10", "1.0.0-rc.2")).toBeGreaterThan(0);
    expect(compareSemver("0.10.0", "0.9.9")).toBeGreaterThan(0);
  });

  it("extracts one released changelog section", () => {
    const text = "# Changelog\n\n## Unreleased\n\n- next\n\n## 0.28.0 — Title (2026-11-27)\n\n- a\n- b\n\n## 0.27.1 — Old (2026-11-16)\n\n- c\n";
    expect(extractChangelogSection(text, "0.28.0")).toBe("- a\n- b");
    expect(extractChangelogSection(text, "0.27.1")).toBe("- c");
    expect(extractChangelogSection(text, "0.26.0")).toBeUndefined();
  });

  it("sanitizes untrusted text with byte caps", () => {
    expect(sanitizeUntrustedText("a\u001b]8;;https://x\u0007link\u001b]8;;\u0007\tb\u0000c", { maxBytes: 100, multiline: false }))
      .toEqual({ text: "alink bc", truncated: false });
    expect(sanitizeUntrustedText("line\r\nnext\n\n\n\nend", { maxBytes: 100, multiline: true }).text).toBe("line\nnext\n\nend");
    const capped = sanitizeUntrustedText("é".repeat(10), { maxBytes: 5, multiline: false });
    expect(capped).toEqual({ text: "éé", truncated: true });
  });
});
