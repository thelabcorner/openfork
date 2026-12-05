/**
 * P6 source-only private-ledger equivalent of GlobalHttpApi.readHistoryPayload.
 *
 * It MUST use the exact existing HTTP history decoder (including strict
 * pointer identity, legacy phase IDs, 16MiB staged originals, bounded
 * external-value traversal and corruption refusal) rather than a second
 * homegrown interpretation of EventV2.
 *
 * Unlike the currently installed global HTTP handler, it obtains its SQL
 * reader ONLY from the caller's externally pinned OxpLedgerDomain, checking
 * ACTIVE generation inside the SAME read-only WAL snapshot. It never resolves
 * a generic native Session Database/EventV2 tag and never falls back to the
 * native database on a locked/missing/corrupt private ledger.
 *
 * Not an HTTP route, not a capability grant or ACL check, not an installed
 * migration switch. P5 quiescence and comprehensive P6 host/ACP/HTTP routing
 * remain required before any live use.
 */
export * as OxpLedgerHistoryRead from "./ledger-history-read"

import { Effect } from "effect"
import type { Database } from "@opencode-ai/core/database/database"
import type { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import { OxpLedgerDomain } from "@opencode-ai/core/oxp-activity/ledger-domain"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { readHistoryPayloadIn } from "./global"

/**
 * Read-only exact invocation request/outcome for one externally authorized
 * activity. The trusted HTTP caller must independently prove visibility of
 * that activity before exposing the returned original redacted history.
 */
export function read(
  domain: OxpLedgerDomain.Interface,
  invocationID: OxpActivitySchema.InvocationID,
) {
  return Effect.gen(function* () {
    OxpLedgerDomain.requireLiveOwner(domain)
    // A faked/spread/copied caller domain is not itself authorization, but
    // never allow a mistaken native Database.Service to be passed as the
    // physical ledger reader either.
    if (
      domain.status !== "source-candidate-not-installed" ||
      domain.database.filename !== OxpLedger.filename(domain.expected.canonicalMainFilename)
    ) {
      return yield* Effect.die(new Error("OXP private ledger history reader has the wrong physical owner"))
    }
    const snapshot = (reader: Database.DatabaseShape) =>
      reader.transaction((tx) =>
        Effect.gen(function* () {
          yield* OxpLedgerGeneration.requireActive(tx, domain.expected)
          return yield* readHistoryPayloadIn(tx, invocationID)
        }),
      { behavior: "deferred" })
    const database = domain.database
    // The private owner offers a separately leased query-only reader, never
    // the native Session writer. Its scan permit serializes complex multi-
    // statement history pages for the full WAL snapshot lifetime.
    const result = database.withScanDb
      ? database.withScanDb(snapshot)
      : snapshot(database.readDb)
    return yield* result.pipe(Effect.orDie)
  })
}
