import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const execute = promisify(execFile);
// Compiled app/adapter are deliberately required, not substituted by a TS loader.
const root = fileURLToPath(new URL("../../../../", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/managed-subagent-crash.mjs", import.meta.url));
it.skipIf(process.platform === "win32").each(["preparing", "attested", "release-fence", "running", "mid-operation", "reader-failure", "terminal", "certificate-before-write", "certificate-lost-ack", "certificate-after-copy", "certificate-after-ack"])(
  "physically kills managed %s owner and reopens twice without replay or duplicate wake",
  async (scenario) => {
    const verification = join(root, ".mono-agent", "verification");
    await mkdir(verification, { recursive: true });
    // Model a neighboring proof with live state under the same prefix. The
    // driver must leave that state alone, regardless of its own crash point.
    const neighbor = await mkdtemp(join(verification, "managed-crash-neighbor-"));
    const marker = join(neighbor, "owned-by-neighbor");
    try {
      await writeFile(marker, "neighbor proof\n");
      const { stdout } = await execute(process.execPath, [fixture, scenario], { cwd: root, timeout: 90_000, maxBuffer: 32_768 });
      expect(JSON.parse(stdout.trim())).toMatchObject({ kind: "managed-physical-crash-proof", scenario, reopens: 2, result: "passed" });
      expect(await readFile(marker, "utf8")).toBe("neighbor proof\n");
    } finally { await rm(neighbor, { recursive: true, force: true }); }
  },
  95_000,
);
