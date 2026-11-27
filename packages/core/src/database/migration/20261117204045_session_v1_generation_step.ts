import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261117204045_session_v1_generation_step",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_v1_generation_step\` (
          \`message_id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          \`generation\` integer NOT NULL,
          \`owner_id\` text NOT NULL,
          \`start_event_seq\` integer NOT NULL,
          \`finish_event_seq\` integer,
          \`state\` text NOT NULL,
          CONSTRAINT \`fk_session_v1_generation_step_message_id_message_id_fk\` FOREIGN KEY (\`message_id\`) REFERENCES \`message\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_session_v1_generation_step_session_id_session_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(
        `CREATE INDEX \`session_v1_generation_step_generation_state_idx\` ON \`session_v1_generation_step\` (\`session_id\`,\`generation\`,\`state\`,\`message_id\`);`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
