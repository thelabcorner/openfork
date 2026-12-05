import { Effect, Schema } from "effect"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { Agent } from "@/agent/agent"
import { Plugin } from "@/plugin"
import * as Truncate from "./truncate"
import DESCRIPTION from "./find.txt"
import { GlobTool } from "./glob"
import { GrepTool } from "./grep"
import * as Tool from "./tool"

export const Parameters = Schema.Struct({
  glob: Schema.optional(Schema.String).annotate({
    description: "Path/name search pattern when grep is absent; file filter when grep is present.",
  }),
  grep: Schema.optional(Schema.String).annotate({
    description: "Content search pattern; optionally combine with glob or include for a file filter. Native default is regex for compatibility; specify syntax:literal for exact text.",
  }),
  path: Schema.optional(Schema.String).annotate({
    description: "Directory to search, or an exact file path for grep. Defaults to the current working directory.",
  }),
  include: Schema.optional(Schema.String).annotate({
    description: 'Grep-only alias for glob such as "*.js" or "*.{ts,tsx}". If both are present they must agree.',
  }),
  syntax: Schema.optional(Schema.Literals(["literal", "regex"])).annotate({
    description: "Content search only: literal exact text or regex (native default). Specify explicitly for portable native/OXP behavior.",
  }),
  offset: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100000 }))).annotate({ description: "Zero-based result offset; copy nextOffset to continue the same live query." }),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }))).annotate({ description: "Maximum results (default 100)." }),
})

type Params = Schema.Schema.Type<typeof Parameters>
type Action = "glob" | "grep"

type Metadata = {
  action: Action
  delegatedTool: Action
  count?: number
  matches?: number
  truncated?: boolean
  [key: string]: unknown
}

const hasText = (value: string | undefined) => typeof value === "string" && value.trim().length > 0

const PATTERN_NOTE =
  "`pattern` is not a find parameter; pass `grep` for content search or `glob` for path matching."

function usageError(detail: string, note = false): Error {
  return new Error(
    [
      detail,
      "Accepted fields: glob (path search), grep (content search), or grep + glob (filtered content search); optional path, grep-only include and syntax.",
      '  glob — find files by path/name, e.g. {"glob":"**/*.ts","path":"packages/opencode/src"}',
      '  grep — search file contents, e.g. {"grep":"some text","glob":"*.ts","syntax":"literal","path":"packages"}',
      ...(note ? [PATTERN_NOTE] : []),
    ].join("\n"),
  )
}

function resolveAction(params: Params): Action {
  const hasGlob = hasText(params.glob)
  const hasGrep = hasText(params.grep)
  const hasInclude = hasText(params.include)
  if (hasGrep && hasGlob && hasInclude && params.glob !== params.include) {
    throw usageError("grep glob/include filters conflict; use one filter or the same pattern in both fields.")
  }
  if (!hasGlob && !hasGrep) {
    throw usageError("find received neither glob nor grep; one search mode is required.", true)
  }
  if (!hasGrep && (hasInclude || params.syntax !== undefined)) {
    throw usageError('"include" and "syntax" are only valid for content search (grep).')
  }
  return hasGrep ? "grep" : "glob"
}

export const FindTool = Tool.define<
  typeof Parameters,
  Metadata,
  FSUtil.Service | Ripgrep.Service | Plugin.Service | Agent.Service | Truncate.Service
>(
  "find",
  Effect.gen(function* () {
    const plugin = yield* Plugin.Service
    const globInfo = yield* GlobTool
    const grepInfo = yield* GrepTool
    const glob = yield* Tool.init(globInfo)
    const grep = yield* Tool.init(grepInfo)

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Params, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const action = resolveAction(params)
          const target = (action === "glob" ? glob : grep) as Tool.Def
          const args: Record<string, unknown> =
            action === "glob"
              ? { pattern: params.glob, ...(hasText(params.path) ? { path: params.path } : {}) }
              : {
                  pattern: params.grep,
                  ...(hasText(params.path) ? { path: params.path } : {}),
                  ...(hasText(params.glob) ? { include: params.glob } : hasText(params.include) ? { include: params.include } : {}),
                  ...(params.syntax === undefined ? {} : { syntax: params.syntax }),
                }
           if (params.offset !== undefined) args.offset = params.offset
           if (params.limit !== undefined) args.limit = params.limit

          yield* plugin.trigger(
            "tool.execute.before",
            { tool: target.id, sessionID: ctx.sessionID, callID: ctx.callID },
            { args },
          )
          // Delegate to the decoded semantic leaf; only the outer Find wrapper
          // owns provider projection/retention. Preserve legacy permission keys.
          if (!Tool.hasSemantic(target)) throw new Error("Find search leaf has no semantic executor")
          const result = yield* target.semantic(args, ctx)
          const output = {
            ...result,
            metadata: {
              ...result.metadata,
              action,
              delegatedTool: target.id as Action,
              ...(action === "grep" ? { syntax: params.syntax ?? "regex", ...(args.include === undefined ? {} : { fileFilter: args.include }) } : {}),
            },
          } satisfies Tool.ExecuteResult<Metadata>
          yield* plugin.trigger(
            "tool.execute.after",
            { tool: target.id, sessionID: ctx.sessionID, callID: ctx.callID, args },
            output,
          )
          return output
        }).pipe(Effect.orDie),
    }
  }),
)
