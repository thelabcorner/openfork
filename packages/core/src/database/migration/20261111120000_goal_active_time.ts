import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261111120000_goal_active_time",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`goal\` ADD \`time_active_ms\` integer DEFAULT 0 NOT NULL;`)
      yield* tx.run(`ALTER TABLE \`goal\` ADD \`time_active_since\` integer;`)
      // Live Goals resume an open segment from last update so the shelf timer
      // keeps moving after upgrade. Non-live Goals stay at accumulated 0 with
      // no open segment (paused/blocked freeze; drafts never counted).
      yield* tx.run(
        `UPDATE \`goal\` SET \`time_active_since\` = \`time_updated\` WHERE \`status\` IN ('active', 'verifying');`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
