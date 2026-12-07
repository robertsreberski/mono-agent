import { EventEmitter } from "node:events";
import process from "node:process";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";

import { runBoundedProcess, terminateActiveProcessGroups } from "../service/update/bounded-process.js";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn }));

function fixtureChild(pid: number) {
  return Object.assign(new EventEmitter(), { pid, exitCode: null as number | null, signalCode: null,
    stdout: new PassThrough(), stderr: new PassThrough() });
}

function reap(child: ReturnType<typeof fixtureChild>) {
  child.exitCode = 0;
  child.emit("exit", 0); // Descendant still holds the pipes; no close event yet.
}

afterEach(() => {
  terminateActiveProcessGroups();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each(["abort", "deadline", "overflow"] as const)("never signals a retired pgid at leader exit or late %s", async (mode) => {
  vi.useFakeTimers();
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  const first = fixtureChild(4242);
  spawn.mockReturnValueOnce(first);
  const abort = new AbortController();
  const pending = runBoundedProcess("fixture", [], { signal: abort.signal, env: {}, timeoutMs: 20, maxOutputBytes: 1 });
  reap(first);
  terminateActiveProcessGroups();
  expect(kill).not.toHaveBeenCalled();

  // The OS can reuse the bare group number while old descendant pipes drain.
  const next = fixtureChild(first.pid);
  spawn.mockReturnValueOnce(next);
  const active = runBoundedProcess("fixture", [], { env: {}, timeoutMs: 500, maxOutputBytes: 1 });
  if (mode === "abort") abort.abort();
  else if (mode === "overflow") first.stdout.write("overflow");
  else await vi.advanceTimersByTimeAsync(20);
  await expect(pending).resolves.toMatchObject(mode === "abort" ? { code: 130 }
    : mode === "deadline" ? { timedOut: true } : { truncated: true });
  expect(kill).not.toHaveBeenCalled();
  terminateActiveProcessGroups();
  expect(kill).toHaveBeenCalledExactlyOnceWith(-next.pid, "SIGKILL");
  reap(next);
  next.emit("close", 0);
  await active;
});
