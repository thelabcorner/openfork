/**
 * P6.2 SOURCE-ONLY same-owner producer/consumer composition gate.
 *
 * The original installed native host, HTTP, ACP and Desktop DO NOT use this.
 * It exists because independently valid private recorder + HTTP reader graphs
 * can still silently diverge when their Effect memo map / Flock is different.
 * A future P5/P6 host must activate ALL consumers under one independently
 * signed generation and exclude EVERY old native-history-writing binary.
 *
 * This gate is only an in-process proof: it does NOT authenticate an external
 * HTTP principal, verify a signed migration manifest, or install an endpoint.
 */
export * as OxpPrivateLedgerPlane from "./private-ledger-plane"

import { Effect } from "effect"
import { OxpLedgerDomain } from "@opencode-ai/core/oxp-activity/ledger-domain"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import type { OxpServer } from "./server"
import { OxpLedgerHttpAuthorized } from "../server/routes/instance/httpapi/handlers/ledger-http-authorized"
import { OxpLedgerOriginalEventFeed } from "../server/routes/instance/httpapi/handlers/ledger-original-event-feed"

/** An actual tool can have completed externally even if the owner's Flock
 * expires just before result egress. Never report that as a no-effect,
 * retryable transport failure. The durable private claim is not reset. */
export class ProducerResponseOwnerLost extends Error {
  readonly code = "OXP_ORIGINAL_PRODUCER_EGRESS_OWNER_LOST"
  readonly dispatchMayHaveOccurred = true
  readonly retryPermitted = false
  override readonly name = "OxpOriginalProducerResponseOwnerLost"
  constructor() {
    super("Original OXP tool result cannot be certified against the same active private history owner; reconcile before replay")
  }
}

/**
 * Requires the ACTUAL native OxpServer instance to prove its installed
 * OxpActivityRecorder is the private recorder bound to this exact live
 * OxpLedgerDomain object. The native recorder has no such proof, so this
 * constructor explicitly refuses it instead of quietly falling back.
 *
 * For the source-only candidate, the two separately published surfaces reuse
 * the SAME Effect-scoped ledger object, original EventV2 generation and Flock.
 * Neither has access to generic/native EventV2 or native Session OXP history.
 */
export function bind(
  domain: OxpLedgerDomain.Interface,
  server: OxpServer.Interface,
  principal: OxpLedgerHttpAuthorized.PrincipalAuthorization,
) {
  const assertSameOwner = () => {
    OxpLedgerDomain.requireLiveOwner(domain)
    const attest = server.requirePrivateHistoryOwner
    if (!attest) throw new Error("Original OXP execution host cannot attest its live private recorder")
    attest(domain)
    OxpLedgerDomain.requireLiveOwner(domain)
  }
  assertSameOwner()
  // The consumer still provides its own per-operation principal/visibility
  // checks. This composition cannot manufacture permissions for ChatGPT.
  const http = OxpLedgerHttpAuthorized.bind(domain, principal)
  /**
   * The transport can acquire one P6.4 original event-notification feed in the
   * SAME scope as this verified host producer and its P6.1 HTTP reader. Never
   * connect global SSE to an independently constructed private domain merely
   * because two candidate ledgers happen to share a filename/generation.
   *
   * This is not mounted in production. A future host must acquire it ONCE per
   * physical private generation and share the bounded feed across subscribers.
   */
  const openEvents = () => Effect.gen(function* () {
    assertSameOwner()
    const source = yield* OxpLedgerOriginalEventFeed.open(domain)
    assertSameOwner()
    return Object.freeze({
       replay: (lastEventID?: string) => Effect.gen(function* () {
         assertSameOwner()
         const result = yield* source.replay(principal, lastEventID)
         assertSameOwner()
         return result
       }),
       /** Durable, privacy-minimal per-change journal, checked against the
        * exact SAME live OXP producer/owner and global authenticated actor.
        * Never treats an ID-free change row as a replayable event payload. */
       changes: (input: Parameters<typeof http.journal>[0] = {}) =>
         Effect.gen(function* () {
           assertSameOwner()
           const result = yield* http.journal(input)
           assertSameOwner()
           return result
         }),
    })
  })
  const execute: OxpServer.Interface["execute"] = async (...args) => {
    assertSameOwner()
    // This is the real host's exact tool boundary. Never dispatch an external
    // mutation directly from a history reader or bypass its P8 one-time CAS.
    const result = await server.execute(...args)
    try {
      assertSameOwner()
    } catch {
      // The original mutation may already have occurred. The caller MUST NOT
      // automatically retry based on a lost response/expired owner.
      throw new ProducerResponseOwnerLost()
    }
    if (!result.afterResponse) return result
    // Real OXP may schedule a callback AFTER the MCP response is sent. A
    // shared-private-history response hook cannot silently keep operating on
    // an expired writer owner just because the original result was already
    // delivered. Preserve the exact one-shot hook and guard both sides.
    const afterResponse = result.afterResponse
    const checkDeferredHookOwner = async () => {
      try {
        assertSameOwner()
        // An in-process owner may remain alive even after the generation's
        // SQL marker was retired by an external migration controller. This
        // deferred callback runs outside the original private CLAIM/SETTLE,
        // so it must recheck ACTIVE on the private ledger itself.
        await Effect.runPromise(OxpLedgerGeneration.requireActive(
          domain.database.readDb, domain.expected,
        ))
        assertSameOwner()
      } catch {
        throw new ProducerResponseOwnerLost()
      }
    }
    return {
      ...result,
      afterResponse: async () => {
        await checkDeferredHookOwner()
        try {
          await afterResponse()
        } catch {
          // The callback may already have armed an external runtime action.
          // Never surface a post-response hook exception as safe-to-replay.
          throw new ProducerResponseOwnerLost()
        }
        await checkDeferredHookOwner()
      },
    }
  }
  return Object.freeze({
    assertSameOwner,
    execute,
    http,
    openEvents,
  })
}
