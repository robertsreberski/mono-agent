import type { Meta, StoryObj } from "@storybook/react-vite";
import { ExampleComposer } from "./ExampleComposer";
import { waitForOverlay } from "../overlay-play";
export default { title: "Chat & Messages/ComposerTriggerPopover", component: ExampleComposer, tags: ["autodocs"] } satisfies Meta<typeof ExampleComposer>;
type Story = StoryObj<typeof ExampleComposer>;
const typeCommand = (text: string): NonNullable<Story["play"]> => async ({ canvas, canvasElement, userEvent }) => {
  await userEvent.type(canvas.getByRole("combobox", { name: "Message" }), text);
  await waitForOverlay(canvasElement, '[data-slot="composer-trigger-list"]');
};
export const CommandsOpen: Story = { render: () => <ExampleComposer />, play: typeCommand("/") };
export const Filtered: Story = { render: () => <ExampleComposer />, play: typeCommand("/n") };
export const Mobile: Story = { ...CommandsOpen, globals: { viewport: { value: "phone" } } };
