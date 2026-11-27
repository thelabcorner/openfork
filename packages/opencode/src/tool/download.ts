import { Effect, Schema } from "effect"
import path from "node:path"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { InstanceState } from "@/effect/instance-state"
import { resolveWithin } from "./edit/commit"
import { assertExternalDirectoryEffect } from "./external-directory"
import { downloadFile, HARD_MAX_BYTES } from "@/download/transfer"
import * as Tool from "./tool"
import DESCRIPTION from "./download.txt"

export const Parameters = Schema.Struct({
  url: Schema.String.annotate({ description: "Public HTTP(S) URL of the exact remote file to save. Unlike web.fetch, download preserves binary bytes." }),
  destination: Schema.String.annotate({ description: "Explicit local filename. Relative paths resolve from the Session directory; the parent directory must exist. Never overwrites." }),
  expectedSha256: Schema.optional(Schema.String).annotate({ description: "Optional independently sourced SHA-256 hex digest; mismatches discard the staged file." }),
  maxBytes: Schema.optional(Schema.Number).annotate({ description: "Maximum permitted bytes, default 512 MiB; hard maximum " + HARD_MAX_BYTES + "." }),
  timeoutMs: Schema.optional(Schema.Number).annotate({ description: "Wall-clock deadline in milliseconds, default 120000, max 600000." }),
})

type Metadata = {
  destination: string
  sizeBytes: number
  sha256: string
  verified: boolean
  httpStatus: number
}

export const DownloadTool = Tool.define<typeof Parameters, Metadata, FSUtil.Service>(
  "download",
  Effect.gen(function* () {
    const afs = yield* FSUtil.Service
    return {
      exposure: "lazy" as const,
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params, ctx) =>
        Effect.gen(function* () {
          if (!params.destination.trim()) throw new Error("destination is required")
          const instance = yield* InstanceState.context
          const requested = path.resolve(instance.directory, params.destination)
          const target = yield* resolveWithin(afs, instance.worktree, requested)
          if (!target.inside) yield* assertExternalDirectoryEffect(ctx, target.real)
          yield* ctx.ask({
            permission: "webfetch",
            patterns: [params.url],
            always: ["*"],
            metadata: { url: params.url, destination: target.real },
          })
          const relative = path.relative(instance.worktree, target.real)
          yield* ctx.ask({
            permission: "edit",
            patterns: [relative],
            always: [relative],
            metadata: { filepath: target.real, sourceURL: params.url },
          })
          const receipt = yield* Effect.promise(() =>
            downloadFile({ ...params, destination: target.real }, { signal: ctx.abort }),
          )
          const metadata: Metadata = {
            destination: receipt.destination,
            sizeBytes: receipt.sizeBytes,
            sha256: receipt.sha256,
            verified: receipt.verified,
            httpStatus: receipt.httpStatus,
          }
          yield* ctx.metadata({ title: relative, metadata })
          return {
            title: relative,
            metadata,
            output: JSON.stringify({ ...metadata, url: receipt.url, committed: true }),
          }
        }).pipe(Effect.orDie),
    }
  }),
)
