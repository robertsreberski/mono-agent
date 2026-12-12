import { useState } from "react";

import { api } from "../api";
import { useConsoleStore } from "../console-store";
import { sharedChromeChip, useSharedChromeStatus } from "../shared-chrome";

const tabs = (count: number): string => count === 0 ? "" : ` · ${String(count)} ${count === 1 ? "tab" : "tabs"}`;

/**
 * Shared Chrome in the conversation header: off, on, who is driving, or an
 * agent waiting for the user (BrowserHandoff) with Done and Cancel.
 */
export function SharedChromeChip() {
  const { selectedThread } = useConsoleStore();
  const { status, seen, apply } = useSharedChromeStatus();
  const [answering, setAnswering] = useState(false);
  const [failed, setFailed] = useState(false);
  const chip = sharedChromeChip(status, selectedThread ?? null, seen);
  if (chip === null) return null;

  if (chip.kind === "needs-you") {
    const answer = (outcome: "done" | "cancelled"): void => {
      setAnswering(true);
      setFailed(false);
      void api.answerBrowserHandoff(chip.handoff.handoffId, outcome)
        .then(apply, () => setFailed(true))
        .finally(() => setAnswering(false));
    };
    return (
      <span className="shared-chrome-chip is-needs-you" role="group" aria-label="Agent needs you in Chrome">
        <span className="shared-chrome-label" title={chip.handoff.reason}>
          <i aria-hidden="true" />
          <span className="shared-chrome-title shared-chrome-long">Chrome needs you</span>
          <span className="shared-chrome-title shared-chrome-short">Needs you</span>
          <span className="shared-chrome-reason">{chip.handoff.reason}</span>
        </span>
        <button type="button" className="shared-chrome-answer is-done" disabled={answering} onClick={() => answer("done")}>Done</button>
        <button type="button" className="shared-chrome-answer" disabled={answering} onClick={() => answer("cancelled")}>Cancel</button>
        {failed && <span className="shared-chrome-error" role="alert">Not sent. Try again.</span>}
      </span>
    );
  }

  const [label, title] = chip.kind === "off"
    ? ["Chrome off", "Shared Chrome is off: mono-agent for Chrome is not connected. Agents here use an isolated browser without your logins."]
    : chip.kind === "user-driving"
      ? [`You're driving${tabs(chip.tabCount)}`, "You took over a tab: the agent's input there is paused until you hand it back or stop for 30 seconds."]
      : chip.kind === "agent-driving"
        ? [`Agent driving${tabs(chip.tabCount)}`, "The agent is working in this conversation's Chrome tab group."]
        : [`Chrome on${tabs(chip.tabCount)}`, "Shared Chrome is connected: browser commands in this conversation use its tab group in your Chrome."];
  return (
    <span className={`shared-chrome-chip is-${chip.kind}`} role="status" title={title} aria-label={`Shared Chrome: ${label}`}>
      <i aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}
