import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import "../../styles.css";
import {
  ModelSelector,
  type ModelSelectorOption,
} from "./ModelSelector";

const efforts = [
  { id: "", name: "Default · High" },
  { id: "low", name: "Low" },
  { id: "high", name: "High" },
] as const;

const models: readonly ModelSelectorOption[] = [
  {
    id: "",
    name: "Default model",
    description: "Use the agent default",
    efforts,
  },
  {
    id: "pi:openai-codex:gpt-5.5",
    name: "GPT-5.5 Codex",
    description: "Most capable",
    efforts,
  },
  {
    id: "pi:anthropic:claude-sonnet-4.5",
    name: "Claude Sonnet 4.5",
    efforts: efforts.slice(0, 2),
  },
];

class ResizeObserverStub implements ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeAll(() => {
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  vi.stubGlobal("PointerEvent", MouseEvent);
  Element.prototype.scrollIntoView = vi.fn();
});

afterAll(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

function ControlledSelector() {
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  return (
    <ModelSelector
      models={models}
      value={model}
      effort={effort}
      onValueChange={setModel}
      onEffortChange={setEffort}
    />
  );
}

function ExternallyOpenedSelector() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open run settings
      </button>
      <ModelSelector
        models={models}
        value=""
        effort=""
        onValueChange={() => undefined}
        onEffortChange={() => undefined}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  );
}

describe("ModelSelector", () => {
  it.each([
    [true, true],
    [false, false],
  ])("renders the model-change hint only when requested (%s)", async (showModelChangeHint, visible) => {
    render(
      <ModelSelector
        models={models}
        value=""
        effort=""
        onValueChange={vi.fn()}
        onEffortChange={vi.fn()}
        showModelChangeHint={showModelChangeHint}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
    await screen.findByRole("dialog", { name: "Model and reasoning effort" });
    const hint = screen.queryByText(
      "Changing the model rebuilds context on the next reply. Effort changes don't.",
    );
    if (visible) expect(hint).toBeVisible();
    else expect(hint).toBeNull();
  });

  it("renders the caller-supplied default option and searches model names", async () => {
    render(<ControlledSelector />);

    fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
    const popup = await screen.findByRole("dialog", {
      name: "Model and reasoning effort",
    });
    expect(document.body).toContainElement(popup);
    expect(within(popup).getByRole("option", { name: /Default model/u })).toHaveAttribute(
      "data-model-selected",
      "true",
    );
    expect(
      within(popup).getByRole("option", { name: /Default model/u }).querySelector(
        "[data-slot='model-selector-selected-indicator']",
      ),
    ).not.toBeNull();

    const search = within(popup).getByRole("combobox", { name: "Search models" });
    await waitFor(() => expect(search).toHaveFocus());
    search.focus();
    fireEvent.change(search, { target: { value: "anthropic" } });

    expect(within(popup).getByRole("option", { name: /Claude Sonnet 4\.5/u })).toBeVisible();
    expect(within(popup).queryByRole("option", { name: /GPT-5\.5 Codex/u })).toBeNull();
  });

  it("keeps the dialog open after model selection so effort can be chosen, then closes explicitly", async () => {
    render(<ControlledSelector />);

    fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
    fireEvent.click(await screen.findByRole("option", { name: /GPT-5\.5 Codex/u }));
    const popup = screen.getByRole("dialog", { name: "Model and reasoning effort" });
    expect(popup).toBeVisible();
    expect(screen.getByRole("button", { name: "Model and reasoning effort" }))
      .toHaveTextContent("GPT-5.5 Codex");

    const effortGroup = within(popup).getByRole("radiogroup", { name: "Reasoning effort" });
    fireEvent.click(within(effortGroup).getByRole("radio", { name: "High" }));
    expect(within(effortGroup).getByRole("radio", { name: "High" })).toBeChecked();

    fireEvent.click(within(popup).getByRole("button", { name: "Close" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Model and reasoning effort" })).toBeNull();
    });
  });

  it("does not focus search on model, effort, or parent callback changes", async () => {
    function Parent() {
      const [open, setOpen] = useState(false);
      const [model, setModel] = useState("");
      const [effort, setEffort] = useState("");
      return <ModelSelector models={models} value={model} effort={effort}
        open={open} onOpenChange={(next) => setOpen(next)}
        onValueChange={setModel} onEffortChange={setEffort} />;
    }
    render(<Parent />);
    const trigger = screen.getByRole("button", { name: "Model and reasoning effort" });
    fireEvent.click(trigger, { detail: 1 });
    const popup = await screen.findByRole("dialog");
    await waitFor(() => expect(popup).toHaveFocus());
    const search = screen.getByRole("combobox");
    const focus = vi.spyOn(search, "focus");
    fireEvent.click(screen.getByRole("option", { name: /GPT-5.5 Codex/u }));
    expect(popup).toBeVisible();
    const high = screen.getByRole("radio", { name: "High" });
    high.focus();
    fireEvent.click(high);
    expect(high).toBeChecked();
    expect(high).toHaveFocus();
    expect(focus).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it.each(["Tab", "ArrowLeft"])("does not let %s mark a later controlled open as keyboard initiated", async (key) => {
    render(<ExternallyOpenedSelector />);
    const trigger = screen.getByRole("button", { name: "Model and reasoning effort" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key });
    fireEvent.click(screen.getByRole("button", { name: "Open run settings" }), { detail: 1 });
    const popup = await screen.findByRole("dialog");
    await waitFor(() => expect(popup).toHaveFocus());
    expect(screen.getByRole("combobox")).not.toHaveFocus();
  });

  it("opens from the trigger with arrow keys and supports cmdk keyboard selection", async () => {
    const onValueChange = vi.fn();
    render(
      <ModelSelector
        models={models}
        value=""
        effort=""
        onValueChange={onValueChange}
        onEffortChange={vi.fn()}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Model and reasoning effort" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const search = await screen.findByRole("combobox", { name: "Search models" });
    await waitFor(() => expect(search).toHaveFocus());
    fireEvent.change(search, { target: { value: "GPT-5.5" } });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter" });

    expect(onValueChange).toHaveBeenCalledWith("pi:openai-codex:gpt-5.5");
    expect(screen.getByRole("dialog", { name: "Model and reasoning effort" })).toBeVisible();
  });

  it("never labels a missing controlled model as the default row", async () => {
    const selectedModel = "anthropic:claude-fable-5";
    render(
      <ModelSelector
        models={models.slice(0, 1)}
        value={selectedModel}
        effort="high"
        onValueChange={vi.fn()}
        onEffortChange={vi.fn()}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Model and reasoning effort" });
    expect(trigger).toHaveTextContent(selectedModel);
    expect(trigger).toHaveTextContent("High");
    expect(trigger).not.toHaveTextContent("Default model");
    fireEvent.click(trigger);
    const popup = await screen.findByRole("dialog", { name: "Model and reasoning effort" });
    expect(within(popup).getByRole("option", { name: /Default model/u }))
      .not.toHaveAttribute("data-model-selected");
    expect(within(popup).queryByRole("radiogroup", { name: "Reasoning effort" })).toBeNull();
  });

  it("disables the trigger while a turn is running", () => {
    render(
      <ModelSelector
        models={models}
        value=""
        effort=""
        onValueChange={vi.fn()}
        onEffortChange={vi.fn()}
        disabled
      />,
    );

    expect(
      screen.getByRole("button", { name: "Model and reasoning effort" }),
    ).toBeDisabled();
  });

  it("supports externally controlled open state", async () => {
    render(<ExternallyOpenedSelector />);

    expect(screen.queryByRole("dialog", { name: "Model and reasoning effort" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open run settings" }));
    const popup = await screen.findByRole("dialog", {
      name: "Model and reasoning effort",
    });
    expect(popup).toBeVisible();

    fireEvent.keyDown(popup, { key: "Escape" });
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Model and reasoning effort" }),
      ).toBeNull();
    });
  });
});

describe("ModelSelector provider grouping", () => {
  const providerModels: readonly ModelSelectorOption[] = [
    { id: "", name: "Default model", description: "Use the agent default", efforts },
    {
      id: "provider:codex",
      name: "Codex θ",
      provider: "codex",
      providerLabel: "Codex",
      efforts,
    },
    {
      id: "provider:codex:old",
      name: "Codex θ older",
      provider: "codex",
      providerLabel: "Codex",
      efforts: efforts.slice(0, 2),
    },
    {
      id: "provider:anthropic:opus",
      name: "Opus 5",
      provider: "anthropic",
      providerLabel: "Anthropic",
      efforts: efforts.slice(0, 2),
    },
  ];

  const renderSelector = (overrides: Partial<Parameters<typeof ModelSelector>[0]> = {}) =>
    render(
      <ModelSelector
        models={providerModels}
        value=""
        effort=""
        onValueChange={vi.fn()}
        onEffortChange={vi.fn()}
        {...overrides}
      />,
    );

  it("renders provider headings and a chip row only when more than one provider is present", async () => {
    renderSelector();
    fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
    const popup = await screen.findByRole("dialog", { name: "Model and reasoning effort" });

    expect(
      within(popup).getByText("Codex", { selector: "[cmdk-group-heading]" }),
    ).toBeVisible();
    expect(
      within(popup).getByText("Anthropic", { selector: "[cmdk-group-heading]" }),
    ).toBeVisible();

    const providers = within(popup).getByRole("radiogroup", { name: "Filter by provider" });
    expect(within(providers).getAllByRole("radio")).toHaveLength(3);
    expect(within(providers).getByRole("radio", { name: "All" })).toBeChecked();
  });

  it("filters the list per provider while the automatic row stays reachable", async () => {
    renderSelector();
    fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
    const popup = await screen.findByRole("dialog", { name: "Model and reasoning effort" });
    const providers = within(popup).getByRole("radiogroup", { name: "Filter by provider" });

    fireEvent.click(within(providers).getByRole("radio", { name: "Anthropic" }));

    expect(within(popup).queryByRole("option", { name: /Codex θ/u })).toBeNull();
    expect(within(popup).getByRole("option", { name: /Opus 5/u })).toBeVisible();
    expect(within(popup).getByRole("option", { name: /Default model/u })).toBeVisible();
  });

  it("keeps provider chip labels, order, and dimensions stable when selection changes", async () => {
    renderSelector({
      agentProviders: [
        { id: "codex", label: "OpenAI Codex" },
        { id: "anthropic", label: "Anthropic" },
      ],
    });
    fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
    const popup = await screen.findByRole("dialog", { name: "Model and reasoning effort" });
    const providers = within(popup).getByRole("radiogroup", { name: "Filter by provider" });
    const labels = () => within(providers).getAllByRole("radio").map((radio) => radio.textContent);
    const anthropic = within(providers).getByRole("radio", { name: "Anthropic" });
    const before = getComputedStyle(anthropic);
    const beforeDimensions = {
      height: before.height,
      minWidth: before.minWidth,
      padding: before.padding,
      borderWidth: before.borderWidth,
      boxSizing: before.boxSizing,
      fontSize: before.fontSize,
      fontWeight: before.fontWeight,
    };

    expect(labels()).toEqual(["All", "OpenAI Codex", "Anthropic"]);
    expect(beforeDimensions.height).toBe("36px");
    fireEvent.click(anthropic);

    const selected = within(providers).getByRole("radio", { name: "Anthropic" });
    const after = getComputedStyle(selected);
    expect(selected).toBe(anthropic);
    expect(labels()).toEqual(["All", "OpenAI Codex", "Anthropic"]);
    expect({
      height: after.height,
      minWidth: after.minWidth,
      padding: after.padding,
      borderWidth: after.borderWidth,
      boxSizing: after.boxSizing,
      fontSize: after.fontSize,
      fontWeight: after.fontWeight,
    }).toEqual(beforeDimensions);
  });

  it("requests a provider page when its chip is tapped", async () => {
    const onProviderRequest = vi.fn();
    renderSelector({ onProviderRequest });
    fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
    const popup = await screen.findByRole("dialog", { name: "Model and reasoning effort" });
    const providers = within(popup).getByRole("radiogroup", { name: "Filter by provider" });

    fireEvent.click(within(providers).getByRole("radio", { name: "Anthropic" }));

    expect(onProviderRequest).toHaveBeenCalledWith("anthropic");
  });

  it("avoids duplicating the automatic default signal but retains it without an automatic row", async () => {
    const props = { models: providerModels, value: "", effort: "", agentDefaultId: "provider:codex", open: true,
      onValueChange: vi.fn(), onEffortChange: vi.fn() };
    const view = renderSelector(props);
    const popup = await screen.findByRole("dialog", { name: "Model and reasoning effort" });
    expect(popup.querySelector(".model-selector__item-default")).toBeNull();
    view.rerender(<ModelSelector {...props} models={providerModels.slice(1)} value="provider:codex" />);
    expect(within(popup).getByText("agent default")).toBeVisible();
  });

  it("shows an empty state when no models are offered", async () => {
    renderSelector({ models: [] });
    fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
    const popup = await screen.findByRole("dialog", { name: "Model and reasoning effort" });
    expect(within(popup).getByText("No models found.")).toBeVisible();
  });
});


describe("context window chips", () => {
  it("lives below effort, uses the actual standard window and emits explicit false", async () => {
    const onContext1MChange = vi.fn();
    const props = { models: [{ id: "synthetic:gpt", name: "Synthetic GPT", efforts: [{ id: "low", name: "Low" }], supportsContext1M: true as const, standardContextWindow: 272_000 }],
      value: "synthetic:gpt", effort: "low", onValueChange: vi.fn(), onEffortChange: vi.fn(), context1M: true, onContext1MChange, open: true };
    const view = render(<ModelSelector {...props} />);
    const thinking = await screen.findByRole("radiogroup", { name: "Reasoning effort" });
    const context = screen.getByRole("radiogroup", { name: "Context window" });
    expect(thinking.compareDocumentPosition(context) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole("radio", { name: "1M" })).toBeChecked();
    fireEvent.click(screen.getByRole("radio", { name: "272K" }));
    expect(onContext1MChange).toHaveBeenCalledExactlyOnceWith(false);
    view.rerender(<ModelSelector {...props} models={[{ id: "synthetic:gpt", name: "Old producer", efforts: [] }]} />);
    expect(screen.queryByRole("radiogroup", { name: "Context window" })).toBeNull();
  });
  it("works without effort, falls back to Standard and disables both choices", async () => {
    const onContext1MChange = vi.fn();
    const props = { models: [{ id: "synthetic:gpt", name: "Synthetic GPT", efforts: [], supportsContext1M: true as const }],
      value: "synthetic:gpt", effort: "", onValueChange: vi.fn(), onEffortChange: vi.fn(), onContext1MChange, context1M: false, open: true };
    const view = render(<ModelSelector {...props} />);
    expect(await screen.findByRole("radio", { name: "Standard" })).toBeChecked();
    expect(screen.queryByRole("radiogroup", { name: "Reasoning effort" })).toBeNull();
    // Clicking the already-selected choice still explicitly pins false.
    fireEvent.click(screen.getByRole("radio", { name: "Standard" }));
    expect(onContext1MChange).toHaveBeenCalledExactlyOnceWith(false);
    onContext1MChange.mockClear();
    view.rerender(<ModelSelector {...props} disabled />);
    fireEvent.click(screen.getByRole("radio", { name: "1M" }));
    expect(onContext1MChange).not.toHaveBeenCalled();
  });
});

it("exposes three authored context states and distinct Provider default and None in editor mode", async () => {
  const context = vi.fn();
  const effort = vi.fn();
  render(<ModelSelector open models={[{ id: "morgan:standard", name: "Atlas", supportsContext1M: true, efforts: [{ id: "", name: "Provider default" }, { id: "none", name: "None" }] }]}
    value="morgan:standard" effort="" onValueChange={() => {}} onEffortChange={effort} editor={{ label: "Primary", catalog: "current", onContextChange: context }} />);
  const dialog = await screen.findByRole("dialog", { name: "Primary" });
  expect(within(dialog).getByRole("radio", { name: "Provider default" })).toBeChecked();
  expect(within(dialog).getByRole("radio", { name: "Default" })).toBeChecked();
  fireEvent.click(within(dialog).getByRole("radio", { name: "Standard" }));
  expect(context).toHaveBeenLastCalledWith(false);
  fireEvent.click(within(dialog).getByRole("radio", { name: "1M" }));
  expect(context).toHaveBeenLastCalledWith(true);
  fireEvent.click(within(dialog).getByRole("radio", { name: "None" }));
  expect(effort).toHaveBeenLastCalledWith("none");
});

it("disables other models on a stale catalog, so assistive tech sees them as unavailable", async () => {
  const change = vi.fn();
  render(<ModelSelector open models={[{ id: "morgan:standard", name: "Atlas", efforts: [] }, { id: "morgan:fast", name: "Atlas Fast", efforts: [] }]}
    value="morgan:standard" effort="" onValueChange={change} onEffortChange={() => {}} editor={{ label: "Primary", catalog: "stale" }} />);
  const dialog = await screen.findByRole("dialog", { name: "Primary" });
  const other = within(dialog).getByRole("option", { name: /Atlas Fast/ });
  expect(other).toHaveAttribute("aria-disabled", "true");
  expect(within(dialog).getByRole("option", { name: /^Atlas$/ })).toHaveAttribute("aria-disabled", "false");
  fireEvent.click(other);
  expect(change).not.toHaveBeenCalled();
});

it("repeats a 1M choice on the trigger only for next-turn run settings", () => {
  const eligible: readonly ModelSelectorOption[] = [{ id: "synthetic:gpt", name: "Synthetic GPT", efforts, supportsContext1M: true, context1M: false }];
  const props = { models: eligible, value: "synthetic:gpt", effort: "", context1M: true, onContext1MChange: vi.fn(), onValueChange: vi.fn(), onEffortChange: vi.fn() };
  // A default for new conversations (unsaved settings) is not "the next reply".
  const { rerender } = render(<ModelSelector {...props} />);
  const trigger = screen.getByRole("button", { name: "Model and reasoning effort" });
  expect(trigger.querySelector("[data-slot=model-selector-context-badge]")).toBeNull();
  expect(trigger).not.toHaveAttribute("aria-describedby");
  rerender(<ModelSelector {...props} nextTurnFeedback />);
  expect(trigger.querySelector("[data-slot=model-selector-context-badge]")).toHaveTextContent("1M");
  expect(trigger).toHaveAccessibleDescription("1M context window requested for the next reply");
  rerender(<ModelSelector {...props} nextTurnFeedback context1M={false} />);
  expect(trigger.querySelector("[data-slot=model-selector-context-badge]")).toBeNull();
});
