import { createHmac, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { accountHomeDirectory } from "../../host/account-home.js";
import { ensureOwnerPrivateLaunchdDirectory } from "../launchd/launchd-private-files.js";
import { deriveLaunchdLabel } from "../launchd/launchd.js";
import { loadBackgroundSnapshotKey } from "./background-snapshot-key.js";
import { backgroundSnapshotForMetadata, TRIGGER_INPUTS_FINGERPRINT_PATTERN, type BackgroundSnapshot } from "./background-snapshot.js";

interface WorkerIdentity { readonly pid: number; readonly startedAt: string }
const MAX_RECORD_BYTES = 512;

// One replaceable, owner-private record per managed config, in the existing
// runtime-inputs root. A stale record cannot attest to another PID/incarnation.
async function recordLocation(configPath: string, homeDir: string) {
  const root = join(await realpath(homeDir), ".mono-agent", "runtime-inputs");
  for (const path of [join(root, ".."), root]) {
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw new Error("Unsafe runtime input evidence directory.");
  }
  return { root, path: join(root, `${deriveLaunchdLabel(configPath)}.trigger-proof.json`) };
}

function proofTag(key: Buffer, snapshot: BackgroundSnapshot, worker: WorkerIdentity, fingerprint: string, refused: boolean) {
  return createHmac("sha256", key).update("mono-agent.loaded-trigger-inputs.v1\0").update(JSON.stringify([
    backgroundSnapshotForMetadata(snapshot),
    worker.pid, worker.startedAt, fingerprint, refused,
  ])).digest("hex");
}

export async function publishLoadedTriggerProof(snapshot: BackgroundSnapshot, worker: WorkerIdentity, homeDir = accountHomeDirectory()): Promise<void> {
  const fingerprint = snapshot.triggerInputsFingerprint;
  if (fingerprint === undefined) return;
  const mono = join(await realpath(homeDir), ".mono-agent");
  await ensureOwnerPrivateLaunchdDirectory(mono);
  await ensureOwnerPrivateLaunchdDirectory(join(mono, "runtime-inputs"));
  const { root, path } = await recordLocation(snapshot.configPath, homeDir);
  const key = await loadBackgroundSnapshotKey(snapshot.configPath, { homeDir });
  const refused = snapshot.triggerInputsRefused === true;
  const stage = await mkdtemp(join(root, ".trigger-proof-stage-"));
  try {
    const file = join(stage, "proof.json");
    await writeFile(file, JSON.stringify({ fingerprint, refused, tag: proofTag(key, snapshot, worker, fingerprint, refused) }), { flag: "wx", mode: 0o600 });
    await rename(file, path);
  } finally { await rm(stage, { recursive: true, force: true }); }
}

/** No read from the trace DTO can synthesize evidence for a legacy worker. */
export async function readLoadedTriggerProof(snapshot: BackgroundSnapshot, worker: WorkerIdentity, homeDir = accountHomeDirectory()): Promise<BackgroundSnapshot> {
  const core = backgroundSnapshotForMetadata(snapshot);
  try {
    const { path } = await recordLocation(core.configPath, homeDir);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = await file.stat();
      if (!st.isFile() || st.uid !== process.getuid?.() || st.nlink !== 1 || (st.mode & 0o077) !== 0 || st.size > MAX_RECORD_BYTES) return core;
      const bytes = Buffer.alloc(MAX_RECORD_BYTES + 1);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      if (bytesRead !== st.size) return core;
      const { fingerprint, refused, tag } = JSON.parse(bytes.toString("utf8", 0, bytesRead)) as Record<string, unknown>;
      if (typeof fingerprint !== "string" || !TRIGGER_INPUTS_FINGERPRINT_PATTERN.test(fingerprint)
        || typeof refused !== "boolean" || typeof tag !== "string" || !/^[a-f0-9]{64}$/u.test(tag)) return core;
      const key = await loadBackgroundSnapshotKey(core.configPath, { homeDir });
      if (!timingSafeEqual(Buffer.from(tag, "hex"), Buffer.from(proofTag(key, core, worker, fingerprint, refused), "hex"))) return core;
      return { ...core, triggerInputsFingerprint: fingerprint, ...(refused ? { triggerInputsRefused: true as const } : {}) };
    } finally { await file.close(); }
  } catch { return core; }
}


/** A ready worker may have withheld a trigger without failing core startup. */
export async function loadedTriggerProofMatches(snapshot: BackgroundSnapshot, worker: WorkerIdentity, expected: string | undefined, homeDir: string): Promise<boolean> {
  if (expected === undefined) return false;
  const loaded = await readLoadedTriggerProof(snapshot, worker, homeDir);
  return loaded.triggerInputsRefused !== true && loaded.triggerInputsFingerprint === expected;
}
