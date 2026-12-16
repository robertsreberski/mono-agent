// Vitest can reject a test or hook without stopping its async work. Hold the
// worker's environment exclusively until the entire operation settles. A drain
// timeout fails the hook; it does NOT give another test permission to replace
// the guard or reuse the fixture while the writer is still alive.
const DRAIN_MS = 30_000;
export const REPLAY_HOOK_MS = DRAIN_MS + 30_000; // separate allowance for removal

export function replayWatchdog(stallMs) {
  let owner;
  return {
    begin({ task, signal }) {
      if (owner) throw Error("Previous replay still owns the worker environment");
      owner = { task, signal };
    },
    async run(stage, operation) {
      const scope = owner;
      if (!scope || scope.work || scope.closing) throw Error("Replay requires an idle owned fixture");
      let timer, failure;
      const timeout = Promise.withResolvers();
      const check = () => {
        scope.signal.throwIfAborted();
        if (failure) throw failure;
        if (scope.closing) throw Error("Replay fixture is closing");
      };
      // Do not throw from a pool's event callback: its other lanes still own
      // their work. Only an explicit transition may launch the next stage.
      const progress = label => {
        if (failure || scope.closing) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
          failure = Error(`Continuity replay stalled for ${stallMs}ms at ${label}`);
          timeout.reject(failure);
        }, stallMs);
      };
      const next = label => { check(); progress(label); };
      next(stage);
      scope.work = (async () => operation({ next, check, progress }))().finally(() => clearTimeout(timer));
      try { return await Promise.race([scope.work, timeout.promise]); }
      finally { if (!failure && !scope.closing) scope.work = undefined; }
    },
    async finish({ task }, { reset, cleanup }) {
      // Vitest still calls afterEach if beforeEach refused a second owner.
      if (owner?.task !== task || owner.closing) return;
      const scope = owner;
      scope.closing = true;
      let timer;
      const drain = (async () => {
        try { await scope.work; }
        finally {
          clearTimeout(timer);
          // No asynchronous cleanup may restore globals after ownership passes.
          try { reset?.(); }
          finally { await cleanup(); }
        }
      })().finally(() => { owner = undefined; });
      await Promise.race([drain, new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error(`Replay writer did not drain within ${DRAIN_MS}ms`)), DRAIN_MS);
      })]);
    },
  };
}
