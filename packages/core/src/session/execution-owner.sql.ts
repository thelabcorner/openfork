import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { RuntimeOwnerTable } from "../runtime-owner.sql"
import { SessionTable } from "./sql"

/**
 * Durable cross-process execution authority for one Session.
 *
 * An idle row is retained with owner_id=NULL so generation remains monotonic.
 * Runtime phase/tool/model/task facts deliberately do not belong here.
 */
export const SessionExecutionOwnerTable = sqliteTable(
  "session_execution_owner",
  {
    session_id: text()
      .primaryKey()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    generation: integer().notNull(),
    owner_id: text().references(() => RuntimeOwnerTable.id),
    acquired_at: integer(),
    interrupt_generation: integer(),
    interrupt_reason: text(),
    interrupt_requested_at: integer(),
    recovery_owner_id: text().references(() => RuntimeOwnerTable.id),
    recovery_started_at: integer(),
  },
  (table) => [
    index("session_execution_owner_owner_idx").on(table.owner_id),
    index("session_execution_owner_recovery_owner_idx").on(table.recovery_owner_id),
  ],
)

/**
 * Generation-scoped, positive version evidence for mixed-runtime rollouts.
 * An old writer may acquire generation N+1 without understanding this table;
 * N+1 therefore MUST NOT inherit N's writer protocol. Absence is unknown.
 * The marker alone does not make a complete transcript coverage certificate.
 */
export const SessionExecutionGenerationProtocolTable = sqliteTable(
  "session_execution_generation_protocol",
  {
    session_id: text().notNull().references(() => SessionTable.id, { onDelete: "cascade" }),
    generation: integer().notNull(),
    owner_id: text().notNull(),
    writer_protocol: integer().notNull(),
    acquired_at: integer().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.session_id, table.generation] }),
    index("session_execution_generation_protocol_owner_idx").on(table.owner_id),
  ],
)
