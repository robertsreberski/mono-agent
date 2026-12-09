import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ConsoleAppearanceScreen } from "./ConsoleAppearanceScreen";

const { save, identity } = vi.hoisted(() => ({
  save: vi.fn(),
  identity: vi.fn(),
}));
vi.mock("../../console-store", () => ({ useConsoleStore: () => ({
  bootstrap: { console: identity() }, saveConsoleAppearance: save,
}) }));

const consoleIdentity = (theme = "evergreen", name = "Garden", monogram?: string) => ({
  hostName: "fictional", displayName: name, theme, appearance: { name, theme, monogram },
});

it("previews a draft, cancels to saved values, and keeps failed saves editable", async () => {
  identity.mockReturnValue(consoleIdentity());
  save.mockRejectedValueOnce(new Error("Could not save appearance."));
  render(<ConsoleAppearanceScreen layout="stacked" onClose={() => undefined} />);
  const name = screen.getByLabelText(/^Console name/u);
  const monogram = screen.getByLabelText(/^Icon monogram/u);
  const submit = screen.getByRole("button", { name: "Save appearance" });
  expect(submit).toBeDisabled();
  fireEvent.change(name, { target: { value: "Kiln" } });
  fireEvent.change(monogram, { target: { value: "k2" } });
  fireEvent.click(screen.getByRole("radio", { name: "Terracotta" }));
  expect(screen.getByAltText("Home-screen icon preview")).toHaveAttribute("src", "/console-icon-preview.png?theme=terracotta&monogram=K2");
  fireEvent.click(submit);
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Could not save appearance."));
  expect(save).toHaveBeenCalledWith({ name: "Kiln", theme: "terracotta", monogram: "K2" });
  expect(monogram).toHaveValue("K2");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(name).toHaveValue("Garden");
  expect(monogram).toHaveValue("");
  expect(submit).toBeDisabled();
});


it("merges unedited and reverted draft fields with incoming appearance and sends only the local patch", async () => {
  save.mockReset().mockResolvedValue(undefined);
  identity.mockReturnValue(consoleIdentity());
  const element = <ConsoleAppearanceScreen layout="stacked" onClose={() => undefined} />;
  const { rerender } = render(element);
  const name = screen.getByLabelText(/^Console name/u);
  fireEvent.change(name, { target: { value: "Kiln" } });
  fireEvent.change(name, { target: { value: "Garden " } });
  expect(name).toHaveValue("Garden ");
  expect(screen.getByRole("button", { name: "Save appearance" })).toBeDisabled();
  fireEvent.click(screen.getByRole("radio", { name: "Terracotta" }));
  identity.mockReturnValue(consoleIdentity("evergreen", "Orchard", "O3"));
  rerender(<ConsoleAppearanceScreen layout="stacked" onClose={() => undefined} />);
  expect(name).toHaveValue("Orchard");
  expect(screen.getByLabelText(/^Icon monogram/u)).toHaveValue("O3");
  fireEvent.click(screen.getByRole("button", { name: "Save appearance" }));
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Appearance saved."));
  expect(save).toHaveBeenCalledWith({ theme: "terracotta" });
});


it("rebases an intentional edit to the old value after a live saved update", async () => {
  save.mockReset().mockResolvedValue(undefined);
  identity.mockReturnValue(consoleIdentity());
  const element = <ConsoleAppearanceScreen layout="stacked" onClose={() => undefined} />;
  const { rerender } = render(element);
  const name = screen.getByLabelText(/^Console name/u);
  fireEvent.change(name, { target: { value: "Fern" } });
  identity.mockReturnValue(consoleIdentity("evergreen", "Orchard"));
  rerender(<ConsoleAppearanceScreen {...element.props} />);
  expect(name).toHaveValue("Fern");
  fireEvent.change(name, { target: { value: "Garden" } });
  expect(name).toHaveValue("Garden");
  fireEvent.click(screen.getByRole("button", { name: "Save appearance" }));
  await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith({ name: "Garden" }));
});
