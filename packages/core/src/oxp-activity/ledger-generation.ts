/**
 * Explicit OXP ledger generation protocol. This module NEVER creates,
 * activates, migrates or retires a ledger at runtime.
 *
 * Only the offline, independently verified migration owner may install this
 * schema and advance a generation. Readers/writers must verify a pinned
 * external manifest + epoch under a cross-process exclusive owner lease.
 */
export * as OxpLedgerGeneration from "./ledger-generation"

import { createHash } from "node:crypto"
import { Effect } from "effect"
import type { DatabaseShape } from "../database/database"

export const FORMAT_VERSION = 1
export const TABLE = "oxp_ledger_generation"

/** Offline migration DDL only; never execute on ordinary OXP initialization. */
export const MIGRATION_DDL = `CREATE TABLE "${TABLE}" (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  format_version INTEGER NOT NULL CHECK (format_version = 1),
  generation INTEGER NOT NULL CHECK (generation > 0),
  source_path_digest TEXT NOT NULL CHECK (length(source_path_digest) = 64 AND source_path_digest NOT GLOB '*[^0-9a-f]*'),
  manifest_digest TEXT NOT NULL CHECK (length(manifest_digest) = 64 AND manifest_digest NOT GLOB '*[^0-9a-f]*'),
  state TEXT NOT NULL CHECK (state IN ('prepared', 'active', 'retired')),
  created_at INTEGER NOT NULL CHECK (created_at > 0),
  activated_at INTEGER,
  retired_at INTEGER,
  CHECK (
    (state = 'prepared' AND activated_at IS NULL AND retired_at IS NULL) OR
    (state = 'active' AND activated_at IS NOT NULL AND retired_at IS NULL) OR
    (state = 'retired' AND activated_at IS NOT NULL AND retired_at IS NOT NULL)
  )
)`

export class GenerationRejected extends Error {
  readonly _tag = "OXP_LEDGER_GENERATION_REJECTED"
  constructor(readonly reason: string) {
    super(`OXP ledger generation refused: ${reason}`)
    this.name = "GenerationRejected"
  }
}

/** Input must be a realpath-resolved main database pathname. No raw path is
 * embedded into the durable marker, diagnostic or user-visible error. */
export function sourceDigest(canonicalMainFilename: string): string {
  return createHash("sha256").update("openfork:oxp-ledger-source:v1\0").update(canonicalMainFilename).digest("hex")
}

export interface Expected {
  readonly canonicalMainFilename: string
  /** Captured from a signed/verified offline migration manifest; NOT read from
   * the ledger itself or blindly trusted from a connected OXP caller. */
  readonly manifestDigest: string
  /** Pinned durable writer generation from the same external manifest. */
  readonly generation: number
}

type Row = {
  readonly format_version: number
  readonly generation: number
  readonly source_path_digest: string
  readonly manifest_digest: string
  readonly state: "prepared" | "active" | "retired"
  readonly activated_at: number | null
}

const DIGEST = /^[0-9a-f]{64}$/

/** Read-only validation; missing, malformed, stale, prepared or retired state
 * fails closed. No migration, INSERT, PRAGMA write or fallback to native WAL.
 */
export function requireActive(db: Pick<DatabaseShape, "get">, expected: Expected) {
  return Effect.gen(function* () {
    if (
      !Number.isSafeInteger(expected.generation) ||
      expected.generation <= 0 ||
      !DIGEST.test(expected.manifestDigest)
    ) {
      return yield* Effect.fail(new GenerationRejected("invalid pinned migration identity"))
    }
    const exists = yield* db
      .get<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '${TABLE}'`)
      .pipe(Effect.mapError(() => new GenerationRejected("generation schema unreadable")))
    if (!exists) return yield* Effect.fail(new GenerationRejected("generation schema absent"))
    const row = yield* db
      .get<Row>(
        `SELECT format_version, generation, source_path_digest, manifest_digest, state, activated_at FROM "${TABLE}" WHERE id = 1`,
      )
      .pipe(Effect.mapError(() => new GenerationRejected("generation row unreadable")))
    if (!row) return yield* Effect.fail(new GenerationRejected("generation row absent"))
    if (row.format_version !== FORMAT_VERSION)
      return yield* Effect.fail(new GenerationRejected("unsupported storage format"))
    if (row.state !== "active" || row.activated_at === null) {
      return yield* Effect.fail(new GenerationRejected("ledger not active"))
    }
    if (row.generation !== expected.generation)
      return yield* Effect.fail(new GenerationRejected("stale writer generation"))
    if (row.source_path_digest !== sourceDigest(expected.canonicalMainFilename)) {
      return yield* Effect.fail(new GenerationRejected("different canonical source database"))
    }
    if (row.manifest_digest !== expected.manifestDigest) {
      return yield* Effect.fail(new GenerationRejected("migration manifest mismatch"))
    }
    return { generation: row.generation, manifestDigest: row.manifest_digest } as const
  })
}
