import { CREDENTIAL_RESTART_REFUSAL, hasCredentialFence } from "../../setup/channel-credential-fence.js";
import type { TuiRestartAuthority, TuiRestartSupport } from "@mono-agent/channel-operator";
import { createSupervisedRestartLatch, type SupervisedRestartLatch } from "./supervised-restart-latch.js";
import { verifySupervisedRestart, type PreparedSupervisedRestartInputs, type SupervisedRestartDeps } from "./supervised-restart.js";

const INSPECTION_TIMEOUT_MS = 1_000;
const CAPABILITY_TTL_MS = 30_000;
// Leave 500 ms after inspection (1 s) plus preparation (7.5 s) for the operator
// POST's 9 s verification cap, and another 1 s before the web console's 10 s
// upstream request timeout. The browser restart POST adds no shorter timeout.
const INPUT_TIMEOUT_MS = 7_500;
const INPUT_REFUSAL = "Startup input validation failed. Run `mono-agent validate` from its folder.";
const INPUT_TIMED_OUT: TuiRestartSupport = { supported: false, reason: "Startup input validation timed out. The old worker is still serving." };
const TIMED_OUT: TuiRestartSupport = { supported: false, reason: "Supervisor verification timed out." };
const PENDING: TuiRestartSupport = { supported: false, reason: "Supervisor verification is pending." };

/** Supervision probes are bounded; a hung inspector cannot make agent info or web turns appear dead. */
export function createSupervisedRestartAuthority(
  deps: SupervisedRestartDeps,
  latch: SupervisedRestartLatch = createSupervisedRestartLatch(),
): TuiRestartAuthority {
  const credentialRefusal = { supported: false, reason: CREDENTIAL_RESTART_REFUSAL };
  let cached: { readonly verdict: TuiRestartSupport; readonly expiresAt: number } | undefined;
  let background: Promise<void> | undefined;
  let revision = 0;
  const freshTokens = new WeakMap<TuiRestartSupport, { expiresAt: number; prepared?: PreparedSupervisedRestartInputs; timer: ReturnType<typeof setTimeout> }>();
  let fresh: Promise<TuiRestartSupport> | undefined;

  const inspect = async (quiet = false): Promise<TuiRestartSupport> => {
    const { logger: _logger, ...privateDeps } = deps;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<TuiRestartSupport>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), INSPECTION_TIMEOUT_MS);
      timer.unref();
    });
    try {
      return await Promise.race([
        verifySupervisedRestart(quiet ? privateDeps : deps).catch(() => ({ supported: false, reason: "Supervisor verification failed." })),
        timedOut,
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  const refresh = (): void => {
    if (background !== undefined) return;
    const ticket = ++revision;
    background = inspect().then((verdict) => {
      if (ticket === revision) cached = { verdict, expiresAt: Date.now() + CAPABILITY_TTL_MS };
    }).finally(() => { background = undefined; });
  };
  // Start checking immediately, without making startup or /v1/info await it.
  refresh();
  return {
    async verify() {
      if (hasCredentialFence(deps.configPath)) return credentialRefusal;
      // Stale-while-revalidate: an expired verdict is still served while one
      // bounded refresh runs, so the advertised capability does not flip to
      // "pending" every TTL. Only a worker that has never finished an
      // inspection reports pending. Acceptance never relies on this path;
      // POST uses verifyFresh().
      if (cached === undefined || cached.expiresAt <= Date.now()) refresh();
      return cached?.verdict ?? PENDING;
    },
    verifyFresh() {
      if (hasCredentialFence(deps.configPath)) return Promise.resolve(credentialRefusal);
      if (fresh !== undefined) return fresh;
      let deadline = Date.now() + INSPECTION_TIMEOUT_MS + INPUT_TIMEOUT_MS;
      fresh = (async () => {
        const ticket = ++revision;
        let verdict = { ...await inspect() };
        let prepared: PreparedSupervisedRestartInputs | undefined;
        if (verdict.supported && (deps.prepareStartupInputs !== undefined || deps.verifyStartupInputs !== undefined)) {
          deadline = Math.min(deadline, Date.now() + INPUT_TIMEOUT_MS);
          let timer: ReturnType<typeof setTimeout> | undefined;
          const controller = new AbortController();
          const preparation = (async () => {
            const result = deps.prepareStartupInputs === undefined
              ? { ...await deps.verifyStartupInputs!(), dispose: async () => undefined }
              : await deps.prepareStartupInputs(controller.signal);
            if (controller.signal.aborted || Date.now() >= deadline) {
              controller.abort();
              await result.dispose().catch(() => undefined);
              return INPUT_TIMED_OUT;
            }
            prepared = result;
            return { supported: result.supported, ...(result.reason === undefined ? {} : { reason: result.reason }) };
          })().catch(() => ({ supported: false, reason: INPUT_REFUSAL }));
          try {
            verdict = { ...await Promise.race([
              preparation,
              new Promise<TuiRestartSupport>((resolve) => {
                timer = setTimeout(() => {
                  controller.abort();
                  resolve(INPUT_TIMED_OUT);
                }, Math.max(0, deadline - Date.now()));
                timer.unref();
              }),
            ]) };
          } finally { if (timer !== undefined) clearTimeout(timer); }
        }
        if (ticket === revision) cached = { verdict: { ...verdict }, expiresAt: Date.now() + CAPABILITY_TTL_MS };
        // Give a completed verification a fresh, short handoff window, without
        // extending it past the overall verification deadline.
        const expiresAt = Math.min(deadline, Date.now() + INSPECTION_TIMEOUT_MS);
        const timer = setTimeout(() => {
          freshTokens.delete(verdict);
          void prepared?.dispose().catch(() => undefined);
        }, Math.max(0, expiresAt - Date.now()));
        timer.unref();
        freshTokens.set(verdict, { expiresAt, timer,
          ...(prepared === undefined ? {} : { prepared }) });
        return verdict;
      })().finally(() => { fresh = undefined; });
      return fresh;
    },
    ...(deps.prepareHeldStartupInputs === undefined ? {} : {
      async prepareHeld(ownership: object, signal: AbortSignal) {
        if (signal.aborted || hasCredentialFence(deps.configPath) || !(await inspect(true)).supported || signal.aborted) return undefined;
        // Unlike a bare restart, the caller owns the lock already. Await cleanup
        // and never race a mutating preparation against an abandoned timer.
        const prepared = await deps.prepareHeldStartupInputs!(ownership, signal);
        if (!prepared.supported || prepared.publish === undefined || prepared.configFingerprint === undefined || signal.aborted) {
          await prepared.dispose();
          return undefined;
        }
        let usable = true;
        return {
          configFingerprint: prepared.configFingerprint,
          accept() {
            if (!usable || signal.aborted) return { kind: "refused", reason: "Startup approval preparation expired." } as const;
            usable = false;
            if (hasCredentialFence(deps.configPath)) return latch.accept(credentialRefusal);
            return latch.accept(prepared, prepared.publish);
          },
          dispose() { usable = false; return prepared.dispose(); },
        };
      },
    }),
    accept(verified) {
      // A committed operation always wins, even when another independent POST
      // completed a fresher inspection or the relaunch policy changed later.
      const conflict = latch.accept({ supported: false });
      if (conflict.kind === "conflict") return conflict;
      if (verified.supported !== true) {
        return { kind: "refused", reason: verified.reason ?? "Supervisor verification failed." };
      }
      const token = freshTokens.get(verified);
      if (token === undefined || token.expiresAt <= Date.now()) {
        return { kind: "refused", reason: "Supervisor verification is no longer current." };
      }
      freshTokens.delete(verified);
      clearTimeout(token.timer);
      const result = hasCredentialFence(deps.configPath) ? latch.accept(credentialRefusal) : latch.accept(verified, token.prepared?.publish);
      void token.prepared?.dispose().catch(() => undefined);
      return result;
    },
    processIdentity: () => ({ pid: deps.pid ?? process.pid, startedAt: deps.startedAt }),
    beginStop: (operationId) => latch.beginStop(operationId),
  };
}
