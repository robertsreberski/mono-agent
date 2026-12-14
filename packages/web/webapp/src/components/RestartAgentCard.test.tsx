import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, api } from "../api";
import type { RestartOperation, RestartProposalPart, WebMessage } from "../types";
import { PersistedRestartProposalCard, RestartAgentCard } from "./RestartAgentCard";

const startAt = "2026-09-23T10:00:00.000Z";
const deadline = "2026-09-23T10:02:00.000Z";
const operation = (stage: RestartOperation["stage"], outcome?: RestartOperation["outcome"], reason?: string): RestartOperation => ({
  id: "web-op", sourceId: "agent-one", stage, requestedAt: startAt, deadline,
  ...(outcome === undefined ? {} : { outcome }), ...(reason === undefined ? {} : { reason }),
});
const proposal = (state: NonNullable<RestartProposalPart["restartable"]>["state"], operationId?: string) => ({
  threadId: "thread-one", messageId: "message-one", partId: "part-one",
  restartable: { state, ...(operationId === undefined ? {} : { operationId }),
    ...(state === "available" || state === "used" ? {} : { reason: `${state} reason` }) },
});
const base = { sourceId: "agent-one", agentLabel: "Agent One" } as const;

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe("RestartAgentCard", () => {
  it("shows one simple action, an inline advisory warning, and cancel without posting", () => {
    const post = vi.spyOn(api, "restartFromProposal");
    render(<RestartAgentCard {...base} reason="A short reason" proposal={proposal("available")} approximateRunningCount={3} />);
    expect(screen.getByText("A short reason")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Restart Agent One" }));
    expect(screen.getByText("About 3 running conversations will be interrupted (approximate).")).toBeVisible();
    expect(screen.getByText(/may interrupt active conversations/u)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(post).not.toHaveBeenCalled();
  });

  it("confirms once, shows server-owned progress, polls to success and stops on terminal", async () => {
    vi.useFakeTimers();
    const post = vi.spyOn(api, "restartFromProposal").mockResolvedValue(operation("requesting"));
    const status = vi.spyOn(api, "restartStatus").mockResolvedValueOnce(operation("restarting"))
      .mockResolvedValue(operation("back_online", "success"));
    render(<RestartAgentCard {...base} proposal={proposal("available")} />);
    fireEvent.click(screen.getByRole("button", { name: "Restart Agent One" }));
    const confirm = screen.getByRole("button", { name: "Confirm restart" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await act(async () => { await Promise.resolve(); });
    expect(post).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole("list", { name: "Restart progress" })).toHaveLength(1);
    await act(async () => { await Promise.resolve(); });
    expect(status).toHaveBeenCalledWith("agent-one", "web-op", expect.any(AbortSignal));
    const steps = screen.getByRole("list", { name: "Restart progress" });
    expect(screen.getByRole("heading", { name: "Restarting Agent One" })).toBeVisible();
    expect(steps.querySelector('[aria-current="step"]')).toHaveTextContent("Reconnect, in progress");
    expect(steps).toHaveTextContent("Request, doneRestart accepted, doneReconnect, in progress");
    expect(screen.queryByText(/back online/iu)).toBeNull();
    await act(async () => { vi.advanceTimersByTime(2_000); await Promise.resolve(); });
    expect(screen.getByText("Restarted — agent is back online.")).toBeVisible();
    const count = status.mock.calls.length;
    await act(async () => { vi.advanceTimersByTime(4_000); await Promise.resolve(); });
    expect(status).toHaveBeenCalledTimes(count);
  });

  it.each([
    ["failure" as const, "Restart failed: Supervisor refused."],
    ["not_confirmed" as const, "Restart not confirmed — check the agent. No ready process appeared."],
  ])("renders %s only from the operation DTO", (outcome, text) => {
    render(<RestartAgentCard {...base} initialOperation={operation("back_online", outcome,
      outcome === "failure" ? "Supervisor refused." : "No ready process appeared.")} />);
    expect(screen.getByText(text)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Confirm restart/u })).toBeNull();
  });

  it.each(["offline", "unsupported", "in_progress"] as const)("disables %s cards with the server reason", (state) => {
    render(<RestartAgentCard {...base} proposal={proposal(state)} />);
    expect(screen.getByRole("button", { name: "Restart Agent One" })).toBeDisabled();
    expect(screen.getByText(`${state} reason`)).toBeVisible();
  });

  it("renders an unused proposal from a previous agent generation as superseded, with no restart controls", () => {
    const stale = proposal("stale");
    render(<RestartAgentCard {...base} proposal={{ ...stale, restartable: {
      ...stale.restartable, reason: "The agent has restarted since this suggestion.",
    } }} />);
    expect(screen.getByText("The agent has restarted since this suggestion.")).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByLabelText("Restart progress")).toBeNull();
  });

  it("fails closed on a malformed used card without a pollable web id", () => {
    render(<RestartAgentCard {...base} proposal={proposal("used")} />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("This proposal was used, but its restart status is unavailable.")).toBeVisible();
  });

  it("rehydrates a used card from the linked WEB id and polls after remount", async () => {
    vi.useFakeTimers();
    const status = vi.spyOn(api, "restartStatus").mockResolvedValueOnce(operation("restarting"))
      .mockResolvedValue(operation("back_online", "success"));
    const { unmount } = render(<RestartAgentCard {...base} proposal={proposal("used", "web-op")} />);
    await act(async () => { await Promise.resolve(); });
    expect(status).toHaveBeenCalledTimes(1);
    unmount();
    await act(async () => { vi.advanceTimersByTime(4_000); await Promise.resolve(); });
    expect(status).toHaveBeenCalledTimes(1);
    render(<RestartAgentCard {...base} proposal={proposal("used", "web-op")} />);
    await act(async () => { await Promise.resolve(); });
    expect(status).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Restarted — agent is back online.")).toBeVisible();
  });

  it("never reopens a used proposal when its exact operation is temporarily unavailable", async () => {
    vi.useFakeTimers();
    const status = vi.spyOn(api, "restartStatus").mockRejectedValueOnce(new ApiError("Not found", 404))
      .mockResolvedValue(operation("back_online", "success"));
    render(<RestartAgentCard {...base} proposal={proposal("used", "web-op")} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText("Restart status is temporarily unavailable.")).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
    await act(async () => { vi.advanceTimersByTime(2_000); await Promise.resolve(); });
    expect(status).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Restarted — agent is back online.")).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("keeps Restart again available in settings and requires a fresh confirmation", () => {
    const post = vi.spyOn(api, "requestAgentRestart");
    render(<RestartAgentCard {...base} initialOperation={operation("back_online", "success")} allowRestartAgain />);
    expect(screen.getByText("Restarted — agent is back online.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Restart Agent One again" }));
    expect(screen.getByRole("button", { name: "Confirm restart" })).toBeVisible();
    expect(post).not.toHaveBeenCalled();
  });

  it("recovers a lost settings POST from the server's freshly recorded operation", async () => {
    vi.spyOn(api, "requestAgentRestart").mockRejectedValue(new TypeError("Lost response"));
    // Baseline before the click: no operation. After the lost POST: a new one.
    vi.spyOn(api, "latestAgentRestart").mockResolvedValueOnce(null).mockResolvedValue(operation("restarting"));
    const status = vi.spyOn(api, "restartStatus").mockResolvedValue(operation("back_online", "success"));
    render(<RestartAgentCard {...base} />);
    fireEvent.click(screen.getByRole("button", { name: "Restart Agent One" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm restart" }));
    for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); });
    expect(api.latestAgentRestart).toHaveBeenCalledWith("agent-one");
    expect(status).toHaveBeenCalledWith("agent-one", "web-op", expect.any(AbortSignal));
    expect(screen.getByText("Restarted — agent is back online.")).toBeVisible();
  });

  it("never adopts the pre-click operation after a lost settings POST, whatever its timestamp says", async () => {
    vi.spyOn(api, "requestAgentRestart").mockRejectedValue(new TypeError("Lost response"));
    // An earlier, already finished restart whose server timestamp is AHEAD of
    // the browser clock (skewed client). A clock comparison would adopt it.
    const earlier = { ...operation("back_online", "success"), id: "earlier-op",
      requestedAt: new Date(Date.now() + 60_000).toISOString() };
    vi.spyOn(api, "latestAgentRestart").mockResolvedValue(earlier);
    const status = vi.spyOn(api, "restartStatus");
    render(<RestartAgentCard {...base} />);
    fireEvent.click(screen.getByRole("button", { name: "Restart Agent One" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm restart" }));
    for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); });
    expect(screen.getByText("Couldn't confirm the request was received — check the agent. You can retry.")).toBeVisible();
    expect(screen.queryByText("Restarted — agent is back online.")).toBeNull();
    expect(status).not.toHaveBeenCalled();
  });

  it("recovers a proposal only when its persisted part links the same web operation", async () => {
    vi.spyOn(api, "restartFromProposal").mockRejectedValue(new TypeError("Lost response"));
    vi.spyOn(api, "latestAgentRestart").mockResolvedValue(operation("restarting"));
    vi.spyOn(api, "message").mockResolvedValue({ parts: [{ type: "restart_proposal", id: "part-one",
      restartable: { state: "used", operationId: "web-op" } }] } as never);
    const status = vi.spyOn(api, "restartStatus").mockResolvedValue(operation("back_online", "success"));
    render(<RestartAgentCard {...base} proposal={proposal("available")} />);
    fireEvent.click(screen.getByRole("button", { name: "Restart Agent One" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm restart" }));
    await act(async () => { await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    expect(api.message).toHaveBeenCalledWith("thread-one", "message-one");
    expect(status).toHaveBeenCalled();
    expect(screen.getByText("Restarted — agent is back online.")).toBeVisible();
  });

  it("shows a definitive refusal as failure but leaves an unrecovered ambiguous request neutral and retryable", async () => {
    vi.spyOn(api, "latestAgentRestart").mockResolvedValue(null);
    const post = vi.spyOn(api, "requestAgentRestart").mockRejectedValueOnce(new ApiError("Restart=no", 409, "restart_unsupported"))
      .mockRejectedValueOnce(new TypeError("Lost connection"));
    const first = render(<RestartAgentCard {...base} />);
    fireEvent.click(screen.getByRole("button", { name: "Restart Agent One" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm restart" }));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText("Restart failed: Restart=no")).toBeVisible();
    first.unmount();
    render(<RestartAgentCard {...base} />);
    fireEvent.click(screen.getByRole("button", { name: "Restart Agent One" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm restart" }));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText("Couldn't confirm the request was received — check the agent. You can retry.")).toBeVisible();
    expect(screen.queryByText(/Restart not confirmed/u)).toBeNull();
    expect(screen.getByRole("button", { name: "Restart Agent One" })).toBeEnabled();
    expect(post).toHaveBeenCalledTimes(2);
  });
});

describe("RestartAgentCard progress", () => {
  it("is one shared progress panel while the console sends the request, then focuses its title", async () => {
    let resolve!: (value: RestartOperation) => void;
    vi.spyOn(api, "restartFromProposal").mockImplementation(() => new Promise((done) => { resolve = done; }));
    vi.spyOn(api, "restartStatus").mockReturnValue(new Promise(() => undefined));
    const { container } = render(<RestartAgentCard {...base} proposal={proposal("available")} />);
    fireEvent.click(screen.getByRole("button", { name: "Restart Agent One" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm restart" }));
    const title = screen.getByRole("heading", { name: "Asking Agent One to restart…", level: 3 });
    const panel = screen.getByRole("region", { name: "Asking Agent One to restart…" });
    expect(panel).toHaveClass("host-update-progress", "lifecycle-progress", "restart-agent-progress");
    expect(panel).toHaveAttribute("data-result", "active");
    expect(container.querySelector(".restart-agent-card")).toBeNull();
    expect(document.activeElement).toBe(title);
    const steps = screen.getByRole("list", { name: "Restart progress" });
    expect(steps).toHaveTextContent("Request, in progressRestart, pendingReconnect, pending");
    expect(steps.querySelectorAll(".host-update-bar-fill")).toHaveLength(0);
    expect(screen.queryByRole("button")).toBeNull();
    await act(async () => { resolve(operation("restarting")); await Promise.resolve(); });
    expect(screen.getByRole("heading", { name: "Restarting Agent One" })).toBe(title);
    expect(screen.getAllByRole("list", { name: "Restart progress" })).toHaveLength(1);
  });

  it("restores an in-flight card without taking focus and keeps a failed poll inside the panel", async () => {
    vi.spyOn(api, "restartStatus").mockRejectedValue(new TypeError("Offline"));
    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    render(<RestartAgentCard {...base} proposal={proposal("used", "web-op")} />);
    expect(screen.getByRole("heading", { name: "Checking restart status…" })).toBeVisible();
    await act(async () => { await Promise.resolve(); });
    const panel = screen.getByRole("region", { name: "Checking restart status…" });
    expect(within(panel).getByRole("status")).toHaveTextContent("Restart status is temporarily unavailable.");
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("never marks an unconfirmed acceptance done and keeps checking for a new process", () => {
    vi.spyOn(api, "restartStatus").mockReturnValue(new Promise(() => undefined));
    render(<RestartAgentCard {...base} initialOperation={operation("requesting", undefined,
      "The restart request was sent, but acceptance was not confirmed.")} />);
    expect(screen.getByRole("heading", { name: "Waiting for Agent One to reconnect" })).toBeVisible();
    const steps = screen.getByRole("list", { name: "Restart progress" });
    expect(steps).toHaveTextContent("Request, doneRestart not confirmedReconnect, in progress");
    expect(steps.querySelectorAll(".host-update-bar-fill")).toHaveLength(1);
    expect(screen.getByText(/acceptance was not confirmed\. .*doesn't mean the restart failed/u)).toBeVisible();
  });
});

describe("PersistedRestartProposalCard", () => {
  const persistedMessage = (id: string, operationId: string): WebMessage => ({
    id: "message-one", threadId: "thread-one", role: "assistant", status: "complete",
    createdAt: startAt, updatedAt: startAt, attachments: [],
    parts: [{ type: "restart_proposal", id, restartable: { state: "used", operationId } }],
  });

  it("fails closed when the cached card cannot be checked and retries the exact persisted part", async () => {
    const read = vi.spyOn(api, "message").mockRejectedValueOnce(new TypeError("Offline"))
      .mockResolvedValue(persistedMessage("part-one", "web-op"));
    const status = vi.spyOn(api, "restartStatus").mockResolvedValue(operation("back_online", "success"));
    const post = vi.spyOn(api, "restartFromProposal");
    render(<PersistedRestartProposalCard {...base} proposal={proposal("available")} />);
    expect(screen.getByText("Checking restart status…")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Restart Agent One" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Check restart status" }));
    expect(await screen.findByText("Restarted — agent is back online.")).toBeVisible();
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenLastCalledWith("thread-one", "message-one", expect.any(AbortSignal));
    expect(status).toHaveBeenCalledExactlyOnceWith("agent-one", "web-op", expect.any(AbortSignal));
    expect(screen.queryByRole("button")).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  it("never adopts a different proposal's latest operation from the same message", async () => {
    vi.spyOn(api, "message").mockResolvedValue(persistedMessage("another-part", "other-op"));
    const status = vi.spyOn(api, "restartStatus");
    render(<PersistedRestartProposalCard {...base} proposal={proposal("available")} />);
    expect(await screen.findByText("This restart proposal is unavailable.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Restart Agent One" })).toBeDisabled();
    expect(status).not.toHaveBeenCalled();
  });
});
