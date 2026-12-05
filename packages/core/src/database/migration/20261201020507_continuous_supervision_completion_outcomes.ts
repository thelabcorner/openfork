import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261201020507_continuous_supervision_completion_outcomes",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`supervision_completion_review_claim\` ADD \`failure_reason\` text;`)
      yield* tx.run(`ALTER TABLE \`supervision_completion_review_claim\` ADD \`operator_ended_at\` integer;`)
    })
  },
} satisfies DatabaseMigration.Migration
