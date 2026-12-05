import { index, sqliteTable, text, integer, uniqueIndex } from "drizzle-orm/sqlite-core"
import { SessionTable } from "./sql"

/**
 * Durable parent-child Task feedback, intentionally NOT part of Swarm's
 * messages, member roster, leases, dispatcher, or blackboard.
 *
 * Only the Task-lineage owner may write/read this table after deriving both
 * participants from authenticated Sessions and protected child capability.
 */
export const TaskFeedbackTable = sqliteTable(
  "task_feedback",
  {
    id: text().primaryKey(),
    parent_session_id: text()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    child_session_id: text()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    request_key: text().notNull(),
    kind: text().$type<"progress" | "question" | "answer" | "finding_revision">().notNull(),
    reply_to_id: text(),
    body: text().notNull(),
    source_message_id: text(),
    source_call_id: text(),
    time_created: integer().notNull(),
  },
  (table) => [
    // Replaying an uncertain tool result cannot create a second notice.
    uniqueIndex("task_feedback_child_request_idx").on(table.child_session_id, table.request_key),
    // Parent-only, newest-first bounded inventory; no Swarm membership needed.
    index("task_feedback_parent_time_id_idx").on(table.parent_session_id, table.time_created, table.id),
    index("task_feedback_child_kind_time_idx").on(table.child_session_id, table.kind, table.time_created, table.id),
  ],
)
