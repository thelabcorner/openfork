import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core"
import { TaskFeedbackTable } from "./task-feedback.sql"
import { SessionTable } from "./sql"

/**
 * At most one explicit recipient acknowledgment per immutable Task feedback
 * receipt. This is a host-authenticated tool INVOCATION record, not a claim
 * that a model internally understood the message. A get/list/replies read is
 * intentionally NOT an acknowledgment. No Swarm mail or delivery scheduler.
 */
export const TaskFeedbackAcknowledgmentTable = sqliteTable("task_feedback_acknowledgment", {
  receipt_id: text().primaryKey()
    .references(() => TaskFeedbackTable.id, { onDelete: "cascade" }),
  observer_session_id: text().notNull()
    .references(() => SessionTable.id, { onDelete: "cascade" }),
  source_message_id: text(),
  source_call_id: text(),
  time_acknowledged: integer().notNull(),
})
