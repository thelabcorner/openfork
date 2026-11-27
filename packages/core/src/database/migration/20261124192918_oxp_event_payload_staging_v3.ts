import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261124192918_oxp_event_payload_staging_v3",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`event_payload_contract\` (
          \`id\` integer PRIMARY KEY,
          \`enabled\` integer DEFAULT 0 NOT NULL,
          \`contract_version\` integer DEFAULT 3 NOT NULL,
          \`activated_at\` integer,
          CONSTRAINT "event_payload_contract_id_check" CHECK("id" = 1),
          CONSTRAINT "event_payload_contract_enabled_check" CHECK("enabled" in (0, 1)),
          CONSTRAINT "event_payload_contract_version_check" CHECK("contract_version" = 3),
          CONSTRAINT "event_payload_contract_activation_check" CHECK(("enabled" = 0 and "activated_at" is null) or ("enabled" = 1 and "activated_at" is not null))
        );
      `)
      yield* tx.run(`ALTER TABLE \`event_payload_chunk\` ADD \`stage_token\` text;`)
      yield* tx.run(`ALTER TABLE \`event_payload_chunk\` ADD \`reclaim_token\` text;`)
      yield* tx.run(`ALTER TABLE \`event_payload_chunk\` ADD \`utf16_units\` integer;`)
      yield* tx.run(`ALTER TABLE \`event_payload_chunk\` ADD \`utf8_bytes\` integer;`)
      yield* tx.run(`ALTER TABLE \`event_payload_meta\` ADD \`state\` text DEFAULT 'legacy' NOT NULL;`)
      yield* tx.run(`ALTER TABLE \`event_payload_meta\` ADD \`stage_token\` text;`)
      yield* tx.run(`ALTER TABLE \`event_payload_meta\` ADD \`stage_generation\` integer DEFAULT 0 NOT NULL;`)
      yield* tx.run(`ALTER TABLE \`event_payload_meta\` ADD \`stage_expires_at\` integer;`)
      yield* tx.run(`ALTER TABLE \`event_payload_meta\` ADD \`pin_token\` text;`)
      yield* tx.run(`ALTER TABLE \`event_payload_meta\` ADD \`pin_generation\` integer;`)
      yield* tx.run(`ALTER TABLE \`event_payload_meta\` ADD \`pin_expires_at\` integer;`)
      yield* tx.run(`ALTER TABLE \`event_payload_meta\` ADD \`reclaim_token\` text;`)
      yield* tx.run(`ALTER TABLE \`event_payload_meta\` ADD \`reclaim_expires_at\` integer;`)
      yield* tx.run(`ALTER TABLE \`event_payload_meta\` ADD \`content_sha256\` text;`)
      yield* tx.run(`ALTER TABLE \`event_payload_meta\` ADD \`content_bytes\` integer;`)
      yield* tx.run(`ALTER TABLE \`event_payload_meta\` ADD \`ready_at\` integer;`)
      yield* tx.run(`ALTER TABLE \`event_payload_meta\` ADD \`ready_origin\` text;`)
      yield* tx.run(`ALTER TABLE \`event_payload_meta\` ADD \`last_claim_token\` text;`)
      yield* tx.run(`ALTER TABLE \`event_payload_meta\` ADD \`last_decrement_token\` text;`)
      yield* tx.run(
        `CREATE INDEX \`event_payload_meta_state_refs_touched_idx\` ON \`event_payload_meta\` (\`state\`,\`refs\`,\`time_touched\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`event_payload_meta_state_reclaim_expires_idx\` ON \`event_payload_meta\` (\`state\`,\`reclaim_expires_at\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`event_payload_meta_state_refs_pin_expires_idx\` ON \`event_payload_meta\` (\`state\`,\`refs\`,\`pin_expires_at\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`event_payload_meta_state_stage_expires_idx\` ON \`event_payload_meta\` (\`state\`,\`stage_expires_at\`);`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
