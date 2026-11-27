import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261118210615_part_session_compaction_probe",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(
        `CREATE INDEX \`part_session_compaction_probe_idx\` ON \`part\` (\`session_id\`) WHERE "part"."context_compaction" = 1;`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
