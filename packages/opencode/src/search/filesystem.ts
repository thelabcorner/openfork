import path from "path"
import { Effect, Schema } from "effect"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Ripgrep } from "@opencode-ai/core/ripgrep"

export const DEFAULT_LIMIT = 100

export class InvalidInput extends Schema.TaggedErrorClass<InvalidInput>()("FileSearch.InvalidInput", {
  message: Schema.String,
}) {}

export interface Dependencies {
  readonly fs: FSUtil.Interface
  readonly ripgrep: Ripgrep.Interface
}

export interface GlobInput {
  readonly path: string
  readonly pattern: string
  readonly limit?: number
  readonly offset?: number
  readonly signal?: AbortSignal
}

export interface GlobResult {
  readonly kind: "glob"
  readonly rows: readonly string[]
  readonly truncated: boolean
  readonly coverage: Ripgrep.Coverage
}

export interface GrepInput {
  readonly path: string
  readonly pattern: string
  readonly offset?: number
  readonly include?: string
  readonly literal?: boolean
  readonly limit?: number
  readonly signal?: AbortSignal
}

export interface GrepRow {
  readonly path: string
  readonly line: number
  readonly text: string
  readonly previewColumn?: number
  readonly previewTruncated?: boolean
}

export interface GrepResult {
  readonly kind: "grep"
  readonly rows: readonly GrepRow[]
  readonly truncated: boolean
  readonly coverage: Ripgrep.Coverage
}

export function incomplete(coverage: Ripgrep.Coverage) {
  return coverage.omittedRecords > 0 || coverage.processPartial || coverage.bounded === true
}

export function coverageNote(coverage: Ripgrep.Coverage) {
  if (!incomplete(coverage)) return ""
  const reasons = [
    coverage.omittedRecords ? `${coverage.omittedRecords} oversized search record(s) omitted` : "",
    coverage.processPartial ? "search process reported partial traversal" : "",
    coverage.bounded ? "search stopped before the tree scan finished" : "",
  ].filter(Boolean).join("; ")
  const remedy = coverage.bounded
    ? " Narrow the directory or pattern and search again. This page is not proof of absence and is not a stable continuation prefix."
    : " Inspect the suspected file with Read, or narrow the search to accessible targets; an identical search may retain the same omissions."
  return `Incomplete search coverage: ${reasons}. Absence is not established.${remedy}`
}

export function previewText(row: Pick<GrepRow, "text" | "previewColumn" | "previewTruncated">) {
  return row.previewTruncated
    ? `${row.text} [partial line preview from column ${row.previewColumn ?? 1}; Read for full evidence]`
    : row.text
}

const limitOf = (value?: number) =>
  Number.isSafeInteger(value) && value !== undefined && value > 0 ? Math.min(value, 1_000) : DEFAULT_LIMIT

export const glob = Effect.fn("FileSearch.glob")(function* (deps: Dependencies, input: GlobInput) {
  const info = yield* deps.fs.stat(input.path).pipe(Effect.catch(() => Effect.succeed(undefined)))
  if (info?.type !== "Directory") {
    return yield* new InvalidInput({ message: `glob path must be a directory: ${input.path}` })
  }

  const limit = limitOf(input.limit)
  let coverage: Ripgrep.Coverage = { omittedRecords: 0, processPartial: false }
  const files = yield* deps.ripgrep.find({
    cwd: input.path,
    pattern: input.pattern,
    limit: limit + 1,
    offset: input.offset,
    hidden: true,
    signal: input.signal,
    stableOrder: true,
    onCoverage: (value) => { coverage = value },
  })
  const truncated = files.length > limit
  return {
    kind: "glob" as const,
    rows: files.slice(0, limit).map((file) => path.resolve(input.path, file.path)),
    truncated,
    coverage,
  }
})

export const grep = Effect.fn("FileSearch.grep")(function* (deps: Dependencies, input: GrepInput) {
  if (!input.pattern) return yield* new InvalidInput({ message: "pattern is required" })

  const requestedInfo = yield* deps.fs.stat(input.path).pipe(Effect.catch(() => Effect.succeed(undefined)))
  if (!requestedInfo || (requestedInfo.type !== "Directory" && requestedInfo.type !== "File")) {
    return yield* new InvalidInput({ message: `grep path does not exist: ${input.path}` })
  }

  // Canonicalize only the execution path. Output deliberately retains the caller's
  // approved spelling so native tools preserve aliases while OXP may independently
  // project the same rows into its virtual-root namespace.
  const search = yield* deps.fs.resolve(input.path)
  const searchInfo = yield* deps.fs.stat(search).pipe(Effect.catch(() => Effect.succeed(undefined)))
  if (!searchInfo || (searchInfo.type !== "Directory" && searchInfo.type !== "File")) {
    return yield* new InvalidInput({ message: `grep path does not exist: ${input.path}` })
  }

  const cwd = searchInfo.type === "Directory" ? search : path.dirname(search)
  const limit = limitOf(input.limit)
  let coverage: Ripgrep.Coverage = { omittedRecords: 0, processPartial: false }
  const matches = yield* deps.ripgrep.grep({
    cwd,
    pattern: input.pattern,
    offset: input.offset,
    file: requestedInfo.type === "File" ? path.basename(search) : undefined,
    include: input.include,
    literal: input.literal,
    limit: limit + 1,
    signal: input.signal,
    stableOrder: true,
    onCoverage: (value) => { coverage = value },
  })
  const truncated = matches.length > limit
  const displayBase = requestedInfo.type === "Directory" ? input.path : path.dirname(input.path)
  return {
    kind: "grep" as const,
    rows: matches.slice(0, limit).map((item) => ({
      path: requestedInfo.type === "File" ? input.path : path.resolve(displayBase, item.entry.path),
      line: item.line,
      text: item.text,
      previewColumn: item.previewColumn,
      previewTruncated: item.previewTruncated,
    })),
    truncated,
    coverage,
  }
})

export * as FileSearch from "./filesystem"
