import { Effect, Schema } from "effect"
import { OfxpInvocation } from "@opencode-ai/core/ofxp-invocation"
import { OfxpPeer } from "@opencode-ai/core/ofxp-peer"
import { Ofxp } from "@opencode-ai/schema/ofxp"
import { ExchangeError } from "@/exchange/error"
import { ExchangeRequestDigest } from "@/exchange/request-digest"
import { downloadFile } from "@/download/transfer"
import { Parameters } from "@/tool/download"
import type { PeerCertificateIdentity } from "../certificate"
import { OfxpRoot } from "../root"

export { Parameters }

export interface Dependencies {
  readonly peers: OfxpPeer.Interface
  readonly roots: OfxpRoot.Interface
  readonly invocations: OfxpInvocation.Interface
}

export const execute = Effect.fn("OfxpDownloadCapability.execute")(function* (
  deps: Dependencies,
  peer: PeerCertificateIdentity,
  call: Ofxp.CapabilityCall,
  signal?: AbortSignal,
) {
  if (call.context.sourcePeerID !== peer.peerID || call.context.plane !== "augmentation") {
    return yield* new ExchangeError.InvalidArgument({ detail: "OFXP download identity or plane mismatch" })
  }
  if (!call.rootID) return yield* new ExchangeError.InvalidArgument({ detail: "OFXP download requires an approved root" })
  const rootID = call.rootID
  const input = yield* Effect.try({
    try: () => Schema.decodeUnknownSync(Parameters)(call.args, { onExcessProperty: "error" }),
    catch: () => new ExchangeError.InvalidArgument({ detail: "OFXP download arguments are invalid" }),
  })
  const write = yield* deps.peers.authorize({ peerID: peer.peerID, capability: "write", rootID })
  yield* deps.peers.authorize({
    peerID: peer.peerID, capability: "integrations", rootID,
    expectedGrantRevision: write.grantRevision,
  })
  const target = yield* deps.roots.resolve(write, input.destination, { allowMissing: true })
  const requestDigest = ExchangeRequestDigest.sha256("ofxp:download:v1", { rootID, input })
  const admitted = yield* deps.invocations.admit({
    invocationID: call.context.invocationID,
    sourcePeerID: peer.peerID,
    operation: "download",
    commitClass: "non_idempotent_mutation",
    requestDigest,
    targetRef: target.virtualPath,
  })
  if (!admitted.fresh) {
    if (admitted.receipt.state === "committed") {
      return {
        title: target.virtualPath,
        output: "OFXP download already committed; no duplicate transfer was executed",
        metadata: { duplicate: true, receipt: admitted.receipt },
        grantRevision: write.grantRevision,
      }
    }
    if (admitted.receipt.state === "started") {
      return yield* new ExchangeError.AmbiguousCommit({
        detail: "OFXP download crossed the publication boundary; inspect the destination before retrying",
        targetRef: target.virtualPath,
      })
    }
    return yield* new ExchangeError.Conflict({ detail: "OFXP download invocation already settled; choose a new invocation ID" })
  }

  let started = false
  const beforeCommit = () => Effect.runPromise(Effect.gen(function* () {
    yield* deps.peers.authorize({
      peerID: peer.peerID, capability: "integrations", rootID,
      expectedGrantRevision: write.grantRevision,
    })
    const current = yield* deps.peers.authorize({
      peerID: peer.peerID, capability: "write", rootID,
      expectedGrantRevision: write.grantRevision,
    })
    const resolved = yield* deps.roots.resolve(current, input.destination, { allowMissing: true })
    if (resolved.path !== target.path) {
      return yield* new ExchangeError.PathEscape({ detail: "OFXP download destination changed during transfer" })
    }
    const claimed = yield* deps.invocations.claimStart({
      invocationID: call.context.invocationID,
      targetRef: target.virtualPath,
    })
    if (!claimed.fresh) return yield* new ExchangeError.AmbiguousCommit({
      detail: "OFXP download commit claim was already consumed",
      targetRef: target.virtualPath,
    })
    started = true
  }))

  const receipt = yield* Effect.tryPromise({
    try: () => downloadFile({ ...input, destination: target.path }, { signal, beforeCommit }),
    catch: (error) => error,
  }).pipe(Effect.catch((error) => {
    if (started) return Effect.fail(new ExchangeError.AmbiguousCommit({
      detail: "OFXP download may have crossed its commit boundary; inspect the destination before retrying",
      targetRef: target.virtualPath,
    }))
    return deps.invocations.settle({
      invocationID: call.context.invocationID,
      state: signal?.aborted ? "cancelled" : "failed",
      targetRef: target.virtualPath,
    }).pipe(Effect.catch(() => Effect.void), Effect.andThen(Effect.fail(error)))
  }))

  const settled = yield* deps.invocations.settle({
    invocationID: call.context.invocationID,
    state: "committed",
    targetRef: target.virtualPath,
    resultDigest: ExchangeRequestDigest.sha256("ofxp:download-result:v1", receipt),
  }).pipe(Effect.mapError(() => new ExchangeError.AmbiguousCommit({
    detail: "OFXP download committed but its durable receipt could not be settled",
    targetRef: target.virtualPath,
  })))
  return {
    title: target.virtualPath,
    output: JSON.stringify({
      path: target.virtualPath, sizeBytes: receipt.sizeBytes, sha256: receipt.sha256,
      independentlyVerified: receipt.verified, committed: true,
    }),
    metadata: { receipt: settled, path: target.virtualPath, sizeBytes: receipt.sizeBytes, sha256: receipt.sha256 },
    grantRevision: write.grantRevision,
  }
})
