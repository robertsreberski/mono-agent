import process from "node:process";

// Nested lifecycle calls in the same CLI share the first signal. Do not replay
// it until every scope releases its locks and completes commit/rollback.
type LifecycleSignal = "SIGINT" | "SIGTERM";
let active = 0;
let pending: LifecycleSignal | undefined;
const interrupt = () => { pending ??= "SIGINT"; };
const terminate = () => { pending ??= "SIGTERM"; };

export function deferLifecycleSignals(): () => void {
  if (process.platform !== "darwin") return () => {};
  if (active++ === 0) {
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", terminate);
  }
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    if (--active !== 0) return;
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", terminate);
    const signal = pending;
    pending = undefined;
    if (signal !== undefined) process.kill(process.pid, signal);
  };
}
