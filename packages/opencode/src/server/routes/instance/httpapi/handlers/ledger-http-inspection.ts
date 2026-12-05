/**
 * P6 SOURCE-ONLY candidate for the desktop/HTTP OXP inspection surfaces.
 *
 * All list/get/invocations/resource/detail operations reuse the exact native
 * Core inspection queries and native global HTTP projection functions, but
 * the ONE underlying SQL reader is an explicitly pinned, ALREADY ACTIVE,
 * exclusively owned PRIVATE ledger WAL. The exact same SQLite read-only
 * DEFERRED transaction checks generation and executes all page/link/history
 * queries. It never gets generic Database.Service or native EventV2, never
 * reads the native Session database/ChunkDB, and never accesses transcript
 * fallback files.
 *
 * This is NOT an HTTP route, listener, subscriber, principal/ACL gate, or an
 * authorized migration. Real HTTP auth must be checked before invoking any
 * operation; activating just this reader would split installed OXP/ACP state
 * and is FORBIDDEN until the complete P5/P6 coordinated host cutover.
 */
export * as OxpLedgerHttpInspection from "./ledger-http-inspection"

import { Effect } from "effect"
import { eq } from "drizzle-orm"
import type { Database } from "@opencode-ai/core/database/database"
import { OxpActivityInspection } from "@opencode-ai/core/oxp-activity/inspection"
import type { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import { OxpInvocationTable } from "@opencode-ai/core/oxp-activity/sql"
import { OxpLedgerDomain } from "@opencode-ai/core/oxp-activity/ledger-domain"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import {
  projectInvocationDetail,
  projectOxpActivity,
  projectOxpInvocation,
  readHistoryPayloadIn,
  resolveOxpInvocationDetailRow,
} from "./global"

/** Every operation is ONE WAL reader transaction. A separate generation check
 * before/after a native inspection call would be vulnerable to torn reads. */
function snapshot<A, E, R>(
  domain: OxpLedgerDomain.Interface,
  inspect: (
    reader: OxpActivityInspection.Interface,
    tx: Pick<Database.DatabaseShape, "select">,
  ) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    OxpLedgerDomain.requireLiveOwner(domain)
    if (
      domain.status !== "source-candidate-not-installed" ||
      domain.database.filename !== OxpLedger.filename(domain.expected.canonicalMainFilename)
    ) {
      throw new Error("OXP HTTP private inspection requires the exact pinned independent ledger owner")
    }
    const run = (reader: Database.DatabaseShape) =>
      reader.transaction((tx) =>
        Effect.gen(function* () {
          OxpLedgerDomain.requireLiveOwner(domain)
          yield* OxpLedgerGeneration.requireActive(tx, domain.expected)
          const projected = yield* inspect(OxpActivityInspection.forReader(tx), tx)
          OxpLedgerDomain.requireLiveOwner(domain)
          return projected
        }),
      { behavior: "deferred" })
    // Existing private service owns a SINGLE query_only, separately leased
    // scan connection; the native session writer permit is never borrowed.
    return yield* (domain.database.withScanDb
      ? domain.database.withScanDb(run)
      : run(domain.database.readDb))
  })
}

export function list(
  domain: OxpLedgerDomain.Interface,
  input: OxpActivityInspection.ParentListInput = {},
) {
  return snapshot(domain, (inspection) =>
    Effect.map(inspection.list(input), (items) => items.map(projectOxpActivity)))
}

export function get(
  domain: OxpLedgerDomain.Interface,
  activityID: OxpActivitySchema.ActivityID,
) {
  return snapshot(domain, (inspection) =>
    Effect.map(inspection.get(activityID), (row) => row ? projectOxpActivity(row) : null))
}

export function invocations(
  domain: OxpLedgerDomain.Interface,
  input: Parameters<OxpActivityInspection.Interface["invocations"]>[0],
) {
  return snapshot(domain, (inspection) =>
    Effect.map(inspection.invocations(input), (page) => {
      const byInvocation = new Map<string, OxpActivityInspection.InvocationLink[]>()
      for (const link of page.links) {
        const rows = byInvocation.get(link.invocation_id)
        if (rows) rows.push(link)
        else byInvocation.set(link.invocation_id, [link])
      }
      return {
        items: page.items.map((row) => projectOxpInvocation(row, byInvocation.get(row.id) ?? [])),
        more: page.more,
        ...(page.before ? { before: page.before } : {}),
      }
    }))
}

export function resource(
  domain: OxpLedgerDomain.Interface,
  input: Parameters<OxpActivityInspection.Interface["resource"]>[0],
) {
  return snapshot(domain, (inspection) => inspection.resource(input))
}

/**
 * An authorized cross-parent HTTP detail caller cannot infer an invocation's
 * parent from a caller-supplied activity ID. Resolve the actual durable owner
 * inside the SAME private WAL snapshot and authorize BEFORE decoding the
 * original request/outcome bytes. No native Session or transcript fallback.
 *
 * The optional callback exists for the source-only authorized HTTP adapter;
 * existing unmounted low-level inspection tests retain their original shape.
 */
export function detail<E>(
  domain: OxpLedgerDomain.Interface,
  invocationID: OxpActivitySchema.InvocationID,
  authorizeActivity?: (activityID: OxpActivitySchema.ActivityID) => Effect.Effect<void, E>,
) {
  return snapshot(domain, (inspection, tx) =>
    Effect.gen(function* () {
      let activityID: OxpActivitySchema.ActivityID | undefined
      if (authorizeActivity) {
        const owner = yield* tx.select({ activityID: OxpInvocationTable.activity_id })
          .from(OxpInvocationTable)
          .where(eq(OxpInvocationTable.id, invocationID))
          .get().pipe(Effect.orDie)
        if (!owner) return null
        activityID = owner.activityID
        yield* authorizeActivity(activityID)
      }
      const legacy = yield* inspection.invocationDetail(invocationID)
      const row = yield* resolveOxpInvocationDetailRow(tx, invocationID, legacy)
      if (!row) return null
      // Exact same original EventV2 decoder AND HTTP projection as native,
      // with NO native ChunkDB or filesystem transcript fallbacks. Any
      // corrupt original phase pointer must fail closed instead of returning
      // a different Session's data or an unrelated native detail row.
      const history = yield* readHistoryPayloadIn(tx, invocationID)
      if (activityID && authorizeActivity) yield* authorizeActivity(activityID)
      return projectInvocationDetail({ row, history })
    }))
}
