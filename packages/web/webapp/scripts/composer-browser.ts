import type { Locator } from "playwright";

// Exercise the built editor through its keyboard and DOM, not a test hook.
export async function typeComposerLine(input: Locator, text: string) {
  await input.clear();
  await input.pressSequentially(text);
}

// These fixtures use single-line drafts without reference chips. Rendered text
// is not the serialized draft for hard breaks or resolved reference titles.
export async function readComposerLine(input: Locator) {
  return await input.getAttribute("contenteditable") !== null
    ? input.textContent()
    : input.inputValue(); // Temporary textarea rollback build.
}
