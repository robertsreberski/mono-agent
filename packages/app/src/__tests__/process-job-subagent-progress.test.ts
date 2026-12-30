import { describe, expect, it } from "vitest";
import { isProcessJobSubagentProgress } from "@mono-agent/contracts";
import { redactSubagentArgumentPreview, SubagentJobProgress } from "../process-jobs/process-job-subagent-progress.js";

describe("private subagent job progress", () => {
  it("scrubs transfer details before taking a bounded answer head or label", () => {
    const progress = new SubagentJobProgress([]);
    const stamp = "ab".repeat(32);
    progress.report({ type: "started", profile: "helper", label: JSON.stringify({ handoff: { decisions: ["private note"], from: stamp } }) });
    const saved = progress.finish(`switchStamp: ${stamp}\nReport text. ${"more ".repeat(2000)}`);
    expect(saved.answerHead).toContain("Report text.");
    expect(JSON.stringify(saved)).not.toMatch(/switchStamp|abababab|private note/u);
  });
  it("bounds retention while keeping totals, durations and exactly-once retained completions", () => {
    const progress = new SubagentJobProgress([]);
    progress.report({ type: "started", profile: "helper" });
    for (let i = 0; i < 100; i++) {
      progress.report({ type: "tool_started", id: String(i), toolName: "Read", argsSummary: "x/".repeat(500) });
      progress.report({ type: "tool_completed", id: String(i), failed: i % 2 === 0, executionMs: 12.4 });
    }
    expect(progress.report({ type: "tool_completed", id: "99", failed: true })).toBe(false);
    const snapshot = progress.snapshot();
    expect(snapshot).toMatchObject({ revision: 201, toolCalls: 100, failedCalls: 50 });
    expect(snapshot.recent).toHaveLength(50);
    expect(snapshot.recent[0]).toMatchObject({ id: "50", status: "failed", executionMs: 12 });
    expect(Buffer.byteLength(snapshot.recent[0]!.argsSummary!)).toBeLessThanOrEqual(256);
    expect(isProcessJobSubagentProgress(snapshot)).toBe(true);
    expect(JSON.stringify(snapshot).length).toBeLessThan(50_000);
  });

  it("retains a separate redacted command directory without leaking credentials", () => {
    const progress = new SubagentJobProgress(["private-token"]);
    progress.report({ type: "tool_started", id: "command", toolName: "Bash", argsSummary: "pnpm test",
      workdir: "/repo/private-token/tests" });
    expect(progress.snapshot().recent[0]).toMatchObject({ argsSummary: "pnpm test", workdir: "/repo/[REDACTED]/tests" });
    expect(isProcessJobSubagentProgress(progress.snapshot())).toBe(true);
  });

  it("redacts before retention and byte truncation, bounds Unicode, seals and clones snapshots", () => {
    const progress = new SubagentJobProgress(["a private credential"]);
    progress.report({ type: "started", profile: "😀".repeat(200), label: "token=hidden" });
    progress.report({ type: "tool_started", id: "1", toolName: "Bash", argsSummary: 'echo --password="correct horse battery staple" a private credential' });
    const answer = "Report\na private credential\nBearer forbidden\n" + "😀 ".repeat(5_000);
    const snapshot = progress.finish(answer, { costUsd: 0.0042, input: 12, output: 3, cacheRead: 2, cacheWrite: 1 });
    expect(JSON.stringify(snapshot)).not.toMatch(/private credential|correct horse|forbidden|hidden/u);
    expect(snapshot).toMatchObject({ failedCalls: 1, costUsd: 0.0042,
      usage: { input: 12, output: 3, cacheRead: 2, cacheWrite: 1 }, answerTruncated: true });
    expect(snapshot.recent[0]?.status).toBe("failed");
    expect(snapshot.answerHead).toContain("Report\n");
    expect(Buffer.byteLength(snapshot.answerHead!)).toBeLessThanOrEqual(8_000);
    expect(isProcessJobSubagentProgress(snapshot)).toBe(true);
    expect(progress.report({ type: "tool_completed", id: "1", failed: false })).toBe(false);
    expect(progress.finish("late")).toEqual(snapshot);
    (snapshot.recent as unknown[]).pop();
    expect(progress.snapshot().recent).toHaveLength(1);
  });

  it("keeps a measured zero finish cost as data", () => {
    const progress = new SubagentJobProgress([]);
    expect(progress.finish(undefined, { costUsd: 0 })).toMatchObject({ costUsd: 0 });
    expect(isProcessJobSubagentProgress(progress.snapshot())).toBe(true);
  });

  it.each([undefined, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "omits an unpriced or malformed finish cost %#",
    (costUsd) => {
      const progress = new SubagentJobProgress([]);
      expect(progress.finish(undefined, costUsd === undefined ? undefined : { costUsd })).not.toHaveProperty("costUsd");
      expect(isProcessJobSubagentProgress(progress.snapshot())).toBe(true);
    },
  );

  it.each([
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 },
    { input: -1, output: 2, cacheRead: 0, cacheWrite: 0, costUsd: 0.01 },
    { input: 0.5, output: 2, cacheRead: 0, cacheWrite: 0, costUsd: 0.01 },
    { input: Number.MAX_SAFE_INTEGER + 1, output: 2, cacheRead: 0, cacheWrite: 0, costUsd: 0.01 },
  ])("omits zero or malformed child token samples from progress %j", (usage) => {
    const snapshot = new SubagentJobProgress([]).finish(undefined, usage);
    expect(snapshot).not.toHaveProperty("usage");
    expect(isProcessJobSubagentProgress(snapshot)).toBe(true);
  });

  it("retains requested and settled route identifiers while rejecting invalid updates", () => {
    const progress = new SubagentJobProgress([]);
    expect(progress.report({ type: "route", requested: { model: "anthropic:claude-sonnet-4.5", effort: "high" } })).toBe(true);
    expect(progress.snapshot()).toMatchObject({ revision: 1, route: {
      requested: { model: "anthropic:claude-sonnet-4.5", effort: "high" },
    } });
    expect(progress.report({ type: "route", requested: { model: "anthropic:claude-sonnet-4.5", effort: "high" } })).toBe(false);
    expect(progress.snapshot().revision).toBe(1);
    expect(progress.report({ type: "route", requested: { model: "x y" } })).toBe(false);
    expect(progress.report({ type: "route", requested: { model: "x".repeat(300) } })).toBe(false);
    expect(progress.report({ type: "route", requested: { model: "valid:model", unknown: "no" } })).toBe(false);
    expect(progress.snapshot().revision).toBe(1);
    expect(progress.report({ type: "route",
      requested: { model: "anthropic:claude-sonnet-4.5", effort: "high" },
      executed: { model: "openai-codex:gpt-5.6-sol", effort: "xhigh", effectiveEffort: "max" },
      disposition: "fallback" })).toBe(true);
    expect(progress.snapshot()).toMatchObject({ revision: 2, route: {
      requested: { model: "anthropic:claude-sonnet-4.5", effort: "high" },
      executed: { model: "openai-codex:gpt-5.6-sol", effort: "xhigh", effectiveEffort: "max" },
      disposition: "fallback",
    } });
    expect(isProcessJobSubagentProgress(progress.snapshot())).toBe(true);
    progress.finish();
    expect(progress.report({ type: "route", requested: { model: "other:model" } })).toBe(false);
  });

  it("copies accepted route primitives across caller mutation and finish sealing", () => {
    const progress = new SubagentJobProgress([]);
    const event = { type: "route", requested: { model: "provider:primary", effort: "high" },
      executed: { model: "provider:fallback", effort: "xhigh", effectiveEffort: "max" },
      disposition: "fallback" } as const;
    expect(progress.report(event)).toBe(true);
    (event.requested as { model: string }).model = "provider:mutated";
    (event.executed as { model: string }).model = "provider:mutated";
    const accepted = progress.snapshot();
    expect(accepted.route).toEqual({
      requested: { model: "provider:primary", effort: "high" },
      executed: { model: "provider:fallback", effort: "xhigh", effectiveEffort: "max" },
      disposition: "fallback",
    });
    const finished = progress.finish();
    (event.requested as { effort: string }).effort = "low";
    (event.executed as { effort: string }).effort = "low";
    expect(progress.snapshot()).toEqual(finished);
  });

  it("drops secret-shaped route fields rather than presenting redaction markers as model names", () => {
    const knownRoute = "provider:private-route";
    const credentialRoute = `provider:ghp_${"g".repeat(16)}`;
    const progress = new SubagentJobProgress([knownRoute]);
    expect(progress.report({ type: "route",
      requested: { model: knownRoute, effort: "high" },
      executed: { model: credentialRoute, effort: "xhigh" },
      disposition: "fallback" })).toBe(true);
    expect(progress.snapshot().route).toEqual({
      requested: { effort: "high" },
      executed: { effort: "xhigh" },
      disposition: "fallback",
    });
    expect(JSON.stringify(progress.snapshot().route)).not.toMatch(/private-route|ghp_|\[REDACTED\]/u);

    const reversed = new SubagentJobProgress([knownRoute]);
    expect(reversed.report({ type: "route",
      requested: { model: credentialRoute, effort: "high" },
      executed: { model: knownRoute, effort: "xhigh" },
      disposition: "fallback" })).toBe(true);
    expect(JSON.stringify(reversed.snapshot().route)).not.toMatch(/private-route|ghp_|\[REDACTED\]/u);
  });

  it.each([
    "openai-codex:gpt-5.6-sol",
    "anthropic:claude-fable-5-1",
    "my-company/production-large-language-model-v2",
    "provider:my-company/production-large-language-model-v2",
  ])("retains the ordinary route identifier %s", (model) => {
    const progress = new SubagentJobProgress([]);
    expect(progress.report({ type: "route", requested: { model, effort: "high" } })).toBe(true);
    expect(progress.snapshot().route?.requested).toEqual({ model, effort: "high" });
  });

  it.each(["password", "passwd", "secret", "token", "api_key", "apikey", "authorization", "credential"])(
    "drops a route identifier beginning with the sensitive label %s",
    (label) => {
      const progress = new SubagentJobProgress([]);
      expect(progress.report({ type: "route", requested: { model: `${label}:tiny-value`, effort: "high" } })).toBe(true);
      expect(progress.snapshot().route?.requested).toEqual({ effort: "high" });
      expect(JSON.stringify(progress.snapshot().route)).not.toContain("tiny-value");
    },
  );
});

describe("argument preview redaction", () => {
  const home = "/Users/example";
  const secrets = [home, "example", "private-note", "s3cr3tvalue"];
  const redact = (value: string) => redactSubagentArgumentPreview(value, secrets, home);

  const opaque41 = `${"A".repeat(20)}/${"B".repeat(20)}`;
  it.each([
    { case: "home containing the username literal",
      value: `${home}/worktrees/mono-maintainer/mono-agent/pwa-top-blur/AGENTS.md`,
      fixtureSecrets: [home, "example"],
      expected: "~/worktrees/mono-maintainer/mono-agent/pwa-top-blur/AGENTS.md" },
    { case: "mixed-boundary repeated home literal",
      value: `${home}/pin-7421${home}X`,
      fixtureSecrets: [home, `${home}/pin-7421${home}`],
      expected: "[REDACTED]X" },
    { case: "literal overlapping the home suffix",
      value: `${home}/pin-7421`,
      fixtureSecrets: [home, "example/pin-7421"],
      expected: ["/Users", "[REDACTED]"].join("/") },
    { case: "username literal outside the home occurrence",
      value: `${home}/notes/example-todo.md`,
      fixtureSecrets: [home, "example"],
      expected: "~/notes/[REDACTED]-todo.md" },
    { case: "left overlap cancelling the home occurrence",
      value: `prefix${home}/file`,
      fixtureSecrets: [home, "example", "prefix/Users"],
      absent: "example" },
    { case: "rendering one literal assembling another",
      value: "pin-REDA7421",
      fixtureSecrets: ["REDA", "pin-7421"],
      absent: "pin-7421",
      fixtureHome: "" },
    { case: "home rendering assembling another literal",
      value: `${home}/pin-7421`,
      fixtureSecrets: [home, "example", "~/pin-7421"],
      absent: "~/pin-7421" },
    { case: "opaque run following a rendered tilde without a slash",
      value: `${home}/REMOVE${opaque41}`,
      fixtureSecrets: [home, "example", "/REMOVE", "REDA"],
      absent: opaque41 },
  ])("resolves original-byte home and literal ranges for $case", ({ value, fixtureSecrets, expected, absent, fixtureHome }) => {
    const result = redactSubagentArgumentPreview(value, fixtureSecrets, fixtureHome ?? home);
    if (expected !== undefined) expect(result).toBe(expected);
    if (absent !== undefined) expect(result).not.toContain(absent);
  });

  it("renders the exact home root as home-relative with realistic ambient secrets", () => {
    expect(redact(home)).toBe("~");
  });

  it("uses a home boundary and still scrubs literal secrets outside that prefix", () => {
    const neighboringHome = redactSubagentArgumentPreview("/rooted/x", ["/root", "root"], "/root");
    expect(neighboringHome).not.toMatch(/^~/u);
    expect(neighboringHome).not.toContain("root");
    expect(redact("/Users/example/notes/private-note-todo.md")).toBe("~/notes/[REDACTED]-todo.md");
    expect(redact("~/safe/s3cr3tvalue/file")).not.toContain("s3cr3tvalue");
  });

  it.each([
    ["bearer", "curl -H \"Authorization: Bearer b-short\" ~/a/b", "b-short"],
    ["password flag", "tool -p tiny-pass", "tiny-pass"],
    ["labelled API credential", ["api", "key=k-short"].join("_"), "k-short"],
    ["token label", "token: t-short", "t-short"],
    ["password label", "password=p-short", "p-short"],
    ["URL userinfo", "https://u:pw@host/a/b", "u:pw"],
    ["PEM", "-----BEGIN RSA PRIVATE KEY-----\nshort-body\n-----END RSA PRIVATE KEY-----", "short-body"],
    ["GitHub token", `ghp_${"g".repeat(16)}`, `ghp_${"g".repeat(16)}`],
    ["literal secret", "~/safe/s3cr3tvalue/file", "s3cr3tvalue"],
  ])("removes adversarial %s material below the generic entropy threshold", (_case, value, secret) => {
    expect(secret.length).toBeLessThan(24);
    expect(redact(value)).not.toContain(secret);
  });

  it("redacts opaque segments and long slash-bearing credential shapes", () => {
    expect(redact(`~/.cache/${"a".repeat(32)}/file`)).not.toContain("a".repeat(32));
    const slashBearing = `${"A".repeat(20)}/${"B".repeat(23)}`;
    expect(redact(slashBearing)).toBe("[REDACTED]");
  });

  it.each([
    ["parentheses", "(", ")"],
    ["brackets", "[", "]"],
    ["commas", ",", ","],
    ["equals", "=", "="],
    ["quotes", "\"", "\""],
  ])("redacts a 40+ slash-bearing opaque run at %s boundaries", (_case, before, after) => {
    const opaque = `${"A".repeat(20)}/${"B".repeat(20)}`;
    expect(opaque).toHaveLength(41);
    expect(redact(`${before}${opaque}${after}`)).not.toContain(opaque);
  });

  it("does not let a named recognizer reintroduce a marker containing a known literal", () => {
    expect(redactSubagentArgumentPreview("password=tiny-pass", ["REDA"], "")).not.toContain("REDA");
  });

  it("redacts userinfo after an arbitrarily long custom URL scheme", () => {
    const value = `${"a".repeat(65)}://user:pw@host`;
    expect(redact(value)).not.toContain("user:pw@");
  });

  it("preserves an ordinary path whose slash-free segments stay below the opaque-run limit", () => {
    const path = "~/worktrees/mono-maintainer/mono-agent/pwa-top-blur/AGENTS.md";
    expect(redact(path)).toBe(path);
  });

  it("keeps an emoji-laden retained preview within the contract byte bound", () => {
    const progress = new SubagentJobProgress([]);
    progress.report({ type: "tool_started", id: "emoji", toolName: "Read", argsSummary: `~/worktrees/${"😀/".repeat(200)}AGENTS.md` });
    const snapshot = progress.snapshot();
    expect(Buffer.byteLength(snapshot.recent[0]!.argsSummary!)).toBeLessThanOrEqual(256);
    expect(isProcessJobSubagentProgress(snapshot)).toBe(true);
  });
});

it("preserves ordinary auth-like prose in progress answer excerpts", () => {
  const progress = new SubagentJobProgress([]);
  const answer = "digest verification, token thresholds, basic setup, bearer of bad news";
  expect(progress.finish(answer)?.answerHead).toBe(answer);
});

it("scrubs auth and URL credentials before retaining a native v1 command summary", () => {
  const progress = new SubagentJobProgress([]);
  progress.report({ type: "tool_started", id: "command", toolName: "Bash",
    argsSummary: "curl -H 'Authorization: Basic hidden' 'https://guest:hidden@example.test/map?key=hidden'" });
  const recent = progress.snapshot().recent;
  expect(recent[0]?.argsSummary).toContain("curl");
  expect(JSON.stringify(recent)).not.toMatch(/hidden|guest/u);
});
