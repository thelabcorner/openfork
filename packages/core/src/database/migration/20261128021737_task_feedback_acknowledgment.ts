import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261128021737_task_feedback_acknowledgment",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`task_feedback_acknowledgment\` (
          \`receipt_id\` text PRIMARY KEY,
          \`observer_session_id\` text NOT NULL,
          \`source_message_id\` text,
          \`source_call_id\` text,
          \`time_acknowledged\` integer NOT NULL,
          CONSTRAINT \`fk_task_feedback_acknowledgment_receipt_id_task_feedback_id_fk\` FOREIGN KEY (\`receipt_id\`) REFERENCES \`task_feedback\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_task_feedback_acknowledgment_observer_session_id_session_id_fk\` FOREIGN KEY (\`observer_session_id\`) REFERENCES \`session\`(\`id\`) ON DELETE CASCADE
        );
      `)
    })
  },
} satisfies DatabaseMigration.Migration
