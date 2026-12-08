import { DatabaseSync } from "node:sqlite";

/** A real DELETE-journal lock, released by the event loop, not a read retry. */
export function holdSqliteReadLock(path: string, milliseconds = 400) {
  const holder = new DatabaseSync(path);
  try { holder.exec("BEGIN EXCLUSIVE"); } catch (error) { holder.close(); throw error; }
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    clearTimeout(timer);
    try { holder.exec("ROLLBACK"); } finally { holder.close(); }
  };
  const timer = setTimeout(release, milliseconds);
  return { release, get held() { return held; } };
}
