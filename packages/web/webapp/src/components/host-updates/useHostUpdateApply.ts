import { useEffect, useRef, useState } from "react";

import { api, ApiError } from "../../api";
import { loadHostUpdate } from "../../host-update";
import { parseApplyReply, parseHostUpdateOperation } from "../../host-update-validate";
import { noteOwnConsoleUpdate } from "../../service-worker-update";
import type { DisplayUpdateOperation, DisplayUpdateStatus } from "../../host-update-validate";
import type { HostUpdateApplyRequest } from "../../types";

type Watch = {
  readonly expectedId?: string;
  readonly previousId: string | undefined;
  readonly until: number;
  /**
   * A resume keeps its operation ID: it is observed when that same operation
   * shows a revision other than the one the confirmation named.
   */
  readonly confirmedRevision?: string;
};

/** Whether `latest` is the outcome a watch waits for. */
function watched(watch: Watch, latest: DisplayUpdateOperation | null): boolean {
  if (latest === null) return false;
  if (watch.confirmedRevision !== undefined) return latest.operationId === watch.expectedId && latest.revision !== watch.confirmedRevision;
  return latest.operationId === watch.expectedId || latest.operationId !== watch.previousId;
}
type ProgressRead = "loading" | "ready" | "offline" | "unavailable" | "unreadable";
// Longer than the host's two-minute submission grace. Only a fresh, readable
// journal observation may end an unconfirmed wait with "did not start".
const OBSERVATION_LIMIT_MS = 150_000;

/** An interrupted update the host must reconcile; an interrupted move is resumed from here instead (status `apply.mode`). */
export const needsUpdateRecovery = (operation: DisplayUpdateOperation | null): boolean =>
  operation?.result === "interrupted" && operation.recoveryRequired !== false;

/**
 * An interrupted move that cannot resume until a member it stopped is
 * repaired on the host: the status's reason, or a member's progress state.
 */
export const moveNeedsRepair = (status: Pick<DisplayUpdateStatus, "apply"> | undefined, operation?: DisplayUpdateOperation | null): boolean =>
  status?.apply.reasons.some((reason) => reason.code === "move_repair_required") === true
  || (operation?.kind === "move" && operation.services.some((row) => row.state === "needs-repair"));

/**
 * Whether an operation that succeeded may have put a new console in place. A
 * console row that stayed on its build says no; an older host that lists no
 * console row cannot say, and checking costs one look at the worker script.
 */
const replacedConsole = (operation: DisplayUpdateOperation): boolean => {
  const consoles = operation.services.filter((row) => row.kind === "web-console");
  return consoles.length === 0 || consoles.some((row) => row.state === "new");
};

export function useHostUpdateApply(enabled: boolean) {
  const [operation, setOperation] = useState<DisplayUpdateOperation | null>(null);
  const observed = useRef<DisplayUpdateOperation | null>(null);
  const currentId = useRef<string | undefined>(undefined);
  /** The operation this browser submitted, until it is seen to finish. */
  const ownId = useRef<string | undefined>(undefined);
  const [watch, setWatch] = useState<Watch>();
  const [read, setRead] = useState<ProgressRead>("loading");
  const [submitting, setSubmitting] = useState(false);
  const sending = useRef(false);
  const [pollVersion, setPollVersion] = useState(0);
  const [requiresCheck, setRequiresCheck] = useState<string>();
  const [feedback, setFeedback] = useState<{ readonly tone: "ok" | "warning"; readonly text: string }>();

  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let request: AbortController | undefined;
    let misses = 0;
    const poll = async (): Promise<void> => {
      request = new AbortController();
      const timeout = setTimeout(() => request?.abort(), 8_000);
      try {
        const latest = parseHostUpdateOperation(await api.hostUpdateOperation(request.signal));
        if (stopped) return;
        if (latest === undefined) throw new SyntaxError("Unrecognised update progress");
        misses = 0;
        setRead("ready");
        const previous = observed.current;
        if (watch === undefined || watched(watch, latest)) {
          if (latest?.result === "active" || (watch !== undefined && latest !== null)) currentId.current = latest?.operationId;
          if (watch !== undefined && latest !== null) ownId.current = latest.operationId;
          observed.current = latest;
          setOperation(latest);
          if (latest !== null && latest.operationId === ownId.current && latest.result !== "active" && latest.result !== "unknown") {
            ownId.current = undefined;
            // The operator updated the console from THIS page: the new build is
            // theirs, taken as soon as the new worker is staged and nothing
            // would be lost, instead of waiting for a hard reload.
            if (latest.result === "succeeded" && replacedConsole(latest)) noteOwnConsoleUpdate();
          }
          if (watch !== undefined) {
            setWatch(undefined);
            setFeedback(undefined);
          }
          if (latest !== null && latest.result !== "active" && latest.result !== "unknown"
            && (previous?.operationId !== latest.operationId || previous.result === "active" || previous.result === "unknown"
              || previous.recoveryRequired !== latest.recoveryRequired
              // A move retried between two polls (interrupted → interrupted): the status's resume revision changed too.
              || previous.revision !== latest.revision)) {
            void loadHostUpdate({ force: true });
          }
        } else if (Date.now() >= watch.until && !sending.current) {
          setWatch(undefined);
          setFeedback({ tone: "warning", text: watch.expectedId === undefined
            ? "The update did not start. You can try again."
            : "The host accepted the update, but its progress is no longer available. Run mono-agent update status on the host for details." });
        }
      } catch (error) {
        if (stopped) return;
        misses += 1;
        if (error instanceof SyntaxError || (error instanceof ApiError && error.code === "update_progress_unreadable")) {
          setRead("unreadable");
        } else if (error instanceof ApiError) {
          setRead("unavailable");
          // Older consoles have no progress endpoint; avoid idle retries.
          if (error.status === 404 && observed.current === null && watch === undefined) return;
        } else {
          setRead("offline");
        }
      } finally {
        clearTimeout(timeout);
      }
      if (!stopped) {
        const delay = misses > 0 ? Math.min(15_000, 1_000 * 2 ** (misses - 1))
          : watch !== undefined || observed.current?.result === "active" ? 1_000 : 6_000;
        timer = setTimeout(() => void poll(), delay);
      }
    };
    void poll();
    return () => { stopped = true; clearTimeout(timer); request?.abort(); };
  }, [enabled, watch, pollVersion]);

  const apply = async (input: HostUpdateApplyRequest): Promise<void> => {
    if (sending.current) return;
    sending.current = true;
    setSubmitting(true);
    setFeedback(undefined);
    setRequiresCheck(undefined);
    const previousId = observed.current?.operationId;
    const observing: Watch = {
      previousId, until: Date.now() + OBSERVATION_LIMIT_MS,
      ...("resume" in input ? { expectedId: input.resume.operationId, confirmedRevision: input.resume.revision } : {}),
    };
    setWatch(observing);
    const request = new AbortController();
    const timeout = setTimeout(() => request.abort(), 120_000);
    try {
      const reply = parseApplyReply(await api.applyHostUpdate(input, request.signal));
      if (reply === undefined) throw new Error("Unrecognised apply result");
      if (reply.result === "nothing-to-do") {
        setWatch(undefined);
        setFeedback({ tone: "ok", text: "Nothing to do — the target is built and selected running services are already on it." });
        void loadHostUpdate({ force: true });
      } else if (observed.current?.operationId !== reply.operationId) {
        setWatch({ ...observing, expectedId: reply.operationId });
      }
    } catch (error) {
      if (error instanceof ApiError && (error.code === "update_not_started" || [400, 403, 409, 413, 415, 421].includes(error.status))) {
        setWatch(undefined);
        if (error.code === "update_target_changed" && "expectedTarget" in input) setRequiresCheck(input.expectedTarget.checkedAt);
        setFeedback({ tone: "warning", text: error.message });
        setPollVersion((value) => value + 1);
        void loadHostUpdate({ force: true });
      } else if (observed.current?.operationId === previousId) {
        // A transport failure or uncertain admission is not grounds to resend.
        setWatch(observing);
        setFeedback({ tone: "warning", text: "Apply could not be confirmed. Looking for the update on the host…" });
      }
    } finally {
      clearTimeout(timeout);
      sending.current = false;
      setSubmitting(false);
    }
  };

  return { operation, isCurrent: operation !== null && currentId.current === operation.operationId, watch, read, submitting, requiresCheck, feedback, apply };
}
