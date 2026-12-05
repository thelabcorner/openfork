import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

/**
 * Recover first-class human prompting for historical ordinary Task children.
 *
 * This is deliberately a one-time data migration, not a rule that grants
 * prompting to any Session that happens to have parent_id. A durable parent
 * assistant Task tool part must name the exact child, parent, agent, and
 * assigned model/variant before we add the same immutable capability that new
 * Task children receive today. Part rows whose old payload has been externalized
 * or whose witness is incomplete remain read-only rather than guessed.
 *
 * The built-in special-agent exclusions freeze the host-owned topology shipped
 * when this migration was authored. Other protected producer origins are
 * excluded by key *presence*, including malformed envelopes.
 */
export default {
  id: "20261128085600_legacy_task_child_promptability",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        WITH task_witness AS MATERIALIZED (
          SELECT
            p.session_id AS parent_id,
            json_extract(p.data, '$.state.metadata.sessionId') AS child_id,
            json_extract(p.data, '$.state.metadata.parentSessionId') AS declared_parent_id,
            json_extract(p.data, '$.state.input.subagent_type') AS agent,
            json_extract(p.data, '$.state.metadata.model.providerID') AS provider_id,
            json_extract(p.data, '$.state.metadata.model.modelID') AS model_id,
            json_extract(p.data, '$.state.metadata.model.accountID') AS account_id,
            json_extract(p.data, '$.state.metadata.variant') AS variant
          FROM part AS p
          WHERE p.session_id IN (
            SELECT DISTINCT parent_id
            FROM session
            WHERE parent_id IS NOT NULL
              AND agent IS NOT NULL
              AND agent NOT IN ('dreamer','compaction','title','prompt-revisor','summary')
          )
            AND instr(p.data, '"tool":"task"') > 0
            AND json_extract(p.data, '$.type') = 'tool'
            AND json_extract(p.data, '$.tool') = 'task'
            AND json_extract(p.data, '$.state.status') IN ('completed','running','error')
        )
        UPDATE session AS child
        SET metadata = json_set(
          COALESCE(child.metadata, '{}'),
          '$.taskChild',
          json_object(
            'parentSessionID', child.parent_id,
            'agent', child.agent,
            'model', json_patch(
              json_object(
                'providerID', json_extract(child.model, '$.providerID'),
                'modelID', json_extract(child.model, '$.id'),
                'accountID', json_extract(child.model, '$.accountID'),
                'variant', json_extract(child.model, '$.variant')
              ),
              CASE
                WHEN json_type(child.model, '$.routeIntent') = 'object'
                  THEN json_object('routeIntent', json_extract(child.model, '$.routeIntent'))
                ELSE '{}'
              END
            ),
            'supervised', json(
              CASE WHEN json_extract(child.metadata, '$.taskDelegation.mode') = 'supervisor'
                THEN 'true' ELSE 'false' END
            )
          )
        )
        WHERE child.parent_id IS NOT NULL
          AND child.agent IS NOT NULL
          AND child.agent NOT IN ('dreamer','compaction','title','prompt-revisor','summary')
          AND json_type(child.metadata, '$.taskChild') IS NULL
          AND json_type(child.metadata, '$.specialAgent') IS NULL
          AND json_type(child.metadata, '$.specialAgentOwnerKind') IS NULL
          AND json_type(child.metadata, '$.specialAgentOwnerID') IS NULL
          AND json_type(child.metadata, '$.workerDelegation') IS NULL
          AND json_type(child.metadata, '$.scheduledTaskID') IS NULL
          AND json_type(child.metadata, '$.scheduledTaskRunID') IS NULL
          AND json_type(child.model, '$.providerID') = 'text'
          AND json_type(child.model, '$.id') = 'text'
          AND EXISTS (
            SELECT 1
            FROM session AS parent
            JOIN task_witness AS proof ON proof.parent_id = parent.id
            WHERE parent.id = child.parent_id
              AND parent.project_id = child.project_id
              AND parent.directory = child.directory
              AND proof.child_id = child.id
              AND proof.declared_parent_id = child.parent_id
              AND proof.agent = child.agent
              AND proof.provider_id = json_extract(child.model, '$.providerID')
              AND proof.model_id = json_extract(child.model, '$.id')
              AND COALESCE(proof.account_id, '') = COALESCE(json_extract(child.model, '$.accountID'), '')
              AND COALESCE(proof.variant, '') = COALESCE(json_extract(child.model, '$.variant'), '')
          );
      `)
    })
  },
} satisfies DatabaseMigration.Migration
