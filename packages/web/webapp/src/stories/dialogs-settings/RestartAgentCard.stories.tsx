import type { Meta, StoryObj } from "@storybook/react-vite";
import { RestartAgentCard } from "../../components/RestartAgentCard";
export default { title: "Dialogs & Settings/RestartAgentCard", component: RestartAgentCard, tags: ["autodocs"] } satisfies Meta<typeof RestartAgentCard>;
type Story = StoryObj<typeof RestartAgentCard>;
export const Unavailable: Story = { args: { sourceId: "atlas", agentLabel: "Atlas", reason: "Apply a local configuration change", unavailableReason: "No supervisor available in preview" } };
export const Confirmation: Story = { args: { ...Unavailable.args!, approximateRunningCount: 2 } };

const synthetic = { sourceId: "atlas", agentLabel: "Atlas" };
const proposal = { threadId: "fixture-thread", messageId: "fixture-reply", partId: "fixture-proposal" };
const operationId = "fixture-restart";
export const Restarted: Story = {
  args: {
    ...synthetic,
    proposal: { ...proposal, restartable: { state: "used", operationId } },
    initialOperation: {
      id: operationId, sourceId: synthetic.sourceId, stage: "back_online", outcome: "success",
      requestedAt: "2026-09-01T10:00:00Z", deadline: "2026-09-01T10:02:00Z",
    },
  },
};
export const Superseded: Story = {
  args: {
    ...synthetic,
    proposal: { ...proposal, restartable: { state: "stale", reason: "The agent has restarted since this suggestion." } },
  },
};
