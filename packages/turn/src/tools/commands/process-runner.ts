// @ts-check

import { spawn } from "node:child_process";

export const DEFAULT_PROCESS_BUFFER_BYTES = 8 * 1024 * 1024;
const KILL_GRACE_MS = 1_000;
const KILL_EXIT_CONFIRM_MS = 1_000;
const PROCESS_GROUP_REATTEST_POLL_MS = 25;
const PROCESS_GROUP_REATTEST_MAX_GAP_MS = 250;
const PROCESS_JOB_LAUNCH_PAYLOAD_BYTES = 8 * 1024 * 1024;
const PROCESS_JOB_STATUS_BYTES = 64 * 1024;

// Background jobs start this command-agnostic group leader first. The actual
// target crosses fd 3 only after the host has durably recorded the leader's
// PID, PGID, and incarnation. If the host exits before that release, fd 3
// closes empty and no target is ever spawned. Raw argv/environment values are
// therefore absent from both durable state and the gate's process arguments.
const PROCESS_JOB_LAUNCH_GATE_SOURCE = String.raw`
"use strict";
const { spawn } = require("node:child_process");
const { createReadStream, createWriteStream } = require("node:fs");
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
const input = createReadStream(null, { fd: 3, autoClose: true });
const chunks = [];
let bytes = 0;
let finished = false;
let target;
let groupTerminationSignal = null;

// Keep the leader and the other pipes alive through target close. A pipe
// failure is sticky even if the target and the final status write succeed.
function pipeFailed() { process.exitCode = 1; }

function finish(value) {
  if (finished) return;
  finished = true;
  const output = createWriteStream(null, { fd: 4, autoClose: true });
  output.on("error", pipeFailed);
  output.end(JSON.stringify(value), (error) => { if (error) pipeFailed(); });
}

function spawnFailure(code) {
  finish({
    code: null,
    signal: null,
    spawnError: {
      message: "The gated target process could not be spawned.",
      ...(typeof code === "string" ? { code } : {}),
    },
  });
}

// Group-wide SIGTERM also reaches this command-agnostic leader. Keep it alive
// while its direct target settles. Before release there cannot be a target, so
// close the gate and exit promptly instead of manufacturing a later spawn.
process.on("SIGTERM", () => {
  groupTerminationSignal = "SIGTERM";
  if (target !== undefined) return;
  input.destroy();
  finish({ code: null, signal: "SIGTERM", spawnError: null });
});

function forwardOutput(source, destination) {
  let destinationOpen = true;
  const resume = () => source.resume();
  const discard = () => {
    pipeFailed();
    destinationOpen = false;
    source.resume();
  };
  source.on("error", pipeFailed);
  destination.on("drain", resume);
  // If the owning host crashes, its pipe readers disappear. Keep the gate
  // alive as the attestable group leader and drain target output instead of
  // crashing on EPIPE and stranding descendants without a leader.
  destination.on("error", discard);
  source.on("data", (chunk) => {
    if (!destinationOpen) return;
    try {
      if (!destination.write(chunk)) source.pause();
    } catch {
      discard();
    }
  });
}

input.on("data", (chunk) => {
  bytes += chunk.length;
  if (bytes > MAX_PAYLOAD_BYTES) {
    input.destroy();
    spawnFailure("PROCESS_JOB_LAUNCH_PAYLOAD_TOO_LARGE");
    return;
  }
  chunks.push(chunk);
});
input.on("error", (error) => spawnFailure(error && error.code));
input.once("end", () => {
  if (finished) return;
  if (bytes === 0) {
    process.exitCode = 0;
    return;
  }
  let spec;
  try {
    spec = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    spawnFailure("PROCESS_JOB_LAUNCH_PAYLOAD_INVALID");
    return;
  }
  if (!spec || typeof spec.command !== "string" || !Array.isArray(spec.args)
    || spec.args.some((argument) => typeof argument !== "string")
    || (spec.cwd !== undefined && typeof spec.cwd !== "string")
    || (spec.stdin !== undefined && typeof spec.stdin !== "string")
    || (spec.stdinStream !== undefined && (spec.stdinStream !== true || spec.stdin !== undefined))
    || !spec.env || typeof spec.env !== "object" || Array.isArray(spec.env)) {
    spawnFailure("PROCESS_JOB_LAUNCH_PAYLOAD_INVALID");
    return;
  }
  try {
    target = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      detached: false,
      env: spec.env,
      stdio: [spec.stdin === undefined && spec.stdinStream !== true ? "ignore" : "pipe", "pipe", "pipe"],
    });
  } catch (error) {
    spawnFailure(error && error.code);
    return;
  }
  // Released input reaches only the target, through a pipe; never argv or disk.
  target.stdin?.on("error", pipeFailed);
  if (spec.stdin !== undefined) target.stdin.end(spec.stdin);
  // Deferred input: the host writes to this gate's stdin only after the target
  // proved what it is. If the host goes away, the target sees end of input.
  if (spec.stdinStream === true) {
    process.stdin.on("error", () => { pipeFailed(); target.stdin.destroy(); });
    process.stdin.pipe(target.stdin);
  }
  forwardOutput(target.stdout, process.stdout);
  forwardOutput(target.stderr, process.stderr);
  target.once("error", (error) => spawnFailure(error && error.code));
  target.once("close", (code, signal) => {
    finish({ code, signal: signal || groupTerminationSignal, spawnError: null });
  });
});
`;

type SpawnSpec = {
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  bindSandboxSocketLifetime?: (closed: Promise<void>) => void;
};

/**
 * Run one already-prepared executable without adding a shell.
 *
 * The result is deliberately loss-aware: stdout/stderr are retained up to the
 * shared byte cap even when the child times out, is aborted, exits by signal,
 * or exceeds that cap.
 */
export function runPreparedProcess(
  commandSpec: SpawnSpec,
  {
    timeoutMs,
    signal,
    maxBufferBytes = DEFAULT_PROCESS_BUFFER_BYTES,
    input,
    exactEnvironment = false,
  }: { timeoutMs?: number; signal?: AbortSignal; maxBufferBytes?: number; input?: string | Buffer; exactEnvironment?: boolean } = {},
): Promise<import("../../contracts/process.js").ProcessJobProcessResult> {
  return startPreparedProcess(commandSpec, {
    timeoutMs,
    signal,
    maxBufferBytes,
    input,
    exactEnvironment,
  } as Parameters<typeof startPreparedProcess>[1]).completion;
}

/**
 * Start one already-prepared executable and expose its process-group handle.
 *
 * `waitForProcessGroup` is deliberately opt-in so existing foreground tools
 * retain their exact leader/stdio completion semantics. Process jobs enable it
 * through their bound launcher: sandbox cleanup must not run while a detached
 * descendant in the owned group is still alive.
 * @param commandSpec
 * `outputMode` selects how output is handled. "buffer" (default) accumulates it
 * under `maxBufferBytes` and terminates the process when that bound is crossed —
 * the right contract for a job whose whole output is the result. "stream" hands
 * every chunk to `onStdout`/`onStderr` and stores NEITHER, so an indefinitely
 * long watch is never killed for producing output and the caller owns the only
 * copy. Buffering stderr as well would hand a streaming caller two overlapping
 * views of it: the runner's bounded PREFIX plus the caller's own tail.
 * @param [options]
 * For process jobs, `release()` is the persistence fence: the target cannot
 * spawn until the host has durably recorded the returned ownership metadata.
 * Foreground handles expose a harmless no-op release for one structural shape.
 */
export function startPreparedProcess(
  commandSpec: SpawnSpec,
  {
    timeoutMs,
    signal,
    maxBufferBytes = DEFAULT_PROCESS_BUFFER_BYTES,
    input,
    waitForProcessGroup = false,
    exactEnvironment = false,
    outputMode = "buffer",
    onStdout,
    onStderr,
    deferredInput = false,
  }: { timeoutMs?: number; signal?: AbortSignal; maxBufferBytes?: number; input?: string | Buffer; waitForProcessGroup?: boolean; exactEnvironment?: boolean; outputMode?: "buffer" | "stream"; onStdout?: (chunk: Buffer) => void; onStderr?: (chunk: Buffer) => void;
    /** Keep the target's stdin open until `finishInput`; exclusive with `input`. */
    deferredInput?: boolean } = {},
): import("../../contracts/process.js").ProcessJobProcessHandle {
  const startedAt = Date.now();
  if (deferredInput && input !== undefined) throw new TypeError("Deferred input excludes fixed input.");
  const gated = waitForProcessGroup && process.platform !== "win32";
  const targetEnvironment = exactEnvironment
    ? exactProcessEnv(commandSpec.env)
    : commandSpec.env
      ? mergedProcessEnv(commandSpec.env)
      : { ...process.env };
  const launchPayload = gated
    ? Buffer.from(JSON.stringify({
      command: commandSpec.command,
      args: commandSpec.args || [],
      ...(commandSpec.cwd === undefined ? {} : { cwd: commandSpec.cwd }),
      env: targetEnvironment,
      ...(input === undefined ? {} : { stdin: Buffer.isBuffer(input) ? input.toString("utf8") : input }),
      ...(deferredInput ? { stdinStream: true } : {}),
    }), "utf8")
    : null;
  if (launchPayload !== null && launchPayload.byteLength > PROCESS_JOB_LAUNCH_PAYLOAD_BYTES) {
    throw new RangeError("Process-job launch payload exceeds the safe in-memory gate limit.");
  }
  let child: import("node:child_process").ChildProcess | null = null;
  let cancel = () => {};
  let release = async () => {
    if (gated) throw new Error("Process-job launch gate is unavailable.");
  };
  let inputReleased = !gated;
  let writeInput: ((frame: string) => Promise<void>) | undefined;
  let finishInput = (_data?: string): boolean => false;
  const completion: Promise<import("../../contracts/process.js").ProcessJobProcessResult> = new Promise((resolve) => {
    try {
      child = spawn(
        gated ? process.execPath : commandSpec.command,
        gated
          ? ["--input-type=commonjs", "--eval", PROCESS_JOB_LAUNCH_GATE_SOURCE]
          : (commandSpec.args || []),
        {
        ...(gated ? {} : { cwd: commandSpec.cwd }),
        detached: process.platform !== "win32",
        env: gated ? {} : targetEnvironment,
        stdio: gated
          ? [deferredInput ? "pipe" : "ignore", "pipe", "pipe", "pipe", "pipe"]
          : [input === undefined && !deferredInput ? "ignore" : "pipe", "pipe", "pipe"],
      },
      );
    } catch (error: any) {
      resolve({
        code: null,
        signal: null,
        stdout: "",
        stderr: "",
        aborted: false,
        timedOut: false,
        bufferExceeded: false,
        truncated: false,
        bytes: 0,
        storedBytes: 0,
        spawnError: error,
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    if (!gated && input !== undefined) {
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(input);
    }

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    if (!gated && commandSpec.bindSandboxSocketLifetime !== undefined) {
      commandSpec.bindSandboxSocketLifetime(new Promise((resolve) => child!.once("close", () => resolve())));
    }

    const state = {
      aborted: false,
      bufferExceeded: false,
      bytes: 0,
      storedBytes: 0,
      spawnError: null as Error | null,
      timedOut: false,
      truncated: false,
    };
    let targetStatus: any = null;
    let statusEnded = false;
    const statusChunks: Buffer[] = [];
    let statusBytes = 0;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let killExitTimer: ReturnType<typeof setTimeout> | null = null;
    let groupProbeTimer: ReturnType<typeof setTimeout> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;
    let childClosed = false;
    let closeCode: number | null = null;
    let closeSignal: NodeJS.Signals | null = null;
    let groupAbsentObserved = false;
    let terminationRequested = false;
    let terminationFailure: string | null = null;
    const ownedGroup = gated && child.pid ? createOwnedProcessGroupAttestation(child.pid) : null;
    let rejectPendingRelease: (() => void) | undefined;
    let pipeFailure: Error | null = null;
    // Stream errors are not ChildProcess errors. Keep listeners through close,
    // including teardown, and use only the existing attested stop/exit path.
    function failPipe() {
      if (settled) return;
      pipeFailure ??= new Error("A supervised process pipe failed.");
      terminate();
    }
    child.stdout?.on("error", failPipe);
    child.stderr?.on("error", failPipe);
    if (deferredInput) {
      const stdin = child.stdin;
      stdin?.on("error", failPipe);
      let inputFinished = false;
      const inputOpen = () => inputReleased && !inputFinished && !settled && !terminationRequested
        && !signal?.aborted && !state.spawnError && !statusEnded && !processLeaderExited(child);
      // Bounded duplex protocols may write multiple frames before EOF. Never
      // queue data before release, after a stop, or on an unbounded write chain.
      let pending = 0;
      writeInput = async (frame: string) => {
        if (!inputOpen() || !stdin?.writable
          || pending >= 16 || stdin.writableLength + Buffer.byteLength(frame) > 2 * 1024 * 1024) {
          throw new Error("Deferred process input unavailable or full.");
        }
        pending++;
        try {
          await new Promise<void>((done, fail) => stdin.write(frame, (error) => error ? fail(error) : done()));
        } catch (error) {
          failPipe();
          throw error;
        } finally { pending--; }
        if (settled || terminationRequested) throw new Error("Deferred process input unavailable.");
      };
      // Optional final write follows the same release and stop fence as frames.
      finishInput = (data?: string) => {
        if (!inputOpen() || !stdin?.writable) return false;
        inputFinished = true;
        try {
          stdin.end(data, (error?: Error) => { if (error) failPipe(); });
          return true;
        } catch { failPipe(); return false; }
      };
    }

    const finish = (groupExitConfirmed = true) => {
      if (settled) return;
      settled = true;
      rejectPendingRelease?.();
      if (timeoutTimer !== null) clearTimeout(timeoutTimer);
      if (killTimer !== null) clearTimeout(killTimer);
      if (killExitTimer !== null) clearTimeout(killExitTimer);
      if (groupProbeTimer !== null) clearTimeout(groupProbeTimer);
      signal?.removeEventListener?.("abort", onAbort);
      if (!childClosed) {
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        for (const stream of child?.stdio ?? []) stream?.destroy?.();
        child?.unref?.();
      }
      const statusSpawnError = targetStatus?.spawnError
        ? processSpawnError(targetStatus.spawnError)
        : null;
      // The leader's exit is a transport result, never the target's exit code.
      const failedGate = gated && closeSignal === null && (targetStatus === null || closeCode !== 0)
        && !state.timedOut && !state.bufferExceeded;
      const targetCode = failedGate || pipeFailure ? null : targetStatus?.code ?? null;
      resolve({
        code: gated ? targetCode : closeCode,
        signal: targetStatus?.signal ?? closeSignal,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        ...state,
        spawnError: state.spawnError
          ?? statusSpawnError
          ?? (terminationFailure !== null ? new Error(terminationFailure) : null)
          ?? pipeFailure
          ?? (failedGate ? new Error("The process-job launch gate exited without a valid target result.") : null),
        groupExitConfirmed,
        durationMs: Date.now() - startedAt,
      });
    };

    const probeOwnedGroup = () => {
      groupProbeTimer = null;
      if (settled || !child?.pid || !waitForProcessGroup || process.platform === "win32") return;
      // A definitely live, unreaped self-led ChildProcess prevents its numeric
      // PGID from being reused. Start continuity polling only after that exact
      // leader reports exit; long-running jobs need no periodic re-attestation.
      if (ownedGroup !== null && !ownedGroup.leaderExited) return;
      const presence = ownedProcessGroupPresence(child.pid);
      if (presence === "absent") {
        groupAbsentObserved = true;
        if (ownedGroup !== null) ownedGroup.ownershipLost = true;
        if (childClosed) finish(true);
        return;
      }
      if (ownedGroup !== null) {
        if (presence === "present") {
          const observedAt = Date.now();
          if (ownedGroup.lastObservedAt === null
            || observedAt - ownedGroup.lastObservedAt > PROCESS_GROUP_REATTEST_MAX_GAP_MS) {
            // A missed observation window can hide group disappearance and
            // numeric reuse. Once continuity is lost, later presence can never
            // restore authority over that PGID.
            ownedGroup.ownershipLost = true;
          } else if (!ownedGroup.ownershipLost) {
            if (ownedGroup.leaderExited) ownedGroup.observedAfterLeaderExit = true;
            ownedGroup.lastObservedAt = observedAt;
          }
        } else {
          // An indeterminate probe cannot extend numeric PGID authority.
          ownedGroup.ownershipLost = true;
        }
      }
      groupProbeTimer = setTimeout(probeOwnedGroup, PROCESS_GROUP_REATTEST_POLL_MS);
      groupProbeTimer.unref?.();
    };

    function terminate() {
      if (settled || terminationRequested) return;
      terminationRequested = true;
      rejectPendingRelease?.();
      const term = signalAttestedProcessGroup(child, ownedGroup, "SIGTERM");
      if (term === "absent") {
        finish(true);
        return;
      }
      if (term === "unproven") {
        terminationFailure = "Owned process-group termination was withheld because its surviving identity could not be re-attested.";
      }
      killTimer = setTimeout(() => {
        const kill = signalAttestedProcessGroup(child, ownedGroup, "SIGKILL");
        if (kill === "absent") {
          finish(true);
          return;
        }
        if (kill === "unproven") {
          terminationFailure = "Owned process-group escalation was withheld because its surviving identity could not be re-attested.";
        }
        // SIGKILL should make the group disappear promptly, but a kernel/OS
        // anomaly or lost ownership proof must still settle explicitly. The
        // caller can then withhold sandbox cleanup instead of hanging forever.
        killExitTimer = setTimeout(() => {
          const absent = child?.pid
            ? ownedProcessGroupPresence(child.pid) === "absent"
            : true;
          if (!absent && terminationFailure === null) {
            terminationFailure = "Owned process-group exit could not be confirmed after SIGKILL.";
          }
          finish(absent);
        }, KILL_EXIT_CONFIRM_MS);
        killExitTimer.unref?.();
      }, KILL_GRACE_MS);
      killTimer.unref?.();
    }
    cancel = terminate;

    if (gated) {
      const gate = child.stdio?.[3] as import("node:stream").Writable | undefined;
      const status = child.stdio?.[4] as import("node:stream").Readable | undefined;
      // end's callback proves only a local flush. The peer may still reset fd 3
      // with the payload unread, notably on an immediate group cancellation.
      gate?.on("error", failPipe);
      gate?.once("close", () => { if (!inputReleased && !terminationRequested && !statusEnded) failPipe(); });
      let releasePromise: Promise<void> | undefined;
      release = async () => {
        if (settled || terminationRequested || state.spawnError || statusEnded || processLeaderExited(child)) {
          throw new Error("Process-job launch gate is unavailable.");
        }
        releasePromise ??= new Promise<void>((resolveRelease, rejectRelease) => {
          rejectPendingRelease = () => {
            rejectPendingRelease = undefined;
            rejectRelease(new Error("Process-job launch gate closed before release."));
          };
          if (!gate?.writable || !status?.readable || !launchPayload) return failPipe();
          try {
            gate.end(launchPayload, (error?: Error) => {
              if (error) return failPipe();
              if (!rejectPendingRelease) return;
              rejectPendingRelease = undefined;
              inputReleased = true;
              resolveRelease();
            });
          } catch { failPipe(); }
        });
        await releasePromise;
        if (terminationRequested || settled) throw new Error("Process-job launch gate closed during release.");
      };
      status?.on("data", (chunk) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        statusBytes += buffer.length;
        if (statusBytes > PROCESS_JOB_STATUS_BYTES) return failPipe();
        statusChunks.push(buffer);
      });
      status?.on("error", failPipe);
      status?.once("end", () => {
        // Empty EOF can be leader death, not authority to signal survivors.
        // Fence input now; assess the missing result at group settlement.
        statusEnded = true;
        rejectPendingRelease?.();
        if (statusBytes === 0) return;
        try {
          const parsed = JSON.parse(Buffer.concat(statusChunks).toString("utf8"));
          if (validTargetStatus(parsed)) targetStatus = parsed;
          else failPipe();
        } catch { failPipe(); }
      });
    }

    function append(target: any, chunk: any, observe: any, mode: string = "buffer") {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      try { observe?.(buffer); } catch { /* observers cannot break process ownership */ }
      state.bytes += buffer.length;
      if (mode === "discard") {
        // Streamed output is the caller's to bound. Storing it, or killing the
        // process once a cumulative byte total is crossed, would cap a watch's
        // lifetime at its output volume rather than at its runtime budget.
        return;
      }
      const remaining = Math.max(0, maxBufferBytes - state.storedBytes);
      if (remaining > 0) {
        const stored = buffer.length > remaining ? buffer.subarray(0, remaining) : buffer;
        target.push(stored);
        state.storedBytes += stored.length;
      }
      if (buffer.length > remaining) {
        state.truncated = true;
        state.bufferExceeded = true;
        terminate();
      }
    }

    if (Number.isFinite(timeoutMs) && Number(timeoutMs) > 0) {
      timeoutTimer = setTimeout(() => {
        state.timedOut = true;
        terminate();
      }, Number(timeoutMs));
      timeoutTimer.unref?.();
    }

    const onAbort = () => {
      state.aborted = true;
      terminate();
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener?.("abort", onAbort, { once: true });

    const streaming = outputMode === "stream";
    child.stdout?.on("data", (chunk) =>
      append(stdout, chunk, onStdout, streaming ? "discard" : "buffer"));
    child.stderr?.on("data", (chunk) =>
      append(stderr, chunk, onStderr, streaming ? "discard" : "buffer"));
    child.once("error", (error) => {
      state.spawnError = error;
    });
    // Refresh the continuity proof at the kernel exit notification, not
    // `close`: inherited stdio can delay `close` while an in-group descendant
    // survives.
    child.once("exit", (code, childExitSignal) => {
      closeCode = code;
      closeSignal = childExitSignal;
      if (ownedGroup !== null) {
        ownedGroup.leaderExited = true;
        // The reuse hazard begins only when the exact self-led ChildProcess
        // exits. Spawn-to-exit event-loop gaps cannot revoke live authority.
        ownedGroup.lastObservedAt = Date.now();
      }
      if (groupProbeTimer !== null) clearTimeout(groupProbeTimer);
      groupProbeTimer = null;
      probeOwnedGroup();
    });
    child.once("close", (code, childCloseSignal) => {
      if (settled) return;
      childClosed = true;
      closeCode = code;
      closeSignal = childCloseSignal;
      if (!waitForProcessGroup || process.platform === "win32" || !child?.pid) {
        finish(true);
        return;
      }
      if (groupAbsentObserved) finish(true);
      else if (groupProbeTimer === null) probeOwnedGroup();
    });
  });
  return {
    pid: (child as import("node:child_process").ChildProcess | null)?.pid ?? null,
    pgid: process.platform === "win32" ? null : ((child as import("node:child_process").ChildProcess | null)?.pid ?? null),
    startedAt: new Date(startedAt).toISOString(),
    completion,
    release: () => release(),
    cancel: () => cancel(),
    ...(writeInput ? { writeInput } : {}),
    finishInput: (data?: string) => finishInput(data),
  };
}

function validTargetStatus(value: any) {
  if (!value || typeof value !== "object") return false;
  if (value.code !== null && !Number.isInteger(value.code)) return false;
  if (value.signal !== null && typeof value.signal !== "string") return false;
  if (value.spawnError === null) return value.code !== null || value.signal !== null;
  return typeof value.spawnError === "object"
    && typeof value.spawnError.message === "string"
    && (value.spawnError.code === undefined || typeof value.spawnError.code === "string");
}

function processSpawnError(value: any) {
  return Object.assign(
    new Error(value.message),
    typeof value.code === "string" ? { code: value.code } : {},
  );
}

function createOwnedProcessGroupAttestation(pgid: any) {
  return {
    pgid,
    leaderExited: false,
    observedAfterLeaderExit: false,
    ownershipLost: false,
    lastObservedAt: null as number | null,
  };
}

function reattestOwnedProcessGroup(attestation: any) {
  if (attestation.ownershipLost
    || !attestation.leaderExited
    || !attestation.observedAfterLeaderExit
    || attestation.lastObservedAt === null) return false;
  if (Date.now() - attestation.lastObservedAt > PROCESS_GROUP_REATTEST_MAX_GAP_MS) {
    attestation.ownershipLost = true;
    return false;
  }
  const presence = ownedProcessGroupPresence(attestation.pgid);
  if (presence === "absent") {
    attestation.ownershipLost = true;
    return false;
  }
  if (presence !== "present") {
    // An indeterminate observation is itself a continuity gap. A later
    // successful probe must never restore authority over the numeric PGID.
    attestation.ownershipLost = true;
    return false;
  }
  // POSIX cannot reuse the numeric PGID while any member of that exact group
  // survives. Continuous polling begins when the exact detached leader exits
  // and permanently revokes authority on an observation gap or the first
  // observed absence; a later group using the number is never signalled.
  attestation.observedAfterLeaderExit = true;
  attestation.lastObservedAt = Date.now();
  return true;
}

function signalAttestedProcessGroup(child: any, attestation: any, signal: any) {
  if (!child?.pid) return "absent";
  // While the exact self-led ChildProcess is definitely live and unreaped,
  // POSIX cannot recycle its PID/PGID. Event-loop stalls do not weaken that
  // kernel-backed authority, so signal the negative PGID directly.
  if (!processLeaderExited(child)) {
    try {
      process.kill(process.platform === "win32" ? child.pid : -child.pid, signal);
      return "signalled";
    } catch (error: any) {
      if (error?.code === "ESRCH") return "absent";
      return "unproven";
    }
  }
  if (process.platform === "win32") return "absent";
  if (attestation === null || !attestation.leaderExited) return "unproven";
  const continuityExpired = attestation.lastObservedAt === null
    || Date.now() - attestation.lastObservedAt > PROCESS_GROUP_REATTEST_MAX_GAP_MS;
  if (continuityExpired) attestation.ownershipLost = true;
  if (attestation.ownershipLost) {
    // After leader exit, a lost observation window can hide disappearance and
    // numeric reuse. Only observed absence can now confirm completion.
    return ownedProcessGroupPresence(attestation.pgid) === "absent"
      ? "absent"
      : "unproven";
  }
  const presence = ownedProcessGroupPresence(child.pid);
  if (presence === "absent") return "absent";
  if (presence !== "present") {
    if (attestation !== null) attestation.ownershipLost = true;
    return "unproven";
  }
  if (!reattestOwnedProcessGroup(attestation)) return "unproven";
  try {
    process.kill(-child.pid, signal);
    return "signalled";
  } catch (error: any) {
    if (error?.code === "ESRCH") return "absent";
    return "unproven";
  }
}

function ownedProcessGroupPresence(pgid: any) {
  try {
    process.kill(-pgid, 0);
    return "present";
  } catch (error: any) {
    if (error?.code === "ESRCH") return "absent";
    return "unknown";
  }
}

function mergedProcessEnv(overrides: any) {
  const env = { ...process.env };
  for (const [key, value] of Object.entries<string | undefined>(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function exactProcessEnv(values: any = {}) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries<string | undefined>(values)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export function killProcessGroup(child: import("node:child_process").ChildProcess, signal: NodeJS.Signals, { fallbackToChildPid = false }: { fallbackToChildPid?: boolean } = {}): void {
  if (!child?.pid) return;
  try {
    process.kill(process.platform === "win32" ? child.pid : -child.pid, signal);
  } catch {
    // Node REPL owns an exact, still-live ChildProcess and opts into the
    // legacy single-PID fallback. Attested process jobs never use this helper.
    if (!fallbackToChildPid || process.platform === "win32" || processLeaderExited(child)) return;
    try { process.kill(child.pid, signal); } catch { /* already gone */ }
  }
}

function processLeaderExited(child: any) {
  return !child?.pid
    || (child.exitCode !== null && child.exitCode !== undefined)
    || (child.signalCode !== null && child.signalCode !== undefined);
}

export function combinedProcessOutput(result: { stdout?: string; stderr?: string }): string {
  const stdout = String(result.stdout || "");
  const stderr = String(result.stderr || "");
  if (stdout && stderr) return `STDOUT:\n${stdout}\nSTDERR:\n${stderr}`;
  return stdout || stderr || "(no output)";
}

/**
 * Short host diagnostics, not model commands. Use the same gated group and
 * re-attestation as jobs: a wrapper exiting isn't proof its target is gone.
 * Keep sandbox resources until the whole group has demonstrably exited.
 */
export async function runPreparedProbe(
  prepared: SpawnSpec,
  signal: AbortSignal,
): Promise<import("../../contracts/process.js").ProcessJobProcessResult> {
  signal.throwIfAborted();
  if (process.platform === "win32") throw new Error("Probe process group supervision unavailable.");
  const handle = startPreparedProcess(prepared, {
    waitForProcessGroup: true, exactEnvironment: true, signal, maxBufferBytes: 4096, timeoutMs: 5_000,
  });
  // The bounded termination result is not necessarily a release of ownership.
  // After a lost observation window even a present PGID may be unrelated:
  // observe absence only, never re-arm termination. The caller separately
  // bounds the user-facing wait and retains its lease until this settles.
  const settlement = handle.completion.then(async (result) => {
    if (result.groupExitConfirmed !== false || handle.pgid === null) return result;
    while (ownedProcessGroupPresence(handle.pgid) !== "absent") {
      await new Promise<void>(resolve => setTimeout(resolve, 250).unref());
    }
    return { ...result, groupExitConfirmed: true };
  });
  try {
    prepared.bindSandboxSocketLifetime?.(settlement.then(() => undefined));
    if (signal.aborted) handle.cancel();
    else void handle.release().catch(handle.cancel);
  } catch {
    handle.cancel();
  }
  return await settlement;
}
