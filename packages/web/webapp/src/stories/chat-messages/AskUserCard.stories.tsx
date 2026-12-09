import type { Meta, StoryObj } from "@storybook/react-vite";
import { AskUserCard } from "../../components/AskUserCard";
import { cacheAskLongMessage, cacheAskMessage, multiCacheAsk, singleCacheAsk } from "../../test/ask-user-fixtures";
import type { AskSnapshot } from "../../types";

const meta = {
  title: "Chat & Messages/AskUserCard",
  component: AskUserCard,
  tags: ["autodocs"],
  parameters: { layout: "fullscreen" },
  decorators: [(Story) => (
    <div style={{ height: "100dvh", overflowY: "auto", background: "var(--panel)", padding: 16 }}>
      <div style={{ maxWidth: 760, margin: "0 auto" }}><Story /></div>
    </div>
  )],
} satisfies Meta<typeof AskUserCard>;
export default meta;

type Story = StoryObj<typeof meta>;
const pending = (snapshot: AskSnapshot): Story["args"] => ({
  message: snapshot.message,
  state: { status: "pending", snapshot, submitting: false, error: undefined, onSubmit: () => undefined },
});

export const PendingSingle: Story = { args: pending(singleCacheAsk) };
export const PendingMultiSelect: Story = { args: pending(multiCacheAsk) };
export const LongMarkdownContext: Story = { args: pending({ ...singleCacheAsk, message: cacheAskLongMessage }) };
export const Answered: Story = { args: {
  message: cacheAskMessage,
  state: { status: "answered", summary: { kind: "multiple", lines: ["Rollout: Preview first", "Verification: Compare map renders, Measure cache hits"] } },
} };
export const Interrupted: Story = { args: { message: cacheAskMessage, state: { status: "interrupted" } } };
