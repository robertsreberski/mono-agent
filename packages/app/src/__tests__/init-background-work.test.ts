import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadMonoAgentConfig } from "@mono-agent/config";
import type { SandboxEngine } from "@mono-agent/turn/host/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseCliArgs } from "../cli/cli-args.js";
import { shouldRunInitWizard } from "../cli/commands/cli-init-command.js";
import { validateMonoAgentFolder } from "../doctor/doctor.js";
import { loadProcessJobsSettings } from "../process-jobs/process-jobs-config.js";
import { BACKGROUND_WORK_UNSAFE_WARNING, type BackgroundWorkChoices } from "../setup/background-work.js";
import { runFlagsInit } from "../setup/flags-init.js";
import { initMonoAgentFolder } from "../setup/init.js";
import { composeWizardPlan, defaultAnswers } from "../setup/wizard/answers.js";
import { answersFromCli } from "../setup/wizard/from-flags.js";
import { persistentSubagentsEnabled } from "../subagents/subagent-instances.js";

const { setupManagedSrt, checkSandboxRuntime } = vi.hoisted(() => ({ setupManagedSrt: vi.fn(), checkSandboxRuntime: vi.fn() }));
vi.mock("../service/sandbox/sandbox-manager.js", async (original) => ({
  ...await original<typeof import("../service/sandbox/sandbox-manager.js")>(),
  setupManagedSrt,
  checkSandboxRuntime,
}));

const sandboxEngine: SandboxEngine = {
  id: "fake-srt",
  isAvailable: async () => true,
  async prepareCommand() { throw new Error("not used in validation"); },
};
const initEnv = () => ({ shellEnv: {}, dotenvEnv: {}, dotenvPath: join(cwd, ".env") });
const ctx = { dirBasename: "workshop", skillsRootExists: false };
const model = "ollama:sample-model";
let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "mono-agent-background-init-"));
});
afterEach(async () => {
  setupManagedSrt.mockReset();
  checkSandboxRuntime.mockReset();
  vi.restoreAllMocks();
  await rm(cwd, { recursive: true, force: true });
});

const cases = [
  { label: "protected jobs and persistent children", work: { shellJobs: true, subagents: "persistent" }, allowed: ["Read", "Bash", "Exec", "Agent", "AgentManage"], sandbox: "native", jobs: true, persistent: true, unsafe: false },
  { label: "unsafe jobs and persistent children", work: { shellJobs: true, subagents: "persistent", unsafeWithoutSrt: true }, allowed: ["Read", "Bash", "Exec", "Agent", "AgentManage"], sandbox: "off", jobs: true, persistent: true, unsafe: true },
  { label: "one-off subagents only", work: { shellJobs: false, subagents: "stateless" }, allowed: ["Read", "Agent"], sandbox: undefined, jobs: false, persistent: false, unsafe: false },
  { label: "no background work", work: undefined, allowed: ["Read"], sandbox: undefined, jobs: false, persistent: false, unsafe: false },
] as const satisfies readonly { readonly work: BackgroundWorkChoices | undefined; readonly label: string; readonly allowed: readonly string[]; readonly sandbox: string | undefined; readonly jobs: boolean; readonly persistent: boolean; readonly unsafe: boolean }[];

it.skipIf(process.platform === "win32").each(cases)("scaffolds and validates $label", async (testCase) => {
  const { configPath, plan } = await initMonoAgentFolder({ dir: cwd, answers: defaultAnswers({
    model, allowedTools: ["Read"], ...(testCase.work === undefined ? {} : { backgroundWork: testCase.work }),
  }) });
  const report = await validateMonoAgentFolder({ cwd, configPath, env: {}, sandboxEngine, liveness: false, allowFilesystemWrites: false });
  expect(report.sections.filter(({ status }) => status === "error")).toEqual([]);
  expect(report.sections.find(({ id }) => id === "sandbox")?.status).toBe(testCase.sandbox === "native" ? "ok" : "disabled");
  const jobs = report.sections.find(({ id }) => id === "process-jobs");
  expect(jobs?.status).toBe(testCase.jobs ? "ok" : "disabled");
  expect(jobs?.details.join("\n").includes("Background subagents: configured")).toBe(testCase.persistent);
  expect(jobs?.details.join("\n").includes("operator secret are model-accessible")).toBe(testCase.unsafe);
  const config = await loadMonoAgentConfig({ cwd, jsonPath: configPath });
  expect(config.tools.allowedTools).toEqual(testCase.allowed);
  expect(config.sandbox?.mode).toBe(testCase.sandbox);
  expect(config.subagents?.enabled === true).toBe(testCase.work !== undefined);
  expect(persistentSubagentsEnabled(config)).toBe(testCase.persistent);
  expect(await loadProcessJobsSettings({ cwd, configPath, env: {} })).toMatchObject({ enabled: testCase.jobs, unsafeAllowUnprotectedState: testCase.unsafe });
  expect(plan.warnings.includes(BACKGROUND_WORK_UNSAFE_WARNING)).toBe(testCase.unsafe);
});

describe("init flags and refusal", () => {
  it.each(["background-jobs", "subagents", "background-subagents", "unsafe-background-without-srt"])("recognizes --%s only on init/setup", (flag) => {
    expect(shouldRunInitWizard(parseCliArgs(["setup", `--${flag}`]), true, true)).toBe(false);
    expect(() => parseCliArgs(["validate", `--${flag}`])).toThrow("only supported for `mono-agent init`");
  });

  it("refuses unsafe without a background choice", () => {
    expect(() => answersFromCli(parseCliArgs(["init", "--subagents", "--unsafe-background-without-srt"]))).toThrow("requires --background-jobs or --background-subagents");
  });

  it.skipIf(process.platform === "win32").each([
    ["--model", "acp:example"], ["--fallback", "acp:example"],
  ])("refuses unsafe jobs with unsupported route %s %s", (flag, ref) => {
    const answers = answersFromCli(parseCliArgs(["init", "--background-jobs", "--unsafe-background-without-srt", flag, ref]));
    expect(() => composeWizardPlan(answers, ctx)).toThrow("Pi-native");
  });

  it.skipIf(process.platform === "win32")("allows explicit unsafe opt-in over a sandbox preset without running setup", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const args = parseCliArgs(["init", "--preset", "code-sandbox", "--model", model, "--background-subagents", "--unsafe-background-without-srt"]);
    expect(await runFlagsInit(args, initEnv(), cwd)).toBe(0);
    const config = JSON.parse(await readFile(join(cwd, "mono-agent.config.json"), "utf8"));
    expect(config).toMatchObject({ sandbox: { mode: "off" }, processJobs: { enabled: true, unsafeAllowUnprotectedState: true },
      subagents: { enabled: true, instances: { enabled: true } }, tools: { allowedTools: ["*"] } });
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(BACKGROUND_WORK_UNSAFE_WARNING));
    expect(setupManagedSrt).not.toHaveBeenCalled();
    expect(checkSandboxRuntime).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")("preflights protected jobs before writing and keeps dry-run side effect free", async () => {
    const args = ["init", "--model", model, "--background-jobs"];
    expect(await runFlagsInit(parseCliArgs([...args, "--dry-run"]), initEnv(), cwd)).toBe(0);
    const configPath = join(cwd, "mono-agent.config.json");
    expect(setupManagedSrt).not.toHaveBeenCalled();
    expect(checkSandboxRuntime).not.toHaveBeenCalled();
    await expect(stat(configPath)).rejects.toMatchObject({ code: "ENOENT" });

    const preflight = process.platform === "darwin" ? setupManagedSrt : checkSandboxRuntime;
    preflight.mockRejectedValueOnce(new Error("fixture preflight failure"));
    expect(await runFlagsInit(parseCliArgs(args), initEnv(), cwd)).toBe(1);
    await expect(stat(configPath)).rejects.toMatchObject({ code: "ENOENT" });

    const managed = process.platform === "darwin";
    preflight.mockResolvedValueOnce({ status: { source: managed ? "managed" : "external", state: "ready" }, check: {} });
    expect(await runFlagsInit(parseCliArgs(args), initEnv(), cwd)).toBe(0);
    expect(preflight).toHaveBeenLastCalledWith({ signal: expect.any(AbortSignal), ...(managed ? { verify: true } : {}) });
    const config = JSON.parse(await readFile(configPath, "utf8"));
    expect(config).toMatchObject({ sandbox: { mode: "native", fallback: "fail-closed" }, processJobs: { enabled: true } });
    expect(config.processJobs).not.toHaveProperty("unsafeAllowUnprotectedState");
    expect(config).not.toHaveProperty("subagents");
  });
});
