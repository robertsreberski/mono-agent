import type { ToolCallMessagePartProps } from "@assistant-ui/react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { api } from "../api";
import { writeDataModeSetting } from "../data-mode";
import type { AskSnapshot } from "../types";
import { AskReconciliationProvider, ToolFallback } from "./Messages";

// A far-past stamp, expressed RELATIVE to whatever clock is in force: `0` is an
// epoch millisecond, and under a fake clock set near zero it reads as "the
// stream moved a moment ago" -- which silently spends the one give-way round
// the cases below are about.
const longAgo = (): number => Date.now() - 3_600_000;
const storeMock = vi.hoisted(() => ({ transcriptMovedAt: (): number => Date.now() - 3_600_000 }));

// One object, as the real store hands out: a fresh one per render would give
// every field a new identity and restart anything keyed on one.
const consoleStore = {
  selectedThread: { id: "thread-1" },
  selectedAgent: { status: "online" },
  connection: "live",
  transcriptMovedAt: (): number => storeMock.transcriptMovedAt(),
};

vi.mock("../console-store", () => ({ useConsoleStore: () => consoleStore }));

const snapshot: AskSnapshot = {
  interactionId: "ask-test",
  message: "Morning briefing and reply draft",
  questions: [
    {
      id: "q0",
      header: "Delivery",
      question: "What should I do with the draft?",
      options: [
        { id: "q0o0", label: "Send", description: "Send it now." },
        { id: "q0o1", label: "Skip", description: "Leave it unsent." },
        { id: "q0o2", label: "Revise", description: "Keep editing it." },
      ],
      multiSelect: false,
    },
    {
      id: "q1",
      header: "Follow-up",
      question: "Which follow-ups should be included?",
      options: [
        { id: "q1o0", label: "Owner", description: "Name the owner." },
        { id: "q1o1", label: "Deadline", description: "Include the deadline." },
      ],
      multiSelect: true,
    },
  ],
  answers: [],
  activeQuestionIndex: 0,
  status: "pending",
  createdAt: "2026-07-21T09:00:00.000Z",
  expiresAt: "2099-07-21T09:10:00.000Z",
};

const toolArgs = JSON.parse(JSON.stringify({
  message: snapshot.message,
  questions: snapshot.questions,
})) as ToolCallMessagePartProps["args"];

function askUserTool() {
  return (
    <AskReconciliationProvider>
      <ToolFallback
        type="tool-call"
        toolName="AskUser"
        toolCallId="tool-1"
        args={toolArgs}
        argsText={JSON.stringify(toolArgs)}
        result={undefined}
        isError={false}
        status={{ type: "running" }}
        addResult={vi.fn()}
        resume={vi.fn()}
        respondToApproval={vi.fn()}
      />
    </AskReconciliationProvider>
  );
}

async function renderAnsweredSnapshot(answered: AskSnapshot) {
  vi.spyOn(api, "pendingAsk").mockResolvedValue(answered);
  const rendered = render(askUserTool());
  await screen.findByText("Answered");
  return rendered;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("AskUser web form", () => {
  it("Interrupted card cannot answer a later ask", async () => {
    const later = { ...snapshot, interactionId: "fictional-later-ask", message: "Fictional later question.", createdAt: "2000-01-01T00:00:00.000Z", expiresAt: null };
    vi.spyOn(api, "pendingAsk").mockResolvedValue(later);
    vi.spyOn(api, "ask").mockResolvedValue(later);
    const submit = vi.spyOn(api, "submitAsk").mockResolvedValue({ accepted: true, snapshot: { ...later, status: "answered" } });
    const card = (id: string, status: ToolCallMessagePartProps["status"], message: string) => (
      <ToolFallback key={id} type="tool-call" toolName="AskUser" toolCallId={id} args={{ message }} argsText="{}"
        result={undefined} isError={status.type !== "running"} status={status} addResult={vi.fn()} resume={vi.fn()} respondToApproval={vi.fn()} />
    );
    const { container } = render(<AskReconciliationProvider>
      {card("fictional-new", { type: "running" }, "Fictional later question.")}
      {card("fictional-old", { type: "incomplete", reason: "other" }, "Fictional old question.")}
    </AskReconciliationProvider>);
    await screen.findByRole("button", { name: "Submit answers" });
    const [active, old] = [...container.querySelectorAll<HTMLElement>(".ask-user-card")];
    expect(within(old!).queryByRole("button", { name: "Submit answers" })).not.toBeInTheDocument();
    expect(within(old!).getByText("Question interrupted")).toBeVisible();
    expect(within(old!).queryByText(/Question unavailable/)).not.toBeInTheDocument();
    expect(old).not.toHaveClass("is-pending");
    fireEvent.click(within(active!).getByRole("radio", { name: /Send/ }));
    fireEvent.click(within(active!).getByRole("checkbox", { name: /Owner/ }));
    fireEvent.click(within(active!).getByRole("button", { name: "Submit answers" }));
    await waitFor(() => expect(submit).toHaveBeenCalledWith("thread-1", "fictional-later-ask", expect.any(Array)));
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it.each(["recorded-result", "running", "non-error"])("does not flag the %s AskUser card before a pending snapshot arrives", (kind) => {
    vi.spyOn(api, "pendingAsk").mockResolvedValue(undefined);
    vi.spyOn(api, "ask").mockResolvedValue(undefined);
    render(<AskReconciliationProvider>
      <ToolFallback type="tool-call" toolName="AskUser" toolCallId="fictional-unaffected" args={{}} argsText="{}"
        result={kind === "recorded-result" ? "Fictional terminal result." : undefined} isError={kind !== "non-error"}
        status={kind === "running" ? { type: "running" } : { type: "incomplete", reason: "other" }}
        addResult={vi.fn()} resume={vi.fn()} respondToApproval={vi.fn()} />
    </AskReconciliationProvider>);
    const card = screen.getByRole("region", { name: "Question from the agent" });
    expect(within(card).getByRole("heading", { name: kind === "running" ? "Preparing the questions…" : "Question unavailable" })).toBeVisible();
    expect(card).not.toHaveClass("is-pending");
    expect(screen.queryByText("Question interrupted")).not.toBeInTheDocument();
  });

  it("announces the pending snapshot and renders its message as safe Markdown", async () => {
    const formatted = { ...snapshot, message: [
      "Review the **fictional cache** plan.",
      "- Read the old entry\n- Write the new key",
      "1. Run the tests\n2. Compare the output",
      "`cache:v2`",
      "```text\ncache:v1 → cache:v2\n```",
      '<span data-fictional-raw-html>Raw HTML</span>',
      '![Example map](https://example.test/fictional-map.png)',
    ].join("\n\n") };
    vi.spyOn(api, "pendingAsk").mockResolvedValue(formatted);
    vi.spyOn(api, "ask").mockResolvedValue(formatted);
    render(askUserTool());

    const card = screen.getByRole("region", { name: "Question from the agent" });
    const announcement = within(card).getByRole("status");
    expect(await within(announcement).findByRole("heading", { name: "Input required" })).toBeVisible();
    expect(card).toHaveClass("is-pending");
    // The Markdown primitive can commit its content a render after the heading on a cold, loaded run.
    await waitFor(() => expect(card.querySelector(".ask-user-context p strong")).toHaveTextContent("fictional cache"));
    expect(card.querySelectorAll(".ask-user-context ul li")).toHaveLength(2);
    expect(card.querySelectorAll(".ask-user-context ol li")).toHaveLength(2);
    expect(card.querySelector(".ask-user-context p code")).toHaveTextContent("cache:v2");
    expect(card.querySelector(".ask-user-context pre code")).toHaveTextContent("cache:v1 → cache:v2");
    expect(card.querySelector("[data-fictional-raw-html]")).toBeNull();
    expect(within(card).queryByRole("img")).not.toBeInTheDocument();
    expect(within(card).queryByText(snapshot.message!)).not.toBeInTheDocument();
  });

  it("keeps earlier answers disabled and switches between a single option and custom reply", async () => {
    const inProgress: AskSnapshot = {
      ...snapshot,
      questions: [snapshot.questions[0]!, { ...snapshot.questions[1]!, multiSelect: false }],
      answers: [{ questionId: "q0", selectedOptionIds: ["q0o0"] }],
      activeQuestionIndex: 1,
    };
    vi.spyOn(api, "pendingAsk").mockResolvedValue(inProgress);
    vi.spyOn(api, "ask").mockResolvedValue(inProgress);
    const submit = vi.spyOn(api, "submitAsk").mockResolvedValue({ accepted: true, snapshot: { ...inProgress, status: "answered" } });
    render(askUserTool());

    const prior = await screen.findByRole("radio", { name: /Send/ });
    expect(prior).toBeDisabled();
    expect(prior).toBeChecked();
    const choice = screen.getByRole("radio", { name: /Deadline/ });
    const reply = screen.getAllByRole("textbox", { name: "Custom reply" })[1]!;
    fireEvent.click(choice);
    fireEvent.change(reply, { target: { value: "Review in the morning" } });
    expect(choice).not.toBeChecked();
    fireEvent.click(choice);
    expect(reply).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "Submit answers" }));
    await screen.findByRole("heading", { name: "Answered" });
    expect(submit).toHaveBeenCalledWith("thread-1", snapshot.interactionId, [{ questionId: "q1", selectedOptionIds: ["q1o1"] }]);
    expect(screen.getByRole("region", { name: "Question from the agent" })).not.toHaveClass("is-pending");
  });

  it("marks a non-blank custom reply as the selected answer", async () => {
    vi.spyOn(api, "pendingAsk").mockResolvedValue(snapshot);
    vi.spyOn(api, "ask").mockResolvedValue(snapshot);
    render(askUserTool());

    const [single, multi] = await screen.findAllByRole("textbox", { name: "Custom reply" });
    const field = (textbox: HTMLElement) => textbox.closest("label")!;
    expect(field(single!)).not.toHaveClass("is-selected");
    fireEvent.click(screen.getByRole("radio", { name: /Send/ }));
    fireEvent.change(single!, { target: { value: "   " } });
    expect(field(single!)).not.toHaveClass("is-selected");
    expect(screen.getByRole("radio", { name: /Send/ }).closest("label")).toHaveClass("is-selected");
    fireEvent.change(single!, { target: { value: "Hold it until Friday" } });
    // Single-select: the custom reply takes over the selected state from the option.
    expect(field(single!)).toHaveClass("is-selected");
    expect(field(single!).querySelector(".ask-user-other-mark")).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByRole("radio", { name: /Send/ }).closest("label")).not.toHaveClass("is-selected");
    fireEvent.change(single!, { target: { value: "" } });
    expect(field(single!)).not.toHaveClass("is-selected");
    expect(field(single!).querySelector(".ask-user-other-mark")).toBeNull();

    // Multi-select: the custom reply is sent with the options, so both stay selected.
    fireEvent.click(screen.getByRole("checkbox", { name: /Owner/ }));
    fireEvent.change(multi!, { target: { value: "Also mention risk" } });
    expect(field(multi!)).toHaveClass("is-selected");
    expect(screen.getByRole("checkbox", { name: /Owner/ }).closest("label")).toHaveClass("is-selected");
    // The visual mark adds nothing to the accessible name.
    expect(screen.getAllByRole("textbox", { name: "Custom reply" })).toHaveLength(2);
  });

  it("keeps an earlier custom-reply answer highlighted and leaves blank ones quiet", async () => {
    const inProgress: AskSnapshot = {
      ...snapshot,
      questions: [snapshot.questions[0]!, snapshot.questions[1]!, { ...snapshot.questions[0]!, id: "q2" }],
      answers: [
        { questionId: "q0", selectedOptionIds: [], customReply: "Hold it until Friday" },
        { questionId: "q1", selectedOptionIds: ["q1o0"] },
      ],
      activeQuestionIndex: 2,
    };
    vi.spyOn(api, "pendingAsk").mockResolvedValue(inProgress);
    vi.spyOn(api, "ask").mockResolvedValue(inProgress);
    render(askUserTool());

    const [customPrior, optionPrior, active] = await screen.findAllByRole("textbox", { name: "Custom reply" });
    expect(customPrior).toBeDisabled();
    expect(customPrior).toHaveValue("Hold it until Friday");
    expect(customPrior!.closest("label")).toHaveClass("is-selected");
    expect(optionPrior).toBeDisabled();
    expect(optionPrior!.closest("label")).not.toHaveClass("is-selected");
    expect(active!.closest("label")).not.toHaveClass("is-selected");
  });

  it("does not locally expire a pending snapshot whose expiry is explicitly null", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2200-01-01T00:00:00.000Z"));
    const noExpiry = { ...snapshot, expiresAt: null };
    vi.spyOn(api, "pendingAsk").mockResolvedValue(noExpiry);
    vi.spyOn(api, "ask").mockResolvedValue(noExpiry);
    render(askUserTool());
    expect(await screen.findByRole("button", { name: "Submit answers" })).toBeVisible();
    expect(screen.queryByText("This question expired.")).not.toBeInTheDocument();
  });

  it("renders all questions together and submits option plus custom answers atomically", async () => {
    const answered: AskSnapshot = {
      ...snapshot,
      answers: [
        { questionId: "q0", selectedOptionIds: ["q0o0"] },
        { questionId: "q1", selectedOptionIds: ["q1o1"], customReply: "Also mention risk" },
      ],
      status: "answered",
    };
    vi.spyOn(api, "pendingAsk").mockResolvedValue(snapshot);
    vi.spyOn(api, "ask").mockResolvedValue(snapshot);
    const submitAsk = vi.spyOn(api, "submitAsk").mockResolvedValue({
      accepted: true,
      snapshot: answered,
    });

    render(askUserTool());

    expect(await screen.findByText("What should I do with the draft?")).toBeVisible();
    expect(screen.getByText("Which follow-ups should be included?")).toBeVisible();
    expect(screen.getByText("Morning briefing and reply draft")).toBeVisible();

    fireEvent.click(screen.getByRole("radio", { name: /Send/u }));
    fireEvent.click(screen.getByRole("checkbox", { name: /Deadline/u }));
    fireEvent.change(screen.getAllByRole("textbox")[1]!, { target: { value: "Also mention risk" } });
    fireEvent.click(screen.getByRole("button", { name: "Submit answers" }));

    await waitFor(() => expect(submitAsk).toHaveBeenCalledWith("thread-1", "ask-test", [
      { questionId: "q0", selectedOptionIds: ["q0o0"] },
      { questionId: "q1", selectedOptionIds: ["q1o1"], customReply: "Also mention risk" },
    ]));
    // Re-query inside waitFor rather than asserting on the handle findByText returns. The
    // completion notice re-renders right after it first appears, so under load the captured node
    // was already detached by the time the assertion ran — "element is not in the document" for an
    // element that is on screen.
    await waitFor(() => expect(screen.getByText("Answered")).toBeVisible());
    expect(screen.getByText("Delivery: Send")).toBeVisible();
    expect(screen.getByText("Follow-up: Deadline")).toBeVisible();
    expect(screen.queryByText("Also mention risk")).not.toBeInTheDocument();
  });

  it("keeps a submitted answer terminal when an older exact poll resolves pending", async () => {
    const answered: AskSnapshot = {
      ...snapshot,
      answers: [
        { questionId: "q0", selectedOptionIds: ["q0o0"] },
        { questionId: "q1", selectedOptionIds: ["q1o1"] },
      ],
      status: "answered",
    };
    let releaseStalePoll!: (value: AskSnapshot | undefined) => void;
    const stalePoll = new Promise<AskSnapshot | undefined>((resolve) => {
      releaseStalePoll = resolve;
    });
    vi.spyOn(api, "pendingAsk").mockResolvedValue(snapshot);
    vi.spyOn(api, "ask").mockReturnValue(stalePoll);
    vi.spyOn(api, "submitAsk").mockResolvedValue({ accepted: true, snapshot: answered });

    const { container } = render(askUserTool());
    expect(await screen.findByText("What should I do with the draft?")).toBeVisible();
    await waitFor(() => expect(api.ask).toHaveBeenCalledWith(
      "thread-1",
      snapshot.interactionId,
      expect.any(AbortSignal),
    ));

    fireEvent.click(screen.getByRole("radio", { name: /Send/u }));
    fireEvent.click(screen.getByRole("checkbox", { name: /Deadline/u }));
    fireEvent.click(screen.getByRole("button", { name: "Submit answers" }));
    await screen.findByText("Answered");

    await act(async () => {
      releaseStalePoll(snapshot);
      await stalePoll;
    });

    expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(screen.getByRole("status")).toHaveTextContent("Answered");
    expect(screen.getByText("Delivery: Send")).toBeVisible();
    expect(screen.getByText("Follow-up: Deadline")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Submit answers" })).not.toBeInTheDocument();
  });

  it("renders one resolved answer compactly for a two-question AskUser", async () => {
    const answered: AskSnapshot = {
      ...snapshot,
      answers: [{
        questionId: "q0",
        selectedOptionIds: ["q0o0", "stale-option", "q0o2"],
      }],
      status: "answered",
    };

    const { container } = await renderAnsweredSnapshot(answered);

    expect(screen.getByRole("status")).toHaveTextContent("Answered");
    expect(container.querySelector(".ask-user-summary-line")?.textContent).toBe("Send, Revise");
    expect(container.querySelector("form")).toBeNull();
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("renders one custom-only answer with its operator-private text", async () => {
    const answered: AskSnapshot = {
      ...snapshot,
      answers: [{
        questionId: "q1",
        selectedOptionIds: ["stale-option"],
        customReply: "Name the owner before sending",
      }],
      status: "answered",
    };

    const { container } = await renderAnsweredSnapshot(answered);

    expect(container.querySelector(".ask-user-summary-line")?.textContent).toBe(
      "Answer: Name the owner before sending",
    );
  });

  it("attributes multiple answers in answer order and keeps custom text operator-private", async () => {
    const answered: AskSnapshot = {
      ...snapshot,
      answers: [
        {
          questionId: "q1",
          selectedOptionIds: ["q1o1", "stale-option", "q1o0"],
          customReply: "labels take precedence",
        },
        {
          questionId: "stale-question",
          selectedOptionIds: ["q0o0"],
          customReply: "omit unknown question",
        },
        {
          questionId: "q0",
          selectedOptionIds: ["stale-option"],
          customReply: "Rewrite the opening",
        },
      ],
      status: "answered",
    };

    const { container } = await renderAnsweredSnapshot(answered);
    const lines = [...container.querySelectorAll(".ask-user-summary-line")]
      .map((element) => element.textContent);

    expect(lines).toEqual([
      "Follow-up: Deadline, Owner",
      "Delivery: Rewrite the opening",
    ]);
    expect(screen.queryByText("labels take precedence")).not.toBeInTheDocument();
    expect(screen.queryByText("omit unknown question")).not.toBeInTheDocument();
  });

  it.each([
    {
      name: "an unknown question with custom text",
      answers: [{
        questionId: "stale-question",
        selectedOptionIds: ["q0o0"],
        customReply: "do not attribute this",
      }],
    },
    {
      name: "known-question unknown options without custom text",
      answers: [{ questionId: "q0", selectedOptionIds: ["stale-option"] }],
    },
    {
      name: "multiple entries with no resolvable output",
      answers: [
        {
          questionId: "stale-question",
          selectedOptionIds: ["q0o0"],
          customReply: "do not attribute this",
        },
        { questionId: "q0", selectedOptionIds: ["stale-option"] },
      ],
    },
  ] satisfies ReadonlyArray<{
    readonly name: string;
    readonly answers: AskSnapshot["answers"];
  }>)("keeps bare completion text for $name", async ({ answers }) => {
    const { container } = await renderAnsweredSnapshot({
      ...snapshot,
      answers,
      status: "answered",
    });

    expect(screen.getByRole("status")).toHaveTextContent(/^Answered$/u);
    expect(container.querySelector(".ask-user-summary-line")).toBeNull();
  });

  it("keeps answered AskUser rerender idempotence without duplicating the completion summary", async () => {
    const answered: AskSnapshot = {
      ...snapshot,
      answers: [{ questionId: "q0", selectedOptionIds: ["q0o0"] }],
      status: "answered",
    };
    vi.spyOn(api, "pendingAsk").mockResolvedValue(answered);
    const { container, rerender } = render(askUserTool());
    await screen.findByText("Answered");

    rerender(askUserTool());

    expect(container.querySelectorAll(".ask-user-card")).toHaveLength(1);
    expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(container.querySelectorAll(".ask-user-summary-line")).toHaveLength(1);
    expect(container.querySelector(".ask-user-summary-line")?.textContent).toBe("Send");
  });

  it("re-reads a completed card by its exact interaction id and converges after another destination answers", async () => {
    vi.spyOn(api, "pendingAsk");
    vi.spyOn(api, "ask")
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValue({ ...snapshot, status: "answered" });

    render(
      <AskReconciliationProvider>
        <ToolFallback
          type="tool-call"
          toolName="AskUser"
          toolCallId="tool-old"
          args={{}}
          argsText="{}"
          result={{ structuredContent: { interactionId: snapshot.interactionId } }}
          isError={false}
          status={{ type: "complete" }}
          addResult={vi.fn()}
          resume={vi.fn()}
          respondToApproval={vi.fn()}
        />
      </AskReconciliationProvider>,
    );

    expect(await screen.findByText("Answered", {}, { timeout: 3_000 })).toBeVisible();
    expect(api.ask).toHaveBeenCalledTimes(2);
    expect(api.pendingAsk).not.toHaveBeenCalled();
  });

  // Production shape check. AskUser's tool result reaching the console is the model-facing
  // SENTENCE ("The user answered:\n- ..."), never an object — the machine-readable
  // {interactionId, answered} lives in the MCP structuredContent, which now rides beside
  // it in the tool-call artifact envelope. Before that payload was carried, an answered
  // card had no interactionId and no durable status, so the coordinator marked it
  // unresolved-and-not-running and it rendered "Question unavailable" the instant the
  // answer landed. Note the other tests in this file pass `result` as an object, which is
  // why they never caught this.
  it("renders an answered card from structuredResult when the tool result is a plain string", async () => {
    vi.spyOn(api, "ask");
    vi.spyOn(api, "pendingAsk");

    render(
      <AskReconciliationProvider>
        <ToolFallback
          type="tool-call"
          toolName="AskUser"
          toolCallId="tool-answered"
          args={{ message: "Morning briefing and reply draft" }}
          argsText="{}"
          result={"The user answered:\n- Delivery: Send"}
          artifact={{
            structuredResult: {
              ok: true,
              answered: true,
              interactionId: "ask-answered",
              answers: [{ questionId: "q0", selectedOptionIds: ["q0o0"] }],
            },
          }}
          isError={false}
          status={{ type: "complete" }}
          addResult={vi.fn()}
          resume={vi.fn()}
          respondToApproval={vi.fn()}
        />
      </AskReconciliationProvider>,
    );

    expect(await screen.findByText(/^Answered$/u)).toBeVisible();
    expect(screen.queryByText(/Question unavailable/u)).not.toBeInTheDocument();
    // The durable status is authoritative, so the card never has to ask the agent.
    expect(api.pendingAsk).not.toHaveBeenCalled();
  });

  it("reports an expired ask from structuredResult rather than calling it unavailable", async () => {
    vi.spyOn(api, "ask");

    render(
      <AskReconciliationProvider>
        <ToolFallback
          type="tool-call"
          toolName="AskUser"
          toolCallId="tool-expired"
          args={{}}
          argsText="{}"
          result={"The user did not answer within the wait window."}
          artifact={{
            structuredResult: {
              ok: true,
              answered: false,
              reason: "timeout",
              interactionId: "ask-expired",
            },
          }}
          isError={false}
          status={{ type: "complete" }}
          addResult={vi.fn()}
          resume={vi.fn()}
          respondToApproval={vi.fn()}
        />
      </AskReconciliationProvider>,
    );

    expect(await screen.findByText(/Question expired/u)).toBeVisible();
    expect(screen.queryByText(/Question unavailable/u)).not.toBeInTheDocument();
  });

  it("never lets an old card adopt a different interaction and becomes non-actionable after eviction", async () => {
    vi.spyOn(api, "pendingAsk");
    vi.spyOn(api, "ask").mockResolvedValue({ ...snapshot, interactionId: "ask-newer" });

    render(
      <AskReconciliationProvider>
        <ToolFallback
          type="tool-call"
          toolName="AskUser"
          toolCallId="tool-old"
          args={{}}
          argsText="{}"
          result={{ structuredContent: { interactionId: "ask-old" } }}
          isError={false}
          status={{ type: "complete" }}
          addResult={vi.fn()}
          resume={vi.fn()}
          respondToApproval={vi.fn()}
        />
      </AskReconciliationProvider>,
    );

    expect(await screen.findByText(/Question unavailable/u)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Submit/u })).not.toBeInTheDocument();
    expect(api.pendingAsk).not.toHaveBeenCalled();
  });

  it("derives expiry from expiresAt and does not render an actionable form", async () => {
    vi.spyOn(api, "ask").mockResolvedValue({
      ...snapshot,
      expiresAt: "2000-01-01T00:00:00.000Z",
    });

    render(
      <AskReconciliationProvider>
        <ToolFallback
          type="tool-call"
          toolName="AskUser"
          toolCallId="tool-expired"
          args={{}}
          argsText="{}"
          result={{ interactionId: snapshot.interactionId }}
          isError={false}
          status={{ type: "complete" }}
          addResult={vi.fn()}
          resume={vi.fn()}
          respondToApproval={vi.fn()}
        />
      </AskReconciliationProvider>,
    );

    expect(await screen.findByText("Question expired")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Submit/u })).not.toBeInTheDocument();
  });

  it("keeps the canonical terminal tool outcome visible after agent history eviction", async () => {
    vi.spyOn(api, "ask").mockResolvedValue(undefined);

    render(
      <AskReconciliationProvider>
        <ToolFallback
          type="tool-call"
          toolName="AskUser"
          toolCallId="tool-restarted"
          args={{}}
          argsText="{}"
          result={{
            structuredContent: {
              interactionId: snapshot.interactionId,
              answered: true,
              answers: [{ questionId: "q0", selectedOptionIds: ["q0o0"] }],
            },
          }}
          isError={false}
          status={{ type: "complete" }}
          addResult={vi.fn()}
          resume={vi.fn()}
          respondToApproval={vi.fn()}
        />
      </AskReconciliationProvider>,
    );

    expect(await screen.findByRole("status")).toHaveTextContent("Answered");
    await waitFor(() => expect(api.ask).toHaveBeenCalledWith("thread-1", "ask-test", expect.any(AbortSignal)));
    expect(screen.queryByRole("button", { name: /Submit/u })).not.toBeInTheDocument();
  });

  it("removes every abort listener after normal poll delays and provider teardown", async () => {
    vi.useFakeTimers();
    vi.spyOn(api, "ask").mockResolvedValue(snapshot);
    const addEventListener = vi.spyOn(AbortSignal.prototype, "addEventListener");
    const removeEventListener = vi.spyOn(AbortSignal.prototype, "removeEventListener");
    const rendered = render(
      <AskReconciliationProvider>
        <ToolFallback
          type="tool-call"
          toolName="AskUser"
          toolCallId="tool-listener-cleanup"
          args={{}}
          argsText="{}"
          result={{ structuredContent: { interactionId: snapshot.interactionId } }}
          isError={false}
          status={{ type: "complete" }}
          addResult={vi.fn()}
          resume={vi.fn()}
          respondToApproval={vi.fn()}
        />
      </AskReconciliationProvider>,
    );

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const pollListeners = () => addEventListener.mock.calls
      .filter(([type, , options]) => type === "abort"
        && typeof options === "object"
        && options !== null
        && "once" in options
        && options.once === true)
      .map(([, listener]) => listener);
    const removedListeners = () => removeEventListener.mock.calls
      .filter(([type]) => type === "abort")
      .map(([, listener]) => listener);
    const outstandingListeners = () => pollListeners()
      .filter((listener) => !removedListeners().includes(listener));
    const beforeTimer = outstandingListeners();
    const callsBeforeTimer = vi.mocked(api.ask).mock.calls.length;
    expect(beforeTimer).toHaveLength(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(api.ask).toHaveBeenCalledTimes(callsBeforeTimer + 1);
    expect(removedListeners()).toContain(beforeTimer[0]);
    expect(outstandingListeners()).toHaveLength(1);

    rendered.unmount();
    expect(outstandingListeners()).toEqual([]);
  });
});

describe("AskUser polling hygiene", () => {
  const settledCall = () => (
    <AskReconciliationProvider>
      <ToolFallback
        type="tool-call"
        toolName="AskUser"
        toolCallId="tool-settled"
        args={toolArgs}
        argsText={JSON.stringify(toolArgs)}
        result={{ interactionId: "ask-test", answered: true }}
        isError={false}
        status={{ type: "complete" }}
        addResult={vi.fn()}
        resume={vi.fn()}
        respondToApproval={vi.fn()}
      />
    </AskReconciliationProvider>
  );

  const setVisibility = (state: "hidden" | "visible"): void => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  };

  afterEach(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    localStorage.clear();
    storeMock.transcriptMovedAt = longAgo;
  });

  it("asks nothing while the tab is in the background and picks up when it returns", async () => {
    // A backgrounded console on a phone is the console most of the time. It
    // must not keep a question poll running there -- and it must not decide the
    // question is unavailable either, because it did not ask.
    const pendingAsk = vi.spyOn(api, "pendingAsk").mockResolvedValue(snapshot);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    render(askUserTool());

    await act(async () => { await Promise.resolve(); });
    expect(pendingAsk).not.toHaveBeenCalled();
    expect(screen.queryByText(/Question unavailable/u)).not.toBeInTheDocument();

    setVisibility("visible");

    await waitFor(() => { expect(pendingAsk).toHaveBeenCalledTimes(1); });
  });

  it("skips one round the stream has just answered, and never more than one", async () => {
    // A running turn writes the transcript about once a second. A question poll
    // issued in the same breath asks about a conversation the agent side has
    // only just moved -- but skipping on every write would let a busy stream
    // starve the poll, so at most one round in a row gives way.
    vi.useFakeTimers();
    const pendingAsk = vi.spyOn(api, "pendingAsk").mockResolvedValue(snapshot);
    const ask = vi.spyOn(api, "ask").mockResolvedValue(snapshot);
    const asked = () => pendingAsk.mock.calls.length + ask.mock.calls.length;
    // Stated, not inherited: the one give-way this case is about must not have
    // been spent before it began.
    storeMock.transcriptMovedAt = longAgo;
    render(askUserTool());

    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    const settled = asked();
    expect(settled).toBeGreaterThan(0);

    // The stream moves the transcript. The very next round gives way.
    storeMock.transcriptMovedAt = () => Date.now();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(asked()).toBe(settled);

    // And the round after it asks anyway, however busy the stream still is.
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(asked()).toBeGreaterThan(settled);
  });

  it("takes the mode in force when each round is scheduled, not when the card opened", async () => {
    // A question can stand open for minutes, and the bounds were read once when
    // the loop opened -- so a switch made while the operator was looking at the
    // card did nothing until it settled and a new loop started, which on a
    // question nobody answers is never. The two ladders share their first few
    // rungs, so what this measures is the CEILING: full stops widening at two
    // seconds, lean at four.
    vi.useFakeTimers();
    storeMock.transcriptMovedAt = longAgo;
    const at: number[] = [];
    const stamp = async () => {
      at.push(Date.now());
      return snapshot;
    };
    // Both: the first round asks for the pending question and every round after
    // it asks about the one it was assigned.
    vi.spyOn(api, "ask").mockImplementation(stamp);
    vi.spyOn(api, "pendingAsk").mockImplementation(stamp);
    render(askUserTool());

    // Out to the full-mode ceiling first, so the switch has something to widen.
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    const gapsInFull = at.slice(1).map((stamp, index) => stamp - at[index]!);
    expect(Math.max(...gapsInFull)).toBe(2_000);

    writeDataModeSetting("lean");
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });

    const gaps = at.slice(1).map((stamp, index) => stamp - at[index]!);
    expect(Math.max(...gaps)).toBe(4_000);
  });

  it("re-reads a question whose answer is already recorded, but not on a lean link", async () => {
    const ask = vi.spyOn(api, "ask").mockResolvedValue({ ...snapshot, status: "answered" });
    const { unmount } = render(settledCall());
    await waitFor(() => { expect(ask).toHaveBeenCalled(); });
    unmount();

    ask.mockClear();
    writeDataModeSetting("lean");
    render(settledCall());
    await act(async () => { await Promise.resolve(); });

    // The tool result durably records the outcome, so the card can say what
    // happened without buying the interaction again. What it loses is the
    // per-question summary, which is why this is lean-only.
    expect(ask).not.toHaveBeenCalled();
    expect(screen.getByText("Answered")).toBeVisible();
  });
});
