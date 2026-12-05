import { index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { MessageID } from "../v1/session"
import type { SessionSchema } from "./schema"
import { MessageTable, SessionTable } from "./sql"

/**
 * Producer-owned per-message applied-usage ledger.
 *
 * `SessionTable.cost/tokens_*` is the session aggregate; this sidecar records
 * exactly how much of that aggregate each V1 message contributed. It is
 * maintained in the same projector transaction as PartUpdated/PartRemoved and
 * is what MessageRemoved subtracts. It is not a history database: one tiny row
 * per assistant message with usage, cascade-deleted with its Message.
 *
 * `parts` is the count of step-finish Parts currently represented by this row.
 * When it is zero, token values may still be message-level legacy usage; when
 * positive, token values are the step-finish sum. Cost is always cumulative
 * applied cost.
 */
export const SessionMessageUsageTable = sqliteTable(
  "session_message_usage",
  {
    message_id: text()
      .$type<MessageID>()
      .primaryKey()
      .references(() => MessageTable.id, { onDelete: "cascade" }),
    session_id: text()
      .$type<SessionSchema.ID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    cost: real().notNull().default(0),
    tokens_input: integer().notNull().default(0),
    tokens_output: integer().notNull().default(0),
    tokens_reasoning: integer().notNull().default(0),
    tokens_cache_read: integer().notNull().default(0),
    tokens_cache_write: integer().notNull().default(0),
    parts: integer().notNull().default(0),
  },
  (table) => [index("session_message_usage_session_idx").on(table.session_id)],
)
