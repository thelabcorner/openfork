import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261127233905_task_feedback_lineage",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`task_feedback\` (
          \`id\` text PRIMARY KEY,
          \`parent_session_id\` text NOT NULL,
          \`child_session_id\` text NOT NULL,
          \`request_key\` text NOT NULL,
          \`kind\` text NOT NULL,
          \`body\` text NOT NULL,
          \`source_message_id\` text,
          \`source_call_id\` text,
          \`time_created\` integer NOT NULL,
          CONSTRAINT \`fk_task_feedback_parent_session_id_session_id_fk\` FOREIGN KEY (\`parent_session_id\`) REFERENCES \`session\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_task_feedback_child_session_id_session_id_fk\` FOREIGN KEY (\`child_session_id\`) REFERENCES \`session\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(
        `CREATE UNIQUE INDEX \`task_feedback_child_request_idx\` ON \`task_feedback\` (\`child_session_id\`,\`request_key\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`task_feedback_parent_time_id_idx\` ON \`task_feedback\` (\`parent_session_id\`,\`time_created\`,\`id\`);`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
