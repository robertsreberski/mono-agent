import { writeFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";

const ROOT_OWNER = /^managed-crash-([1-9]\d{0,8})-[a-zA-Z0-9]{6}$/u;
const ROOT_USER = /^\.proof-user-([1-9]\d{0,8})$/u;

function pidIsLive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code !== "ESRCH"; }
}

export function createManagedCrashScratch(parent, driverPid = process.pid) {
  return mkdtemp(join(parent, `managed-crash-${driverPid}-`));
}

// Register before doing any work in the directory. A late-starting user of a
// dead driver can leave a marker, but must not start writing fixture state.
export function registerManagedCrashUser(root) {
  const driver = Number(ROOT_OWNER.exec(basename(root))?.[1]);
  if (!Number.isSafeInteger(driver)) throw new Error("Managed crash scratch has no driver identity.");
  const driverIsLive = () => pidIsLive(driver);
  writeFileSync(join(root, `.proof-user-${process.pid}`), "", { flag: "a", mode: 0o600 });
  if (!driverIsLive()) throw new Error("Managed crash scratch driver exited before startup.");
  return driverIsLive;
}

export async function hasLiveManagedCrashUsers(root) {
  const users = (await readdir(root)).flatMap((name) => ROOT_USER.exec(name)?.[1] ?? []);
  return users.some((pid) => pidIsLive(Number(pid)));
}

export async function reclaimManagedCrashScratch(parent, { keep = false } = {}) {
  if (keep) return;
  for (const entry of await readdir(parent, { withFileTypes: true })) {
    const driver = ROOT_OWNER.exec(entry.name)?.[1];
    // Legacy/unmarked roots and possibly reused live PIDs are not reclaimable.
    if (!entry.isDirectory() || !driver || pidIsLive(Number(driver))) continue;
    const root = join(parent, entry.name);
    try {
      if (await hasLiveManagedCrashUsers(root)) continue;
      await rm(root, { recursive: true, force: true });
    } catch (error) {
      if (error?.code !== "ENOENT") console.error(`[managed-crash] could not reclaim abandoned scratch: ${error?.message ?? error}`);
    }
  }
}
