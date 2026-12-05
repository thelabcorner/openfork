import { sql } from "drizzle-orm"
import { check, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"

/**
 * Host-owned lifecycle admission. No raw Docker credentials, endpoint,
 * root paths, or container metadata are retained. An uncertain operation
 * continues to reserve the target across processes and restarts.
 */
export const DockerLifecycleReceiptTable = sqliteTable(
  "docker_lifecycle_receipt",
  {
    approval_id: text().primaryKey(),
    principal_digest: text().notNull(),
    target_digest: text().notNull(),
    plan_fingerprint: text().notNull(),
    operation: text().$type<"start" | "stop" | "restart">().notNull(),
    claim_digest: text().notNull(),
    state: text().$type<"started" | "verified" | "not_dispatched" | "ambiguous">().notNull(),
    approved_at: integer().notNull(),
    expires_at: integer().notNull(),
    started_at: integer().notNull(),
    settled_at: integer(),
    evidence_digest: text(),
  },
  (table) => [
    uniqueIndex("docker_lifecycle_active_target_idx")
      .on(table.target_digest)
      .where(sql`${table.state} IN ('started', 'ambiguous')`),
    check("docker_lifecycle_operation_check", sql`${table.operation} IN ('start', 'stop', 'restart')`),
    check("docker_lifecycle_state_check", sql`${table.state} IN ('started', 'verified', 'not_dispatched', 'ambiguous')`),
    check("docker_lifecycle_time_check", sql`${table.approved_at} <= ${table.started_at} AND ${table.started_at} < ${table.expires_at} AND (${table.expires_at} - ${table.approved_at}) <= 300000`),
    check("docker_lifecycle_settlement_check", sql`(${table.state} = 'started' AND ${table.settled_at} IS NULL AND ${table.evidence_digest} IS NULL) OR (${table.state} <> 'started' AND ${table.settled_at} IS NOT NULL AND ${table.settled_at} >= ${table.started_at} AND ${table.evidence_digest} IS NOT NULL)`),
    check("docker_lifecycle_digest_check", sql`length(${table.approval_id}) = 64 AND length(${table.principal_digest}) = 64 AND length(${table.target_digest}) = 64 AND length(${table.plan_fingerprint}) = 64 AND length(${table.claim_digest}) = 64 AND (${table.evidence_digest} IS NULL OR length(${table.evidence_digest}) = 64)`),
  ],
)