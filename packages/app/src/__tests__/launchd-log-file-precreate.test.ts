import { chmod, link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { inspectLaunchdLogs } from "../service/launchd/launchd-logs.js";
import { logPermissionRepairNeeded } from "../service/launchd/launchd-maintenance-activity.js";
import { ensureOwnerPrivateLaunchdLogFile } from "../service/launchd/launchd-private-files.js";

let root: string | undefined;

afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true });
  root = undefined;
});

async function logDir(): Promise<{ logDir: string; stdoutPath: string; stderrPath: string }> {
  root = await realpath(await mkdtemp(join(tmpdir(), "mono-agent-log-precreate-")));
  const state = join(root, ".mono-agent");
  const logs = join(state, "logs");
  await mkdir(logs, { recursive: true, mode: 0o700 });
  await chmod(state, 0o700);
  await chmod(logs, 0o700);
  return { logDir: logs, stdoutPath: join(logs, "com.mono-agent.example-0123abcd.out.log"), stderrPath: join(logs, "com.mono-agent.example-0123abcd.err.log") };
}

describe("launchd log files created before bootstrap (#1523)", () => {
  it("creates missing logs owner-only, so the first recovery pass has no permission repair (restart) to do", async () => {
    const paths = await logDir();
    // What launchd leaves behind when it creates the files itself: the helper would stop and restart the service.
    await writeFile(paths.stdoutPath, "", { mode: 0o644 });
    await writeFile(paths.stderrPath, "", { mode: 0o644 });
    await chmod(paths.stdoutPath, 0o644);
    await chmod(paths.stderrPath, 0o644);
    expect(logPermissionRepairNeeded(await inspectLaunchdLogs(paths))).toBe(true);
    await rm(paths.stdoutPath);
    await rm(paths.stderrPath);

    for (const path of [paths.stdoutPath, paths.stderrPath]) await ensureOwnerPrivateLaunchdLogFile(path);
    for (const path of [paths.stdoutPath, paths.stderrPath]) expect((await lstat(path)).mode & 0o777).toBe(0o600);
    expect(logPermissionRepairNeeded(await inspectLaunchdLogs(paths))).toBe(false);
  });

  it("leaves an existing log untouched (scheduled maintenance owns its repair) and refuses a symlink", async () => {
    const paths = await logDir();
    await writeFile(paths.stdoutPath, "kept\n", { mode: 0o644 });
    await chmod(paths.stdoutPath, 0o644);
    await ensureOwnerPrivateLaunchdLogFile(paths.stdoutPath);
    expect((await lstat(paths.stdoutPath)).mode & 0o777).toBe(0o644);
    expect(await readFile(paths.stdoutPath, "utf8")).toBe("kept\n");

    // A hard link to another file is refused (its mode is not repaired here either).
    await writeFile(join(root!, "shared.log"), "", { mode: 0o600 });
    await rm(paths.stdoutPath);
    await link(join(root!, "shared.log"), paths.stdoutPath);
    await expect(ensureOwnerPrivateLaunchdLogFile(paths.stdoutPath)).rejects.toThrow(/exactly one link/u);

    await symlink(join(root!, "elsewhere"), paths.stderrPath);
    await expect(ensureOwnerPrivateLaunchdLogFile(paths.stderrPath)).rejects.toThrow(/regular file/u);
    await expect(lstat(join(root!, "elsewhere"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
