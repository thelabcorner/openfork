import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261201010543_continuous_supervision_completion_consent",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`supervision_pair\` ADD \`completion_consent\` text;`)
    })
  },
} satisfies DatabaseMigration.Migration
