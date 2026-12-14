import type { Meta, StoryObj } from "@storybook/react-vite";
import { ExampleComposer } from "./ExampleComposer";
import { SkillAutocomplete } from "../../components/assistant-ui/SkillPicker";
import { waitForOverlay } from "../overlay-play";
import type { SkillInfo } from "../../types";
const skills: SkillInfo[] = [
  { name: "garden-planning", description: "Sketch a fictional garden plan", reference: "$garden-planning", availability: "on-demand" },
  { name: "garden-notes", description: "Summarize a garden notebook", reference: "$garden-notes", availability: "inlined" },
];
function Suggestions({ query = "garden" }: { readonly query?: string }) {
  return <ExampleComposer><SkillAutocomplete skills={skills} query={query} cursor={query.length + 1} onSelect={() => {}} /></ExampleComposer>;
}
export default { title: "Chat & Messages/SkillAutocomplete", component: SkillAutocomplete, tags: ["autodocs"] } satisfies Meta<typeof SkillAutocomplete>;
type Story = StoryObj<typeof SkillAutocomplete>;
const typeSuggestion = (query: string): NonNullable<Story["play"]> => async ({ canvas, canvasElement, userEvent }) => {
  await userEvent.type(canvas.getByRole("combobox", { name: "Message" }), `$${query}`);
  await waitForOverlay(canvasElement, '[data-slot="skill-autocomplete-list"]');
};
export const SuggestionsOpen: Story = { render: () => <Suggestions />, play: typeSuggestion("garden") };
export const Filtered: Story = { render: () => <Suggestions query="notes" />, play: typeSuggestion("notes") };
export const Mobile: Story = { ...SuggestionsOpen, globals: { viewport: { value: "phone" } } };
