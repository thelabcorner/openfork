import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261117202004_v1_recovery_backfill_cursor",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_v1_recovery_backfill\` (
          \`id\` integer PRIMARY KEY,
          \`watermark_rowid\` integer DEFAULT 0 NOT NULL
        );
      `)
    })
  },
} satisfies DatabaseMigration.Migration
