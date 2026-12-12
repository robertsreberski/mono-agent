import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type UploadOutcome = "uploaded" | "failed" | "dropped" | "incomplete";
type Chip = { file: File; status: { type: "requires-action" | "incomplete" } };

/** One fake composer runtime shared by every intake, like the console's single assistant-ui runtime. */
const runtime = vi.hoisted(() => ({
  thread: "thread-one" as string | null,
  attachmentAccept: "text/markdown,image/png",
  attachments: [] as Chip[],
  // Log the initiating thread separately from the chips still in the composer.
  added: [] as Array<{ thread: string | null; name: string }>,
  /** Each upload waits here until the test settles it. */
  gates: [] as Array<{ name: string; settle: (outcome: UploadOutcome) => void }>,
}));

vi.mock("@assistant-ui/react", () => ({
  useAssistantRuntime: () => mockRuntime,
}));

const composer = {
  getState: () => ({ attachmentAccept: runtime.attachmentAccept, attachments: runtime.attachments }),
  addAttachment(file: File) {
    const thread = runtime.thread;
    return new Promise<void>((resolve, reject) => {
      runtime.gates.push({
        name: file.name,
        settle(outcome) {
          if (outcome === "failed") return reject(new Error("The example upload failed."));
          // Picks publish no progress chip. A final yield can race a switch;
          // leave its removal to the intake, not the mock.
          if (outcome !== "dropped") {
            const type = outcome === "uploaded" ? "requires-action" : "incomplete";
            runtime.attachments = [...runtime.attachments, { file, status: { type } }];
          }
          if (outcome === "uploaded") runtime.added.push({ thread, name: file.name });
          resolve();
        },
      });
    });
  },
  getAttachmentByIndex(index: number) {
    const chip = runtime.attachments[index];
    return {
      async remove() {
        // Each removal targets the chip selected before asynchronous cleanup.
        await Promise.resolve();
        runtime.attachments = runtime.attachments.filter(item => item !== chip);
      },
    };
  },
};
const mockRuntime = { thread: { composer } };
const chipNames = () => runtime.attachments.map(item => item.file.name);
function addManualNote(): File {
  const file = new File(["Manual note"], "picked-element.md", { type: "text/markdown" });
  runtime.attachments.push({ file, status: { type: "requires-action" } });
  return file;
}

import {
  enqueuePick, listenForExtensionPicks, allowedExtensionOrigins, resetExtensionBridgeForTests, type ExtensionPick,
} from "../extension-bridge";
import { ExtensionPickIntake } from "./ExtensionPickIntake";

const ID = "kehghgpcncogfhnhfjcflnclopebgfcj";
const ONE = { sourceId: "agent-one", threadId: "thread-one" } as const;
const TWO = { sourceId: "agent-one", threadId: "thread-two" } as const;

const pick = (id: string, target = ONE): ExtensionPick => ({
  id, target,
  page: { url: "https://shop.example/checkout", title: "Example checkout" },
  element: { selector: "#pay", html: "<button id=\"pay\">Pay</button>", text: "Pay" },
  screenshot: new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
});

let reports: () => Array<[string, string]>;

function wireReports(): () => Array<[string, string]> {
  const parent = { postMessage: vi.fn() } as unknown as Window;
  const win = { parent, addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as Window;
  listenForExtensionPicks(win, allowedExtensionOrigins([ID]), () => undefined);
  return () => vi.mocked(parent.postMessage).mock.calls.map(([data]) => [(data as { id: string }).id, (data as { outcome: string }).outcome]);
}

/** Let effects and promise chains run. */
const flush = async (): Promise<void> => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };

const settleNext = async (outcome: UploadOutcome = "uploaded"): Promise<string> => {
  const gate = runtime.gates.shift();
  if (gate === undefined) throw new Error("No upload is waiting.");
  await act(async () => {
    gate.settle(outcome);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return gate.name;
};

/** The composer as Chat mounts it: keyed by conversation. */
const intake = (key: typeof ONE | typeof TWO, runtimeThreadId: string | null, canUpload = true) => (
  <ExtensionPickIntake key={`${key.sourceId}:${String(key.threadId)}`} canUpload={canUpload} composerKey={key} runtimeThreadId={runtimeThreadId} />
);

describe("picks into the composer that owns them", () => {
  beforeEach(() => {
    resetExtensionBridgeForTests();
    reports = wireReports();
    runtime.thread = "thread-one";
    runtime.attachmentAccept = "text/markdown,image/png";
    runtime.attachments = [];
    runtime.added = [];
    runtime.gates = [];
  });

  afterEach(() => {
    cleanup();
    resetExtensionBridgeForTests();
  });

  it("adds the note, then the screenshot, and says attached only after both uploads", async () => {
    render(intake(ONE, "thread-one"));
    act(() => enqueuePick(pick("pick-a")));
    await flush();
    expect(await settleNext()).toBe("picked-element.md");
    expect(reports()).toEqual([]);
    expect(await settleNext()).toBe("picked-element.png");
    expect(reports()).toEqual([["pick-a", "attached"]]);
    expect(runtime.added).toEqual([{ thread: "thread-one", name: "picked-element.md" }, { thread: "thread-one", name: "picked-element.png" }]);
  });

  it("never lets a deferred note's screenshot or the rest of the queue follow into the next conversation's composer", async () => {
    const view = render(intake(ONE, "thread-one"));
    act(() => {
      enqueuePick(pick("pick-a"));
      enqueuePick(pick("pick-b"));
    });
    await flush();
    expect(runtime.gates.map((gate) => gate.name)).toEqual(["picked-element.md"]);
    // The user opens conversation two while A's note uploads: the keyed composer remounts,
    // the store moved first and the runtime follows.
    view.rerender(intake(TWO, "thread-one"));
    runtime.thread = "thread-two";
    view.rerender(intake(TWO, "thread-two"));
    await settleNext();
    await flush();
    // A was cut off: unknown, not attached; its screenshot was never added; B went back to wait for conversation one.
    expect(reports()).toEqual([["pick-a", "interrupted"], ["pick-b", "waiting"]]);
    expect(runtime.gates).toEqual([]);
    expect(runtime.added).toEqual([{ thread: "thread-one", name: "picked-element.md" }]);
    expect(chipNames()).toEqual([]);
    // Back on conversation one, B is added there, and only there.
    runtime.thread = "thread-one";
    view.rerender(intake(ONE, "thread-one"));
    await flush();
    await settleNext();
    await settleNext();
    expect(reports().at(-1)).toEqual(["pick-b", "attached"]);
    expect(chipNames()).toEqual(["picked-element-2.md", "picked-element-2.png"]);
    expect(runtime.added.slice(1)).toEqual([{ thread: "thread-one", name: "picked-element-2.md" }, { thread: "thread-one", name: "picked-element-2.png" }]);
  });

  it("waits while the store has selected the conversation but the runtime is still on another", async () => {
    runtime.thread = "thread-two";
    const view = render(intake(ONE, "thread-two"));
    act(() => enqueuePick(pick("pick-a")));
    await flush();
    expect(runtime.gates).toEqual([]);
    expect(reports()).toEqual([["pick-a", "waiting"]]);
    runtime.thread = "thread-one";
    view.rerender(intake(ONE, "thread-one"));
    await flush();
    await settleNext();
    await settleNext();
    expect(reports().at(-1)).toEqual(["pick-a", "attached"]);
    expect(runtime.added.every((item) => item.thread === "thread-one")).toBe(true);
  });

  it("reports interrupted when the runtime moves away during the screenshot's upload", async () => {
    const view = render(intake(ONE, "thread-one"));
    act(() => enqueuePick(pick("pick-a")));
    await flush();
    await settleNext();
    expect(chipNames()).toEqual(["picked-element.md"]);
    runtime.thread = "thread-two";
    view.rerender(intake(ONE, "thread-two"));
    await flush();
    expect(chipNames()).toEqual([]);
    runtime.thread = "thread-one";
    view.rerender(intake(ONE, "thread-one"));
    expect(await settleNext()).toBe("picked-element.png");
    expect(reports()).toEqual([["pick-a", "interrupted"]]);
    expect(chipNames()).toEqual([]);
  });

  it("removes a completed pair on switch without removing a separate file with the same name", async () => {
    const manual = addManualNote();
    const view = render(intake(ONE, "thread-one"));
    act(() => enqueuePick(pick("pick-a")));
    await flush();
    await settleNext();
    await settleNext();
    expect(chipNames()).toEqual([manual.name, "picked-element.md", "picked-element.png"]);
    view.rerender(intake(TWO, "thread-one"));
    await flush();
    expect(runtime.attachments).toHaveLength(1);
    expect(runtime.attachments[0]?.file).toBe(manual);
  });

  it.each(["dropped", "incomplete"] as const)("rejects a resolved but %s note even with a same-name chip", async outcome => {
    const manual = addManualNote();
    render(intake(ONE, "thread-one"));
    act(() => enqueuePick(pick("pick-a")));
    await flush();
    expect(await settleNext(outcome)).toBe(manual.name);
    expect(reports()).toEqual([["pick-a", "failed"]]);
    expect(runtime.gates).toEqual([]);
  });

  it("rejects an unsupported note MIME type before starting either upload", async () => {
    runtime.attachmentAccept = "image/png";
    render(intake(ONE, "thread-one"));
    act(() => enqueuePick(pick("pick-a")));
    await flush();
    expect(reports()).toEqual([["pick-a", "failed"]]);
    expect(runtime.gates).toEqual([]);
  });

  it("keeps the note but reports partial when the screenshot MIME type is unsupported", async () => {
    runtime.attachmentAccept = "text/markdown";
    render(intake(ONE, "thread-one"));
    act(() => enqueuePick(pick("pick-a")));
    await flush();
    await settleNext();
    expect(reports()).toEqual([["pick-a", "partial"]]);
    expect(chipNames()).toEqual(["picked-element.md"]);
    expect(runtime.gates).toEqual([]);
  });

  it("reports a failed note as failed and a failed screenshot as partial, and takes the user's retry after a failure", async () => {
    render(intake(ONE, "thread-one"));
    act(() => enqueuePick(pick("pick-a")));
    await flush();
    await settleNext("failed");
    expect(reports()).toEqual([["pick-a", "failed"]]);
    expect(runtime.gates).toEqual([]);
    act(() => enqueuePick(pick("pick-a")));
    await flush();
    await settleNext();
    await settleNext("failed");
    expect(reports().at(-1)).toEqual(["pick-a", "partial"]);
    // Delivered once more: it stays partial, nothing is added twice.
    act(() => enqueuePick(pick("pick-a")));
    await flush();
    expect(runtime.gates).toEqual([]);
    expect(reports().at(-1)).toEqual(["pick-a", "partial"]);
    expect(chipNames()).toEqual(["picked-element-2.md"]);
  });

  it("puts a pick back when the composer cannot upload yet, and adds it once it can", async () => {
    const view = render(intake(ONE, "thread-one", false));
    act(() => enqueuePick(pick("pick-a")));
    await flush();
    expect(runtime.gates).toEqual([]);
    expect(reports()).toEqual([["pick-a", "waiting"]]);
    view.rerender(intake(ONE, "thread-one", true));
    await flush();
    await settleNext();
    await settleNext();
    expect(reports().at(-1)).toEqual(["pick-a", "attached"]);
  });
});
