import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261123194952_oxp_history_payload_snapshot",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`oxp_history_payload_snapshot\` (
          \`payload_id\` text PRIMARY KEY,
          \`payload_bytes\` integer NOT NULL,
          \`payload\` blob NOT NULL,
          \`refs\` integer DEFAULT 0 NOT NULL,
          \`created_at\` integer NOT NULL,
          \`retired_at\` integer,
          \`last_failure_code\` text,
          CONSTRAINT "oxp_history_payload_snapshot_id_check" CHECK(length("payload_id") = 71 AND substr("payload_id", 1, 7) = 'sha256:' AND substr("payload_id", 8) NOT GLOB '*[^0-9a-f]*'),
          CONSTRAINT "oxp_history_payload_snapshot_bytes_check" CHECK("payload_bytes" > 65536 AND "payload_bytes" <= 1048576),
          CONSTRAINT "oxp_history_payload_snapshot_blob_check" CHECK(typeof("payload") = 'blob'),
          CONSTRAINT "oxp_history_payload_snapshot_length_check" CHECK(length("payload") = "payload_bytes"),
          CONSTRAINT "oxp_history_payload_snapshot_refs_check" CHECK("refs" >= 0),
          CONSTRAINT "oxp_history_payload_snapshot_retired_check" CHECK("retired_at" IS NULL OR "refs" = 0),
          CONSTRAINT "oxp_history_payload_snapshot_created_check" CHECK("created_at" > 0),
          CONSTRAINT "oxp_history_payload_snapshot_failure_code_check" CHECK("last_failure_code" IS NULL OR (length("last_failure_code") BETWEEN 1 AND 64 AND "last_failure_code" NOT GLOB '*[^A-Za-z0-9_.:-]*'))
        );
      `)
      yield* tx.run(
        `CREATE INDEX \`oxp_history_payload_snapshot_refs_retired_idx\` ON \`oxp_history_payload_snapshot\` (\`refs\`,\`retired_at\`);`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
