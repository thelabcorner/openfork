import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261130045833_continuous_supervision",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`supervision_decision\` (
          \`id\` text PRIMARY KEY,
          \`supervision_id\` text NOT NULL,
          \`epoch\` integer NOT NULL,
          \`objective_revision\` integer NOT NULL,
          \`decision\` text NOT NULL,
          \`disposition\` text NOT NULL,
          \`detail\` text,
          \`created_at\` integer NOT NULL,
          \`updated_at\` integer NOT NULL,
          CONSTRAINT \`fk_supervision_decision_supervision_id_supervision_pair_supervision_id_fk\` FOREIGN KEY (\`supervision_id\`) REFERENCES \`supervision_pair\`(\`supervision_id\`) ON DELETE CASCADE,
          CONSTRAINT "supervision_decision_disposition_check" CHECK("disposition" in ('issued','admitted','applied','acknowledged','superseded','rejected','expired','unknown'))
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`supervision_pair\` (
          \`worker_session_id\` text PRIMARY KEY,
          \`supervision_id\` text NOT NULL UNIQUE,
          \`auditor_session_id\` text,
          \`scope\` text NOT NULL,
          \`policy\` text NOT NULL,
          \`enabled\` integer NOT NULL,
          \`epoch\` integer NOT NULL,
          \`revision\` integer NOT NULL,
          \`activation_revision\` integer NOT NULL,
          \`objective_revision\` integer NOT NULL,
          \`created_at\` integer NOT NULL,
          \`updated_at\` integer NOT NULL,
          CONSTRAINT \`fk_supervision_pair_worker_session_id_session_id_fk\` FOREIGN KEY (\`worker_session_id\`) REFERENCES \`session\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_supervision_pair_auditor_session_id_session_id_fk\` FOREIGN KEY (\`auditor_session_id\`) REFERENCES \`session\`(\`id\`) ON DELETE SET NULL,
          CONSTRAINT "supervision_pair_revision_check" CHECK("epoch" > 0 and "revision" >= "activation_revision" and "activation_revision" > 0 and "objective_revision" > 0)
        );
      `)
      yield* tx.run(
        `CREATE INDEX \`supervision_decision_history_idx\` ON \`supervision_decision\` (\`supervision_id\`,\`created_at\`,\`id\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`supervision_decision_pending_idx\` ON \`supervision_decision\` (\`supervision_id\`,\`epoch\`,\`objective_revision\`,\`disposition\`);`,
      )
      yield* tx.run(
        `CREATE UNIQUE INDEX \`supervision_pair_auditor_idx\` ON \`supervision_pair\` (\`auditor_session_id\`);`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
