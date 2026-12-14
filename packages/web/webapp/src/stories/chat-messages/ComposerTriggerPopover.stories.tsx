import type { Meta, StoryObj } from "@storybook/react-vite";
import { ExampleComposer } from "./ExampleComposer";
import { ComposerTriggerPopover, type ComposerTriggerCommand } from "../../components/assistant-ui/ComposerTriggerPopover";
import { waitForOverlay } from "../overlay-play";
const commands: ComposerTriggerCommand[] = [
  { id: "new", label: "New conversation", description: "Start a fictional garden topic", icon: "new", execute: () => {} },
  { id: "stop", label: "Stop response", description: "End the current example", icon: "stop", execute: () => {} },
];
function Popover() {
  return <ExampleComposer><ComposerTriggerPopover commands={commands} /></ExampleComposer>;
}
export default { title: "Chat & Messages/ComposerTriggerPopover", component: ComposerTriggerPopover, tags: ["autodocs"] } satisfies Meta<typeof ComposerTriggerPopover>;
type Story = StoryObj<typeof ComposerTriggerPopover>;
const typeCommand = (text: string): NonNullable<Story["play"]> => async ({ canvas, canvasElement, userEvent }) => {
  await userEvent.type(canvas.getByRole("combobox", { name: "Message" }), text);
  await waitForOverlay(canvasElement, '[data-slot="composer-trigger-list"]');
};
export const CommandsOpen: Story = { render: () => <Popover />, play: typeCommand("/") };
export const Filtered: Story = { render: () => <Popover />, play: typeCommand("/n") };
export const Mobile: Story = { ...CommandsOpen, globals: { viewport: { value: "phone" } } };
