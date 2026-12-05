/**
 * P6.5 SOURCE-ONLY private original-history change watermark.
 *
 * Physical SQLite triggers, not host callbacks, monotonically count EVERY
 * committed canonical original EventV2 row mutation AND every canonical OXP
 * projection mutation. Same SQLite writer transaction and ROLLBACK semantics.
 * No native Session table, cross-WAL transaction, payload or principal.
 *
 * This is a durable CHANGE DETECTOR, not a replay outbox. When a projection
 * changes without a certifiable matching event notification, callers MUST
 * hydrate an authoritative private history snapshot; NEVER synthesize an
 * individual event from the scalar watermark.
 */
export * as OxpLedgerChangeSequence from "./ledger-change-sequence"

import { Effect } from "effect"
import type { DatabaseShape } from "../database/database"
import { OxpLedger } from "./ledger"
import { OxpLedgerDomain } from "./ledger-domain"
import { OxpLedgerGeneration } from "./ledger-generation"

import { MAX_REVISION, TABLE } from "./ledger-change-sequence-ddl"
export { TABLE, MAX_REVISION, MIGRATION_DDL, PROJECTION_TABLES, REVIEWED_DDL } from "./ledger-change-sequence-ddl"

export interface Revision {
  readonly eventRevision: number
  readonly projectionRevision: number
}

export class ChangeSequenceRejected extends Error {
  readonly code = "OXP_PRIVATE_CHANGE_SEQUENCE_UNAVAILABLE"
  override readonly name = "OxpPrivateChangeSequenceRejected"
  constructor(readonly reason:string) {
    super("Private original history change sequence refused: "+reason)
  }
}
function parse(row: { event_revision: number; projection_revision: number }|undefined): Revision {
  if (!row) return {eventRevision:0,projectionRevision:0}
  if (
    !Number.isSafeInteger(row.event_revision) || row.event_revision<0 || row.event_revision>MAX_REVISION ||
    !Number.isSafeInteger(row.projection_revision) || row.projection_revision<0 || row.projection_revision>MAX_REVISION
  ) throw new ChangeSequenceRejected("invalid non-monotonic durable SQLite watermark")
  return {eventRevision:row.event_revision,projectionRevision:row.projection_revision}
}

/** Physically pinned, generation-checked original change snapshot; no payloads
 * and NO use of globally injected native Database or EventV2 services. */
export function read(domain:OxpLedgerDomain.Interface) {
  return Effect.gen(function* () {
    OxpLedgerDomain.requireLiveOwner(domain)
    if(domain.status !== "source-candidate-not-installed" ||
        domain.database.filename !== OxpLedger.filename(domain.expected.canonicalMainFilename))
      throw new ChangeSequenceRejected("different physical original-history owner")
    const inspect=(reader:DatabaseShape)=>reader.transaction(tx=>Effect.gen(function*(){
      yield* OxpLedgerGeneration.requireActive(tx,domain.expected)
      const value = yield* tx.get<{event_revision:number;projection_revision:number}>(
        `SELECT event_revision,projection_revision FROM "${TABLE}" WHERE id=1`,
      ).pipe(Effect.mapError(()=>new ChangeSequenceRejected("original change sequence unreadable")))
      const revision=parse(value)
      yield* OxpLedgerGeneration.requireActive(tx,domain.expected)
      OxpLedgerDomain.requireLiveOwner(domain)
      return revision
    }),{behavior:"deferred"})
    return yield* (domain.database.withScanDb
      ? domain.database.withScanDb(inspect)
      : inspect(domain.database.readDb))
  })
}
