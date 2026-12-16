// A Vitest deadline rejects the test but does not stop the replay. Keep the
// original operation for teardown: never delete a history tree under a writer.
// Each sequential test file owns its own tracker. Vitest still bounds the test
// (including a replay that keeps making progress forever) and the cleanup hook.
export function replayWatchdog(stallMs) {
  let pending;
  return {
    async run(stage, operation) {
      if (pending) throw Error("Concurrent replay in sequential fixture");
      let timer, expired = false;
      const timeout = Promise.withResolvers();
      const progress = label => {
        if (expired) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
          expired = true;
          timeout.reject(Error(`Continuity replay stalled for ${stallMs}ms at ${label}`));
        }, stallMs);
      };
      progress(stage);
      // Attach subprocess close/error listeners now, not in a later microtask.
      const work = (async () => operation(progress))().finally(() => clearTimeout(timer));
      pending = work;
      try { return await Promise.race([work, timeout.promise]); }
      finally { if (!expired && pending === work) pending = undefined; }
    },
    async drain(cleanup) {
      const work = pending;
      pending = undefined;
      try { await work; }
      finally { await cleanup(); }
    },
  };
}
