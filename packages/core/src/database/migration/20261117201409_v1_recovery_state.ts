import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261117201409_v1_recovery_state",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`message\` ADD \`recovery_state\` text;`)
      yield* tx.run(
        `CREATE INDEX \`message_session_recovery_candidate_idx\` ON \`message\` (\`session_id\`,\`time_created\`,\`id\`) WHERE "message"."recovery_state" IS NULL OR "message"."recovery_state" = 'assistant_open';`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
