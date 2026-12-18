import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import { startPreparedProcess } from "../../../turn/dist/tools/commands/process-runner.js";
// Compiled app/adapter are deliberately required, not substituted by a TS loader.
const root = fileURLToPath(new URL("../../../../", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/managed-subagent-crash.mjs", import.meta.url));
const TEST_TIMEOUT_MS = 95_000;
const DRIVER_TIMEOUT_MS = 90_000;

async function runCrashProof(scenario: string) {
  const deadline = performance.now() + TEST_TIMEOUT_MS;
  const cancellation = new AbortController();
  let driver: ReturnType<typeof startPreparedProcess> | undefined;
  onTestFinished(async () => {
    cancellation.abort();
    // The launcher joins the owned POSIX group, not just its direct child.
    // Unconfirmed exit is explicit; it must not authorize scratch removal.
    await driver?.completion;
  });

  let scratch: string | undefined;
  let completed = false;
  try {
    scratch = await mkdtemp(resolve(tmpdir(), "managed-crash-proof-"));
    cancellation.signal.throwIfAborted();
    const remaining = Math.min(DRIVER_TIMEOUT_MS, Math.floor(deadline - performance.now()));
    if (remaining <= 0) throw new Error("Managed crash proof exhausted its deadline during setup.");
    driver = startPreparedProcess({
      command: process.execPath,
      args: [fixture, scenario],
      cwd: root,
      env: { ...process.env, MONO_AGENT_MANAGED_CRASH_SCRATCH: scratch },
    }, {
      timeoutMs: remaining,
      signal: cancellation.signal,
      maxBufferBytes: 32_768,
      waitForProcessGroup: true,
      exactEnvironment: true,
    });
    await driver.release();
    const result = await driver.completion;
    if (result.code !== 0 || result.aborted || result.timedOut || result.bufferExceeded ||
        result.spawnError || result.groupExitConfirmed !== true) {
      throw new Error(`Managed crash driver ${scenario} failed (${result.spawnError?.message ?? result.signal ?? result.code}): ${result.stderr}`);
    }
    expect(JSON.parse(result.stdout.trim())).toMatchObject({ kind: "managed-physical-crash-proof", scenario, reopens: 2, result: "passed" });
    completed = true;
  } finally {
    if (scratch) {
      // A passed proof also confirms exit of the nested command's separate
      // group. If interrupted before that evidence, leave scratch to TMPDIR.
      if ((!driver || completed) && process.env.MONO_AGENT_KEEP_VERIFICATION_SCRATCH !== "1") {
        await rm(scratch, { recursive: true, force: true });
      } else {
        console.error(`[managed-crash] retained private proof scratch: ${scratch}`);
      }
    }
  }
}

it.skipIf(process.platform === "win32").each([
  "legacy-running", "choices-running", "choices-certificate-after-copy", "preparing", "attested", "release-fence", "running", "mid-operation", "reader-failure",
  "terminal", "certificate-before-write", "certificate-lost-ack", "certificate-after-copy", "certificate-after-ack",
])(
  "physically kills managed %s owner and reopens twice without replay or duplicate wake",
  (scenario) => runCrashProof(scenario),
  TEST_TIMEOUT_MS,
);
