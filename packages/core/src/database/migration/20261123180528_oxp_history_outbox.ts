import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261123180528_oxp_history_outbox",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`oxp_history_outbox\` (
          \`seq\` integer PRIMARY KEY AUTOINCREMENT,
          \`activity_id\` text NOT NULL,
          \`invocation_id\` text NOT NULL,
          \`kind\` text NOT NULL,
          \`event_id\` text NOT NULL,
          \`event_type\` text NOT NULL,
          \`event_version\` integer NOT NULL,
          \`canonical_version\` integer DEFAULT 1 NOT NULL,
          \`digest_algorithm\` text DEFAULT 'sha256' NOT NULL,
          \`payload_digest\` text NOT NULL,
          \`payload_bytes\` integer NOT NULL,
          \`payload_storage\` text NOT NULL,
          \`payload_inline\` text,
          \`payload_ref\` text,
          \`status\` text DEFAULT 'pending' NOT NULL,
          \`attempts\` integer DEFAULT 0 NOT NULL,
          \`next_attempt_at\` integer DEFAULT 0 NOT NULL,
          \`created_at\` integer NOT NULL,
          \`published_at\` integer,
          \`event_seq\` integer,
          \`quarantined_at\` integer,
          \`last_failure_code\` text,
          CONSTRAINT \`fk_oxp_history_outbox_invocation_id_oxp_invocation_id_fk\` FOREIGN KEY (\`invocation_id\`) REFERENCES \`oxp_invocation\`(\`id\`) ON DELETE RESTRICT,
          CONSTRAINT "oxp_history_outbox_storage_check" CHECK(("payload_storage" = 'inline' AND "payload_inline" IS NOT NULL AND "payload_ref" IS NULL) OR ("payload_storage" = 'content_addressed' AND "payload_ref" IS NOT NULL AND "payload_inline" IS NULL)),
          CONSTRAINT "oxp_history_outbox_inline_cap_check" CHECK("payload_inline" IS NULL OR length(CAST("payload_inline" AS BLOB)) <= 65536),
          CONSTRAINT "oxp_history_outbox_bytes_check" CHECK("payload_bytes" > 0 AND "payload_bytes" <= 67108864),
          CONSTRAINT "oxp_history_outbox_digest_check" CHECK(length("payload_digest") = 64)
        );
      `)
      yield* tx.run(`CREATE UNIQUE INDEX \`oxp_history_outbox_event_id_idx\` ON \`oxp_history_outbox\` (\`event_id\`);`)
      yield* tx.run(
        `CREATE UNIQUE INDEX \`oxp_history_outbox_invocation_kind_idx\` ON \`oxp_history_outbox\` (\`invocation_id\`,\`kind\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`oxp_history_outbox_status_seq_idx\` ON \`oxp_history_outbox\` (\`status\`,\`seq\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`oxp_history_outbox_activity_seq_idx\` ON \`oxp_history_outbox\` (\`activity_id\`,\`seq\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`oxp_history_outbox_status_published_idx\` ON \`oxp_history_outbox\` (\`status\`,\`published_at\`);`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
