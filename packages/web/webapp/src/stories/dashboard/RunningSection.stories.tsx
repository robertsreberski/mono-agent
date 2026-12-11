import type { Meta, StoryObj } from "@storybook/react-vite";
import { RunningSection } from "../../components/dashboard/RunningSection";
import { atlas, awaitingInputThread, runningThread } from "../fixtures";
export default { title: "Dashboard/RunningSection", component: RunningSection, tags: ["autodocs"] } satisfies Meta<typeof RunningSection>;
type Story = StoryObj<typeof RunningSection>;
export const Running: Story = { args: { groups: [{ agent: atlas, threads: [runningThread] }], expandedAgentIds: new Set(), onToggleAgent: () => {}, onOpen: () => {}, total: 1, catalogModels: {}, catalogSourceId: "atlas" } };
export const Empty: Story = { args: { ...Running.args!, groups: [], total: 0 } };
export const Overflow: Story = { args: { ...Running.args!, total: 12, truncated: true } };
export const InputRequired: Story = { args: { ...Running.args!, groups: [{ agent: atlas, threads: [awaitingInputThread, runningThread] }], total: 2 } };
/** A running turn's unknown total with a priced part: one `$X+ so far` figure, spoken "at least". */
export const PartlyPricedCost: Story = { args: { ...Running.args!, groups: [{ agent: atlas, threads: [{ ...runningThread,
  runState: { status: "running", activity: { toolCallCount: 9, phase: "working", cumulativeUsd: null, knownCostUsd: 2.48 } } }] }] } };
