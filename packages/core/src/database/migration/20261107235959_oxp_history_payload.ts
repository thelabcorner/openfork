import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261107235959_oxp_history_payload",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`oxp_history_payload\` (
          \`invocation_id\` text PRIMARY KEY,
          \`activity_id\` text NOT NULL,
          \`admitted_seq\` integer,
          \`settled_seq\` integer,
          \`request_provenance\` text NOT NULL DEFAULT 'original',
          \`outcome_provenance\` text NOT NULL DEFAULT 'original',
          \`request_state\` text NOT NULL DEFAULT 'inline',
          \`outcome_state\` text NOT NULL DEFAULT 'inline',
          \`truncated\` integer DEFAULT false NOT NULL,
          \`redacted\` integer DEFAULT false NOT NULL,
          \`media_omitted\` integer DEFAULT false NOT NULL,
          \`migrated_from\` text,
          CONSTRAINT \`fk_oxp_history_payload_invocation_id_oxp_invocation_id_fk\` FOREIGN KEY (\`invocation_id\`) REFERENCES \`oxp_invocation\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(
        `CREATE INDEX \`oxp_history_payload_activity_idx\` ON \`oxp_history_payload\` (\`activity_id\`);`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
