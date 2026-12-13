import type { Meta, StoryObj } from "@storybook/react-vite";
import { waitFor } from "@testing-library/dom";
import { userEvent } from "storybook/test";
import { AskUserCard } from "../../components/AskUserCard";
import {
  cacheAskLongMessage, cacheAskMessage, galleryCustomReply, galleryExportAsk, galleryExportMessage, galleryPlanAsk, galleryPlanFreshAsk,
  galleryPlanPriorCustomAsk, multiCacheAsk, singleCacheAsk,
} from "../../test/ask-user-fixtures";
import type { AskSnapshot } from "../../types";

const meta = {
  title: "Chat & Messages/AskUserCard",
  component: AskUserCard,
  tags: ["autodocs"],
  parameters: { layout: "fullscreen" },
  decorators: [(Story) => (
    <div style={{ height: "100dvh", overflowY: "auto", background: "var(--panel)", color: "var(--text)", padding: 16 }}>
      {/* The transcript column: 880px less its 32px side padding. */}
      <div style={{ maxWidth: 816, margin: "0 auto" }}><Story /></div>
    </div>
  )],
} satisfies Meta<typeof AskUserCard>;
export default meta;

type Story = StoryObj<typeof meta>;
const pending = (snapshot: AskSnapshot): Story["args"] => ({
  message: snapshot.message,
  state: { status: "pending", snapshot, submitting: false, error: undefined, onSubmit: () => undefined },
});

/** Choose an option through the real input, as a person would. */
const choose = (label: string): NonNullable<Story["play"]> => async ({ canvasElement }) => {
  await waitFor(() => {
    const option = [...canvasElement.querySelectorAll<HTMLLabelElement>(".ask-user-option")]
      .find((candidate) => candidate.textContent?.includes(label));
    if (!option) throw new Error(`Option not mounted: ${label}`);
    option.querySelector("input")!.click();
  });
};

/** Type into a question's custom reply, then leave the field so the resting state shows. */
const reply = (questionIndex: number, text: string): NonNullable<Story["play"]> => async ({ canvasElement }) => {
  const field = await waitFor(() => {
    const textarea = canvasElement.querySelectorAll<HTMLTextAreaElement>(".ask-user-question textarea")[questionIndex];
    if (!textarea || textarea.disabled) throw new Error(`Custom reply not ready: ${String(questionIndex)}`);
    return textarea;
  });
  await userEvent.type(field, text);
  field.blur();
};
const steps = (...plays: NonNullable<Story["play"]>[]): Story["play"] => async (context) => {
  for (const play of plays) await play(context);
};

export const PendingSingle: Story = { args: pending(singleCacheAsk) };
export const PendingMultiSelect: Story = { args: pending(multiCacheAsk) };
export const LongMarkdownContext: Story = { args: pending({ ...singleCacheAsk, message: cacheAskLongMessage }) };
/** Paragraphs, inline code, a list, one short-header question with long choices, empty reply and disabled submit. */
export const LongContextPending: Story = { args: pending(galleryExportAsk) };
export const LongContextSelected: Story = { args: pending(galleryExportAsk), play: choose("Use an override code") };
export const MultiQuestionInProgress: Story = { args: pending(galleryPlanAsk), play: choose("Welsh") };
/** A custom reply replaces the chosen option in single-select and carries the selected outline itself. */
export const PendingCustomReply: Story = {
  args: pending(galleryPlanFreshAsk),
  play: steps(choose("Wait for the window"), reply(0, galleryCustomReply)),
};
/** In multi-select a custom reply is sent with the chosen options, so both stay highlighted. */
export const MultiSelectWithCustomReply: Story = {
  args: pending(multiCacheAsk),
  play: steps(choose("Preview first"), choose("Compare map renders"), reply(1, "Also spot-check the river loop on a phone.")),
};
/** An earlier question answered with a custom reply keeps the answer outline, undimmed. */
export const AnsweredCustomReply: Story = { args: pending(galleryPlanPriorCustomAsk) };
export const Submitting: Story = { args: {
  message: galleryExportMessage,
  state: { status: "pending", snapshot: galleryExportAsk, submitting: true, error: undefined, onSubmit: () => undefined },
} };
export const SubmitError: Story = { args: {
  message: galleryExportMessage,
  state: { status: "pending", snapshot: galleryExportAsk, submitting: false, error: "This question is no longer active.", onSubmit: () => undefined },
}, play: choose("Wait for the window") };
export const Answered: Story = { args: {
  message: galleryExportMessage,
  state: { status: "answered", summary: { kind: "single", text: "Wait for the window (Recommended)" } },
} };
export const AnsweredContextOpen: Story = {
  ...Answered,
  play: async ({ canvasElement }) => {
    await waitFor(() => {
      const details = canvasElement.querySelector("details");
      if (!details) throw new Error("Context disclosure not mounted");
      details.open = true;
    });
  },
};
export const AnsweredMultiple: Story = { args: {
  message: cacheAskMessage,
  state: { status: "answered", summary: { kind: "multiple", lines: ["Rollout: Preview first", "Verification: Compare map renders, Measure cache hits"] } },
} };
export const Interrupted: Story = { args: { message: galleryExportMessage, state: { status: "interrupted" } } };
export const Expired: Story = { args: { message: galleryExportMessage, state: { status: "expired" } } };
export const Cancelled: Story = { args: { message: galleryExportMessage, state: { status: "cancelled" } } };
export const Unavailable: Story = { args: { message: galleryExportMessage, state: { status: "unavailable" } } };
export const Loading: Story = { args: { message: galleryExportMessage, state: { status: "loading" } } };
