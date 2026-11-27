import { Effect, Schema } from "effect"
import { OfxpPeer } from "@opencode-ai/core/ofxp-peer"
import { Ofxp } from "@opencode-ai/schema/ofxp"
import { ExchangeError } from "@/exchange/error"
import { execute, validate } from "@/pdf/reader"
import { Parameters } from "@/tool/pdf"
import type { PeerCertificateIdentity } from "../certificate"
import { OfxpRoot } from "../root"

export { Parameters }

export interface Dependencies {
  readonly peers: OfxpPeer.Interface
  readonly roots: OfxpRoot.Interface
}

export const run = Effect.fn("OfxpPdfCapability.execute")(function* (
  deps: Dependencies,
  peer: PeerCertificateIdentity,
  call: Ofxp.CapabilityCall,
  signal?: AbortSignal,
) {
  if (call.context.sourcePeerID !== peer.peerID || call.context.plane !== "augmentation") {
    return yield* new ExchangeError.InvalidArgument({ detail: "OFXP PDF identity or plane mismatch" })
  }
  if (!call.rootID) return yield* new ExchangeError.InvalidArgument({ detail: "OFXP PDF requires an approved root" })
  if (signal?.aborted) return yield* new ExchangeError.Cancelled({ detail: "PDF read cancelled" })
  const args = yield* Effect.try({
    try: () => Schema.decodeUnknownSync(Parameters)(call.args, { onExcessProperty: "error" }),
    catch: () => new ExchangeError.InvalidArgument({ detail: "OFXP PDF arguments are invalid" }),
  })
  yield* Effect.try({
    try: () => validate(args),
    catch: () => new ExchangeError.InvalidArgument({ detail: "OFXP PDF argument bounds are invalid" }),
  })
  // Reject requests the OFXP frame cannot carry *before* loading PDF.js or
  // allocating canvases. Native/OXP can render two pages; OFXP v1 allows one.
  if (args.action === "render" && args.endPage !== undefined && args.endPage !== args.page) {
    return yield* new ExchangeError.InvalidArgument({
      detail: "OFXP visual PDF delivery supports one rendered page per call. Reissue for each page.",
    })
  }
  const admission = yield* deps.peers.authorize({ peerID: peer.peerID, capability: "read", rootID: call.rootID })
  const target = yield* deps.roots.resolve(admission, args.path)
  const result = yield* Effect.tryPromise({
    try: () => execute({ ...args, path: target.path }, { signal }),
    catch: (error) =>
      signal?.aborted
        ? new ExchangeError.Cancelled({ detail: "OFXP PDF read cancelled" })
        : /signature|PDF|page|queries|limit|offset|fingerprint|continuation/i.test(
              error instanceof Error ? error.message : "",
            )
          ? new ExchangeError.InvalidArgument({ detail: "The requested PDF is malformed or violates read limits" })
          : new ExchangeError.DependencyUnavailable({ detail: "Unable to extract requested PDF content" }),
  })
  if (result.media && (result.media.length !== 1 || result.media[0]!.data.length > 1_300_000)) {
    return yield* new ExchangeError.InvalidArgument({
      detail:
        "OFXP render supports one image up to 1.3M encoded characters per call. Render one page at a smaller scale or as JPEG.",
    })
  }
  if (signal?.aborted) return yield* new ExchangeError.Cancelled({ detail: "OFXP PDF read cancelled" })
  const fresh = yield* deps.peers.authorize({
    peerID: peer.peerID,
    capability: "read",
    rootID: call.rootID,
    expectedGrantRevision: admission.grantRevision,
  })
  const checked = yield* deps.roots.resolve(fresh, args.path)
  if (checked.path !== target.path) {
    return yield* new ExchangeError.PathEscape({ detail: "PDF file location changed during read" })
  }
  const { media, ...safe } = result
  return {
    title: `PDF ${args.action}: ${target.virtualPath}`,
    output: JSON.stringify({ ...safe, path: target.virtualPath }),
    ...(media?.length
      ? {
          media: media.map((item) => ({
            type: "image" as const,
            mimeType: item.mimeType,
            data: item.data,
            page: item.page,
            citation: item.citation,
          })),
        }
      : {}),
    metadata: {
      action: args.action,
      path: target.virtualPath,
      pageCount: result.file.pageCount,
      fingerprint: result.file.fingerprint,
      truncated: result.truncated,
      continuation: result.continuation,
      readOnly: true,
    },
    grantRevision: admission.grantRevision,
  }
})
