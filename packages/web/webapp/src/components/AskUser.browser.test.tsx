import { AssistantRuntimeProvider, ThreadPrimitive, useExternalStoreRuntime } from "@assistant-ui/react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { convertWebMessage } from "../runtime";
import { cacheAskLongMessage, galleryCustomReply, galleryPlanFreshAsk, galleryPlanPriorCustomAsk, multiCacheAsk, singleCacheAsk } from "../test/ask-user-fixtures";
import type { AskSnapshot, WebMessage } from "../types";
import { AskReconciliationProvider, AssistantMessage, UserMessage } from "./Messages";
import "../styles.css";

declare module "@vitest/browser/context" {
  interface BrowserCommands {
    emulateColorScheme(colorScheme: "light" | "dark" | null): Promise<void>;
    emulateReducedMotion(reducedMotion: "reduce" | "no-preference" | null): Promise<void>;
    parkPointer(): Promise<void>;
  }
}

const threadId = "fictional-map-thread";
const consoleStore = { selectedThread: { id: threadId }, selectedAgent: { status: "online" }, connection: "live" };
vi.mock("../console-store", () => ({
  useConsoleStore: () => consoleStore,
  useUploadLimits: () => ({ maxFileBytes: 20, maxFilesPerTurn: 10, maxTurnBytes: 100, accept: [] }),
}));

const shotDirectory = import.meta.env.VITE_ASK_USER_SHOTS as string | undefined;
const capture = async (name: string) => {
  if (shotDirectory) await page.screenshot({ path: `${shotDirectory}/${name}.png` });
};

function Transcript({ snapshot }: { readonly snapshot: AskSnapshot }) {
  const startedAt = new Date(Date.now() - 13_000).toISOString();
  const messages: WebMessage[] = [{
    id: "fictional-map-response", threadId, role: "assistant", status: "running",
    createdAt: startedAt, updatedAt: startedAt, attachments: [],
    parts: [
      { type: "text", text: "I’ve prepared the trail map rollout options." },
      { type: "tool-call", toolCallId: "fictional-read", toolName: "Read", status: "complete" },
      { type: "tool-call", toolCallId: "fictional-ask", toolName: "AskUser", status: "running", args: { message: snapshot.message } },
    ],
  }];
  const runtime = useExternalStoreRuntime({ messages, convertMessage: (message) => convertWebMessage(message), onNew: async () => undefined });
  return (
    <AskReconciliationProvider>
      <AssistantRuntimeProvider runtime={runtime}>
        <ThreadPrimitive.Root className="thread-root" style={{ height: "100dvh" }}>
          <ThreadPrimitive.Viewport className="thread-viewport" autoScroll={false}>
            <div className="message-column">
              <ThreadPrimitive.Messages components={{ AssistantMessage, UserMessage }} />
            </div>
            <ThreadPrimitive.ViewportFooter className="thread-footer">
              <ThreadPrimitive.ScrollToBottom className="scroll-bottom" aria-label="Scroll to latest message">↓</ThreadPrimitive.ScrollToBottom>
            </ThreadPrimitive.ViewportFooter>
          </ThreadPrimitive.Viewport>
        </ThreadPrimitive.Root>
      </AssistantRuntimeProvider>
    </AskReconciliationProvider>
  );
}

const mockAsk = (snapshot: AskSnapshot) => {
  vi.spyOn(api, "pendingAsk").mockResolvedValue(snapshot);
  vi.spyOn(api, "ask").mockResolvedValue(snapshot);
};

let themeEmulated = false;
let motionEmulated = false;
afterEach(async () => {
  vi.restoreAllMocks();
  if (themeEmulated) await commands.emulateColorScheme(null);
  if (motionEmulated) await commands.emulateReducedMotion(null);
  themeEmulated = false;
  motionEmulated = false;
});

describe("AskUser cards in Chromium", () => {
  it.each([
    [1280, 800, "desktop", "light"], [1280, 800, "desktop", "dark"],
    [390, 844, "mobile", "light"], [390, 844, "mobile", "dark"],
  ] as const)("shows an actionable card and a quiet receipt at %ix%i (%s, %s)", async (width, height, size, scheme) => {
    await page.viewport(width, height);
    await commands.emulateColorScheme(scheme);
    themeEmulated = true;
    mockAsk(singleCacheAsk);
    const answer = { questionId: "rollout", selectedOptionIds: ["preview"] };
    const submit = vi.spyOn(api, "submitAsk").mockResolvedValue({
      accepted: true,
      snapshot: { ...singleCacheAsk, status: "answered", answers: [answer] },
    });
    render(<Transcript snapshot={singleCacheAsk} />);

    const card = await screen.findByRole("region", { name: "Question from the agent" });
    await within(card).findByRole("heading", { name: "Input required" });
    const activity = screen.getByRole("button", { name: "Activity in progress" });
    await userEvent.click(activity);
    expect(activity).toHaveAttribute("aria-expanded", "false");
    expect(card).toBeVisible();
    expect(card.closest(".activity-content")).toBeNull();
    expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
    // The attention treatment is a symmetric warning border, not a one-sided rail.
    const border = getComputedStyle(card);
    expect(new Set([border.borderTopWidth, border.borderRightWidth, border.borderBottomWidth, border.borderLeftWidth]).size).toBe(1);
    expect(new Set([border.borderTopColor, border.borderRightColor, border.borderBottomColor, border.borderLeftColor]).size).toBe(1);

    const option = within(card).getByRole("radio", { name: /Preview first/ });
    await userEvent.tab();
    // The Activity disclosure is the previous focusable control after clicking it.
    expect(option).toHaveFocus();
    expect(getComputedStyle(option.closest("label")!).outlineStyle).toBe("solid");
    await userEvent.keyboard(" ");
    expect(option).toBeChecked();
    expect(option.closest("label")).toHaveClass("is-selected");
    const submitButton = within(card).getByRole("button", { name: "Submit answer" });
    // A console-sized button on desktop; a full 44px touch row on phones.
    expect(submitButton.getBoundingClientRect().height).toBeGreaterThanOrEqual(size === "mobile" ? 44 : 36);
    await capture(`ask-user-pending-${size}-${scheme}-${width}x${height}`);
    fireEvent.click(submitButton);
    await within(card).findByRole("heading", { name: "Answered" });
    expect(submit).toHaveBeenCalledWith(threadId, singleCacheAsk.interactionId, [answer]);
    expect(within(card).getByText("Preview first")).toBeVisible();
    expect(card).not.toHaveClass("is-pending");
    expect(within(card).queryByRole("radio")).toBeNull();
    expect(card.querySelector("details")).not.toHaveAttribute("open");
    await capture(`ask-user-answered-${size}-${scheme}-${width}x${height}`);
    const disclosure = within(card).getByText("Question context");
    expect(getComputedStyle(disclosure).listStyleType).toBe("none");
    await userEvent.click(disclosure);
    expect(card.querySelector("details")).toHaveAttribute("open");
    // A pointer press opens the context without leaving a focus ring behind.
    expect(disclosure).not.toHaveFocus();
    expect(getComputedStyle(disclosure).outlineStyle).toBe("none");
    expect(within(card).getByText("maps:v2")).toBeVisible();
  });

  it.each([
    [390, 844, "mobile", "dark"], [1280, 800, "desktop", "light"],
  ] as const)("outlines a filled custom reply as the answer at %ix%i (%s, %s)", async (width, height, size, scheme) => {
    await page.viewport(width, height);
    await commands.emulateColorScheme(scheme);
    themeEmulated = true;
    // Settled styles without transitions, so computed values compare directly.
    await commands.emulateReducedMotion("reduce");
    motionEmulated = true;
    mockAsk(galleryPlanFreshAsk);
    render(<Transcript snapshot={galleryPlanFreshAsk} />);
    const card = await screen.findByRole("region", { name: "Question from the agent" });
    const [reply] = await within(card).findAllByRole("textbox", { name: "Custom reply" });
    const field = reply!.closest("label")!;
    const quiet = getComputedStyle(reply!);
    const quietLook = { border: quiet.borderTopColor, background: quiet.backgroundColor, shadow: quiet.boxShadow };
    const option = within(card).getByRole("radio", { name: /Wait for the window/ });
    await userEvent.click(option);
    const optionLook = getComputedStyle(option.closest("label")!);
    const chosen = { borderTopColor: optionLook.borderTopColor, boxShadow: optionLook.boxShadow, backgroundColor: optionLook.backgroundColor };
    expect(chosen.boxShadow).not.toBe("none");
    await userEvent.type(reply!, galleryCustomReply);
    expect(option).not.toBeChecked();
    reply!.blur();
    await commands.parkPointer();
    // Resting (blurred) state matches a chosen option: accent border and the same glow ring.
    const filled = getComputedStyle(reply!);
    expect(filled.boxShadow).toBe(chosen.boxShadow);
    expect(field).toHaveClass("is-selected");
    expect(filled.borderTopColor).toBe(chosen.borderTopColor);
    expect(filled.borderTopColor).not.toBe(quietLook.border);
    expect(filled.backgroundColor).toBe(chosen.backgroundColor);
    expect(filled.backgroundColor).not.toBe(quietLook.background);
    expect(quietLook.shadow).toBe("none");
    expect(field.querySelector(".ask-user-other-mark")).toBeVisible();
    expect(reply!.scrollWidth).toBeLessThanOrEqual(reply!.clientWidth);
    reply!.closest(".ask-user-question")!.scrollIntoView({ block: "center" });
    await capture(`ask-user-custom-pending-${size}-${scheme}-${width}x${height}`);
    await userEvent.clear(reply!);
    reply!.blur();
    expect(getComputedStyle(reply!).boxShadow).toBe("none");
    expect(field).not.toHaveClass("is-selected");
    expect(getComputedStyle(reply!).borderTopColor).toBe(quietLook.border);
  });

  it("keeps an earlier custom-reply answer outlined and undimmed on a phone", async () => {
    await page.viewport(390, 844);
    await commands.emulateColorScheme("dark");
    themeEmulated = true;
    await commands.emulateReducedMotion("reduce");
    motionEmulated = true;
    mockAsk(galleryPlanPriorCustomAsk);
    render(<Transcript snapshot={galleryPlanPriorCustomAsk} />);
    const [prior] = await screen.findAllByRole("textbox", { name: "Custom reply" });
    expect(prior).toBeDisabled();
    expect(prior).toHaveValue(galleryCustomReply);
    const look = getComputedStyle(prior!);
    expect(prior!.closest("label")).toHaveClass("is-selected");
    expect(look.opacity).toBe("1");
    expect(look.boxShadow).not.toBe("none");
    // An unselected option of the same answered question stays dimmed.
    const unchosen = screen.getByRole("radio", { name: /Wait for the window/ }).closest("label")!;
    expect(getComputedStyle(unchosen).opacity).toBe("0.62");
    if (shotDirectory) {
      // Evidence only: the transcript settles at its end after mounting, so frame the answered question after that.
      const viewport = prior!.closest<HTMLElement>(".thread-viewport")!;
      await waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(0));
      await new Promise((resolve) => setTimeout(resolve, 150));
      prior!.closest(".ask-user-question")!.scrollIntoView({ block: "center" });
      await capture("ask-user-custom-answered-mobile-dark-390x844");
      expect(prior!.getBoundingClientRect().bottom).toBeLessThan(844);
    }
  });

  it("keeps long context in the phone transcript and the jump button inside the dock", async () => {
    await page.viewport(390, 600);
    const snapshot = { ...multiCacheAsk, message: cacheAskLongMessage };
    mockAsk(snapshot);
    const { container } = render(<Transcript snapshot={snapshot} />);
    await screen.findByRole("heading", { name: "Input required" });
    const context = container.querySelector<HTMLElement>(".ask-user-context")!;
    expect(context.clientHeight).toBeGreaterThan(280);
    expect(context.scrollHeight).toBe(context.clientHeight);
    expect(screen.getByRole("group", { name: /^Verification Question 2 of 2 /u })).toBeInTheDocument();
    expect(screen.getAllByRole("checkbox")).toHaveLength(2);
    expect(context.querySelector("pre code")).toHaveTextContent("maps:v1:river-loop → maps:v2:river-loop");
    const viewport = container.querySelector<HTMLElement>(".thread-viewport")!;
    // The transcript moves to its end on the first frame after mounting. A
    // scroll up before that frame is undone, and the jump button, disabled at
    // the end, has no box left to measure.
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    viewport.scrollTop = 0;
    const jump = await screen.findByRole("button", { name: "Scroll to latest message" });
    await waitFor(() => expect(jump).toBeEnabled());
    const footer = container.querySelector<HTMLElement>(".thread-footer")!;
    expect(jump.getBoundingClientRect().top).toBeGreaterThanOrEqual(footer.getBoundingClientRect().top);
    expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth);
  });
});
