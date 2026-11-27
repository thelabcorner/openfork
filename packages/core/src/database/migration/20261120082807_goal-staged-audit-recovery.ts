import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261120082807_goal-staged-audit-recovery",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`goal_automation\` ADD \`staged_audit\` text;`)
    })
  },
} satisfies DatabaseMigration.Migration
