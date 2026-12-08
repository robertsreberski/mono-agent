import type { Meta, StoryObj } from "@storybook/react-vite";
import { Preview } from "../dialogs-settings/AgentSettingsStoryFixture";

/** Full shell composition with a live Dashboard and covered conversation column. */
export default { title: "Screens/AgentSettings", component: Preview, parameters: { layout: "fullscreen" } } satisfies Meta<typeof Preview>;
type Story = StoryObj<typeof Preview>;
export const Desktop: Story = { args: { variant: "base", section: null, layout: "split" } };
export const Phone: Story = { args: { variant: "base", section: null, layout: "stacked" }, globals: { viewport: { value: "phone" } } };
export const DenseProviders: Story = { args: { variant: "dense", section: "providers", layout: "split" } };
export const PhoneDenseProviders: Story = { args: { variant: "dense", section: "providers", layout: "stacked" } };
export const Unsaved: Story = { args: { variant: "unsaved", section: "new-conversations", layout: "split" } };
export const PhoneUnsaved: Story = { args: { variant: "unsaved", section: "new-conversations", layout: "stacked" } };
export const PhoneOffline: Story = { args: { variant: "offline", section: null, layout: "stacked" } };
export const RestartFailure: Story = { args: { variant: "failure", section: "agent", layout: "split" } };

export const CapabilitiesDesktop: Story = { args: { variant: "capabilities", section: "capabilities", layout: "split" } };
export const CapabilitiesPhone: Story = { args: { variant: "capabilities", section: "capabilities", layout: "stacked" }, globals: { viewport: { value: "phone" } } };
export const CapabilitiesOlderAgent: Story = { args: { variant: "base", section: "capabilities", layout: "split" } };
export const CapabilitiesOffline: Story = { args: { variant: "offline", section: "capabilities", layout: "stacked" } };

export const NewConversations: Story = { args: { variant: "base", section: "new-conversations", layout: "split" } };
export const Providers: Story = { args: { variant: "base", section: "providers", layout: "split" } };
export const DarkProviders: Story = { ...Providers, globals: { scheme: "dark" } };
export const PhoneProviders: Story = { args: { variant: "base", section: "providers", layout: "stacked" }, globals: { viewport: { value: "phone" } } };
export const Appearance: Story = { args: { variant: "base", section: "console", layout: "split" } };
export const Updates: Story = { args: { variant: "base", section: "updates", layout: "split" } };
export const NoAgent: Story = { args: { variant: "no-agent", section: null, layout: "split" } };

export const PhoneDirectProviders: Story = { args: { variant: "base", section: "providers", layout: "stacked", directLeaf: true }, globals: { viewport: { value: "phone" } } };
export const AboutConsole: Story = { args: { variant: "base", section: "console-about", layout: "split" } };
