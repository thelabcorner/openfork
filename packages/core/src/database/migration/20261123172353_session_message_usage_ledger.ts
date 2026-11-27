import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261123172353_session_message_usage_ledger",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_message_usage\` (
          \`message_id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          \`cost\` real DEFAULT 0 NOT NULL,
          \`tokens_input\` integer DEFAULT 0 NOT NULL,
          \`tokens_output\` integer DEFAULT 0 NOT NULL,
          \`tokens_reasoning\` integer DEFAULT 0 NOT NULL,
          \`tokens_cache_read\` integer DEFAULT 0 NOT NULL,
          \`tokens_cache_write\` integer DEFAULT 0 NOT NULL,
          \`parts\` integer DEFAULT 0 NOT NULL,
          CONSTRAINT \`fk_session_message_usage_message_id_message_id_fk\` FOREIGN KEY (\`message_id\`) REFERENCES \`message\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_session_message_usage_session_id_session_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`CREATE INDEX \`session_message_usage_session_idx\` ON \`session_message_usage\` (\`session_id\`);`)
    })
  },
} satisfies DatabaseMigration.Migration
