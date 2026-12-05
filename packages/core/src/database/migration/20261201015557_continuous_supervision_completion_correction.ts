import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261201015557_continuous_supervision_completion_correction",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`supervision_completion_review_claim\` ADD \`correction_input_id\` text;`)
      yield* tx.run(
        `CREATE UNIQUE INDEX \`supervision_completion_correction_input_idx\` ON \`supervision_completion_review_claim\` (\`correction_input_id\`);`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
