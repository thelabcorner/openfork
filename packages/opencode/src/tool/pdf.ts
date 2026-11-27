import { Effect, Schema } from "effect"
import path from "node:path"
import fs from "node:fs/promises"
import { InstanceState } from "@/effect/instance-state"
import { assertExternalDirectoryEffect } from "./external-directory"
import { execute, validate } from "@/pdf/reader"
import * as Tool from "./tool"
import DESCRIPTION from "./pdf.txt"

export const Parameters = Schema.Struct({
  action: Schema.Literals(["inspect", "outline", "read", "search", "render"]).annotate({
    description:
      "inspect = page metadata; outline = bookmarks; read/search = selectable text; render = page images for diagrams, equations, scans and visual layout.",
  }),
  path: Schema.String.annotate({
    description:
      "Local PDF filepath. Relative paths resolve inside the current Session directory. This tool never downloads or modifies PDFs.",
  }),
  page: Schema.optional(Schema.Number).annotate({
    description: "1-based start page; required for read, default 1 for search.",
  }),
  endPage: Schema.optional(Schema.Number).annotate({
    description: "Inclusive last page; read max 4 pages and search max 250 pages per call.",
  }),
  offset: Schema.optional(Schema.Number).annotate({
    description:
      "For read: character offset in the first page. For outline: bookmark index to resume from continuation.offset.",
  }),
  limit: Schema.optional(Schema.Number).annotate({
    description:
      "For read: character budget (default 12000; max 18000). For outline: bookmark count (default 80; max 120). For search use maxHits.",
  }),
  queries: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      "Search for 1–8 literal phrases; not regex. Returns bounded hits, page numbers, quotations and a next-page cursor.",
  }),
  caseSensitive: Schema.optional(Schema.Boolean).annotate({
    description: "Case-sensitive literal search; false by default.",
  }),
  maxHits: Schema.optional(Schema.Number).annotate({
    description: "Return at most 1–60 hits (default 30), across the selected page window.",
  }),
  skipHits: Schema.optional(Schema.Number).annotate({
    description:
      "For search continuation only: number of prior matches on the starting page. Always copy continuation.skipHits when resuming.",
  }),
  expectedFingerprint: Schema.optional(Schema.String).annotate({
    description:
      "Optional document identity guard. Pass the 24-hex-character fingerprint returned by inspect when continuing search/read to reject source changes.",
  }),
  scale: Schema.optional(Schema.Number).annotate({
    description: "render only: page scale in pixels per PDF point, default 1.5 (range 0.5–3; max 2.4M pixels).",
  }),
  format: Schema.optional(Schema.Literals(["png", "jpeg"])).annotate({
    description: "render only: PNG lossless, or JPEG smaller for scans/photos.",
  }),
  quality: Schema.optional(Schema.Number).annotate({
    description: "render JPEG quality 40–95, default 85.",
  }),
  region: Schema.optional(
    Schema.Struct({
      x: Schema.Number,
      y: Schema.Number,
      width: Schema.Number,
      height: Schema.Number,
    }),
  ).annotate({
    description: "render only: optional page crop, upright PDF points from top-left. One page per region request.",
  }),
})

type Metadata = {
  action: string
  pages: number
  fingerprint: string
  truncated: boolean
  continuation?: Record<string, number>
}

export const PdfTool = Tool.define<typeof Parameters, Metadata, never>(
  "pdf",
  Effect.succeed({
    exposure: "lazy" as const,
    description: DESCRIPTION,
    parameters: Parameters,
    execute: (params, ctx) =>
      Effect.gen(function* () {
        // Validation happens before any permission prompt and disk read.
        yield* Effect.try({
          try: () => validate(params),
          catch: (error) =>
            new Tool.InvalidArgumentsError({
              tool: "pdf",
              detail: error instanceof Error ? error.message : String(error),
            }),
        })
        const instance = yield* InstanceState.context
        const requested = path.resolve(instance.directory, params.path)
        const target = yield* Effect.promise(() => fs.realpath(requested))
        yield* assertExternalDirectoryEffect(ctx, target, { kind: "file" })
        yield* ctx.ask({
          permission: "read",
          patterns: [path.relative(instance.worktree === "/" ? instance.directory : instance.worktree, target)],
          always: ["*"],
          metadata: {},
        })
        const result = yield* Effect.tryPromise({
          try: () => execute({ ...params, path: target }, { signal: ctx.abort }),
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        })
        const { media, ...safe } = result
        const metadata: Metadata = {
          action: params.action,
          pages: result.file.pageCount,
          fingerprint: result.file.fingerprint,
          truncated: result.truncated,
          ...(result.continuation ? { continuation: result.continuation } : {}),
        }
        yield* ctx.metadata({ title: `PDF ${params.action}: ${path.basename(target)}`, metadata })
        return {
          title: `PDF ${params.action}: ${path.basename(target)}`,
          metadata,
          output: JSON.stringify(safe),
          ...(media?.length
            ? {
                attachments: media.map((page) => ({
                  type: "file" as const,
                  mime: page.mimeType,
                  url: `data:${page.mimeType};base64,${page.data}`,
                  filename: `pdf-page-${page.page}.${page.mimeType === "image/png" ? "png" : "jpg"}`,
                })),
              }
            : {}),
        }
      }),
  }),
)
