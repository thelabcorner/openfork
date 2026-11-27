import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261117223736_session_execution_generation_protocol",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_execution_generation_protocol\` (
          \`session_id\` text NOT NULL,
          \`generation\` integer NOT NULL,
          \`owner_id\` text NOT NULL,
          \`writer_protocol\` integer NOT NULL,
          \`acquired_at\` integer NOT NULL,
          CONSTRAINT \`session_execution_generation_protocol_pk\` PRIMARY KEY(\`session_id\`, \`generation\`),
          CONSTRAINT \`fk_session_execution_generation_protocol_session_id_session_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(
        `CREATE INDEX \`session_execution_generation_protocol_owner_idx\` ON \`session_execution_generation_protocol\` (\`owner_id\`);`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
