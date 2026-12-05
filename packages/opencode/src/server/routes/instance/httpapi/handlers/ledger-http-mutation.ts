/**
 * P6 SOURCE-ONLY private OXP original-history PATCH/DELETE, not an HTTP route.
 *
 * This is a separate, generation-fenced *mutation* from the read-only
 * OxpLedgerHttpInspection candidate. Any future HTTP handler MUST additionally
 * authenticate the caller, route ALL original-history surfaces to the SAME
 * privately owned generation, and provide a coordinated off-SQL transcript
 * erasure policy. No listener, feature flag or native fallback is installed.
 *
 * A scan-reader generation check followed by an unrelated write is NOT safe.
 * The active generation is verified on the EventV2-owned BEGIN IMMEDIATE writer
 * that deletes the parent, invocation/history pointer, staged payload, and
 * durable original EventV2 bytes in one transaction. Ledger-only tombstones
 * irreversibly refuse reuse of retired invocation IDs.
 */
export * as OxpLedgerHttpMutation from "./ledger-http-mutation"

import { Effect, Schema } from "effect"
import type { Database } from "@opencode-ai/core/database/database"
import { GlobalOxpActivityPatch } from "../groups/global"
import type { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerDomain } from "@opencode-ai/core/oxp-activity/ledger-domain"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"

function requirePrivateMutationOwner(domain: OxpLedgerDomain.Interface) {
  OxpLedgerDomain.requireLiveOwner(domain)
  if (
    domain.status !== "source-candidate-not-installed" ||
    domain.database.filename !== OxpLedger.filename(domain.expected.canonicalMainFilename)
  ) {
    throw new Error("OXP private HTTP mutation requires the exact generation-pinned ledger owner")
  }
}

/**
 * The independent HTTP principal must be authenticated BEFORE entering this
 * private writer. Its final SYNCHRONOUS in-memory authorization revalidation
 * executes on the SAME BEGIN IMMEDIATE writer before the first parent read or
 * mutation. An async Effect, SQL or network request while holding the private
 * writer risks recreating the cross-WAL dependency this repair removes.
 *
 * The host must already have an authenticated live capability/grant snapshot.
 * This callback MUST only check process-local grant state; an unexpected return
 * value (such as a Promise or an Effect) fails closed BEFORE any SQL mutation.
 */
export interface MutationAuthorization {
  readonly preflight: () => Effect.Effect<void, unknown>
  readonly writerRevalidate: () => void
}

/** Same transaction writer guard for private PATCH and DELETE. */
function mutationWriterGuard(
  domain: OxpLedgerDomain.Interface,
  authorization?: MutationAuthorization,
) {
  return (writer: Pick<Database.DatabaseShape, "get">) => Effect.gen(function* () {
    requirePrivateMutationOwner(domain)
    yield* OxpLedgerGeneration.requireActive(writer, domain.expected)
    if (authorization) yield* Effect.sync(() => {
      const result: unknown = authorization.writerRevalidate()
      if (result !== undefined) {
        throw new Error("Private OXP writer authorization must be synchronous and return void")
      }
    })
    requirePrivateMutationOwner(domain)
  })
}

/**
 * Apply the ORIGINAL GlobalHttpApi PATCH shape to one private OXP parent.
 * Generated title, manual rename/clear and archive/unarchive are ONE atomic
 * transaction; a generation drift cannot leave a half-applied HTTP PATCH.
 * A separate HTTP principal/ACL check and full-generation routing are required
 * before this source-only candidate may ever be mounted.
 */
export function patchOriginalActivity(
  domain: OxpLedgerDomain.Interface,
  activityID: OxpActivitySchema.ActivityID,
  patch: typeof GlobalOxpActivityPatch.Type,
  authorization?: MutationAuthorization,
) {
  return Effect.gen(function* () {
    requirePrivateMutationOwner(domain)
    if (authorization) yield* authorization.preflight()
    // Reject mixed/extra HTTP fields before any write. The actual route schema
    // remains the single source of truth; there is no alternate patch grammar.
    const decoded = Schema.decodeUnknownSync(GlobalOxpActivityPatch)(patch, {
      onExcessProperty: "error",
    })
    // Fail even for a no-op or nonexistent activity on a retired generation.
    // This read check is advisory: the mandatory generation check repeats on
    // the exact BEGIN IMMEDIATE writer which will perform the mutation.
    yield* OxpLedgerGeneration.requireActive(domain.database.readDb, domain.expected)
    const guarded = domain.activity.patchGuarded
    if (!guarded) {
      return yield* Effect.die(new Error("OXP private HTTP PATCH requires an atomic guarded activity writer"))
    }
    return yield* guarded(activityID, decoded, mutationWriterGuard(domain, authorization))
  })
}

/**
 * Deletes ONLY the private ledger's canonical OXP/Original EventV2 aggregate.
 * Does not touch the native Session DB or legacy filesystem captures.
 * Call only after external HTTP principal/authorization, quiescence and
 * transcript cleanup ownership have been proven for a full P5/P6 cutover.
 */
export function deleteOriginalHistory(
  domain: OxpLedgerDomain.Interface,
  activityID: OxpActivitySchema.ActivityID,
  authorization?: MutationAuthorization,
) {
  return Effect.gen(function* () {
    requirePrivateMutationOwner(domain)
    if (authorization) yield* authorization.preflight()
    const guardedDelete = domain.activity.deleteHistoryGuarded
    if (!guardedDelete) {
      return yield* Effect.die(
        new Error("OXP private original-history delete requires a same-writer generation guard"),
      )
    }
    return yield* guardedDelete(activityID, mutationWriterGuard(domain, authorization))
  })
}
