import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261201013113_continuous_supervision_canonical_completion_evidence",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`supervision_completion_review_claim\` ADD \`canonical_evidence\` text;`)
    })
  },
} satisfies DatabaseMigration.Migration
