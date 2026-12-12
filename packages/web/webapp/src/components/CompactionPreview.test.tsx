import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CompactionPreviewScope } from "./CompactionPreview";
import { ContextCompactionRow } from "./ContextCompactionRow";

const operationId = "abcdef01-2345-4678-89ab-cdef01234567";
const scope = { threadId: "fixture thread", scopeKey: "one", markers: new Map([[operationId, { messageId: "saved marker", trigger: "automatic" as const }]]) };
function Result({ current = scope, status = "succeeded", id = operationId }: { current?: typeof scope | null; status?: string; id?: string }) {
  return <CompactionPreviewScope value={current}><ContextCompactionRow payload={{ operationId: id, status, trigger: "overflow", previewSupported: true }} /></CompactionPreviewScope>;
}
afterEach(() => vi.unstubAllGlobals());

it("uses the exact durable marker, loads once on activation, and renders only literal text", async () => {
  const text = "<img src=\"https://unrelated.example\" />\n[Fictional links](https://unrelated.example)";
  const fetch = vi.fn(async () => Response.json({ text, redacted: true, tokensBefore: 1100, tokensAfter: 0, tokenCountsExact: false }));
  vi.stubGlobal("fetch", fetch);
  render(<Result />);
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Context compacted — view saved summary" }));
  const dialog = await screen.findByRole("dialog", { name: "Saved compaction summary" });
  expect(await within(dialog).findByText("Some private details were removed.")).toBeVisible();
  expect(dialog.querySelector("pre")?.textContent).toBe(text);
  expect(dialog.querySelector("pre a, pre img, pre script, pre iframe")).toBeNull();
  expect(within(dialog).getAllByText("≈1.1k")).toHaveLength(2);
  expect(within(dialog).getByText("≈0")).toBeVisible();
  expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/v1/threads/fixture%20thread/compactions/saved%20marker/preview", expect.objectContaining({
    method: "POST", cache: "no-store", redirect: "error", body: "{}",
    headers: expect.objectContaining({ "X-Mono-Agent-Web-Origin": window.location.origin }),
  }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Close saved summary" }));
  expect(screen.queryByText("Some private details were removed.")).toBeNull();
});

it("does not round exact counts or savings in the preview", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ text: "Retained fictional summary", redacted: false,
    tokensBefore: 198_543, tokensAfter: 89_765, tokenCountsExact: true })));
  render(<Result />);
  fireEvent.click(screen.getByRole("button", { name: "Context compacted — view saved summary" }));
  const counts = await screen.findByLabelText("Token counts");
  for (const value of [198_543, 89_765, 108_778]) expect(within(counts).getByText(value.toLocaleString())).toBeVisible();
});

it("never offers reads for missing or unowned markers, failed operations or legacy hosts", () => {
  const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
  const { rerender } = render(<Result current={null} />);
  expect(screen.queryByRole("button", { name: "Context compacted — view saved summary" })).not.toBeInTheDocument();
  rerender(<Result id="different-operation" />);
  expect(screen.queryByRole("button", { name: "Context compacted — view saved summary" })).not.toBeInTheDocument();
  rerender(<Result status="failed" />);
  expect(screen.queryByRole("button", { name: "Context compacted — view saved summary" })).not.toBeInTheDocument();
  expect(fetch).not.toHaveBeenCalled();
});

it("aborts a superseded read, clears local content, and retries the read only", async () => {
  let resolve!: (response: Response) => void;
  let usedSignal: AbortSignal | undefined;
  const fetch = vi.fn().mockImplementationOnce((_url, init: RequestInit) => {
    usedSignal = init.signal ?? undefined;
    return new Promise<Response>(done => { resolve = done; });
  }).mockResolvedValueOnce(Response.json({ error: "Never display this payload" }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ text: "Retained fictional summary", redacted: false, tokensBefore: 0, tokensAfter: 0, tokenCountsExact: true }));
  vi.stubGlobal("fetch", fetch);
  const { rerender } = render(<Result />);
  fireEvent.click(screen.getByRole("button", { name: "Context compacted — view saved summary" }));
  expect(screen.getByText("Loading saved summary…")).toBeVisible();
  rerender(<Result current={{ ...scope, scopeKey: "new-source" }} />);
  expect(usedSignal?.aborted).toBe(true);
  await act(async () => resolve(Response.json({ text: "Stale fictional payload", redacted: false })));
  expect(screen.queryByText("Stale fictional payload")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Context compacted — view saved summary" }));
  expect(await screen.findByText("Saved summary is unavailable.")).toBeVisible();
  expect(screen.queryByText("Never display this payload")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("Retained fictional summary")).toBeVisible();
  expect(screen.getByText("No reduction")).toBeVisible();
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(fetch.mock.calls.every(([url]) => url.endsWith("/compactions/saved%20marker/preview"))).toBe(true);
  rerender(<Result current={null} />);
  expect(screen.queryByText("Retained fictional summary")).toBeNull();
});
