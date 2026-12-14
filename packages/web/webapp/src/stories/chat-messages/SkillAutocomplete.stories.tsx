import type { Meta, StoryObj } from "@storybook/react-vite";
import { ExampleComposer } from "./ExampleComposer";
import { waitForOverlay } from "../overlay-play";
import type { SkillInfo } from "../../types";
const skills: SkillInfo[] = [
  { name: "garden-planning", description: "Sketch a fictional garden plan", reference: "$garden-planning", availability: "on-demand" },
  { name: "garden-notes", description: "Summarize a garden notebook", reference: "$garden-notes", availability: "inlined" },
];
export default { title: "Chat & Messages/SkillAutocomplete", component: ExampleComposer, tags: ["autodocs"] } satisfies Meta<typeof ExampleComposer>;
type Story = StoryObj<typeof ExampleComposer>;
const typeSuggestion = (query: string): NonNullable<Story["play"]> => async ({ canvas, canvasElement, userEvent }) => {
  await userEvent.type(canvas.getByRole("combobox", { name: "Message" }), `$${query}`);
  await waitForOverlay(canvasElement, '[data-slot="skill-autocomplete-list"]');
};
export const SuggestionsOpen: Story = { render: () => <ExampleComposer skills={skills} />, play: typeSuggestion("garden") };
export const Filtered: Story = { render: () => <ExampleComposer skills={skills} />, play: typeSuggestion("notes") };
export const Mobile: Story = { ...SuggestionsOpen, globals: { viewport: { value: "phone" } } };
