import type { Meta, StoryObj } from "@storybook/react-vite";
import { SettingsSystemCatalog } from "../../test/SettingsSystemCatalog";

/**
 * The Settings design system: its scale, each field family and its states,
 * rows, callouts, the save bar and dialogs, drawn with the product's own
 * classes. Use the appearance toolbar for light and dark and all four themes;
 * emulate a touch device to see the 44px density.
 */
export default { title: "Foundations/Settings system", component: SettingsSystemCatalog, tags: ["autodocs"], parameters: { layout: "fullscreen" } } satisfies Meta<typeof SettingsSystemCatalog>;
type Story = StoryObj<typeof SettingsSystemCatalog>;
export const Overview: Story = {};
export const Scale: Story = { args: { part: "tokens" } };
export const FieldsAndControls: Story = { args: { part: "controls" } };
export const RowsAndStatus: Story = { args: { part: "rows" } };
export const CalloutsSaveBarAndDialog: Story = { args: { part: "surfaces" } };
