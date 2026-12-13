import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../../api";
import { fixtureSettings } from "../../test/agent-settings-fixture";
import { AddProvider } from "./AddProvider";

const current = { ...fixtureSettings(), eligibleProviders: ["ollama"] };
const editor = { source: "atlas", current, error: false, loading: false, review: undefined, refresh: vi.fn() };
const props = { trigger: "add", label: "Atlas", saved: [], rows: [], editor, persist: vi.fn(), custom: vi.fn(), disabled: false };
afterEach(() => { vi.clearAllMocks(); vi.restoreAllMocks(); });

it.each([
  ["GitHub Copilot", "github-copilot"], ["OpenAI Codex", "openai-codex"], ["Claude", "anthropic"],
  ["OpenCode Go", "opencode-go"], ["Ollama", "ollama"], ["LM Studio", "lmstudio"],
])("stages just the %s ID, even if a local route is already listed", async (name, id) => {
  vi.spyOn(api, "detectLocalProviders").mockResolvedValue({ revision: current.revision, process: current.process, ollama: "detected", lmstudio: "empty" });
  render(<AddProvider {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "Add provider" }));
  await screen.findByText("Models detected");
  fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${name} `) }));
  expect(props.persist).toHaveBeenCalledExactlyOnceWith([{ cells: { id } }]);
  expect(props.custom).not.toHaveBeenCalled();
});

it("does not replace a removed provider or a pending one and aborts on dismissal", () => {
  const check = vi.spyOn(api, "detectLocalProviders").mockImplementation(() => new Promise(() => {}));
  const rows = [{ handle: "1", cells: {} }];
  render(<AddProvider {...props} rows={rows} saved={[
    { handle: "1", cells: { id: "anthropic" }, afterRestart: true }, { handle: "2", cells: { id: "ollama" } },
  ]} />);
  fireEvent.click(screen.getByRole("button", { name: "Add provider" }));
  expect(screen.getByRole("button", { name: /Claude Saved · Restart needed/ })).toBeDisabled();
  const removed = screen.getByRole("button", { name: /Ollama Removal in draft/ });
  expect(removed).toBeDisabled();
  fireEvent.keyDown(removed, { key: "Escape" });
  expect(check.mock.calls[0]?.[1]?.aborted).toBe(true);
  expect(props.persist).not.toHaveBeenCalled();
});

it("does not offer changes or run detection without an editable snapshot", () => {
  const check = vi.spyOn(api, "detectLocalProviders");
  render(<AddProvider {...props} disabled />);
  expect(screen.getByRole("button", { name: "Add provider" })).toBeDisabled();
  expect(check).not.toHaveBeenCalled();
});
