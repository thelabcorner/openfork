/**
 * P6.3 SOURCE-ONLY private original OXP attribution and workload consumer.
 * NO installed HTTP route, native Session SQL, generic EventV2, second
 * projection model, local history fallback or implicit HTTP authority.
 *
 * Core's existing canonical OxpAttribution calculator is bound explicitly to
 * the SAME private ledger Database.Interface already held by the recorder
 * and P6.1 inspection. The native Core calculator and its bounded revision/
 * data_version rollup cache are reused per exact LIVE private domain object,
 * never across unrelated native, migrated or retired ledger owners.
 */
export * as OxpLedgerAttribution from "./ledger-attribution"

import { Effect } from "effect"
import { OxpLedgerDomain } from "@opencode-ai/core/oxp-activity/ledger-domain"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpAttribution } from "@opencode-ai/core/oxp-attribution/attribution"

/**
 * Each scoped original OXP writer/reader owner gets ONE canonical calculator.
 * The weak key is the exact authenticated domain object; never a native
 * database reference, generation string, root alias or copied owner. Core's
 * data_version/local revision model invalidates private rollups on committed
 * admissions, settlements and deletions. A failed initializer is evicted.
 */
const sources = new WeakMap<OxpLedgerDomain.Interface, Promise<OxpAttribution.Interface>>()
const sourceFor = (domain: OxpLedgerDomain.Interface) =>
  Effect.tryPromise({
    try: () => {
      OxpLedgerDomain.requireLiveOwner(domain)
      let prepared = sources.get(domain)
      if (!prepared) {
        prepared = Effect.runPromise(OxpAttribution.forDatabase(domain.database))
        sources.set(domain, prepared)
        const pending = prepared
        void prepared.catch(() => { if (sources.get(domain) === pending) sources.delete(domain) })
      }
      return prepared
    },
    catch: (e) => e instanceof Error ? e : new Error("Private OXP attribution calculator unavailable"),
  })

/** A synchronous principal check inside this source-only read, supplied by
 * the original HTTP authenticated principal adapter. Returning an Effect or
 * Promise is prohibited; a stalled native SQL/network call while holding
 * an OXP private reader must never become a new dependency cycle. */
export function snapshot(
  domain: OxpLedgerDomain.Interface,
  input: OxpAttribution.SnapshotInput = {},
  snapshotRevalidate?: () => void,
) {
  return Effect.gen(function* () {
    OxpLedgerDomain.requireLiveOwner(domain)
    if (
      domain.status !== "source-candidate-not-installed" ||
      domain.database.filename !== OxpLedger.filename(domain.expected.canonicalMainFilename)
    ) throw new Error("OXP attribution requires the exact live scoped private original-history owner")
    yield* OxpLedgerGeneration.requireActive(domain.database.readDb, domain.expected)
    const check = () => {
      OxpLedgerDomain.requireLiveOwner(domain)
      const result: unknown = snapshotRevalidate?.()
      if (result !== undefined) throw new Error("OXP original attribution read authorization must be synchronous")
    }
    yield* Effect.sync(check)
    // Reuse exactly Core's native production model, but with ONLY the
    // original private EventV2 domain's physical database. A per-owner
    // calculator retains bounded canonical watermark/rollup caches across
    // UI polls without lending them to the native Session OXP projection.
    const projection = yield* sourceFor(domain)
    const value = yield* projection.snapshot(input)
    // This is a multi-SELECT, potentially time-bounded workload projection.
    // A generation retired while it was read can NEVER egress as the active
    // owner's result, even if the same process still holds the Flock.
    yield* OxpLedgerGeneration.requireActive(domain.database.readDb, domain.expected)
    yield* Effect.sync(check)
    return value
  })
}
