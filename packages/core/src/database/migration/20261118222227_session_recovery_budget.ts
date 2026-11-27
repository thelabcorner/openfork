import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261118222227_session_recovery_budget",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_recovery_budget_call\` (
          \`id\` text PRIMARY KEY NOT NULL,
          \`budget_id\` text NOT NULL,
          \`fingerprint\` text NOT NULL,
          \`outcome\` text NOT NULL,
          \`requested_bytes\` integer NOT NULL,
          \`charged_bytes\` integer NOT NULL,
          \`created_at\` integer NOT NULL,
          CONSTRAINT \`fk_session_recovery_budget_call_budget_id_session_recovery_budget_id_fk\` FOREIGN KEY (\`budget_id\`) REFERENCES \`session_recovery_budget\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_recovery_budget\` (
          \`id\` text PRIMARY KEY NOT NULL,
          \`session_id\` text NOT NULL,
          \`boundary\` text NOT NULL,
          \`limit_bytes\` integer NOT NULL,
          \`used_bytes\` integer DEFAULT 0 NOT NULL,
          \`updated_at\` integer NOT NULL,
          CONSTRAINT \`fk_session_recovery_budget_session_id_session_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(
        `CREATE INDEX \`session_recovery_budget_call_budget_idx\` ON \`session_recovery_budget_call\` (\`budget_id\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`session_recovery_budget_session_idx\` ON \`session_recovery_budget\` (\`session_id\`);`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
