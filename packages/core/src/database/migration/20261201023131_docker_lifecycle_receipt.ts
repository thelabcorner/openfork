import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261201023131_docker_lifecycle_receipt",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`docker_lifecycle_receipt\` (
          \`approval_id\` text PRIMARY KEY,
          \`principal_digest\` text NOT NULL,
          \`target_digest\` text NOT NULL,
          \`plan_fingerprint\` text NOT NULL,
          \`operation\` text NOT NULL,
          \`claim_digest\` text NOT NULL,
          \`state\` text NOT NULL,
          \`approved_at\` integer NOT NULL,
          \`expires_at\` integer NOT NULL,
          \`started_at\` integer NOT NULL,
          \`settled_at\` integer,
          \`evidence_digest\` text,
          CONSTRAINT "docker_lifecycle_operation_check" CHECK("operation" IN ('start', 'stop', 'restart')),
          CONSTRAINT "docker_lifecycle_state_check" CHECK("state" IN ('started', 'verified', 'not_dispatched', 'ambiguous')),
          CONSTRAINT "docker_lifecycle_time_check" CHECK("approved_at" <= "started_at" AND "started_at" < "expires_at" AND ("expires_at" - "approved_at") <= 300000),
          CONSTRAINT "docker_lifecycle_settlement_check" CHECK(("state" = 'started' AND "settled_at" IS NULL AND "evidence_digest" IS NULL) OR ("state" <> 'started' AND "settled_at" IS NOT NULL AND "settled_at" >= "started_at" AND "evidence_digest" IS NOT NULL)),
          CONSTRAINT "docker_lifecycle_digest_check" CHECK(length("approval_id") = 64 AND length("principal_digest") = 64 AND length("target_digest") = 64 AND length("plan_fingerprint") = 64 AND length("claim_digest") = 64 AND ("evidence_digest" IS NULL OR length("evidence_digest") = 64))
        );
      `)
      yield* tx.run(
        `CREATE UNIQUE INDEX \`docker_lifecycle_active_target_idx\` ON \`docker_lifecycle_receipt\` (\`target_digest\`) WHERE "docker_lifecycle_receipt"."state" IN ('started', 'ambiguous');`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
