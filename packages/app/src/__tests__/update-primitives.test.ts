import { describe, expect, it } from "vitest";

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runBoundedProcess, terminateActiveProcessGroups } from "../service/update/bounded-process.js";
import { createGitRunner, gitChildEnvironment } from "../service/update/git.js";

import { extractChangelogSection } from "../service/update/changelog-section.js";
import { compareSemver, isExactSemver } from "../service/update/semver.js";
import { sanitizeUntrustedText } from "../service/update/untrusted-text.js";
import { DEFAULT_TRUSTED_UPSTREAMS, githubRepositoryOf, isSupportedRemote, matchTrustedRemote } from "../service/update/upstream.js";

describe("update primitives", () => {
  it("matches origins structurally and approves the trusted entry, not the raw origin", () => {
    const https = DEFAULT_TRUSTED_UPSTREAMS[0];
    const scp = DEFAULT_TRUSTED_UPSTREAMS[1];
    expect(matchTrustedRemote("https://github.com/RobertSreberski/Mono-Agent", DEFAULT_TRUSTED_UPSTREAMS)?.url).toBe(https);
    expect(matchTrustedRemote("https://github.com/robertsreberski/mono-agent.git", DEFAULT_TRUSTED_UPSTREAMS))
      .toEqual({ url: https, transport: "https", publicDefault: true });
    expect(matchTrustedRemote("git@github.com:robertsreberski/mono-agent", DEFAULT_TRUSTED_UPSTREAMS)?.url).toBe(scp);
    expect(matchTrustedRemote("ssh://git@github.com:22/robertsreberski/mono-agent.git", DEFAULT_TRUSTED_UPSTREAMS)?.transport).toBe("ssh");
    for (const remote of [
      "https://github.com/someone-else/mono-agent.git",
      "https://token:x@github.com/robertsreberski/mono-agent.git",
      "https://user@github.com/robertsreberski/mono-agent.git",
      "https://github.com.example.invalid/robertsreberski/mono-agent.git",
      "https://github.com/robertsreberski/mono-agent%2Egit",
      "https://github.com/robertsreberski/mono-agent%zz",
      "https://github.com/robertsreberski/../robertsreberski/mono-agent.git",
      "https://github.com//robertsreberski/mono-agent.git",
      "-oProxyCommand=evil",
      "http://github.com/robertsreberski/mono-agent.git",
      "ext::sh -c evil",
      "",
    ]) expect(matchTrustedRemote(remote, DEFAULT_TRUSTED_UPSTREAMS)).toBeUndefined();
  });

  it("applies case and .git aliases only to github.com and keeps local paths literal", () => {
    const team = ["https://git.example.invalid/Team/Repo.git"];
    expect(matchTrustedRemote("https://git.example.invalid/Team/Repo.git", team)?.url).toBe(team[0]);
    expect(matchTrustedRemote("https://GIT.example.invalid/Team/Repo.git", team)?.url).toBe(team[0]);
    expect(matchTrustedRemote("https://git.example.invalid/team/repo.git", team)).toBeUndefined();
    expect(matchTrustedRemote("https://git.example.invalid/Team/Repo", team)).toBeUndefined();
    const scp = ["git@git.example.invalid:srv/repo.git"];
    expect(matchTrustedRemote("git@git.example.invalid:/srv/repo.git", scp)).toBeUndefined();
    expect(matchTrustedRemote("ssh://git@git.example.invalid/srv/repo.git", scp)).toBeUndefined();
    const local = ["/home/example/upstream.git"];
    expect(matchTrustedRemote("/home/example/upstream", local)).toBeUndefined();
    expect(matchTrustedRemote("/home/example/Upstream.git", local)).toBeUndefined();
    expect(matchTrustedRemote("file:///home/example/upstream.git", local)).toEqual({ url: local[0], transport: "file", publicDefault: false });
    expect(isSupportedRemote("https://example.invalid/a%zz")).toBe(false);
    expect(githubRepositoryOf(DEFAULT_TRUSTED_UPSTREAMS)).toBe("robertsreberski/mono-agent");
    expect(githubRepositoryOf(local)).toBeUndefined();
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

  it("keeps the transport allowlist closed even when the checkout enables a protocol", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "mono-agent-proto-")));
    try {
      execFileSync("/usr/bin/git", ["init", "-q", root], { env: { PATH: "/usr/bin:/bin", HOME: root } });
      for (const [key, value] of [["protocol.ext.allow", "always"], ["protocol.file.allow", "always"], ["protocol.allow", "always"]]) {
        execFileSync("/usr/bin/git", ["-C", root, "config", key!, value!], { env: { PATH: "/usr/bin:/bin", HOME: root } });
      }
      const git = createGitRunner("/usr/bin/git", gitChildEnvironment({}, root));
      const ext = await git(["ls-remote", "ext::sh -c true"], { cwd: root, transport: { kind: "https", disableCredentials: true } });
      expect(ext.code).not.toBe(0);
      expect(ext.stderr).toMatch(/transport 'ext' not allowed/u);
      const file = await git(["ls-remote", `file://${root}`], { cwd: root, transport: { kind: "https", disableCredentials: true } });
      expect(file.stderr).toMatch(/transport 'file' not allowed/u);
      const local = await git(["ls-remote", `file://${root}`], { cwd: root });
      expect(local.stderr).toMatch(/transport 'file' not allowed/u);
      expect((await git(["ls-remote", `file://${root}`], { cwd: root, transport: { kind: "file", disableCredentials: false } })).code).toBe(0);
      // A local-path upstream is the `file` transport too.
      expect((await git(["ls-remote", root], { cwd: root, transport: { kind: "file", disableCredentials: false } })).code).toBe(0);
      expect((await git(["ls-remote", root], { cwd: root, transport: { kind: "https", disableCredentials: true } })).code).not.toBe(0);
      // An arbitrary, unlisted remote-helper name the checkout enables stays closed.
      execFileSync("/usr/bin/git", ["-C", root, "config", "protocol.examplehelper.allow", "always"], { env: { PATH: "/usr/bin:/bin", HOME: root } });
      const helper = await git(["ls-remote", "examplehelper::anything"], { cwd: root, transport: { kind: "https", disableCredentials: true } });
      expect(helper.code).not.toBe(0);
      expect(helper.stderr).toMatch(/transport 'examplehelper' not allowed/u);
      // Local commands still work with an empty allowlist.
      expect((await git(["rev-parse", "--git-dir"], { cwd: root })).code).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("kills the whole process group on deadline, overflow and cancellation", async () => {
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const descendantOf = async (run: (script: string) => Promise<unknown>): Promise<number> => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "mono-agent-group-")));
      try {
        const pidFile = join(root, "pid");
        await run(`/bin/sleep 30 </dev/null >/dev/null 2>&1 & echo $! > ${pidFile}; /bin/sleep 30`);
        const pid = Number(readFileSync(pidFile, "utf8").trim());
        expect(Number.isInteger(pid) && pid > 0).toBe(true);
        return pid;
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };
    const timed = await descendantOf(async (script) => {
      const result = await runBoundedProcess("/bin/sh", ["-c", script], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 300, maxOutputBytes: 1024 });
      expect(result.timedOut).toBe(true);
    });
    const controller = new AbortController();
    const cancelled = await descendantOf(async (script) => {
      setTimeout(() => controller.abort(), 300);
      const result = await runBoundedProcess("/bin/sh", ["-c", script], {
        env: { PATH: "/usr/bin:/bin" }, timeoutMs: 10_000, maxOutputBytes: 1024, signal: controller.signal,
      });
      expect(result.code).toBe(130);
    });
    const flooded = await descendantOf(async (script) => {
      const result = await runBoundedProcess("/bin/sh", ["-c", `${script.replace("; /bin/sleep 30", "")}; sleep 0.2; /usr/bin/yes`], {
        env: { PATH: "/usr/bin:/bin" }, timeoutMs: 10_000, maxOutputBytes: 1024,
      });
      expect(result.truncated).toBe(true);
    });
    // A same-group helper with redirected stdio that outlives a leader which exits normally.
    const outlived = await descendantOf(async (script) => {
      const result = await runBoundedProcess("/bin/sh", ["-c", script.replace("; /bin/sleep 30", "")], {
        env: { PATH: "/usr/bin:/bin" }, timeoutMs: 10_000, maxOutputBytes: 1024,
      });
      expect(result).toMatchObject({ code: 0, timedOut: false });
    });
    await expect.poll(() => alive(outlived), { timeout: 500 }).toBe(false);
    for (const pid of [timed, cancelled, flooded]) await expect.poll(() => alive(pid), { timeout: 2_000 }).toBe(false);
    expect(process.listeners("exit")).toContain(terminateActiveProcessGroups);
    const pre = new AbortController();
    pre.abort();
    expect((await runBoundedProcess("/bin/sleep", ["5"], { env: {}, timeoutMs: 10_000, maxOutputBytes: 10, signal: pre.signal })).code).toBe(130);
  });

  it("settles by its deadline even when a descendant keeps the pipe open", async () => {
    const started = Date.now();
    const held = await runBoundedProcess("/bin/sh", ["-c", "sleep 3 & echo ready"], {
      env: { PATH: "/usr/bin:/bin" }, timeoutMs: 10_000, maxOutputBytes: 1024,
    });
    expect(held).toMatchObject({ code: 0, stdout: "ready\n", timedOut: false });
    expect(Date.now() - started).toBeLessThan(2_900);
    const slow = await runBoundedProcess("/bin/sleep", ["3"], { env: {}, timeoutMs: 200, maxOutputBytes: 1024 });
    expect(slow.timedOut).toBe(true);
    const flood = await runBoundedProcess("/usr/bin/yes", [], { env: {}, timeoutMs: 5_000, maxOutputBytes: 1024 });
    expect(flood).toMatchObject({ truncated: true });
    expect(flood.stdout.length).toBe(1024);
  });
});
