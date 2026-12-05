/**
 * P6.1 SOURCE-ONLY unified authorization boundary for the original OXP
 * activity/history HTTP subset. NOT registered with installed HTTP/ACP/Desktop.
 *
 * A private physical ledger domain proves the source/generation, NEVER the
 * caller's permission to see another conversation's original arguments.
 * The host must construct PrincipalAuthorization after authenticating its
 * actual HTTP/ACP principal. Do not derive this permission from user-supplied
 * activityIDs, invocation IDs, roots, headers or OXP request JSON.
 *
 * P6.3 adds attribution/workload using the SAME private SQL and Core model.
 * This does NOT include tool-capture file policy, native /global/event SSE,
 * ACP/Desktop subscriptions, or external actor login.
 * For a complete cutover, ALL original producers/HTTP/ACP/Desktop consumers
 * must use ONE externally signed ACTIVE ledger generation with old-native
 * writers excluded. Never mount only this adapter or silently read native SQL.
 */
export * as OxpLedgerHttpAuthorized from "./ledger-http-authorized"

import { Effect, Exit } from "effect"
import { OxpActivityInspection } from "@opencode-ai/core/oxp-activity/inspection"
import { OxpAttribution } from "@opencode-ai/core/oxp-attribution/attribution"
import type { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import { OxpLedgerDomain } from "@opencode-ai/core/oxp-activity/ledger-domain"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import type { GlobalOxpActivityPatch, GlobalOxpAttributionQuery } from "../groups/global"
import { OxpLedgerHttpInspection } from "./ledger-http-inspection"
import { OxpLedgerHttpMutation } from "./ledger-http-mutation"
import { OxpLedgerAttribution } from "./ledger-attribution"
import { OxpLedgerOriginalEventHeaders } from "./ledger-original-event-headers"
import { OxpLedgerChangeJournal } from "@opencode-ai/core/oxp-activity/ledger-change-journal"

export type Operation =
  | "list"
  | "get"
  | "invocations"
  | "resource"
  | "detail"
  | "headers"
  | "attribution"
  /** Mandatory GLOBAL history grant for source-only P6.4 OXP SSE notices.
   * Not an installed /global/event route or a scoped activity permission. */
  | "eventStream"
  | "patch"
  | "delete"

/**
 * NO implicit ACL. The host's authenticated principal must supply both checks.
 * - preflight authenticates authorization BEFORE private SQL.
 * - snapshotRevalidate is a PURE SYNCHRONOUS, process-local grant check
 *   inside the private SQL snapshot / BEGIN IMMEDIATE writer, NEVER an async
 *   Effect, native SQL query, or network request.
 * - revalidate checks the same principal's live visibility at response
 *   egress AFTER the private transaction, and may perform Effect I/O.
 *
 * "list"/"resource", unscoped "attribution" and "eventStream"
 * require a GLOBAL original-history grant, because they enumerate multiple
 * owners. Scoped attribution
 * requires the actual activity owner. "detail" first receives no parent (metadata-only
 * lookup), then the REAL parent resolved from private SQLite; a successful
 * lookup preflight is NEVER sufficient to expose an invocation.
 */
export interface PrincipalAuthorization {
  readonly preflight: (
    operation: Operation,
    activityID?: OxpActivitySchema.ActivityID,
  ) => Effect.Effect<void, unknown>
  readonly snapshotRevalidate: (
    operation: Operation,
    activityID?: OxpActivitySchema.ActivityID,
  ) => void
  readonly revalidate: (
    operation: Operation,
    activityID?: OxpActivitySchema.ActivityID,
  ) => Effect.Effect<void, unknown>
}

/** A COMMITTED mutation whose response has been suppressed by principal
 * revocation. Any later HTTP adapter must convey committed-but-unacknowledged
 * state (no blind retry), never render it as a safe pre-dispatch refusal.
 * This exception contains no activity ID, argument, path or credential. */
export class MutationResponseRevoked extends Error {
  readonly code = "OXP_HTTP_MUTATION_COMMITTED_RESPONSE_REVOKED"
  readonly committed = true
  readonly retryPermitted = false
  override readonly name = "OxpHttpMutationResponseRevoked"
  constructor() {
    super("Original OXP mutation committed; caller visibility was revoked before response. Reconcile without replay.")
  }
}

/** No runtime flag, listener, generic Database.Service or native fallback.
 * Only an explicitly live scoped private-domain owner can construct/use this
 * set of bounded operations, and every call checks that owner again. */
export function bind(domain: OxpLedgerDomain.Interface, principal: PrincipalAuthorization) {
  OxpLedgerDomain.requireLiveOwner(domain)
  if (!principal || typeof principal.preflight !== "function" ||
      typeof principal.snapshotRevalidate !== "function" ||
      typeof principal.revalidate !== "function") {
    throw new Error("Private OXP HTTP consumer requires an authenticated principal verifier")
  }
  const preflight = (operation: Operation, activityID?: OxpActivitySchema.ActivityID) =>
    Effect.suspend(() => {
      OxpLedgerDomain.requireLiveOwner(domain)
      return principal.preflight(operation, activityID)
    })
  const snapshotRevalidate = (operation: Operation, activityID?: OxpActivitySchema.ActivityID) => {
    OxpLedgerDomain.requireLiveOwner(domain)
    const result: unknown = principal.snapshotRevalidate(operation, activityID)
    if (result !== undefined) {
      throw new Error("Original OXP private SQL authorization must be synchronous and return void")
    }
  }
  const revalidate = (operation: Operation, activityID?: OxpActivitySchema.ActivityID) =>
    Effect.gen(function* () {
      OxpLedgerDomain.requireLiveOwner(domain)
      yield* principal.revalidate(operation, activityID)
      // The authenticated principal revalidation may itself suspend on
      // external work AFTER private SQL has completed. Never egress an
      // original payload from a domain whose physical writer/reader Flock
      // was released while that asynchronous check was outstanding.
      OxpLedgerDomain.requireLiveOwner(domain)
    })
  const checkedRead = <A, E, R>(
    operation: Operation,
    activityID: OxpActivitySchema.ActivityID | undefined,
    reader: () => Effect.Effect<A, E, R>,
  ) => Effect.gen(function* () {
    yield* preflight(operation, activityID)
    const value = yield* reader()
    yield* revalidate(operation, activityID)
    // The private SQL source can be explicitly retired by a migration
    // controller while the authenticated HTTP principal's asynchronous
    // egress check is suspended. A still-live Flock owner ALONE is not
    // proof this generation remains ACTIVE; check the exact SQL marker again
    // immediately before releasing the original private projection.
    yield* OxpLedgerGeneration.requireActive(domain.database.readDb, domain.expected)
    return value
  })

  const checkedMutation = (
    operation: "patch" | "delete",
    activityID: OxpActivitySchema.ActivityID,
    write: (authorization: OxpLedgerHttpMutation.MutationAuthorization) => Effect.Effect<boolean, unknown>,
  ) => Effect.gen(function* () {
    // The mutation service repeats preflight before any SQL, while the writer
    // callback checks the exact principal again on the real BEGIN IMMEDIATE
    // transaction. No post-COMMIT auth failure can masquerade as a safe retry.
    yield* preflight(operation, activityID)
    const changed = yield* write({
      preflight: () => preflight(operation, activityID),
      writerRevalidate: () => snapshotRevalidate(operation, activityID),
    })
    const egress = yield* Effect.exit(Effect.gen(function* () {
      yield* revalidate(operation, activityID)
      yield* OxpLedgerGeneration.requireActive(domain.database.readDb, domain.expected)
    }))
    if (Exit.isFailure(egress)) {
      if (changed) return yield* Effect.fail(new MutationResponseRevoked())
      // Nothing committed, but never reveal nonexistent IDs once visibility
      // has been revoked. This denial carries no user payload or row identity.
      return yield* Effect.fail(new Error("Original OXP activity visibility revoked"))
    }
    return changed
  })

  return Object.freeze({
    list: (input: OxpActivityInspection.ParentListInput = {}) =>
      checkedRead("list", undefined, () => OxpLedgerHttpInspection.list(domain, input)),
    get: (activityID: OxpActivitySchema.ActivityID) =>
      checkedRead("get", activityID, () => OxpLedgerHttpInspection.get(domain, activityID)),
    invocations: (input: Parameters<OxpActivityInspection.Interface["invocations"]>[0]) =>
      checkedRead("invocations", input.activityID, () => OxpLedgerHttpInspection.invocations(domain, input)),
    resource: (input: Parameters<OxpActivityInspection.Interface["resource"]>[0]) =>
      checkedRead("resource", undefined, () => OxpLedgerHttpInspection.resource(domain, input)),
    detail: (invocationID: OxpActivitySchema.InvocationID) =>
      Effect.gen(function* () {
        // The invocation's real parent is unknown at ingress. The unscoped
        // permission is ONLY metadata lookup, never original payload access.
        yield* preflight("detail")
        let actualParent: OxpActivitySchema.ActivityID | undefined
        const result = yield* OxpLedgerHttpInspection.detail(domain, invocationID, (activityID) => {
          if (actualParent && actualParent !== activityID) {
            return Effect.die(new Error("Original OXP invocation changed parent during one snapshot"))
          }
          actualParent = activityID
          return Effect.sync(() => snapshotRevalidate("detail", activityID))
        })
        if (actualParent) yield* revalidate("detail", actualParent)
        else yield* revalidate("detail") // conceal missing/cross-parent identity
        yield* OxpLedgerGeneration.requireActive(domain.database.readDb, domain.expected)
        return result
      }),
    headers: (activityID: OxpActivitySchema.ActivityID, input: OxpLedgerOriginalEventHeaders.CursorInput = {}) =>
      checkedRead("headers", activityID, () => OxpLedgerOriginalEventHeaders.page(
        domain, activityID, input, () => Effect.sync(() => snapshotRevalidate("headers", activityID)),
      )),
    /** P6.6 source-only bounded, globally authorized ORIGINAL private journal.
     * Category-only rows contain NO activity/correlation/Session identity and
     * cannot replace /global/event, native Session SSE or activity snapshots.
     * Caller is authenticated BEFORE private SQL, then inside the consistent
     * SQL snapshot, then again after optional asynchronous egress checks. */
    journal: (input: OxpLedgerChangeJournal.Options = {}) =>
      checkedRead("eventStream", undefined, () => OxpLedgerChangeJournal.page(
        domain, input, () => snapshotRevalidate("eventStream"),
      )),
    attribution: (input: OxpAttribution.SnapshotInput = {}) =>
      checkedRead("attribution", input.activityID, () => OxpLedgerAttribution.snapshot(
        domain, input, () => snapshotRevalidate("attribution", input.activityID),
      )),
    /** Exact existing GET /global/oxp/attribution query grammar. In
     * particular includeWorkload is the string literal "true" on HTTP,
     * while Core's calculator expects boolean true; never silently omit the
     * requested workload or infer actor scope from query parameters. */
    attributionQuery: (query: typeof GlobalOxpAttributionQuery.Type) =>
      checkedRead("attribution", query.activityID, () => OxpLedgerAttribution.snapshot(
        domain,
        { ...query, includeWorkload: query.includeWorkload === "true" },
        () => snapshotRevalidate("attribution", query.activityID),
      )),
    patch: (activityID: OxpActivitySchema.ActivityID, patch: typeof GlobalOxpActivityPatch.Type) =>
      checkedMutation("patch", activityID, (authorization) =>
        OxpLedgerHttpMutation.patchOriginalActivity(domain, activityID, patch, authorization)),
    delete: (activityID: OxpActivitySchema.ActivityID) =>
      checkedMutation("delete", activityID, (authorization) =>
        OxpLedgerHttpMutation.deleteOriginalHistory(domain, activityID, authorization)),
  })
}
