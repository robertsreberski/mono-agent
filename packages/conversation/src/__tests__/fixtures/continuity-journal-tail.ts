import type { DatabaseSync } from "node:sqlite";

/** Seed already-purged terminal rows inside the caller's fixture transaction.
 * These represent opaque filler, not operations the test will replay. Keep the
 * oldest real operation intact so the boundary test still exercises cleanup
 * of both an ordinary terminal acknowledgement and opaque tail history. */
export function seedPurgedTerminalUpkeepTail(db: DatabaseSync, referenceOperationId: string, count: number): void {
  const { changes } = db.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<?),
    tail AS (SELECT 'fictional-tail-'||n AS id, n FROM seq)
    INSERT INTO continuity_upkeep_operations
      SELECT tail.id, o.logical_id, o.conversation_id, o.incarnation, o.fence, o.owner_token,
        json_set(json_remove(o.reservation,'$.progress'), '$.operationId',tail.id, '$.manifest',tail.id,
          '$.purged',1, '$.reservationIdentity',printf('%064x',tail.n), '$.budget','incremental'),
        tail.id, 'incremental', 'terminal', NULL
      FROM continuity_upkeep_operations o CROSS JOIN tail WHERE o.operation_id=? AND o.state='terminal' ORDER BY tail.n`)
    .run(count, referenceOperationId);
  if (changes !== count) throw new Error("terminal_upkeep_fixture_incomplete");
}
