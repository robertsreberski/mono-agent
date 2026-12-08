import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";

const execute = promisify(execFile);
// Compiled app/adapter are deliberately required, not substituted by a TS loader.
const root = fileURLToPath(new URL("../../../../", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/managed-subagent-crash.mjs", import.meta.url));
const scratchFlights: { scratch: string; finished: ReturnType<typeof execute> }[] = [];
afterEach(async () => {
  await Promise.all(scratchFlights.splice(0).map(async ({ scratch, finished }) => {
    const [exit] = await Promise.allSettled([finished]);
    // A successful driver has physically reopened twice, proved the command
    // group is gone, and joined its forked children. For an incomplete proof
    // we cannot assume that, so leave the scratch to the runner temp lifecycle.
    if (exit.status === "fulfilled" && process.env.MONO_AGENT_KEEP_VERIFICATION_SCRATCH !== "1") {
      await rm(scratch, { recursive: true, force: true });
    } else {
      console.error(`[managed-crash] retained private proof scratch: ${scratch}`);
    }
  }));
});

it.skipIf(process.platform === "win32").each(["preparing", "attested", "release-fence", "running", "mid-operation", "reader-failure", "terminal", "certificate-before-write", "certificate-lost-ack", "certificate-after-copy", "certificate-after-ack"])(
  "physically kills managed %s owner and reopens twice without replay or duplicate wake",
  async (scenario) => {
    const scratch = await mkdtemp(resolve(tmpdir(), "managed-crash-proof-"));
    const finished = execute(process.execPath, [fixture, scenario], {
      cwd: root, timeout: 90_000, maxBuffer: 32_768,
      env: { ...process.env, MONO_AGENT_MANAGED_CRASH_SCRATCH: scratch },
    });
    scratchFlights.push({ scratch, finished });
    const { stdout } = await finished;
    expect(JSON.parse(stdout.trim())).toMatchObject({ kind: "managed-physical-crash-proof", scenario, reopens: 2, result: "passed" });
  },
  95_000,
);
