import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261127234506_task_feedback_reply",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`task_feedback\` ADD \`reply_to_id\` text;`)
      yield* tx.run(
        `CREATE INDEX \`task_feedback_child_kind_time_idx\` ON \`task_feedback\` (\`child_session_id\`,\`kind\`,\`time_created\`,\`id\`);`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
