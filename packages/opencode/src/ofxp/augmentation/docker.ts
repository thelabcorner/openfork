export * as OfxpDockerCapability from "./docker"

import { Effect, Schema } from "effect"
import { OfxpPeer } from "@opencode-ai/core/ofxp-peer"
import { Ofxp } from "@opencode-ai/schema/ofxp"
import { DockerTyped } from "@/docker/typed"
import { DockerProcess } from "@/docker/process"
import { ExchangeError } from "@/exchange/error"
import type { PeerCertificateIdentity } from "../certificate"
import { OfxpRoot } from "../root"

export const Parameters = DockerTyped.Parameters

export interface Dependencies {
  readonly peers: OfxpPeer.Interface
  readonly roots: OfxpRoot.Interface
  readonly runner: DockerProcess.Interface
}

/** Both peer grants must remain valid at each command and at egress. No Session impersonation. */
export const execute = Effect.fn("OfxpDockerCapability.execute")(function* (
  deps: Dependencies,
  peer: PeerCertificateIdentity,
  call: Ofxp.CapabilityCall,
  signal?: AbortSignal,
) {
  if (!call.rootID) return yield* new ExchangeError.InvalidArgument({ detail: "OFXP Docker requires an approved root" })
  const rootID = call.rootID
  const input = yield* Effect.try({
    try: () => Schema.decodeUnknownSync(Parameters)(call.args, { onExcessProperty: "error" }),
    catch: () => new ExchangeError.InvalidArgument({ detail: "OFXP Docker arguments are invalid" }),
  })
  const cancelled = () => new ExchangeError.Cancelled({ detail: "Docker operation was cancelled" })
  if (signal?.aborted) return yield* cancelled()
  const initial = yield* deps.peers.authorize({ peerID: peer.peerID, capability: "read", rootID })
  const grantRevision = initial.grantRevision
  const authorize = (capability: "read" | "process") => deps.peers.authorize({
    peerID: peer.peerID, capability, rootID, expectedGrantRevision: grantRevision,
  })
  const processAdmission = yield* authorize("process")
  const readRoot = yield* deps.roots.resolve(initial, input.workdir)
  const processRoot = yield* deps.roots.resolve(processAdmission, input.workdir)
  if (readRoot.rootPath !== processRoot.rootPath || readRoot.path !== processRoot.path)
    return yield* new ExchangeError.AuthorityDenied({ detail: "Docker read/process workspace admissions disagree" })
  const revalidate = () => Effect.gen(function* () {
    if (signal?.aborted) return yield* cancelled()
    for (const capability of ["read", "process"] as const) {
      const fresh = yield* authorize(capability)
      const root = yield* deps.roots.resolve(fresh, input.workdir)
      if (root.rootPath !== readRoot.rootPath || root.path !== readRoot.path || root.alias !== readRoot.alias)
        return yield* new ExchangeError.AuthorityDenied({ detail: "Docker workspace admission changed during observation" })
    }
  })
  const result = yield* DockerTyped.execute(input, {
    rootPath: readRoot.rootPath,
    run: (command) => revalidate().pipe(Effect.flatMap(() => deps.runner.run(command))),
    revalidate,
    virtualize: (absolute) => OfxpRoot.toVirtualPath(readRoot, absolute),
  }, signal)
  yield* revalidate()
  return {
    title: result.title,
    output: result.output,
    metadata: { ...result.metadata, authority: "read+process", mutation: result.mutation },
    grantRevision,
  }
})
