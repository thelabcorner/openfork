import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261130214909_continuous_supervision_action_claim",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`supervision_action_claim\` (
          \`call_key\` text PRIMARY KEY,
          \`supervision_id\` text NOT NULL,
          \`epoch\` integer NOT NULL,
          \`objective_revision\` integer NOT NULL,
          \`decision_id\` text NOT NULL,
          \`action_digest\` text NOT NULL,
          \`owner_id\` text NOT NULL,
          \`execution_generation\` integer NOT NULL,
          \`created_at\` integer NOT NULL,
          CONSTRAINT \`fk_supervision_action_claim_supervision_id_supervision_pair_supervision_id_fk\` FOREIGN KEY (\`supervision_id\`) REFERENCES \`supervision_pair\`(\`supervision_id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_supervision_action_claim_decision_id_supervision_decision_id_fk\` FOREIGN KEY (\`decision_id\`) REFERENCES \`supervision_decision\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(
        `CREATE UNIQUE INDEX \`supervision_action_claim_decision_idx\` ON \`supervision_action_claim\` (\`decision_id\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`supervision_action_claim_pair_idx\` ON \`supervision_action_claim\` (\`supervision_id\`,\`epoch\`,\`objective_revision\`);`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
