import { Context, Effect, Layer, Schema } from "effect"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import { execute, validate } from "@/pdf/reader"
import { Parameters as NativeParameters } from "@/tool/pdf"
import { OxpAuthority } from "./authority"
import { OxpError } from "./error"
import { OxpResult } from "./result"
import { OxpSchema } from "./schema"

export const Parameters = Schema.Struct({
  rootID: OxpSchema.RootID.annotate({
    description: "Explicit approved root containing the PDF. No ambient host filesystem access.",
  }),
  ...NativeParameters.fields,
})
export type Input = Schema.Schema.Type<typeof Parameters>

export interface Interface {
  readonly execute: (input: Input, signal?: AbortSignal) => Effect.Effect<OxpResult.CapabilityResult, OxpError.Error>
}
export class Service extends Context.Service<Service, Interface>()("@opencode/OxpPdf") {}
export const use = serviceUse(Service)

function failure(error: unknown): OxpError.Error {
  const message = error instanceof Error ? error.message : String(error)
  if (/aborted|cancelled/i.test(message)) return new OxpError.Cancelled({ detail: "PDF inspection cancelled" })
  if (/ENOENT|not found/i.test(message))
    return new OxpError.NotFound({ detail: "PDF file was not found inside the approved root" })
  if (
    /must be|requires|too large|size must|Unknown PDF|signature|bad PDF|invalid|corrupt|password|encrypted|Missing PDF|offset|fingerprint|continuation|outline limit|render exceeds|render region|quality|pixel budget|transport budget/i.test(
      message,
    )
  ) {
    return new OxpError.InvalidArgument({ detail: OxpError.boundDetail(message) })
  }
  return new OxpError.DependencyUnavailable({ detail: "Unable to inspect the PDF document" })
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const authority = yield* OxpAuthority.Service
    const run: Interface["execute"] = Effect.fn("OxpPdf.execute")(function* (input, signal) {
      if (signal?.aborted) return yield* new OxpError.Cancelled({ detail: "PDF inspection cancelled" })
      const { rootID, ...params } = input
      yield* Effect.try({ try: () => validate(params), catch: failure })
      const admitted = yield* authority.authorize({
        plane: "augmentation",
        operation: "pdf.read",
        phase: "read",
        rootID,
        path: params.path,
      })
      if (!admitted.root || !("path" in admitted.root)) {
        return yield* new OxpError.RootRequired({ detail: "PDF requires a file path within an approved root" })
      }
      const target = admitted.root.path
      const virtualPath = admitted.root.virtualPath
      const result = yield* Effect.tryPromise({
        try: () => execute({ ...params, path: target }, { signal }),
        catch: (error) =>
          signal?.aborted ? new OxpError.Cancelled({ detail: "PDF render/read cancelled" }) : failure(error),
      })
      if (signal?.aborted) return yield* new OxpError.Cancelled({ detail: "PDF inspection cancelled" })
      yield* authority.revalidate(admitted, "egress")
      const { media, ...safe } = result
      return {
        title: `PDF ${params.action}: ${virtualPath}`,
        output: JSON.stringify({ ...safe, path: virtualPath }),
        structured: { ...safe, path: virtualPath },
        ...(media?.length
          ? {
              mediaContent: media.map((page) => ({
                type: "image" as const,
                mimeType: page.mimeType,
                data: page.data,
              })),
            }
          : {}),
        metadata: {
          action: params.action,
          path: virtualPath,
          fingerprint: result.file.fingerprint,
          pageCount: result.file.pageCount,
          truncated: result.truncated,
          ...(result.continuation ? { continuation: result.continuation } : {}),
          readOnly: true,
        },
      } satisfies OxpResult.CapabilityResult
    })
    return Service.of({ execute: run })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [OxpAuthority.node],
})
export * as OxpPdf from "./pdf"
