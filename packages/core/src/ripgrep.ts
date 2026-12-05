export * as Ripgrep from "./ripgrep"

import { Context, Effect, Fiber, Layer, Option, Schema, Stream } from "effect"
import { ChildProcess } from "effect/unstable/process"
import { Entry, Match } from "@opencode-ai/schema/filesystem"
import { makeGlobalNode } from "./effect/app-node"
import { AppProcess, collectStream, waitForAbort } from "./process"
import { NonNegativeInt, PositiveInt, RelativePath } from "./schema"
import { RipgrepBinary } from "./ripgrep/binary"
import { withRipgrepSearchBudget } from "./ripgrep/budget"

/**
 * Small core-owned ripgrep execution adapter. It deliberately exposes raw
 * process-oriented rows, not model text or permission behavior. Search maps
 * these rows into filesystem results; leaf tools own
 * presentation and permission prompts.
 */

const ERROR_BYTES = 8 * 1024
// `rg --json` embeds the complete matched source line in a single record. Real
// generated/minified files routinely exceed 64 KiB even though the public Match
// preview is truncated to 2,000 characters below. Keep a bounded parsing ceiling
// for pathological records without turning one large line into a fatal search
// (and therefore fatal Goal Auditor) error.
const MAX_RECORD_BYTES = 4 * 1024 * 1024
const MAX_SUBMATCHES = 100

const RawMatch = Schema.Struct({
  type: Schema.Literal("match"),
  data: Schema.Struct({
    path: Schema.Struct({ text: Schema.String }),
    lines: Schema.Struct({ text: Schema.String }),
    line_number: PositiveInt,
    absolute_offset: NonNegativeInt,
    submatches: Schema.Array(
      Schema.Struct({
        match: Schema.Struct({ text: Schema.String }),
        start: NonNegativeInt,
        end: NonNegativeInt,
      }),
    ),
  }),
})

type RawMatchData = (typeof RawMatch.Type)["data"]

export class Error extends Schema.TaggedErrorClass<Error>()("Ripgrep.Error", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class InvalidPatternError extends Schema.TaggedErrorClass<InvalidPatternError>()("Ripgrep.InvalidPatternError", {
  pattern: Schema.String,
  message: Schema.String,
}) {}

/**
 * Coverage of the scanned prefix, separate from ordinary result pagination.
 * `bounded` means the walk was stopped before ripgrep exited, so the rows are
 * not a complete answer and must not be paged as a stable prefix.
 */
export interface Coverage {
  readonly omittedRecords: number
  readonly processPartial: boolean
  readonly bounded?: boolean
}

/** Bounded excerpt around the first match, preserving Unicode boundaries. */
export function matchPreview(text: string, byteOffset = 0) {
  const column = Buffer.from(text, "utf8").subarray(0, byteOffset).toString("utf8").length
  let start = Math.max(0, column - 200)
  if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start]!)) start--
  if (text.length <= 2000) start = 0
  let end = Math.min(text.length, start + (start ? 1997 : 2000))
  if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end]!)) end--
  return {
    text: (start ? "..." : "") + text.slice(start, end) + (end < text.length ? "..." : ""),
    previewColumn: start + 1,
    previewTruncated: start > 0 || end < text.length,
  }
}

export interface FindInput {
  readonly cwd: string
  readonly pattern: string
  readonly limit: number
  readonly offset?: number
  readonly hidden?: boolean
  readonly follow?: boolean
  /** Workspace-relative glob exclusions applied during traversal. */
  readonly ignore?: readonly string[]
  readonly signal?: AbortSignal
  readonly onEntry?: (entry: Entry) => Effect.Effect<void>
  readonly onCoverage?: (coverage: Coverage) => void
  /**
   * Retained for callers. It must not enable `rg --sort path`: that buffers
   * every match until the walk finishes, so a large root hits the search
   * deadline before an already-found file can be returned.
   */
  readonly stableOrder?: boolean
  /** Test override. Production uses the configured search budget. */
  readonly timeoutMs?: number
}

export interface GlobInput {
  readonly cwd: string
  readonly pattern: string
  readonly limit: number
  readonly offset?: number
  readonly hidden?: boolean
  readonly follow?: boolean
  readonly signal?: AbortSignal
  readonly onCoverage?: (coverage: Coverage) => void
  readonly timeoutMs?: number
}

export interface GrepInput {
  readonly cwd: string
  readonly pattern: string
  readonly offset?: number
  readonly file?: string
  readonly include?: string
  /** Treat pattern as a fixed string instead of a regular expression. */
  readonly literal?: boolean
  readonly limit: number
  readonly signal?: AbortSignal
  readonly onCoverage?: (coverage: Coverage) => void
  readonly stableOrder?: boolean
  readonly timeoutMs?: number
}

export interface Interface {
  readonly find: (input: FindInput) => Effect.Effect<readonly Entry[], Error>
  readonly glob: (input: GlobInput) => Effect.Effect<readonly Entry[], Error>
  readonly grep: (input: GrepInput) => Effect.Effect<readonly Match[], Error | InvalidPatternError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/Ripgrep") {}

const failure = (message: string, cause?: unknown) => new Error({ message, cause })
const BOUNDED_QUIET_MS = 1_000

function isSearchDeadline(cause: unknown) {
  return (
    cause instanceof globalThis.Error &&
    !(cause instanceof Error) &&
    cause.message.startsWith("Ripgrep search exceeded ")
  )
}

function boundedPage<A>(collected: readonly A[], limit: number, omittedRecords: number) {
  return {
    items: collected.slice(0, limit),
    truncated: collected.length > limit,
    coverage: {
      omittedRecords,
      processPartial: false,
      ...(collected.length <= limit ? { bounded: true } : {}),
    },
  }
}

const isInvalidPattern = (stderr: string) =>
  stderr.includes("regex parse error") || stderr.includes("error parsing regex")

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const process = yield* AppProcess.Service
    const binary = yield* RipgrepBinary.Service

    const run = <A>(input: {
      readonly cwd: string
      readonly args: string[]
      readonly limit: number
      readonly offset?: number
      readonly signal?: AbortSignal
      readonly timeoutMs?: number
      readonly parse: (line: string, omit: () => void) => Effect.Effect<A | undefined, Error>
      readonly pattern?: string
      readonly onItem?: (item: A) => Effect.Effect<void>
    }) => {
      const collected: A[] = []
      let omittedRecords = 0
      const program = Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* process.spawn(
            ChildProcess.make(yield* binary.filepath, input.args, { cwd: input.cwd, extendEnv: true, stdin: "ignore" }),
          )
          const stderrFiber = yield* collectStream(handle.stderr, ERROR_BYTES).pipe(
            Effect.map((output) => output.buffer.toString("utf8")),
            Effect.forkScoped,
          )
          const stream = Stream.decodeText(handle.stdout).pipe(
            Stream.splitLines,
            Stream.filter((line) => line.length > 0),
            Stream.mapEffect((line) => input.parse(line, () => { omittedRecords++ })),
            Stream.filter((row): row is A => row !== undefined),
            Stream.drop(input.offset ?? 0),
            Stream.tap((row) => {
              collected.push(row)
              if (!input.onItem || collected.length > input.limit) return Effect.void
              return input.onItem(row)
            }),
            Stream.take(input.limit + 1),
            Stream.runCollect,
            Effect.map((chunk) => [...chunk]),
          )
          // A large root can find the requested file long before the walk can
          // prove nothing else matches. Publish those hits instead of hiding
          // them behind a full-scan sort or the search deadline.
          const quiet = Effect.gen(function* () {
            let since = 0
            let seen = 0
            while (true) {
              yield* Effect.sleep("50 millis")
              const count = collected.length
              if (count === 0 || count > input.limit) {
                seen = count
                since = 0
                continue
              }
              if (count !== seen) {
                seen = count
                since = Date.now()
                continue
              }
              if (since !== 0 && Date.now() - since >= BOUNDED_QUIET_MS) return
            }
          })
          const winner = yield* Effect.raceFirst(
            stream.pipe(Effect.map((rows) => ({ kind: "stream" as const, rows }))),
            quiet.pipe(Effect.as({ kind: "quiet" as const })),
          )
          if (winner.kind === "quiet") {
            const exited = yield* handle.exitCode.pipe(Effect.timeoutOption("40 millis"))
            if (Option.isNone(exited)) return boundedPage(collected, input.limit, omittedRecords)
            const code = exited.value
            const stderr = yield* Fiber.join(stderrFiber)
            if (input.pattern && code === 2 && isInvalidPattern(stderr)) {
              return yield* new InvalidPatternError({ pattern: input.pattern, message: stderr.trim() })
            }
            if (code !== 0 && code !== 1 && code !== 2) {
              return yield* failure(stderr.trim() || `ripgrep failed with code ${code}`)
            }
            const rows = code === 1 ? [] : collected.slice(0, input.limit)
            return { items: rows, truncated: false, coverage: { omittedRecords, processPartial: code === 2 } }
          }
          const rows = winner.rows
          const truncated = rows.length > input.limit
          if (truncated) {
            // A finite rg that has already written the requested page often
            // exits on its own immediately. Let it finish briefly before
            // tearing down its scoped process; Windows process-tree taskkill
            // is orders of magnitude slower than normal exit in this case.
            // Never delay cancellation or wait indefinitely for a broad scan.
            const exited = yield* handle.exitCode.pipe(Effect.timeoutOption("80 millis"))
            if (Option.isSome(exited)) yield* Fiber.join(stderrFiber)
            return { items: rows.slice(0, input.limit), truncated, coverage: { omittedRecords, processPartial: Option.isSome(exited) && exited.value === 2 } }
          }

          const code = yield* handle.exitCode
          const stderr = yield* Fiber.join(stderrFiber)
          if (input.pattern && code === 2 && isInvalidPattern(stderr)) {
            return yield* new InvalidPatternError({ pattern: input.pattern, message: stderr.trim() })
          }
          if (code !== 0 && code !== 1 && code !== 2) {
            return yield* failure(stderr.trim() || `ripgrep failed with code ${code}`)
          }
          return { items: code === 1 ? [] : rows, truncated: false, coverage: { omittedRecords, processPartial: code === 2 } }
        }),
      )
      const abortable = input.signal ? program.pipe(Effect.raceFirst(waitForAbort(input.signal))) : program
      return withRipgrepSearchBudget(abortable, input.timeoutMs).pipe(
        Effect.catch((cause) =>
          isSearchDeadline(cause)
            ? Effect.succeed(boundedPage(collected, input.limit, omittedRecords))
            : cause instanceof Error || cause instanceof InvalidPatternError
              ? Effect.fail(cause)
              : Effect.fail(failure("ripgrep execution failed", cause)),
        ),
      )
    }

    return Service.of({
      glob: (input) =>
        run<string>({
          cwd: input.cwd,
          limit: input.limit,
          offset: input.offset,
          signal: input.signal,
          timeoutMs: input.timeoutMs,
          args: [
            "--no-config",
            "--files",
            ...(input.hidden ? ["--hidden"] : []),
            ...(input.follow ? ["--follow"] : []),
            `--glob=${input.pattern}`,
            "--glob=!**/.git/**",
            ".",
          ],
          parse: (line) =>
            Effect.succeed(
              line
                .replace(/^(?:\.[\\/])+/u, "")
                .replace(/^[\\/]+/u, "")
                .replaceAll("\\", "/"),
            ),
        }).pipe(
          Effect.map((result) => {
            input.onCoverage?.(result.coverage)
            return result.items.map((relative) =>
              Entry.make({
                path: RelativePath.make(relative),
                type: "file",
              }),
            )
          }),
          Effect.catchTag("Ripgrep.InvalidPatternError", (cause) => Effect.fail(failure(cause.message, cause))),
        ),
      find: (input) =>
        run<Entry>({
          cwd: input.cwd,
          limit: input.limit,
          offset: input.offset,
          signal: input.signal,
          timeoutMs: input.timeoutMs,
          args: [
            "--no-config",
            "--files",
            ...(input.hidden ? ["--hidden"] : []),
            ...(input.follow ? ["--follow"] : []),
            ...(input.pattern === "*" ? [] : [`--glob=${input.pattern}`]),
            ...(input.ignore ?? []).map((pattern) => `--glob=!${pattern}`),
            "--glob=!**/.git/**",
            ".",
          ],
          parse: (line) => {
            const relative = line
              .replace(/^(?:\.[\\/])+/u, "")
              .replace(/^[\\/]+/u, "")
              .replaceAll("\\", "/")
            return Effect.succeed(
              Entry.make({
                path: RelativePath.make(relative),
                type: "file",
              }),
            )
          },
          onItem: input.onEntry,
        }).pipe(
          Effect.map((result) => {
            input.onCoverage?.(result.coverage)
            return result.items
          }),
          Effect.catchTag("Ripgrep.InvalidPatternError", (cause) => Effect.fail(failure(cause.message, cause))),
        ),
      grep: (input) =>
        run<RawMatchData>({
          ...input,
          args: [
            "--no-config",
            "--json",
            "--hidden",
            "--no-messages",
            ...(input.include ? [`--glob=${input.include}`] : []),
            "--glob=!**/.git/**",
            ...(input.literal ? ["--fixed-strings"] : []),
            "--",
            input.pattern,
            input.file ?? ".",
          ],
          parse: (line, omit) =>
            (Buffer.byteLength(line, "utf8") > MAX_RECORD_BYTES
              ? Effect.sync(omit).pipe(Effect.andThen(Effect.logWarning("ripgrep JSON match record exceeded bounded parser limit; skipping match", {
                  bytes: Buffer.byteLength(line, "utf8"),
                  limit: MAX_RECORD_BYTES,
                })), Effect.as(undefined))
              : Effect.try({
                  try: () => JSON.parse(line) as unknown,
                  catch: (cause) => failure("Invalid ripgrep JSON output", cause),
                })
            ).pipe(
              Effect.flatMap((json) => {
                if (!json || typeof json !== "object" || !("type" in json) || json.type !== "match")
                  return Effect.succeed(undefined)
                return Schema.decodeUnknownEffect(RawMatch)(json).pipe(
                  Effect.map((match) => ({
                    ...match.data,
                    path: { text: match.data.path.text.replace(/^\.[\\/]/, "") },
                    submatches: match.data.submatches.slice(0, MAX_SUBMATCHES),
                  })),
                  Effect.mapError((cause) => failure("Invalid ripgrep match output", cause)),
                )
              }),
            ),
        }).pipe(
          Effect.map((result) => {
            input.onCoverage?.(result.coverage)
            return result.items.map((match) => {
              const relative = match.path.text
                .replace(/^(?:\.[\\/])+/u, "")
                .replace(/^[\\/]+/u, "")
                .replaceAll("\\", "/")
              // ripgrep JSON `lines.text` includes the line terminator (`\n` or
              // `\r\n` for CRLF files). Strip it so `Match.text` is a clean
              // single line — otherwise tool output builders embed stray
              // newlines and the UI grep parser (which splits on `\n` and
              // matches `/^ {2}Line (\d+): (.*)$/`, where `.` never matches
              // `\r`) silently drops every CRLF match.
              const clean = match.lines.text.replace(/\r?\n$/, "")
              return Match.make({
                entry: Entry.make({
                  path: RelativePath.make(relative),
                  type: "file",
                }),
                line: match.line_number,
                offset: match.absolute_offset,
                ...matchPreview(clean, match.submatches[0]?.start),
                submatches: match.submatches.map((submatch) => ({
                  text: submatch.match.text,
                  start: submatch.start,
                  end: submatch.end,
                })),
              })
            })
          }),
        ),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer: layer, deps: [RipgrepBinary.node, AppProcess.node] })
