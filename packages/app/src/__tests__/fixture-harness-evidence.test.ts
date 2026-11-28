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
  downtimeFromProbes(probes: readonly { at: string; ok: boolean; pid?: number }[]): Record<string, unknown>;
}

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

function snap(list: string, allow: readonly string[] = ["com.mono-agent-web.fixture-0123456789abcdef"]): Promise<Snapshot> {
  return evidence().then((module) => ({
    ...module.labelEvidence(module.parseLaunchctlList(list), allow),
    launchAgents: ["com.mono-agent.example-0123abcd.plist\t100\t1"],
    stateRoot: ["logs\tdir"],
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

  it("ignores drift of unrelated labels but fails on namespace label or PID changes", async () => {
    const module = await evidence();
    const before = await snap(LIST);
    const drift = await snap(LIST.replace("999\t0\tcom.example.transient", "1000\t0\tcom.example.other"));
    expect(module.compareEvidence(before, drift)).toEqual({ problems: [], informational: { otherLabelsAdded: 1, otherLabelsRemoved: 1 } });
    // A calendar helper without a PID before may start without failing the run.
    const helperRan = await snap(LIST.replace("-\t0\tcom.mono-agent-maintenance.example-0123abcd", "4200\t0\tcom.mono-agent-maintenance.example-0123abcd"));
    expect(module.compareEvidence(before, helperRan).problems).toEqual([]);
    const restarted = await snap(LIST.replace("4101\t0\tcom.mono-agent.example", "4300\t0\tcom.mono-agent.example"));
    expect(module.compareEvidence(before, restarted).problems).toEqual(["mono-agent namespace labels: 1 changed PID"]);
    const unloaded = await snap(LIST.replace("4102\t0\tcom.mono-agent-web\n", ""));
    expect(module.compareEvidence(before, unloaded).problems).toEqual(["mono-agent namespace labels: 0 added, 1 removed"]);
  });

  it("prints counts and digests only", async () => {
    const module = await evidence();
    const text = JSON.stringify(module.summarizeEvidence(await snap(LIST)));
    expect(text).not.toContain("example");
    expect(text).not.toContain("logs");
  });

  it("derives console downtime from ordered probes", async () => {
    const module = await evidence();
    expect(module.downtimeFromProbes([
      { at: "2026-01-01T00:00:00.000Z", ok: true },
      { at: "2026-01-01T00:00:00.250Z", ok: false },
      { at: "2026-01-01T00:00:00.500Z", ok: false },
      { at: "2026-01-01T00:00:03.250Z", ok: true, pid: 4300 },
    ])).toEqual({
      probes: 4,
      lastSuccessBeforeFailureAt: "2026-01-01T00:00:00.000Z",
      firstFailureAt: "2026-01-01T00:00:00.250Z",
      firstSuccessAfterFailureAt: "2026-01-01T00:00:03.250Z",
      pidAtFirstSuccessAfterFailure: 4300,
      downtimeMs: 3000,
    });
    expect(module.downtimeFromProbes([{ at: "2026-01-01T00:00:00.000Z", ok: true }]).firstFailureAt).toBeUndefined();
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
