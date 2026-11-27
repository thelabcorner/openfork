import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261117202806_v1_recovery_updated_probe",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(
        `CREATE INDEX \`message_session_recovery_updated_idx\` ON \`message\` (\`session_id\`,\`time_updated\`,\`id\`) WHERE "message"."recovery_state" IS NULL OR "message"."recovery_state" = 'assistant_open';`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
