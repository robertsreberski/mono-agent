import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect } from "vitest";
import { upkeepAccountingDiagnostics } from "../../continuity/accounting-outbox.js";
import type { ToolHistoryReader } from "../../tool-history/reader.js";
import type { ToolHistoryWriter } from "../../tool-history/writer.js";

/** Seed a terminal origin before issuing accounting-producing writer calls.
 * Callers give each conversation/run identity its own path in fixture scratch. */
export async function seedContinuityAccountingOrigin(namespace: string, runId: string, conversationId: string): Promise<void> {
  await mkdir(namespace, { recursive: true, mode: 0o700 });
  await writeFile(join(namespace, `${runId}.summary.json`), JSON.stringify({ runId, conversationId }), { flag: "wx", mode: 0o600 })
    .catch(error => { if (error.code !== "EEXIST") throw error; });
}

/** An upkeep RPC can acknowledge before its export commits. Use real recorder
 * origins and prove there is no queued retry before accessing fixture state. */
export async function settleContinuityAccounting(
  writer: Pick<ToolHistoryWriter, "replayUpkeepAccounting">,
  reader: Pick<ToolHistoryReader, "databasePath">,
): Promise<void> {
  await writer.replayUpkeepAccounting();
  const database = new DatabaseSync(reader.databasePath, { readOnly: true });
  try {
    expect(upkeepAccountingDiagnostics(database).pending).toBe(0);
  } finally { database.close(); }
}
