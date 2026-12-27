import { and, asc, desc, eq, inArray, sql } from "drizzle-orm"

import { Database } from "../storage/db"
import { MessageTable, PartTable } from "./session.sql"

export namespace History {
  export type Cursor = Pick<typeof MessageTable.$inferSelect, "time_created" | "id">

  export function range(sessionID: string, cursor?: Cursor, forward = false, parent?: string) {
    return and(
      eq(MessageTable.session_id, sessionID),
      parent === undefined ? undefined : sql`json_extract(${MessageTable.data}, '$.parentID') = ${parent}`,
      cursor &&
        sql`(${MessageTable.time_created}, ${MessageTable.id}) ${forward ? sql`>` : sql`<`} (${cursor.time_created}, ${cursor.id})`,
    )
  }

  // A chain of resolved promises still starves timers and HTTP. Yield between synchronous batches.
  export function budget() {
    let start = performance.now()
    return async () => {
      if (performance.now() - start < 10) return
      await Bun.sleep(0)
      start = performance.now()
    }
  }

  // Read only the ends of the timeline. A turn may span interleaved replies to other users.
  export async function boundary(sessionID: string, type: "step-start" | "step-finish", parent?: string) {
    const forward = type === "step-start"
    const order = forward ? asc : desc
    const pause = budget()
    let cursor: Cursor | undefined
    while (true) {
      const size = cursor ? 50 : 4
      const rows: Cursor[] = Database.use((db) =>
        db
          .select({ id: MessageTable.id, time_created: MessageTable.time_created })
          .from(MessageTable)
          .where(range(sessionID, cursor, forward, parent))
          .orderBy(order(MessageTable.time_created), order(MessageTable.id))
          .limit(size)
          .all(),
      )
      if (!rows.length) return
      const parts = Database.use((db) =>
        db
          .select({
            message: PartTable.message_id,
            snapshot: sql<string | null>`json_extract(${PartTable.data}, '$.snapshot')`,
          })
          .from(PartTable)
          .where(
            and(
              inArray(PartTable.message_id, rows.map((row) => row.id)),
              sql`json_extract(${PartTable.data}, '$.type') = ${type}`,
            ),
          )
          .orderBy(order(PartTable.id))
          .all(),
      )
      for (const row of rows) {
        const match = parts.find((part) => part.message === row.id && part.snapshot)
        if (match?.snapshot) return match.snapshot
      }
      if (rows.length < size) return
      cursor = rows.at(-1)
      await pause()
    }
  }
}
