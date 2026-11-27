import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

/**
 * Repair legacy OXP navigation without inventing ownership:
 *
 * - Historic connector/root groups bundled unrelated, locked worker Sessions.
 *   Detach those edges, preserving Sessions, execution owners and all other
 *   memberships, before deleting only the proven synthetic group.
 * - Batch group IDs are durable control handles. Retain every batch and
 *   membership; replace only the synthetic name with a model-supplied member
 *   title, identifying additional members without pretending they are one task.
 *
 * All statements run in the migration owner's single transaction.
 */
export default {
  id: "20261025153900_oxp_delegation_titles",
  up(tx) {
    return Effect.gen(function* () {
      const legacyWorkerGroup = `
        kind = 'delegation'
        AND name = 'OXP delegated workers'
        AND owner_ref LIKE 'oxp:%'
        AND owner_ref NOT LIKE 'oxp-session:%'
        AND id LIKE 'grp_oxp_%'
        AND NOT EXISTS (
          SELECT 1 FROM session_group_member m
          WHERE m.group_id = session_group.id AND m.origin <> 'delegation'
        )
      `

      // Session.group_id is a navigation pointer, not the exclusive owner.
      // Preserve another existing membership when detaching the old one.
      yield* tx.run(`
        UPDATE session
        SET group_id = (
          SELECT m.group_id FROM session_group_member m
          WHERE m.session_id = session.id AND m.group_id <> session.group_id
          ORDER BY m.position, m.time_added LIMIT 1
        )
        WHERE group_id IN (
          SELECT id FROM session_group WHERE ${legacyWorkerGroup}
        );
      `)
      // Explicitly unlink before deleting the group: older SQLite connections
      // may have foreign_keys disabled, so do not depend on FK cascading.
      yield* tx.run(`
        DELETE FROM session_group_member
        WHERE group_id IN (SELECT id FROM session_group WHERE ${legacyWorkerGroup});
      `)
      // Keep native Session rows, background jobs and other memberships.
      yield* tx.run(`
        DELETE FROM session_group WHERE ${legacyWorkerGroup};
      `)

      yield* tx.run(`
        UPDATE session_group
        SET
          name = (
            SELECT substr(trim(s.title), 1, 76) ||
              CASE WHEN (
                SELECT count(*) FROM session_group_member n
                WHERE n.group_id = session_group.id
              ) > 1 THEN ' (+' || (
                SELECT count(*) - 1 FROM session_group_member n
                WHERE n.group_id = session_group.id
              ) || ' more)' ELSE '' END
            FROM session_group_member m
            JOIN session s ON s.id = m.session_id
            WHERE m.group_id = session_group.id
              AND length(trim(s.title)) > 0
              AND lower(trim(s.title)) NOT IN (
                'oxp delegated worker', 'oxp delegated workers',
                'oxp delegated batch', 'oxp session'
              )
            ORDER BY m.position, m.time_added, m.session_id
            LIMIT 1
          ),
          time_updated = CAST(strftime('%s', 'now') AS INTEGER) * 1000
        WHERE kind = 'delegation'
          AND name = 'OXP delegated batch'
          AND owner_ref LIKE 'oxp-batch:oxp:%'
          AND EXISTS (
            SELECT 1
            FROM session_group_member m
            JOIN session s ON s.id = m.session_id
            WHERE m.group_id = session_group.id
              AND length(trim(s.title)) > 0
              AND lower(trim(s.title)) NOT IN (
                'oxp delegated worker', 'oxp delegated workers',
                'oxp delegated batch', 'oxp session'
              )
          );
      `)

      // Some historical batches predate even worker-level model titles.
      // Keep their durable batch control identities and make the missing
      // title explicit and unique rather than preserving a misleading shared
      // label or inventing a nonexistent task description.
      yield* tx.run(`
        UPDATE session_group
        SET name = 'Untitled batch #' || substr(id, -10),
            time_updated = CAST(strftime('%s', 'now') AS INTEGER) * 1000
        WHERE kind = 'delegation'
          AND name = 'OXP delegated batch'
          AND owner_ref LIKE 'oxp-batch:oxp:%';
      `)
    })
  },
} satisfies DatabaseMigration.Migration
