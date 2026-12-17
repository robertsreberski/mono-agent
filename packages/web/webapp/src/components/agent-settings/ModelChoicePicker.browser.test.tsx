import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, expect, it, vi } from "vitest";
import { listed } from "../../test/subagents-settings-fixture";
import type { SettingsCatalog } from "./AgentSettingsField";
import { AddApprovedModel } from "./AddApprovedModel";
import { ModelChoicePicker, pickerChoices } from "./ModelChoicePicker";
import { ANTIGRAVITY_PROVIDER } from "./model-source";
import { table, type SubagentsDraft } from "./subagent-draft";
import type { AgyListingState } from "./use-agy-listing";
import "../../styles.css";
import "./subagents.css";

afterEach(async () => { cleanup(); vi.restoreAllMocks(); await commands.emulateReducedMotion(null); });

// Fictional catalogs: a native local provider that happens to be called `antigravity`, beside Morgan Cloud.
const option = (provider: string, providerLabel: string, model: string, name: string) => ({ id: `${provider}:${model}`, name, provider, providerLabel, efforts: [] });
const catalogOf = (options: SettingsCatalog["options"]): SettingsCatalog => ({ options, providers: [...new Map(options.map((item) => [item.provider!, { id: item.provider!, label: item.providerLabel! }])).values()] as unknown as SettingsCatalog["providers"],
  labels: new Map(), nonReasoning: new Set(), providerLabels: new Map(), status: "current" });
const clashing = catalogOf([option("morgan", "Morgan Cloud", "standard", "Atlas Standard"), option("antigravity", "Local Antigravity", "gemini-4-neon", "Local Neon")]);
const discoveryOf = (listing: AgyListingState["listing"] = undefined): AgyListingState => ({ listing, loading: false, list: vi.fn(), ensure: vi.fn(), release: vi.fn() });
const empty: SubagentsDraft = { profiles: table([], undefined), models: table([], undefined) };
const chip = (name: string) => within(screen.getByRole("radiogroup", { name: "Filter by provider" })).getByRole("radio", { name });

function Picker({ catalog, discovery, onChange }: { readonly catalog: SettingsCatalog; readonly discovery: AgyListingState; readonly onChange: (target: unknown) => void }) {
  return <div className="settings-surface"><ModelChoicePicker catalog={catalog} value={undefined} label="Model" disabled={false} taken={() => undefined} discovery={discovery} onChange={onChange} /></div>;
}

it("keeps a native provider named antigravity apart from Antigravity models, before and after a listing", async () => {
  // Every picker key resolves through one typed map, and no Antigravity key is a native reference.
  const { targets } = pickerChoices(clashing, undefined, [{ model: "gemini-4-neon", label: "Gemini 4 Neon" }], () => undefined);
  expect([...targets]).toEqual([
    ["morgan:standard", { harness: "native", model: "morgan:standard" }], ["antigravity:gemini-4-neon", { harness: "native", model: "antigravity:gemini-4-neon" }],
    [`${ANTIGRAVITY_PROVIDER.id}#gemini-4-neon`, { harness: "antigravity-cli", model: "gemini-4-neon", label: "Gemini 4 Neon" }]]);
  await page.viewport(1200, 900);
  for (const listing of [undefined, listed()]) {
    const onChange = vi.fn();
    render(<Picker catalog={clashing} discovery={discoveryOf(listing)} onChange={onChange} />);
    await userEvent.click(screen.getByRole("button", { name: "Model" }));
    expect([...screen.getByRole("radiogroup", { name: "Filter by provider" }).querySelectorAll("[role='radio']")].map((radio) => radio.textContent))
      .toEqual(["All", "Morgan Cloud", "Local Antigravity", "Antigravity"]);
    await userEvent.click(chip("Local Antigravity"));
    await userEvent.click(await screen.findByRole("option", { name: /Local Neon/u }));
    expect(onChange).toHaveBeenCalledWith({ harness: "native", model: "antigravity:gemini-4-neon" });
    cleanup();
  }
});

it("opens on the Antigravity tab when it is the only provider, asks for its models and keeps exact-ID entry", async () => {
  await page.viewport(1200, 900);
  const discovery = discoveryOf();
  const onChange = vi.fn();
  render(<Picker catalog={catalogOf([])} discovery={discovery} onChange={onChange} />);
  await userEvent.click(screen.getByRole("button", { name: "Model" }));
  await waitFor(() => expect(discovery.ensure).toHaveBeenCalledTimes(1));
  expect(await screen.findByText(/Not listed yet\./u)).toBeVisible();
  expect(screen.getByRole("button", { name: "List models" })).toBeVisible();
  await userEvent.type(screen.getByRole("combobox", { name: "Search models" }), "gemini-4-custom");
  await userEvent.click(await screen.findByRole("option", { name: "Use exact ID “gemini-4-custom”" }));
  expect(onChange).toHaveBeenCalledWith({ harness: "antigravity-cli", model: "gemini-4-custom" });
});

it("releases the Antigravity listing when the picker leaves its tab, not only when it closes", async () => {
  await page.viewport(1200, 900);
  const discovery = discoveryOf(listed());
  render(<Picker catalog={clashing} discovery={discovery} onChange={vi.fn()} />);
  await userEvent.click(screen.getByRole("button", { name: "Model" }));
  await userEvent.click(chip("Antigravity"));
  expect(discovery.ensure).toHaveBeenCalledTimes(1);
  const owner = vi.mocked(discovery.ensure!).mock.calls[0]![0];
  expect(discovery.release).not.toHaveBeenCalled();
  await userEvent.click(chip("Morgan Cloud"));
  expect(discovery.release).toHaveBeenCalledWith(owner);
  await userEvent.click(chip("Antigravity"));
  await userEvent.click(chip("All"));
  expect(discovery.ensure).toHaveBeenCalledTimes(2);
  expect(discovery.release).toHaveBeenCalledTimes(2);
});

it("keeps the add sheet and its choices while the page is locked, and closes only once the draft took the model", async () => {
  await page.viewport(1200, 900);
  await commands.emulateReducedMotion("reduce");
  const onClose = vi.fn();
  let accept = false;
  const onAdd = vi.fn(() => accept);
  const sheet = (locked: boolean) => <AddApprovedModel draft={empty} catalog={clashing} mobile={false} label="Atlas" followers={[]} discovery={discoveryOf()}
    locked={locked} lockReason={locked ? "Atlas isn’t reachable now, so nothing can be added until it is back." : undefined} onAdd={onAdd} onClose={onClose} />;
  const { rerender } = render(sheet(false));
  const dialog = await screen.findByRole("dialog", { name: "Add approved model" });
  await userEvent.click(within(dialog).getByRole("button", { name: "Model" }));
  await userEvent.click(await screen.findByRole("option", { name: /Atlas Standard/u }));
  await waitFor(() => expect(within(dialog).getByRole("textbox", { name: "Alias" })).toHaveValue("standard"));
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Alias" }), { target: { value: "steady" } });
  // Refused by the draft: the sheet stays, nothing is announced as added.
  await userEvent.click(within(dialog).getByRole("button", { name: "Add" }));
  expect(onAdd).toHaveBeenCalledWith("steady", { harness: "native", model: "morgan:standard" });
  expect(onClose).not.toHaveBeenCalled();
  expect(within(dialog).getByRole("status")).toHaveTextContent("It couldn’t be added.");
  // Locked while open: Add is disabled with the reason, and what was chosen stays.
  rerender(sheet(true));
  const add = within(dialog).getByRole("button", { name: "Add" });
  expect(add).toBeDisabled();
  expect(add).toHaveAccessibleDescription("Atlas isn’t reachable now, so nothing can be added until it is back. What you chose here is kept until then.");
  fireEvent.submit(dialog.querySelector("form")!);
  expect(onAdd).toHaveBeenCalledTimes(1);
  expect(within(dialog).getByRole("textbox", { name: "Alias" })).toHaveValue("steady");
  expect(within(dialog).getByRole("button", { name: "Model" })).toHaveTextContent("Atlas Standard");
  // Unlocked and accepted: only now does it close, naming what was added.
  rerender(sheet(false));
  accept = true;
  await userEvent.click(within(dialog).getByRole("button", { name: "Add" }));
  expect(onClose).toHaveBeenCalledWith("steady");
});
