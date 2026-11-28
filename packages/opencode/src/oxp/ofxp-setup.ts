export * as OxpOfxpSetup from "./ofxp-setup"

import { Context, Effect, Exit, Layer, Schema } from "effect"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import { Ofxp } from "@opencode-ai/schema/ofxp"
import { OfxpRuntime } from "@/ofxp/runtime"
import { OxpAuthority } from "./authority"
import { OxpError } from "./error"
import { OxpResult } from "./result"

export const Parameters = Schema.Struct({
  action: Schema.Literals(["enable", "discover", "pair", "pairings", "cancel_pairing"]).annotate({
    description:
      "enable starts OFXP on this installed OpenFork machine; discover lists nearby untrusted candidates; pair initiates or returns the existing short-lived SAS ceremony for one discovered peer; pairings lists pending SAS ceremonies to reconcile an unknown outcome; cancel_pairing cancels one local ceremony. Pair confirmation and grants remain local operator actions.",
  }),
  peerID: Schema.optional(Ofxp.PeerID).annotate({
    description: "Currently discovered peer ID. Required for pair; this tool cannot choose arbitrary hosts or ports.",
  }),
  pairingID: Schema.optional(Ofxp.PairingID).annotate({
    description: "Local pending pairing ceremony ID. Required for cancel_pairing.",
  }),
  offset: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(256))).annotate({
    description: "discover only: zero-based candidate page offset. Defaults to 0.",
  }),
  limit: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(32))).annotate({
    description: "discover only: candidates per page, from 1 to 32. Defaults to 32.",
  }),
})
export type Input = Schema.Schema.Type<typeof Parameters>

export interface Interface {
  readonly execute: (input: Input, signal?: AbortSignal) => Effect.Effect<OxpResult.CapabilityResult, OxpError.Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/OxpOfxpSetup") {}
export const use = serviceUse(Service)

function required<T>(value: T | undefined, name: string, action: Input["action"]) {
  return value === undefined
    ? Effect.fail(new OxpError.InvalidArgument({ detail: `${name} is required for OFXP setup action=${action}` }))
    : Effect.succeed(value)
}

function mapRuntimeError(error: unknown, signal?: AbortSignal): OxpError.Error {
  if (signal?.aborted) return new OxpError.Cancelled({ detail: "OXP OFXP setup request was cancelled" })
  const detail = error instanceof Error ? error.message : String(error)
  if (error instanceof OfxpRuntime.ConflictError) return new OxpError.Conflict({ detail: detail.slice(0, 1024) })
  return new OxpError.DependencyUnavailable({ detail: `OFXP setup failed: ${detail}`.slice(0, 1024) })
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const authority = yield* OxpAuthority.Service
    const runtime = yield* OfxpRuntime.Service

    const execute = Effect.fn("OxpOfxpSetup.execute")(function* (input: Input, signal?: AbortSignal) {
      if (signal?.aborted) return yield* new OxpError.Cancelled({ detail: "OXP OFXP setup request was cancelled" })
      const admission = yield* authority.authorize({
        plane: "augmentation",
        operation: `ofxp.manage.${input.action}`,
        phase: input.action === "discover" || input.action === "pairings" ? "discover" : "network",
      })

      if (input.action === "enable") {
        yield* authority.revalidate(admission, "network")
        const status = yield* runtime.setEnabled(true).pipe(Effect.mapError((error) => mapRuntimeError(error, signal)))
        yield* authority.revalidate(admission, "egress")
        const result = {
          ...status,
          next: "Discover a peer, then initiate pairing. OpenFork Settings must show the same SAS on both machines, and an operator must confirm it on each machine.",
        }
        return { title: "OFXP enabled on this machine", output: JSON.stringify(result), structured: result, metadata: { action: input.action } }
      }

      if (input.action === "discover") {
        const [status, candidates] = yield* Effect.all([runtime.status(), runtime.candidates()])
        yield* authority.revalidate(admission, "egress")
        const offset = input.offset ?? 0
        const limit = input.limit ?? 32
        const page = candidates.slice(offset, offset + limit)
        const result = {
          active: status.active,
          totalCandidates: candidates.length,
          offset,
          limit,
          ...(offset + page.length < candidates.length ? { nextOffset: offset + page.length } : {}),
          candidates: page.map((candidate) => ({
            peerID: candidate.peerID,
            realmID: candidate.realmID,
            openforkVersion: candidate.openforkVersion,
            protocolVersion: candidate.protocolVersion,
            pairing: candidate.pairing,
            instances: candidate.instances.map((instance) => ({
              source: instance.source,
              host: instance.endpoint.host,
              port: instance.endpoint.port,
            })),
          })),
          ...(status.active ? {} : { next: "Run action=enable on this installed machine, then retry discovery." }),
        }
        return {
          title: status.active ? "Nearby OpenFork peers (untrusted)" : "OFXP must be enabled first",
          output: JSON.stringify(result),
          structured: result,
          metadata: { action: input.action, count: page.length },
        }
      }

      if (input.action === "pairings") {
        const previews = yield* runtime.pairingPreviews()
        yield* authority.revalidate(admission, "egress")
        const result = {
          pairings: previews.map((preview) => ({
            pairingID: preview.pairingID,
            peerID: preview.peer.id,
            label: preview.peer.label,
            fingerprint: preview.peer.fingerprint,
            sas: preview.sas,
            expiresAt: preview.expiresAt,
          })),
          note: "Pairing grants no roots or capabilities. Confirm the same SAS in OpenFork Settings on both machines before it expires.",
        }
        return { title: "Pending OFXP pairing ceremonies", output: JSON.stringify(result), structured: result, metadata: { action: input.action, count: previews.length } }
      }

      if (input.action === "pair") {
        const peerID = yield* required(input.peerID, "peerID", input.action)
        yield* authority.revalidate(admission, "network")
        const existing = (yield* runtime.pairingPreviews()).find((preview) => preview.peer.id === peerID)
        if (!existing) {
          const status = yield* runtime.status()
          if (!status.active) {
            return yield* new OxpError.InvalidArgument({ detail: "OFXP is not enabled on this machine; run action=enable before pairing" })
          }
          const candidate = (yield* runtime.candidates()).find((item) => item.peerID === peerID)
          if (!candidate) {
            return yield* new OxpError.InvalidArgument({ detail: "peerID is not currently discovered; run action=discover and choose a returned peerID" })
          }
          if (!candidate.pairing) {
            return yield* new OxpError.InvalidArgument({ detail: "This peer is not advertising pairing; enable OFXP on that installed host first" })
          }
        }
        const preview = existing ?? (yield* runtime.initiatePairing(peerID).pipe(Effect.mapError((error) => mapRuntimeError(error, signal))))
        if (signal?.aborted) {
          if (!existing) yield* runtime.cancelPairing(preview.pairingID)
          return yield* new OxpError.Cancelled({ detail: "OXP OFXP setup request was cancelled before its SAS response was returned" })
        }
        const egress = yield* Effect.exit(authority.revalidate(admission, "egress"))
        if (Exit.isFailure(egress)) {
          if (!existing) yield* runtime.cancelPairing(preview.pairingID)
          return yield* Effect.failCause(egress.cause)
        }
        const result = {
          pairingID: preview.pairingID,
          peerID: preview.peer.id,
          label: preview.peer.label,
          fingerprint: preview.peer.fingerprint,
          sas: preview.sas,
          expiresAt: preview.expiresAt,
          reusedExisting: existing !== undefined,
          next: "Compare this SAS with the same pending ceremony in OpenFork Settings on both machines, then have an operator confirm on each. Pairing grants no roots or capabilities.",
        }
        return {
          title: `OFXP pairing needs operator confirmation: ${preview.peer.label}`,
          output: JSON.stringify(result),
          structured: result,
          metadata: { action: input.action, peerID, pairingID: preview.pairingID },
        }
      }

      const pairingID = yield* required(input.pairingID, "pairingID", input.action)
      yield* authority.revalidate(admission, "network")
      const cancelled = yield* runtime.cancelPairing(pairingID)
      yield* authority.revalidate(admission, "egress")
      const result = { pairingID, cancelled }
      return {
        title: cancelled ? "OFXP pairing cancelled" : "OFXP pairing already expired or completed",
        output: JSON.stringify(result),
        structured: result,
        metadata: { action: input.action, pairingID },
      }
    })

    return Service.of({ execute: (input, signal) => execute(input, signal).pipe(
      Effect.mapError((error) => OxpError.isError(error) ? error : mapRuntimeError(error, signal)),
    ) })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [OxpAuthority.node, OfxpRuntime.node] })
