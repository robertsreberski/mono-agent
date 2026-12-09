import { describe, expect, it } from "vitest";

import { scrubRunnerLogMessage } from "../service/update/apply-runner-log.js";
import { stepTimer } from "../service/update/apply-runner.js";

interface Entry { readonly label: string; readonly pid: number | undefined }
interface Snapshot { readonly mono: readonly Entry[]; readonly other: readonly string[]; readonly launchAgents: readonly string[]; readonly stateRoot: readonly string[] }
interface EvidenceModule {
  isMonoAgentNamespaceLabel(label: string): boolean;
  parseLaunchctlList(stdout: string): Entry[];
  labelEvidence(entries: readonly Entry[], allowlist: readonly string[]): { mono: Entry[]; other: string[] };
  compareEvidence(before: Snapshot, after: Snapshot): { problems: string[]; informational: { otherLabelsAdded: number; otherLabelsRemoved: number } };
  summarizeEvidence(snap: Snapshot): unknown;
  isPidComparedLabel(label: string): boolean;
  outagesFromProbes(probes: readonly Probe[]): Outage[];
  classifyOutages(outages: readonly Outage[], input: {
    launchBoundaryAt?: string; helperStatuses?: readonly { phase: string; updatedAt?: string }[]; helperRunning?: readonly { at: string }[]; slackMs?: number;
  }): (Outage & { explanation: string })[];
  boundedTail(text: string, scrub: (line: string) => string, maxLines?: number, maxBytes?: number): string[];
  printExcerpt(stdout: string): Record<string, unknown>;
  scrubJson(value: unknown, scrub: (line: string) => string): unknown;
}
interface Probe { readonly at: string; readonly ok: boolean; readonly pid?: number }
interface Outage { readonly lastSuccessAt: string; readonly firstFailureAt: string; readonly firstSuccessAt?: string; readonly pidBefore?: number; readonly pidAfter?: number }

const evidence = async (): Promise<EvidenceModule> =>
  await import(new URL("../../scripts/fixture-harness-evidence.mjs", import.meta.url).href) as EvidenceModule;

const LIST = [
  "PID\tStatus\tLabel",
  "4101\t0\tcom.mono-agent.example-0123abcd",
  "-\t0\tcom.mono-agent-maintenance.example-0123abcd",
  "4102\t0\tcom.mono-agent-web",
  "-\t0\tcom.mono-agent-web-maintenance",
  "-\t0\tcom.mono-agent-web.fixture-0123456789abcdef",
  "999\t0\tcom.example.transient",
  "",
].join("\n");

function snap(
  list: string,
  allow: readonly string[] = ["com.mono-agent-web.fixture-0123456789abcdef"],
  files: { readonly launchAgents?: readonly string[]; readonly stateRoot?: readonly string[] } = {},
): Promise<Snapshot> {
  return evidence().then((module) => ({
    ...module.labelEvidence(module.parseLaunchctlList(list), allow),
    launchAgents: files.launchAgents ?? ["com.mono-agent.example-0123abcd.plist\t100\t1"],
    stateRoot: files.stateRoot ?? ["logs\tdir"],
  }));
}

describe("harness evidence", () => {
  it("classifies only the mono-agent namespaces as strict", async () => {
    const module = await evidence();
    expect(["com.mono-agent.example-0123abcd", "com.mono-agent-maintenance.example-0123abcd", "com.mono-agent-web",
      "com.mono-agent-web-maintenance", "com.mono-agent-update"].every((label) => module.isMonoAgentNamespaceLabel(label))).toBe(true);
    expect(module.isMonoAgentNamespaceLabel("com.example.transient")).toBe(false);
    expect(module.isMonoAgentNamespaceLabel("com.mono-agent-web.fixture-0123456789abcdef")).toBe(false);
    const before = await snap(LIST);
    expect(before.mono.map((entry) => entry.label)).not.toContain("com.mono-agent-web.fixture-0123456789abcdef");
    expect(before.other).toEqual(["com.example.transient"]);
  });

  it("ignores drift of unrelated labels but fails on namespace label or main/console PID changes", async () => {
    const module = await evidence();
    const before = await snap(LIST);
    const drift = await snap(LIST.replace("999\t0\tcom.example.transient", "1000\t0\tcom.example.other"));
    expect(module.compareEvidence(before, drift)).toEqual({ problems: [], informational: { otherLabelsAdded: 1, otherLabelsRemoved: 1 } });
    // A calendar helper without a PID before may start without failing the run.
    const helperRan = await snap(LIST.replace("-\t0\tcom.mono-agent-maintenance.example-0123abcd", "4200\t0\tcom.mono-agent-maintenance.example-0123abcd"));
    expect(module.compareEvidence(before, helperRan).problems).toEqual([]);
    // A helper running at the before-snapshot that finishes (or reruns) is presence-only too (run 2).
    const helperBusy = await snap(LIST.replace("-\t0\tcom.mono-agent-maintenance.example-0123abcd", "4200\t0\tcom.mono-agent-maintenance.example-0123abcd"));
    expect(module.compareEvidence(helperBusy, before).problems).toEqual([]);
    expect(module.compareEvidence(helperBusy, await snap(LIST.replace("-\t0\tcom.mono-agent-maintenance.example-0123abcd", "4999\t0\tcom.mono-agent-maintenance.example-0123abcd"))).problems).toEqual([]);
    expect(module.isPidComparedLabel("com.mono-agent-update")).toBe(false);
    expect(module.isPidComparedLabel("com.mono-agent-web-maintenance")).toBe(false);
    const restarted = await snap(LIST.replace("4101\t0\tcom.mono-agent.example", "4300\t0\tcom.mono-agent.example"));
    expect(module.compareEvidence(before, restarted).problems).toEqual(["mono-agent namespace labels: 1 changed PID"]);
    const consoleRestarted = await snap(LIST.replace("4102\t0\tcom.mono-agent-web\n", "4400\t0\tcom.mono-agent-web\n"));
    expect(module.compareEvidence(before, consoleRestarted).problems).toEqual(["mono-agent namespace labels: 1 changed PID"]);
    const unloaded = await snap(LIST.replace("4102\t0\tcom.mono-agent-web\n", ""));
    expect(module.compareEvidence(before, unloaded).problems).toEqual(["mono-agent namespace labels: 0 added, 1 removed"]);
    // A stopped main agent that became running is a change too (none → PID).
    const stoppedBefore = await snap(LIST.replace("4101\t0\tcom.mono-agent.example", "-\t0\tcom.mono-agent.example"));
    expect(module.compareEvidence(stoppedBefore, before).problems).toEqual(["mono-agent namespace labels: 1 changed PID"]);
  });

  it("fails on any added, removed or changed real LaunchAgents entry or top-level state entry", async () => {
    const module = await evidence();
    const before = await snap(LIST);
    const cases: readonly [Parameters<typeof snap>[2], string][] = [
      [{ launchAgents: ["com.mono-agent.example-0123abcd.plist\t100\t1", "com.example.added.plist\t10\t2"] }, "real LaunchAgents entries: 1 added/changed, 0 removed/changed"],
      [{ launchAgents: [] }, "real LaunchAgents entries: 0 added/changed, 1 removed/changed"],
      [{ launchAgents: ["com.mono-agent.example-0123abcd.plist\t100\t2"] }, "real LaunchAgents entries: 1 added/changed, 1 removed/changed"],
      [{ stateRoot: ["logs\tdir", "updates\tdir"] }, "real ~/.mono-agent top-level entries: 1 added/changed, 0 removed/changed"],
      [{ stateRoot: ["logs\tfile"] }, "real ~/.mono-agent top-level entries: 1 added/changed, 1 removed/changed"],
    ];
    for (const [files, problem] of cases) {
      expect(module.compareEvidence(before, await snap(LIST, undefined, files)).problems).toEqual([problem]);
    }
  });

  it("keeps calendar-helper PIDs and the running count out of the strict digest (run 1: 20 → 18 running)", async () => {
    const module = await evidence();
    type Summary = { strict: { monoAgentNamespaceLabels: { digest: string; pidCompared: number } }; informational: { monoAgentNamespaceRunningInclHelpers: number } };
    const before = module.summarizeEvidence(await snap(LIST)) as Summary;
    const helperRan = module.summarizeEvidence(await snap(LIST.replace("-\t0\tcom.mono-agent-maintenance.example-0123abcd", "4200\t0\tcom.mono-agent-maintenance.example-0123abcd"))) as Summary;
    expect(helperRan.strict).toEqual(before.strict);
    expect(helperRan.informational.monoAgentNamespaceRunningInclHelpers).toBe(before.informational.monoAgentNamespaceRunningInclHelpers + 1);
    const restarted = module.summarizeEvidence(await snap(LIST.replace("4101\t0\tcom.mono-agent.example", "4300\t0\tcom.mono-agent.example"))) as Summary;
    expect(restarted.strict.monoAgentNamespaceLabels.digest).not.toBe(before.strict.monoAgentNamespaceLabels.digest);
    expect(before.strict.monoAgentNamespaceLabels.pidCompared).toBeGreaterThan(0);
  });

  it("prints counts and digests only", async () => {
    const module = await evidence();
    const text = JSON.stringify(module.summarizeEvidence(await snap(LIST)));
    expect(text).not.toContain("example");
    expect(text).not.toContain("logs");
  });

  it("finds every outage and explains each one (replacement, helper pass) or flags it", async () => {
    const module = await evidence();
    const t = (seconds: number): string => new Date(Date.UTC(2026, 10, 28, 23, 22, 0) + seconds * 1_000).toISOString();
    // Shape of run 2: a helper pass ~46 s after start, then the replacement.
    const probes: Probe[] = [
      { at: t(0), ok: true, pid: 100 }, { at: t(41), ok: true, pid: 100 }, { at: t(41.5), ok: false }, { at: t(51), ok: true, pid: 200 },
      { at: t(78), ok: true, pid: 200 }, { at: t(79), ok: false }, { at: t(89), ok: true, pid: 300 }, { at: t(95), ok: false },
    ];
    const outages = module.outagesFromProbes(probes);
    expect(outages).toEqual([
      { lastSuccessAt: t(41), pidBefore: 100, firstFailureAt: t(41.5), firstSuccessAt: t(51), pidAfter: 200, downtimeMs: 9_500 },
      { lastSuccessAt: t(78), pidBefore: 200, firstFailureAt: t(79), firstSuccessAt: t(89), pidAfter: 300, downtimeMs: 10_000 },
      { lastSuccessAt: t(89), pidBefore: 300, firstFailureAt: t(95) },
    ]);
    const classified = module.classifyOutages(outages, {
      launchBoundaryAt: t(79.2),
      helperStatuses: [{ phase: "stopping", updatedAt: t(41.4) }, { phase: "complete", updatedAt: t(50) }],
      helperRunning: [{ at: t(40) }, { at: t(45) }],
    });
    expect(classified.map((outage) => outage.explanation)).toEqual(["web-maintenance-pass", "replacement", "unexplained"]);
    // Without helper evidence the first outage is unexplained.
    expect(module.classifyOutages(outages.slice(0, 1), { launchBoundaryAt: t(79.2) })[0]?.explanation).toBe("unexplained");
  });

  it("keeps bounded, scrubbed log tails, status JSON and launchctl excerpts", async () => {
    const module = await evidence();
    const log = Array.from({ length: 100 }, (_, index) => `line ${String(index)} /home/example/.mono-agent/web/logs/web.out.log token=s3cr3t`).join("\n");
    const tail = module.boundedTail(log, scrubRunnerLogMessage, 40, 1_024);
    expect(tail.length).toBeLessThanOrEqual(40);
    expect(tail.at(-1)).toBe("line 99 <path> token=<redacted>");
    expect(Buffer.byteLength(tail.join("\n"))).toBeLessThanOrEqual(1_024);
    expect(JSON.stringify(module.scrubJson({
      state: "failed", detail: "could not stop /home/example/.mono-agent/web/logs: Bearer abc.def", apiKey: "k-123", nested: [{ token: "x" }],
    }, scrubRunnerLogMessage))).toBe(JSON.stringify({ state: "failed", detail: "could not stop <path> Bearer <redacted>", apiKey: "<redacted>", nested: [{ token: "<redacted>" }] }));
    expect(module.printExcerpt("\tpath = /home/example/x\n\tstate = not running\n\truns = 3\n\tlast exit code = 0\n"))
      .toEqual({ state: "not running", lastExit: "0", runs: 3 });
  });
});

describe("runner log is path- and secret-free by construction", () => {
  const ABSOLUTE_PATH = /(?:\/[A-Za-z0-9._~-]+){2,}/u;
  it.each([
    "The updater runner entry is outside its canonical managed runtime closure: /private/tmp/mono-agent-fixture-abc/.mono-agent/runtimes/agent-app/x",
    "Managed runtime file /home/example/.mono-agent/runtimes/agent-app/0.0.0/x/node_modules/@mono-agent/app/dist/cli.js is unsafe.",
    "Update apply journal is not owned by the current user: ~/.mono-agent/updates/apply-journal.json",
    "request failed: authorization: Bearer abc.def token=s3cr3t api_key=k password: p",
    "the web lifecycle failed after the replacement may have started (exit 1); the previous worker was not restored",
  ])("scrubs %s", (message) => {
    const line = scrubRunnerLogMessage(message);
    expect(line).not.toMatch(ABSOLUTE_PATH);
    expect(line).not.toMatch(/s3cr3t|abc\.def|\bk\b|: p$/u);
    expect(line.length).toBeLessThanOrEqual(512);
  });

  it("emits step timings without paths", () => {
    const lines: string[] = [];
    let now = 0;
    const mark = stepTimer((line) => { lines.push(line); }, () => (now += 125));
    mark("web-inspected");
    mark("web-lifecycle:runtime-ready");
    expect(lines).toEqual(["step web-inspected +125ms (125ms)", "step web-lifecycle:runtime-ready +125ms (250ms)"]);
  });
});
