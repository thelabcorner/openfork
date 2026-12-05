import path from "path"
import { Effect, Schema } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { assertExternalDirectoryEffect } from "./external-directory"
import { FileSearch } from "@/search/filesystem"
import DESCRIPTION from "./grep.txt"
import * as Tool from "./tool"

export const Parameters = Schema.Struct({
  pattern: Schema.String.annotate({ description: "The regex pattern to search for in file contents" }),
  path: Schema.optional(Schema.String).annotate({
    description: "The directory to search in. Defaults to the current working directory.",
  }),
  include: Schema.optional(Schema.String).annotate({
    description: 'File pattern to include in the search (e.g. "*.js", "*.{ts,tsx}")',
  }),
  syntax: Schema.optional(Schema.Literals(["literal", "regex"])).annotate({ description: "Regex by default; literal for exact text." }),
  offset: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100000 }))).annotate({ description: "Zero-based result offset; copy nextOffset to continue the same live query." }),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }))).annotate({ description: "Maximum results (default 100)." }),
})

export const GrepTool = Tool.define(
  "grep",
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const ripgrep = yield* Ripgrep.Service
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          if (!params.pattern) {
            throw new Error("pattern is required")
          }

          yield* ctx.ask({
            permission: "grep",
            patterns: [params.pattern],
            always: ["*"],
            metadata: {
              pattern: params.pattern,
              path: params.path,
              include: params.include,
              syntax: params.syntax ?? "regex",
            },
          })

          const ins = yield* InstanceState.context
          const requested = path.isAbsolute(params.path ?? ins.directory)
            ? (params.path ?? ins.directory)
            : path.join(ins.directory, params.path ?? ".")
          const requestedInfo = yield* fs.stat(requested).pipe(Effect.catch(() => Effect.succeed(undefined)))
          yield* assertExternalDirectoryEffect(ctx, requested, {
            bypass: false,
            kind: requestedInfo?.type === "Directory" ? "directory" : "file",
          })

          const result = yield* FileSearch.grep(
            { fs, ripgrep },
            { path: requested, pattern: params.pattern, include: params.include, literal: params.syntax === "literal", offset: params.offset, limit: params.limit, signal: ctx.abort },
          )
          const rows = result.rows
          const coverageIncomplete = FileSearch.incomplete(result.coverage)
          const truncated = result.truncated || coverageIncomplete
          const total = rows.length
          const hasMore = result.truncated
          const offset = params.offset ?? 0
          const output = [total ? `Found ${total} matches${hasMore ? " (more matches available)" : ""}` : coverageIncomplete ? "No matches returned in the scanned portion" : offset > 0 ? "No further matches found at this offset" : "No files found"]

          let current = ""
          for (const match of rows) {
            if (current !== match.path) {
              if (current !== "") output.push("")
              current = match.path
              output.push(`${match.path}:`)
            }
            output.push(`  Line ${match.line}: ${FileSearch.previewText(match)}`)
          }

          if (hasMore) {
            output.push("")
            output.push(`(Results truncated. Use offset=${offset + total} with the same query to continue.)`)
          }
          if (coverageIncomplete) output.push("", FileSearch.coverageNote(result.coverage))

          return {
            title: params.pattern,
            metadata: {
              matches: total,
              truncated,
              coverage: result.coverage,
              coverageIncomplete,
              complete: !truncated,
              offset,
              hasMore,
              ...(hasMore ? { nextOffset: offset + total, continuationRequiresCompletePage: true } : {}),
            },
            output: output.join("\n"),
            // Structured owner: an internal caller composes over `data` instead of
            // reparsing the model-facing rendering.
            data: { matches: rows, total, truncated, coverage: result.coverage, hasMore, ...(hasMore ? { nextOffset: offset + total } : {}) },
          }
        }),
    }
  }),
)
