/**
 * P6.6 SOURCE-ONLY original OXP durable change journal reader.
 *
 * All entries are category-only and ID-free. The cursor binds to the pinned
 * private ledger filename/generation/manifest and survives process restarts.
 * This is a *change notification* journal, not a replayable history object,
 * user-principal verifier, or live native/global SSE substitute.
 */
export * as OxpLedgerChangeJournal from "./ledger-change-journal"

import { createHash } from "node:crypto"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import type { DatabaseShape } from "../database/database"
import { OxpLedger } from "./ledger"
import { OxpLedgerDomain } from "./ledger-domain"
import { OxpLedgerGeneration } from "./ledger-generation"
import { OxpLedgerChangeJournalDDL } from "./ledger-change-journal-ddl"
import { OxpLedgerChangeSequenceDDL } from "./ledger-change-sequence-ddl"

const MAX_PAGE = 128
const PROOF = "pinned-original-private-journal-v1" as const

export type Source = "event" | "projection"
export type Operation = "insert" | "update" | "delete"
export interface Entry {
  readonly seq: number
  readonly source: Source
  readonly operation: Operation
  readonly objectType: string
}
export type Result =
  | {
      readonly kind: "snapshot_required"
      readonly reason: "fresh_connection" | "replay_gap"
      readonly cursor: string
      readonly watermark: number
      readonly proof: typeof PROOF
    }
  | {
      readonly kind: "ok"
      readonly entries: readonly Entry[]
      readonly cursor: string
      readonly watermark: number
      readonly hasMore: boolean
      readonly proof: typeof PROOF
    }

export interface Options {
  readonly cursor?: string
  readonly limit?: number
}

export class JournalRefused extends Error {
  readonly code = "OXP_PRIVATE_CHANGE_JOURNAL_REFUSED"
  constructor(readonly reason: string) {
    super("OXP original private change journal refused: " + reason)
    this.name = "JournalRefused"
  }
}

const typePattern = /^[a-z][a-z0-9_]{0,63}$/
const cursorPattern = /^oxpj1:([0-9a-f]{64}):([0-9]{1,16})$/
const canonicalSource = new Set(["event", "projection"])
const canonicalOperation = new Set(["insert", "update", "delete"])
const knownObjects = new Set(["event", ...OxpLedgerChangeSequenceDDL.PROJECTION_TABLES])

/** Stable external generation identity without disclosing a local pathname,
 * raw manifest, credential, native Session ID, or a caller-specific token. */
function cursorPrefix(domain: OxpLedgerDomain.Interface) {
  const expected = domain.expected
  const digest = createHash("sha256")
    .update("openfork:original-private-journal:cursor:v1\0")
    .update(expected.canonicalMainFilename)
    .update("\0").update(expected.manifestDigest)
    .update("\0").update(String(expected.generation))
    .digest("hex")
  return "oxpj1:" + digest + ":"
}

function parseCursor(input: string | undefined, prefix: string) {
  if (input === undefined) return { valid: false as const, fresh: true as const, seq: 0 }
  const match = cursorPattern.exec(input)
  if (!match || !input.startsWith(prefix)) {
    return { valid: false as const, fresh: false as const, seq: 0 }
  }
  const num = Number(match[2])
  if (!Number.isSafeInteger(num) || num < 0 || num > OxpLedgerChangeJournalDDL.MAX_CURSOR ||
    String(num) !== match[2]) {
    return { valid: false as const, fresh: false as const, seq: 0 }
  }
  return { valid: true as const, fresh: false as const, seq: num }
}

function validateEntry(row: {seq:number;source:string;operation:string;object_type:string}):Entry {
  if (
    !Number.isSafeInteger(row.seq) || row.seq<=0 || row.seq>OxpLedgerChangeJournalDDL.MAX_CURSOR ||
    !canonicalSource.has(row.source) || !canonicalOperation.has(row.operation) ||
    !typePattern.test(row.object_type) || !knownObjects.has(row.object_type) ||
    (row.source === "event") !== (row.object_type === "event")
  ) throw new JournalRefused("durable original private journal contains invalid or unreviewed metadata")
  return {
    seq: row.seq, source: row.source as Source,
    operation: row.operation as Operation, objectType:row.object_type,
  }
}

/**
 * Acquire an atomic SQL view (generation + scalar revision + bounded journal
 * entries). The physical ledger owner is independent from native Session WAL.
 * No async principal lookup is allowed inside this read transaction; callers
 * MUST check a genuine GLOBAL original-history grant before and after invoking
 * this lower-level trusted source.
 */
export function page(domain: OxpLedgerDomain.Interface, input: Options = {}, authorize?: () => void) {
  return Effect.gen(function* () {
    OxpLedgerDomain.requireLiveOwner(domain)
    if (domain.status !== "source-candidate-not-installed" ||
      domain.database.filename !== OxpLedger.filename(domain.expected.canonicalMainFilename)) {
      throw new JournalRefused("not the live pinned original OXP ledger")
    }
    const prefix = cursorPrefix(domain)
    const after = parseCursor(input.cursor, prefix)
    const limit = input.limit ?? 64
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE) {
      throw new JournalRefused("journal page size must be an integer between 1 and " + MAX_PAGE)
    }
    const inspect = (reader: DatabaseShape) => reader.transaction((tx) => Effect.gen(function* () {
      yield* OxpLedgerGeneration.requireActive(tx, domain.expected)
      // A future HTTP/ACP actor must be proved by the outer service BEFORE
      // SQL and then by a strictly synchronous cached authority INSIDE this
      // snapshot. This callback may NOT issue I/O under a database permit.
      if (authorize) {
        const result: unknown = authorize()
        if (result !== undefined) throw new JournalRefused("journal authorization must return synchronous void")
      }
      const counter = yield* tx.get<{ event_revision: number; projection_revision: number }>(
        `SELECT event_revision,projection_revision FROM "${OxpLedgerChangeSequenceDDL.TABLE}" WHERE id=1`,
      ).pipe(Effect.orDie)
      const event = counter?.event_revision ?? 0
      const projection = counter?.projection_revision ?? 0
      const watermark = event + projection
      if (!Number.isSafeInteger(event) || event < 0 || !Number.isSafeInteger(projection) ||
        projection < 0 || !Number.isSafeInteger(watermark) || watermark > OxpLedgerChangeJournalDDL.MAX_CURSOR) {
        throw new JournalRefused("invalid private durable journal counter")
      }
      const size = yield* tx.get<{ n: number; lo: number | null; hi: number | null }>(
        `SELECT count(*) AS n,min(seq) AS lo,max(seq) AS hi FROM "${OxpLedgerChangeJournalDDL.TABLE}"`,
      ).pipe(Effect.orDie)
      const retained = Math.min(watermark, OxpLedgerChangeJournalDDL.CAPACITY)
      const complete = size?.n === retained &&
        size?.lo === (retained === 0 ? null : watermark - retained + 1) &&
        size?.hi === (retained === 0 ? null : watermark)
      const cursor = prefix + watermark
      let result: Result
      if (!complete || !after.valid || after.seq > watermark ||
          after.seq < watermark - OxpLedgerChangeJournalDDL.CAPACITY) {
        result = {kind:"snapshot_required", reason:after.fresh ? "fresh_connection":"replay_gap",
          cursor,watermark,proof:PROOF}
      } else {
        const rows = yield* tx.all<{
          seq:number;source:string;operation:string;object_type:string
        }>(sql`SELECT seq,source,operation,object_type
          FROM oxp_ledger_change_journal WHERE seq > ${after.seq}
          ORDER BY seq ASC LIMIT ${limit+1}`).pipe(Effect.orDie)
        const entries=rows.slice(0,limit).map(validateEntry)
        const ordered=entries.every((item,i)=>item.seq===after.seq+i+1)
        const hasMore=rows.length>limit
        if (!ordered || (after.seq<watermark && entries.length===0) ||
          (!hasMore && entries.length>0 && entries.at(-1)!.seq !== watermark)) {
          result={kind:"snapshot_required",reason:"replay_gap",cursor,watermark,proof:PROOF}
        } else {
          result={kind:"ok",entries,hasMore,watermark,proof:PROOF,
            cursor:prefix + (entries.at(-1)?.seq ?? after.seq)}
        }
      }
      if (authorize) {
        const permit: unknown = authorize()
        if (permit !== undefined) throw new JournalRefused("journal egress authorization must return synchronous void")
      }
      yield* OxpLedgerGeneration.requireActive(tx,domain.expected)
      OxpLedgerDomain.requireLiveOwner(domain)
      return result
    }),{behavior:"deferred"})
    return yield* (domain.database.withScanDb
      ? domain.database.withScanDb(inspect)
      : inspect(domain.database.readDb))
  })
}
