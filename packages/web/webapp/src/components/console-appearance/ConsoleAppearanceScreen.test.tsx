import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ConsoleAppearanceScreen } from "./ConsoleAppearanceScreen";

const save = vi.hoisted(() => vi.fn());
vi.mock("../../console-store", () => ({ useConsoleStore: () => ({
  bootstrap: { console: { hostName: "fictional", displayName: "Garden", theme: "evergreen", appearance: { name: "Garden", theme: "evergreen" } } },
  saveConsoleAppearance: save,
}) }));

it("previews a draft, cancels to saved values, and keeps failed saves editable", async () => {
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
