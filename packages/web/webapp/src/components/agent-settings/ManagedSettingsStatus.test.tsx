import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ManagedSettingsStatus } from "../../../../src/managed-settings.js";
import { api } from "../../api";
import { eligibilityCopy, ManagedSettingsStatusGroup, useManagedSettingsOwner } from "./ManagedSettingsStatus";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const base: ManagedSettingsStatus = { id: "earlier", save: { kind: "committed", savedAt: new Date().toISOString(), changeCount: 1 },
  restart: "accepted", recovery: { status: "available" }, reconnect: "not_running" };

it("does not regress a source when an earlier status read completes last, and clears confirmed absence", async () => {
  let finishOld!: (status: ManagedSettingsStatus) => void;
  const old = new Promise<ManagedSettingsStatus>(resolve => { finishOld = resolve; });
  const newest = { ...base, id: "later" };
  const read = vi.spyOn(api, "managedSettingsStatus").mockReturnValueOnce(old).mockResolvedValue(newest);
  const { result } = renderHook(() => useManagedSettingsOwner("fixture"));
  await act(async () => { await result.current.refresh(); });
  expect(result.current.status?.id).toBe("later");
  await act(async () => { finishOld(base); });
  expect(result.current.status?.id).toBe("later");
  read.mockResolvedValue(null);
  await act(async () => { await result.current.refresh(); });
  expect(result.current.status).toBeUndefined();
});

it("uses only the restore reconnect for navigation once a restore exists", async () => {
  vi.spyOn(api, "managedSettingsStatus").mockResolvedValue({ ...base, reconnect: "waiting", waitingUntil: new Date(Date.now() + 60_000).toISOString(),
    restore: { id: "restore", kind: "restored", start: "not_requested" },
  });
  const { result } = renderHook(() => useManagedSettingsOwner("fixture"));
  await waitFor(() => expect(result.current.status?.restore?.id).toBe("restore"));
  expect(result.current.currentReconnect).toBeUndefined();
  expect(result.current.waiting).toBe(false);
});

it("keeps a failed Undo confirmation from leaking into another operation", async () => {
  const read = vi.spyOn(api, "managedSettingsStatus").mockResolvedValue(base);
  vi.spyOn(api, "previewRestoreSettings").mockResolvedValue({ status: "ready", receipt: "fixture", expiresAt: new Date(Date.now() + 60_000).toISOString(), savedAt: new Date().toISOString() });
  vi.spyOn(api, "restoreAndRestartSettings").mockImplementation(async () => {
    const operation = { ...base, recovery: { status: "unavailable", reason: "target_changed" } } as const;
    read.mockResolvedValue(operation);
    return { operation, result: { status: "unavailable", reason: "backup_changed" } };
  });
  function Harness() {
    const owner = useManagedSettingsOwner("fixture");
    return <><button onClick={() => void owner.refresh()}>Fixture refresh</button><ManagedSettingsStatusGroup owner={owner} label="Atlas" /></>;
  }
  render(<Harness />);
  fireEvent.click(await screen.findByRole("button", { name: "Undo & restart…" }));
  fireEvent.click(await screen.findByRole("button", { name: "Undo & restart" }));
  expect(await screen.findByText("The backup changed after the save.")).toBeVisible();
  read.mockResolvedValue({ ...base, id: "later", recovery: { status: "unavailable", reason: "backup_missing" } });
  fireEvent.click(screen.getByRole("button", { name: "Fixture refresh" }));
  expect(await screen.findByText("The one-level backup is missing.")).toBeVisible();
  expect(screen.queryByText("The backup changed after the save.")).toBeNull();
});


it("explains the token setup hold in a legacy Review without a v2 restart hint", () => {
  expect(eligibilityCopy("credential_setup_unfinished", "Atlas")).toMatch(/token setup is unfinished/u);
  expect(eligibilityCopy("credential_setup_unfinished", "Atlas")).not.toBe(eligibilityCopy("busy", "Atlas"));
});
