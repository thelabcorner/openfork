import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261123195032_oxp_history_outbox_canonical",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`PRAGMA foreign_keys=OFF;`)
      yield* tx.run(`
        CREATE TABLE \`__new_oxp_history_outbox\` (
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
          \`payload_inline\` blob,
          \`payload_ref\` text,
          \`status\` text DEFAULT 'pending' NOT NULL,
          \`attempts\` integer DEFAULT 0 NOT NULL,
          \`next_attempt_at\` integer DEFAULT 0 NOT NULL,
          \`created_at\` integer NOT NULL,
          \`published_at\` integer,
          \`event_seq\` integer,
          \`quarantined_at\` integer,
          \`last_failure_code\` text,
          CONSTRAINT \`fk_oxp_history_outbox_activity_id_oxp_parent_activity_id_fk\` FOREIGN KEY (\`activity_id\`) REFERENCES \`oxp_parent_activity\`(\`id\`) ON DELETE RESTRICT,
          CONSTRAINT \`fk_oxp_history_outbox_invocation_id_oxp_invocation_id_fk\` FOREIGN KEY (\`invocation_id\`) REFERENCES \`oxp_invocation\`(\`id\`) ON DELETE RESTRICT,
          CONSTRAINT \`fk_oxp_history_outbox_payload_ref_oxp_history_payload_snapshot_payload_id_fk\` FOREIGN KEY (\`payload_ref\`) REFERENCES \`oxp_history_payload_snapshot\`(\`payload_id\`) ON DELETE RESTRICT,
          CONSTRAINT "oxp_history_outbox_identity_check" CHECK(length("event_id") > 0 AND length("event_type") > 0),
          CONSTRAINT "oxp_history_outbox_kind_check" CHECK("kind" IN ('admitted', 'settled')),
          CONSTRAINT "oxp_history_outbox_status_check" CHECK("status" IN ('pending', 'published', 'quarantined')),
          CONSTRAINT "oxp_history_outbox_algorithm_check" CHECK("digest_algorithm" = 'sha256'),
          CONSTRAINT "oxp_history_outbox_storage_enum_check" CHECK("payload_storage" IN ('inline', 'content_addressed')),
          CONSTRAINT "oxp_history_outbox_versions_check" CHECK("event_version" > 0 AND "canonical_version" > 0),
          CONSTRAINT "oxp_history_outbox_attempts_check" CHECK("attempts" >= 0 AND "next_attempt_at" >= 0),
          CONSTRAINT "oxp_history_outbox_created_check" CHECK("created_at" > 0),
          CONSTRAINT "oxp_history_outbox_digest_check" CHECK(length("payload_digest") = 64 AND "payload_digest" NOT GLOB '*[^0-9a-f]*'),
          CONSTRAINT "oxp_history_outbox_storage_check" CHECK(("payload_storage" = 'inline' AND "payload_inline" IS NOT NULL AND "payload_ref" IS NULL) OR ("payload_storage" = 'content_addressed' AND "payload_ref" IS NOT NULL AND "payload_inline" IS NULL)),
          CONSTRAINT "oxp_history_outbox_inline_check" CHECK("payload_inline" IS NULL OR (typeof("payload_inline") = 'blob' AND "payload_bytes" = length("payload_inline") AND "payload_bytes" BETWEEN 1 AND 65536)),
          CONSTRAINT "oxp_history_outbox_content_check" CHECK("payload_storage" <> 'content_addressed' OR ("payload_bytes" > 65536 AND "payload_bytes" <= 1048576 AND "payload_ref" = 'sha256:' || "payload_digest")),
          CONSTRAINT "oxp_history_outbox_status_timestamp_check" CHECK((
                ("status" = 'pending' AND "published_at" IS NULL AND "event_seq" IS NULL AND "quarantined_at" IS NULL AND (
                  ("attempts" = 0 AND "last_failure_code" IS NULL AND "next_attempt_at" = 0) OR
                  ("attempts" > 0 AND "last_failure_code" IS NOT NULL AND "next_attempt_at" > 0)
                ))
                OR ("status" = 'published' AND "published_at" IS NOT NULL AND "event_seq" IS NOT NULL AND "quarantined_at" IS NULL AND "last_failure_code" IS NULL)
                OR ("status" = 'quarantined' AND "quarantined_at" IS NOT NULL AND "last_failure_code" IS NOT NULL AND "published_at" IS NULL AND "event_seq" IS NULL)
              )),
          CONSTRAINT "oxp_history_outbox_failure_code_check" CHECK("last_failure_code" IS NULL OR (length("last_failure_code") BETWEEN 1 AND 64 AND "last_failure_code" NOT GLOB '*[^A-Za-z0-9_.:-]*'))
        );
      `)
      yield* tx.run(
        `INSERT INTO \`__new_oxp_history_outbox\`(\`seq\`, \`activity_id\`, \`invocation_id\`, \`kind\`, \`event_id\`, \`event_type\`, \`event_version\`, \`canonical_version\`, \`digest_algorithm\`, \`payload_digest\`, \`payload_bytes\`, \`payload_storage\`, \`payload_inline\`, \`payload_ref\`, \`status\`, \`attempts\`, \`next_attempt_at\`, \`created_at\`, \`published_at\`, \`event_seq\`, \`quarantined_at\`, \`last_failure_code\`) SELECT \`seq\`, \`activity_id\`, \`invocation_id\`, \`kind\`, \`event_id\`, \`event_type\`, \`event_version\`, \`canonical_version\`, \`digest_algorithm\`, \`payload_digest\`, \`payload_bytes\`, \`payload_storage\`, \`payload_inline\`, \`payload_ref\`, \`status\`, \`attempts\`, \`next_attempt_at\`, \`created_at\`, \`published_at\`, \`event_seq\`, \`quarantined_at\`, \`last_failure_code\` FROM \`oxp_history_outbox\`;`,
      )
      yield* tx.run(`DROP TABLE \`oxp_history_outbox\`;`)
      yield* tx.run(`ALTER TABLE \`__new_oxp_history_outbox\` RENAME TO \`oxp_history_outbox\`;`)
      yield* tx.run(`PRAGMA foreign_keys=ON;`)
      yield* tx.run(`DROP INDEX IF EXISTS \`oxp_history_outbox_event_id_idx\`;`)
      yield* tx.run(`DROP INDEX IF EXISTS \`oxp_history_outbox_invocation_kind_idx\`;`)
      yield* tx.run(`DROP INDEX IF EXISTS \`oxp_history_outbox_status_seq_idx\`;`)
      yield* tx.run(`DROP INDEX IF EXISTS \`oxp_history_outbox_activity_seq_idx\`;`)
      yield* tx.run(`DROP INDEX IF EXISTS \`oxp_history_outbox_status_published_idx\`;`)
      yield* tx.run(
        `CREATE UNIQUE INDEX \`oxp_history_outbox_canonical_event_id_idx\` ON \`oxp_history_outbox\` (\`event_id\`);`,
      )
      yield* tx.run(
        `CREATE UNIQUE INDEX \`oxp_history_outbox_canonical_invocation_kind_idx\` ON \`oxp_history_outbox\` (\`invocation_id\`,\`kind\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`oxp_history_outbox_canonical_pending_due_idx\` ON \`oxp_history_outbox\` (\`next_attempt_at\`,\`seq\`) WHERE "oxp_history_outbox"."status" = 'pending';`,
      )
      yield* tx.run(
        `CREATE INDEX \`oxp_history_outbox_canonical_pending_activity_idx\` ON \`oxp_history_outbox\` (\`activity_id\`,\`seq\`) WHERE "oxp_history_outbox"."status" = 'pending';`,
      )
      yield* tx.run(
        `CREATE INDEX \`oxp_history_outbox_canonical_payload_ref_idx\` ON \`oxp_history_outbox\` (\`payload_ref\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`oxp_history_outbox_canonical_quarantined_idx\` ON \`oxp_history_outbox\` (\`quarantined_at\`,\`seq\`) WHERE "oxp_history_outbox"."status" = 'quarantined';`,
      )
      yield* tx.run(
        `CREATE INDEX \`oxp_history_outbox_canonical_status_published_idx\` ON \`oxp_history_outbox\` (\`status\`,\`published_at\`);`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
