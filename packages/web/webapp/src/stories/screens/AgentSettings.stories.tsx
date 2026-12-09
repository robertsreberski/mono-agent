import { userEvent, within } from "storybook/test";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { CommandPalette } from "../../App";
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

export const CapabilitiesDesktop: Story = { args: { variant: "capabilities", section: "capabilities", layout: "split", switcher: "active" } };
export const CapabilitiesPhone: Story = { args: { variant: "capabilities", section: "capabilities", layout: "stacked", switcher: "active" }, globals: { viewport: { value: "phone" } } };
export const EditorClean: Story = {
  args: { variant: "capabilities-editor", section: "capabilities", layout: "split", switcher: "active" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByText("Identity", { selector: ".cap-node-title" }));
    await userEvent.click(canvas.getByText("Model routes", { selector: ".cap-node-title" }));
  },
};
export const EditorPhone: Story = { ...EditorClean, args: { ...EditorClean.args, layout: "stacked" }, globals: { viewport: { value: "phone" } } };
const editName = async (canvasElement: HTMLElement) => {
  const canvas = within(canvasElement);
  await userEvent.click(await canvas.findByText("Identity", { selector: ".cap-node-title" }));
  const input = await canvas.findByRole("textbox", { name: "Name" });
  await userEvent.clear(input);
  await userEvent.type(input, "Atlas Research");
};
export const EditorDirty: Story = { ...EditorClean, play: async ({ canvasElement }) => editName(canvasElement) };
export const EditorReview: Story = { ...EditorClean, play: async ({ canvasElement }) => {
  await editName(canvasElement);
  await userEvent.click(within(canvasElement).getByRole("button", { name: "Review changes" }));
  await within(canvasElement.ownerDocument.body).findByRole("button", { name: "Save only" });
} };
export const EditorPhoneReview: Story = { ...EditorReview, args: EditorPhone.args, globals: EditorPhone.globals };
export const EditorBlocked: Story = { ...EditorClean, play: async ({ canvasElement }) => {
  const canvas = within(canvasElement);
  await userEvent.click(await canvas.findByText("Runtime limits", { selector: ".cap-node-title" }));
  await userEvent.selectOptions(canvas.getByRole("combobox", { name: "Max turns mode" }), "limit");
  const turns = canvas.getByRole("textbox", { name: "Max turns" });
  await userEvent.clear(turns);
  await userEvent.type(turns, "400");
  await userEvent.click(canvas.getByRole("button", { name: "Review changes" }));
  await within(canvasElement.ownerDocument.body).findByText("1 issue to fix. Nothing was saved.");
} };
const saveEditor = async (canvasElement: HTMLElement) => {
  await editName(canvasElement);
  await userEvent.click(within(canvasElement).getByRole("button", { name: "Review changes" }));
  await userEvent.click(await within(canvasElement.ownerDocument.body).findByRole("button", { name: "Save only" }));
};
export const EditorSaved: Story = { ...EditorClean, play: async ({ canvasElement }) => {
  await saveEditor(canvasElement); await within(canvasElement).findByRole("link", { name: "Restart & status" });
} };
export const EditorUnconfirmed: Story = { ...EditorClean, play: async ({ canvasElement }) => {
  await saveEditor(canvasElement); await within(canvasElement).findByText("Save not confirmed.");
} };
export const EditorStaleCatalog: Story = { ...EditorClean, play: async ({ canvasElement }) => {
  const canvas = within(canvasElement);
  await userEvent.click(await canvas.findByText("Model routes", { selector: ".cap-node-title" }));
  await userEvent.click(canvas.getByRole("button", { name: "Primary" }));
  await within(canvasElement.ownerDocument.body).findByText(/model list is out of date/);
} };
export const EditorUndo: Story = { ...EditorClean, play: async ({ canvasElement }) => {
  await userEvent.click(await within(canvasElement).findByRole("button", { name: "Undo…" }));
  await within(canvasElement.ownerDocument.body).findByRole("dialog", { name: "Undo the last console save" });
} };
export const CapabilitiesMemory: Story = {
  ...CapabilitiesDesktop,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole("heading", { name: "Memory & context", level: 2 });
    await userEvent.click(canvas.getByText("Memory & context", { selector: ".cap-group-title" }));
    await userEvent.click(canvas.getByText("Memory", { selector: ".cap-node-title" }));
    await canvas.findByRole("button", { name: "Enable Memory Lite…" });
    await canvas.findByLabelText("Journal / BuJo embeddings key");
  },
};
export const CapabilitiesManualSetup: Story = {
  ...CapabilitiesDesktop,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole("heading", { name: "Tools & web", level: 2 });
    const tools = canvas.getByText("Tools & web", { selector: ".cap-group-title" });
    if (!tools.closest("details")?.open) await userEvent.click(tools);
    const sandbox = canvas.getByText("Sandbox", { selector: ".cap-node-title" }).closest("details")!;
    await userEvent.click(sandbox.querySelector("summary")!);
    await userEvent.click(within(sandbox).getByText("Manual setup"));
  },
};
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

const openSwitcher = async ({ canvasElement }: { canvasElement: HTMLElement }) => {
  const trigger = [...canvasElement.querySelectorAll<HTMLButtonElement>("button.settings-agent-switch-trigger")].find(button => button.getClientRects().length > 0);
  if (!trigger) throw new Error("Settings agent picker is not available");
  await userEvent.click(trigger);
};
export const SwitcherClosed: Story = { args: { variant: "base", section: "providers", layout: "split", switcher: "active" } };
export const SwitcherOpen: Story = { ...SwitcherClosed, play: openSwitcher };
export const PhoneSwitcherClosed: Story = { args: { variant: "base", section: null, layout: "stacked", switcher: "active" }, globals: { viewport: { value: "phone" } } };
export const PhoneSwitcherOpen: Story = { ...PhoneSwitcherClosed, play: openSwitcher };
export const PhoneLeafSwitcherOpen: Story = { ...PhoneSwitcherOpen, args: { ...PhoneSwitcherClosed.args, section: "providers" } };
export const DarkSwitcherOpen: Story = { ...SwitcherOpen, globals: { scheme: "dark" } };
export const SwitchedProviders: Story = { args: { variant: "base", section: "providers", layout: "split", switcher: "switched" } };
export const VanishedSource: Story = { args: { variant: "base", section: "providers", layout: "split", switcher: "vanished" } };
export const PhoneAppearanceDraft: Story = { args: { variant: "base", section: "console", layout: "stacked" }, globals: { viewport: { value: "phone" } },
  play: async ({ canvasElement }) => {
    const input = canvasElement.querySelector<HTMLInputElement>("#console-name");
    if (!input) throw new Error("Appearance form is not available");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "Fern Console");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const back = canvasElement.querySelector<HTMLButtonElement>(".settings-page .settings-back");
    if (!back) throw new Error("Appearance Back control is not available");
    back.click();
  },
};


export const CollapsedAttention: Story = {
  args: { variant: "unsaved", section: null, layout: "split" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole("button", { name: "Providers Sign-in required" });
    await userEvent.click(canvas.getByRole("button", { name: "Agent", expanded: true }));
  },
};
// The preview serves the locally confirmed restart fixture for this story ID.
export const UpdatesRestartPending: Story = {
  ...Updates,
  play: async ({ canvasElement }) => {
    await within(canvasElement).findByRole("button", { name: "Updates Restart pending" });
  },
};
export const UsageAnalytics: Story = { args: { variant: "base", section: "usage", layout: "split", switcher: "active" } };
export const PhoneUsageAnalytics: Story = { args: { variant: "base", section: "usage", layout: "stacked", switcher: "active" }, globals: { viewport: { value: "phone" } } };
export const DarkCapabilities: Story = { ...CapabilitiesDesktop, globals: { scheme: "dark" } };
export const PhoneDirectoryBack: Story = {
  ...PhoneSwitcherClosed,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: /^Providers/ }));
    await userEvent.click(await canvas.findByRole("button", { name: "Back to settings" }));
  },
};
export const SettingsPalette: Story = {
  render: () => <CommandPalette open onClose={() => undefined} onOpenSettings={() => undefined} />,
  play: async ({ canvasElement }) => {
    await userEvent.type(await within(canvasElement).findByRole("textbox", { name: "Search commands" }), "settings");
  },
};

export const SettingsPaletteUnfiltered: Story = { render: SettingsPalette.render };


export const BrowserData: Story = { args: { variant: "base", section: "browser-data", layout: "split" } };
export const BrowserNotifications: Story = { args: { variant: "base", section: "browser-notifications", layout: "split", notificationExample: "enabled" } };
export const BrowserScopesCollapsed: Story = {
  ...Desktop,
  play: async ({ canvasElement }) => {
    await userEvent.click(await within(canvasElement).findByRole("button", { name: "Agent", expanded: true }));
  },
};
export const PhoneBrowserDirectory: Story = {
  ...Phone,
  play: async ({ canvasElement }) => {
    await userEvent.click(await within(canvasElement).findByRole("button", { name: "This browser This device only", expanded: false }));
  },
};
export const PhoneBrowserData: Story = { args: { ...BrowserData.args, layout: "stacked" }, globals: { viewport: { value: "phone" } } };
export const PhoneBrowserNotifications: Story = { args: { ...BrowserNotifications.args, layout: "stacked" }, globals: { viewport: { value: "phone" } } };
export const PhoneBrowserClearCache: Story = {
  ...PhoneBrowserData,
  play: async ({ canvasElement }) => {
    await userEvent.click(await within(canvasElement).findByRole("button", { name: "Clear cache…" }));
  },
};
export const DarkBrowserData: Story = { ...BrowserData, globals: { scheme: "dark" } };
export const BrowserNotificationsDenied: Story = { args: { ...BrowserNotifications.args, notificationExample: "denied" } };
export const BrowserNotificationsRevoked: Story = { args: { ...BrowserNotifications.args, notificationExample: "revoked" } };
export const BrowserNotificationsUnsupported: Story = { args: { ...PhoneBrowserNotifications.args, variant: "no-agent", notificationExample: "unsupported" }, globals: PhoneBrowserNotifications.globals };
export const BrowserDataWithoutAgent: Story = { args: { ...BrowserData.args, variant: "no-agent" } };

export const PhoneBrowserCacheFailure: Story = {
  ...PhoneBrowserData,
  args: { ...PhoneBrowserData.args, cacheFailure: true },
  play: async ({ canvasElement }) => {
    await userEvent.click(await within(canvasElement).findByRole("button", { name: "Clear cache…" }));
    const dialog = await within(canvasElement.ownerDocument.body).findByRole("alertdialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Clear cache" }));
    await within(dialog).findByRole("alert");
  },
};
export const BrowserNotificationsDegraded: Story = { args: { ...BrowserNotifications.args, notificationExample: "degraded" } };
