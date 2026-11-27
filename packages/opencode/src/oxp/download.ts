import { Context, Effect, Layer, Schema } from "effect"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import { downloadFile } from "@/download/transfer"
import { Parameters as NativeParameters } from "@/tool/download"
import { OxpAuthority } from "./authority"
import { OxpError } from "./error"
import { OxpResult } from "./result"
import { OxpSchema } from "./schema"

export const Parameters = Schema.Struct({
  rootID: OxpSchema.RootID.annotate({ description: "Explicit approved OXP destination root (never inferred)." }),
  ...NativeParameters.fields,
})
export type Input = Schema.Schema.Type<typeof Parameters>

export interface Interface {
  readonly execute: (input: Input, signal?: AbortSignal) => Effect.Effect<OxpResult.CapabilityResult, OxpError.Error>
}
export class Service extends Context.Service<Service, Interface>()("@opencode/OxpDownload") {}
export const use = serviceUse(Service)

function classifyFailure(value: unknown): OxpError.Error {
  const message = value instanceof Error ? value.message : String(value)
  const detail = OxpError.boundDetail(message)
  if (/cancelled|aborted/i.test(message)) return new OxpError.Cancelled({ detail })
  if (/EEXIST|file already exists/i.test(message)) return new OxpError.Conflict({ detail: "Download destination already exists; no file was overwritten" })
  if (/expectedSha256|must be|Only HTTP|credentials are forbidden|Private or reserved|Local network|exceeds maxBytes/i.test(message)) {
    return new OxpError.InvalidArgument({ detail })
  }
  return new OxpError.DependencyUnavailable({ detail })
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const authority = yield* OxpAuthority.Service
    const execute: Interface["execute"] = Effect.fn("OxpDownload.execute")(function* (input, signal) {
      if (signal?.aborted) return yield* new OxpError.Cancelled({ detail: "Download cancelled" })
      // These independently authorize the remote network operation and the destination write.
      const network = yield* authority.authorize({
        plane: "augmentation",
        operation: "integration.download",
        phase: "network",
      })
      const write = yield* authority.authorize({
        plane: "augmentation",
        operation: "download.write",
        phase: "mutate",
        rootID: input.rootID,
        path: input.destination,
        allowMissing: true,
      })
      if (!write.root || !("path" in write.root)) {
        return yield* new OxpError.RootRequired({ detail: "Download requires a path inside an approved root" })
      }
      const destination = write.root.path
      const virtualPath = write.root.virtualPath
      const { rootID: _rootID, destination: _destination, ...rest } = input
      const receipt = yield* Effect.tryPromise({
        try: () => downloadFile(
          { ...rest, destination },
          {
            signal,
            beforeCommit: () => Effect.runPromise(
              Effect.gen(function* () {
                yield* authority.revalidate(network, "network")
                const fresh = yield* authority.revalidate(write, "commit")
                if (!fresh.root || !("path" in fresh.root) || fresh.root.path !== destination) {
                  return yield* new OxpError.AuthRevoked({ detail: "Download destination changed before commit" })
                }
              }),
            ),
          },
        ),
        catch: (error) => OxpError.isError(error) ? error : classifyFailure(error),
      })
      return {
        title: virtualPath,
        output: JSON.stringify({
          committed: true,
          path: virtualPath,
          sizeBytes: receipt.sizeBytes,
          sha256: receipt.sha256,
          independentlyVerified: receipt.verified,
          httpStatus: receipt.httpStatus,
        }),
        structured: {
          path: virtualPath,
          sizeBytes: receipt.sizeBytes,
          sha256: receipt.sha256,
          independentlyVerified: receipt.verified,
          httpStatus: receipt.httpStatus,
        },
        metadata: { action: "download", path: virtualPath },
        mutation: { attempted: true, committed: true },
      } satisfies OxpResult.CapabilityResult
    })
    return Service.of({ execute })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [OxpAuthority.node],
})
export * as OxpDownload from "./download"
