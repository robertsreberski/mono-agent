import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { updatePaths } from "../../service/update/policy.js";

export const checkoutBlockers = ["missing marker", "unsafe marker", "build lock", "update hold", "unreadable hold"] as const;

export async function updateMaintenanceFixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "mono-agent-source-guard-")));
  const home = join(root, "home", "example");
  const checkout = join(root, "checkout");
  const cliPath = join(checkout, "packages", "app", "dist", "cli.js");
  const markerPath = join(checkout, ".mono-agent-build.json");
  const lockPath = join(checkout, ".mono-agent-build.lock");
  const paths = updatePaths(home);
  await mkdir(paths.directory, { recursive: true, mode: 0o700 });
  await mkdir(dirname(cliPath), { recursive: true });
  await writeFile(cliPath, "// fixture controller\n");
  await writeFile(join(checkout, "pnpm-workspace.yaml"), "packages: []\n");

  const writeMarker = async (completedAt = "2030-01-02T00:00:00.000Z") => {
    await writeFile(markerPath, `${JSON.stringify({
      schemaVersion: 2, gitSha: "a".repeat(40), completedAt, nodeVersion: "24.15.0", nodeAbi: "137",
      sourceState: "dirty", outputDigest: "b".repeat(64), dependencyDigest: "c".repeat(64),
    })}\n`, { mode: 0o600 });
  };
  const writeHold = async (overrides: Readonly<Record<string, unknown>> = {}) => {
    await writeFile(paths.holdPath, `${JSON.stringify({
      schema: "mono-agent.update-apply-hold.v1", checkoutPath: checkout,
      operationId: "fixture-operation", createdAt: "2030-01-02T00:00:00.000Z", ...overrides,
    })}\n`, { mode: 0o600 });
  };
  await writeMarker();
  return {
    home, checkout, cliPath, markerPath, lockPath, paths, writeMarker, writeHold,
    cleanup: async () => await rm(root, { recursive: true, force: true }),
    block: async (blocker: typeof checkoutBlockers[number]) => {
      switch (blocker) {
        case "missing marker": await rm(markerPath); break;
        case "unsafe marker": await chmod(markerPath, 0o644); break;
        case "build lock": await symlink(join(checkout, "missing"), lockPath); break;
        case "update hold": await writeHold(); break;
        case "unreadable hold": await writeFile(paths.holdPath, "not JSON", { mode: 0o600 }); break;
      }
    },
  };
}
