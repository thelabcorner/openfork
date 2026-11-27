export * as FileSystemSearch from "./search"

import { makeLocationNode } from "../effect/app-node"
import path from "path"
import { Context, Effect, Exit, Fiber, Layer, Option, Queue, Scope, SynchronizedRef } from "effect"
import { EventV2 } from "../event"
import { Fff } from "#fff"
import fuzzysort from "fuzzysort"
import { Entry, Match } from "@opencode-ai/schema/filesystem"
import { FileSystem } from "../filesystem"
import { FSUtil } from "../fs-util"
import { Location } from "../location"
import { Ripgrep } from "../ripgrep"
import { RelativePath } from "../schema"
import { Flag } from "../flag/flag"
import { Watcher } from "./watcher"
import { Matcher } from "../search/matcher"
import { rankFileMentionResults } from "../search/mention-ranking"
import { searchFileMentionsFast } from "../search/mention-fast"
import { compareShadow as compareEverythingShadow } from "../search/everything"
import { SearchIndex } from "../search/index-service"
import { ChunkStore } from "../search/chunk-store"
import { Global } from "../global"
import { Config } from "../config"
import { searchBackend, useSearchIndex, watcherIgnoredPath, workspaceIgnoreGlobs } from "./search-policy"

// Mention-search session cache shared by backends that can enumerate paths.
// Its owner supplies a structural revision so watcher deltas rebuild the
// prepared index exactly when the candidate set changes.
const MENTION_BUILD_LIMIT = 100_000

const mentionsState = new WeakMap<object, { revision: unknown; session: Matcher.QuerySession }>()

function mentionsFromEntries(
  owner: object,
  revision: unknown,
  paths: readonly Matcher.PathEntry[],
  symbols: readonly Matcher.SymbolEntry[],
  input: { query: string; limit: number; offset: number; symbols: boolean },
): Matcher.QueryPage {
  let state = mentionsState.get(owner)
  if (!state || state.revision !== revision) {
    if (paths.length > MENTION_BUILD_LIMIT) {
      // oversized corpus without the byte-first store seam: fall back to
      // caller-provided ranking by returning an empty page (handler degrades)
      return { files: [], symbols: [], results: [], hasMore: false, total: 0 }
    }
    state = { revision, session: Matcher.createSession(Matcher.prepare({ paths, symbols })) }
    mentionsState.set(owner, state)
  }
  return state.session.query(input.query, { limit: input.limit, offset: input.offset, symbols: input.symbols })
}

export interface Interface {
  readonly find: (input: FileSystem.FindInput) => Effect.Effect<FileSystem.Entry[]>
  readonly glob: (input: FileSystem.GlobInput) => Effect.Effect<readonly FileSystem.Entry[]>
  readonly grep: (input: FileSystem.GrepInput) => Effect.Effect<readonly FileSystem.Match[]>
  /** Fuzzy mention search over paths (+symbols where the backend provides them). */
  readonly searchMentions: (input: {
    query: string
    limit: number
    offset: number
    symbols: boolean
  }) => Effect.Effect<Matcher.QueryPage>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/FileSystem/Search") {}

const DEBOUNCE_MS = 150

export const ripgrepLayer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const location = yield* Location.Service
    const ripgrep = yield* Ripgrep.Service
    const events = yield* EventV2.Service
    const scope = yield* Scope.Scope
    const config = yield* Config.Service
    const watcherIgnore = (yield* config.entries())
      .filter((entry): entry is Config.Document => entry.type === "document")
      .flatMap((entry) => entry.info.watcher?.ignore ?? [])
    const ignoreGlobs = workspaceIgnoreGlobs(watcherIgnore, location.directory)
    const isConfiguredIgnored = (relative: string) => watcherIgnoredPath(relative, ignoreGlobs)
    const known = new Set<string>()
    const directories = new Set<string>()
    const dirCounts = new Map<string, number>()
    const state = {
      files: [] as string[],
      directories: [] as string[],
      mentionRevision: 0,
    }
    let mentionPathsRevision = -1
    let mentionPathsCache: Matcher.PathEntry[] = []
    const mentionPaths = () => {
      if (mentionPathsRevision === state.mentionRevision) return mentionPathsCache
      const paths: Matcher.PathEntry[] = state.files.map((p) => ({ path: p, isDir: false }))
      for (const d of state.directories) {
        const trimmed = d.endsWith(path.sep) ? d.slice(0, -path.sep.length) : d
        paths.push({ path: trimmed, isDir: true })
      }
      mentionPathsCache = paths
      mentionPathsRevision = state.mentionRevision
      return paths
    }

    // Register a relative path (seed or watcher event) with its ancestor dirs, so
    // directories stay mentionable. Same dir derivation as the original seed walk:
    // path prefixes joined with "/", displayed with a trailing path.sep.
    const registerFile = (rel: string) => {
      if (isConfiguredIgnored(rel)) return
      if (known.has(rel)) return
      known.add(rel)
      state.files.push(rel)
      state.mentionRevision++
      const parts = rel.split("/")
      parts.slice(0, -1).forEach((_, index) => {
        const key = parts.slice(0, index + 1).join("/")
        const count = (dirCounts.get(key) ?? 0) + 1
        dirCounts.set(key, count)
        directories.add(key + path.sep)
      })
    }

    const unregisterFile = (rel: string) => {
      if (!known.delete(rel)) return false
      state.mentionRevision++
      const parts = rel.split("/")
      parts.slice(0, -1).forEach((_, index) => {
        const key = parts.slice(0, index + 1).join("/")
        const count = (dirCounts.get(key) ?? 1) - 1
        if (count <= 0) {
          dirCounts.delete(key)
          directories.delete(key + path.sep)
        } else {
          dirCounts.set(key, count)
        }
      })
      return true
    }

    // Watcher events carry absolute paths; skip anything outside the root, any
    // dot-segment (rg's --files skips hidden files/dirs, incl. .git — mirror that),
    // and event types for paths the rg seed would never list.
    const applyEvent = (file: string, event: "add" | "change" | "unlink") => {
      const rel = path.relative(location.directory, file).replaceAll("\\", "/")
      if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return false
      if (rel.split("/").some((segment) => segment === "" || segment.startsWith("."))) return false
      if (isConfiguredIgnored(rel)) return event === "unlink" ? unregisterFile(rel) : false
      if (event === "unlink") return unregisterFile(rel)
      registerFile(rel)
      return false
    }

    const seedOnDemand = ripgrep
      .find({
        cwd: location.directory,
        pattern: "*",
        ignore: ignoreGlobs,
        limit: location.vcs ? Number.MAX_SAFE_INTEGER : 100_000,
        onEntry: (entry) =>
          Effect.sync(() => {
            registerFile(entry.path)
          }),
      })
      .pipe(
        Effect.orDie,
        Effect.tap(() =>
          Effect.sync(() => {
            state.directories = Array.from(directories)
            // Directory visibility becomes queryable only after the seed walk
            // publishes this array; invalidate any snapshot built mid-seed.
            state.mentionRevision++
          }),
        ),
        Effect.asVoid,
      )

    // Custom watcher-ignore rules must use this ripgrep backend rather than the
    // generic persisted SearchIndex. Previously simply creating its location
    // service forked a whole-root rg scan that competed with HTTP/session work
    // even if nobody searched. Start only on an actual indexed find/mention.
    // Own the scan in the location scope, not the first request's lifetime.
    const seedSlot = yield* SynchronizedRef.make<Fiber.Fiber<void> | undefined>(undefined)
    const ensureSeed = Effect.gen(function* () {
      const producer = yield* SynchronizedRef.modifyEffect(seedSlot, (current) =>
        current
          ? Effect.succeed([current, current] as const)
          : Effect.gen(function* () {
              const started = yield* Effect.forkIn(seedOnDemand, scope)
              return [started, started] as const
            }),
      )
      const exit = yield* Fiber.await(producer)
      if (Exit.isFailure(exit)) {
        yield* SynchronizedRef.update(seedSlot, (current) => current === producer ? undefined : current)
      }
      return yield* Fiber.join(producer)
    })

    // Incremental freshness: consume file.watcher.updated events (location-filtered,
    // debounced batch, latest event per path wins) so the frozen rg snapshot stays
    // in sync with the filesystem — new/renamed/deleted/untracked files included.
    const queue = yield* Queue.dropping<{ file: string; event: "add" | "change" | "unlink" }>(1024)
    const unsubscribe = yield* events.listenLocation(
      Watcher.Event.Updated,
      { directory: location.directory, workspaceID: location.workspaceID },
      (event) =>
      Effect.gen(function* () {
        const data = event.data as { file: string; event: "add" | "change" | "unlink" }
        yield* Queue.offer(queue, data).pipe(Effect.ignore)
      }),
    )
    yield* Effect.addFinalizer(() => unsubscribe)

    yield* Effect.gen(function* () {
      while (true) {
        const first = yield* Queue.take(queue)
        const batch = new Map<string, "add" | "change" | "unlink">([[first.file, first.event]])
        yield* Effect.sleep(DEBOUNCE_MS)
        while (true) {
          const next = yield* Queue.poll(queue)
          if (Option.isNone(next)) break
          batch.set(next.value.file, next.value.event)
        }
        let removedFile = false
        for (const [file, event] of batch) removedFile = applyEvent(file, event) || removedFile
        // Preserve the original rg/watcher order, but compact at most once per
        // coalesced batch instead of splicing the entire path array per unlink.
        if (removedFile) state.files = state.files.filter((file) => known.has(file))
        state.directories = Array.from(directories)
      }
    }).pipe(Effect.forkScoped)

    return Service.of({
      glob: (input) =>
        Effect.gen(function* () {
          const target = path.resolve(location.directory, input.path ?? ".")
          const info = yield* fs.stat(target).pipe(Effect.orDie)
          const cwd = info.type === "File" ? path.dirname(target) : target
          return yield* ripgrep
            .glob({
              cwd,
              pattern: input.pattern,
              limit: input.limit ?? Number.MAX_SAFE_INTEGER,
            })
            .pipe(
              Effect.map((result) =>
                result.map((entry) =>
                  Entry.make({
                    ...entry,
                    path: RelativePath.make(path.relative(location.directory, path.resolve(cwd, entry.path))),
                  }),
                ),
              ),
              Effect.orDie,
            )
        }),
      grep: (input) =>
        Effect.gen(function* () {
          const target = path.resolve(location.directory, input.path ?? ".")
          const info = yield* fs.stat(target).pipe(Effect.orDie)
          const cwd = info.type === "File" ? path.dirname(target) : target
          return yield* ripgrep
            .grep({
              cwd,
              pattern: input.pattern,
              file: info.type === "File" ? path.basename(target) : undefined,
              include: input.include,
              limit: input.limit ?? Number.MAX_SAFE_INTEGER,
            })
            .pipe(
              Effect.map((result) =>
                result.map((match) =>
                  Match.make({
                    ...match,
                    entry: Entry.make({
                      ...match.entry,
                      path: RelativePath.make(path.relative(location.directory, path.resolve(cwd, match.entry.path))),
                    }),
                  }),
                ),
              ),
              Effect.orDie,
            )
        }),
      find: (input) =>
        Effect.gen(function* () {
          yield* ensureSeed
          const items =
            input.type === "file"
              ? state.files
              : input.type === "directory"
                ? state.directories
                : [...state.files, ...state.directories]
          return fuzzysort.go(input.query, items, { limit: input.limit ?? 50 }).map((item) => {
            const relative = item.target
            const type = relative.endsWith(path.sep) ? ("directory" as const) : ("file" as const)
            return Entry.make({
              path: RelativePath.make(relative),
              type,
            })
          })
        }),
      searchMentions: (input) =>
        Effect.gen(function* () {
          yield* ensureSeed
          const paths = mentionPaths()
          if (!input.symbols) {
            const page = searchFileMentionsFast(paths, input)
            if (paths.length >= 100_000) {
              yield* compareEverythingShadow({
                root: location.directory,
                query: input.query,
                count: Math.min(10_000, Math.max(512, input.limit + input.offset, (input.limit + input.offset) * 8)),
                native: page.results,
                corpus: paths,
                limit: input.limit,
                offset: input.offset,
                // Everything is discovery only. Intersect candidates with the
                // exact native snapshot so .gitignore/hidden/configured-ignore
                // semantics remain owned by the existing ripgrep backend.
                ignore: (relative) =>
                  isConfiguredIgnored(relative) ||
                  (!known.has(relative) && !directories.has(relative + path.sep)),
              }).pipe(
                Effect.flatMap((shadow) =>
                  shadow.measured
                    ? Effect.logDebug("everything mention shadow", {
                        corpus: paths.length,
                        queryLength: input.query.length,
                        limit: input.limit,
                        offset: input.offset,
                        candidateCount: shadow.candidateCount,
                        complete: shadow.complete,
                        requiredCount: shadow.requiredCount,
                        exhaustible: shadow.exhaustible,
                        providerMs: shadow.providerMs,
                        recall: shadow.recall,
                        orderedExact: shadow.orderedExact,
                        proofFloor: shadow.proofFloor,
                        omittedScoreUpperBound: shadow.omittedScoreUpperBound,
                        provenTopK: shadow.provenTopK,
                        missing: shadow.missing.slice(0, 8),
                      })
                    : Effect.logDebug("everything mention shadow skipped", {
                        corpus: paths.length,
                        queryLength: input.query.length,
                        reason: shadow.skippedReason,
                        unavailableReason: shadow.unavailableReason,
                        detail: shadow.detail,
                      }),
                ),
                Effect.ignore,
                Effect.forkDetach,
              )
            }
            return page
          }
          return mentionsFromEntries(state, state.mentionRevision, paths, [], input)
        }),
    })
  }),
)

export const fffLayer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const location = yield* Location.Service
    const result = yield* Effect.try({
      try: () =>
        Fff.create({
          basePath: location.directory,
          aiMode: true,
          disableMmapCache: true,
          disableContentIndexing: true,
        }),
      catch: (cause) => cause,
    }).pipe(
      Effect.catch((error) => Effect.logWarning("failed to initialize fff", { error }).pipe(Effect.as(undefined))),
    )
    if (!result?.ok) {
      if (result) yield* Effect.logWarning("failed to initialize fff", { error: result.error })
      return Service.of({
        find: () => Effect.succeed([]),
        glob: () => Effect.succeed([]),
        grep: () => Effect.succeed([]),
        searchMentions: () => Effect.succeed({ files: [], symbols: [], results: [], hasMore: false, total: 0 }),
      })
    }
    yield* Effect.addFinalizer(() => Effect.sync(() => result.value.destroy()).pipe(Effect.ignore))
    return Service.of({
      glob: (input) =>
        Effect.sync(() => {
          const prefix = input.path?.replaceAll("\\", "/").replace(/\/$/, "")
          const found = result.value.glob(prefix ? `${prefix}/${input.pattern}` : input.pattern, {
            pageIndex: 0,
            pageSize: input.limit,
          })
          if (!found.ok) throw found.error
          return found.value.items.map((item) =>
            Entry.make({
              path: RelativePath.make(item.relativePath.replaceAll("\\", "/")),
              type: "file",
            }),
          )
        }),
      grep: (input) =>
        Effect.sync(() => {
          const prefix = input.path?.replaceAll("\\", "/").replace(/\/$/, "")
          const found = result.value.grep(
            [prefix ? `${prefix}/**` : undefined, input.include, input.pattern]
              .filter((value) => value !== undefined)
              .join(" "),
            { mode: "regex", pageSize: input.limit, timeBudgetMs: 1_500 },
          )
          if (!found.ok) throw found.error
          return found.value.items.map((match) => {
            const bytes = Buffer.from(match.lineContent)
            return Match.make({
              entry: Entry.make({
                path: RelativePath.make(match.relativePath.replaceAll("\\", "/")),
                type: "file",
              }),
              line: match.lineNumber,
              offset: match.byteOffset,
              text: match.lineContent.length > 2_000 ? match.lineContent.slice(0, 2_000) + "..." : match.lineContent,
              submatches: match.matchRanges.map(([start, end]) => ({
                text: bytes.subarray(start, end).toString("utf8"),
                start,
                end,
              })),
            })
          })
        }),
      find: (input) =>
        Effect.sync(() => {
          const options = { pageIndex: 0, pageSize: input.limit ?? 50 }
          const items = (() => {
            if (input.type === "file") {
              const found = result.value.fileSearch(input.query.trim(), options)
              if (!found.ok) throw found.error
              return found.value.items.map((item, index) => ({
                path: item.relativePath,
                type: "file" as const,
                score: found.value.scores[index]?.total ?? 0,
              }))
            }
            if (input.type === "directory") {
              const found = result.value.directorySearch(input.query.trim(), options)
              if (!found.ok) throw found.error
              return found.value.items.map((item, index) => ({
                path: item.relativePath,
                type: "directory" as const,
                score: found.value.scores[index]?.total ?? 0,
              }))
            }
            const found = result.value.mixedSearch(input.query.trim(), options)
            if (!found.ok) throw found.error
            return found.value.items.map((item, index) => ({
              path: item.item.relativePath,
              type: item.type,
              score: found.value.scores[index]?.total ?? 0,
            }))
          })()
          return items
            .sort((a, b) => b.score - a.score || a.path.length - b.path.length)
            .map((item) => {
              const relative = item.path.replaceAll("\\", "/").replace(/\/$/, "")
              return Entry.make({
                path: RelativePath.make(relative + (item.type === "directory" ? path.sep : "")),
                type: item.type,
              })
            })
        }),
      searchMentions: (input) =>
        Effect.sync(() => {
          const options = { pageIndex: 0, pageSize: input.limit + input.offset }
          const found = result.value.mixedSearch(input.query.trim(), options)
          if (!found.ok) throw found.error
          const items = found.value.items
            .map((item, index) => ({
              path: item.item.relativePath.replaceAll("\\", "/").replace(/\/$/, "") + (item.type === "directory" ? "/" : ""),
              type: item.type,
              score: found.value.scores[index]?.total ?? 0,
            }))
            .sort((a, b) => b.score - a.score || a.path.length - b.path.length)
          const page = Math.max(0, input.offset)
          const window = items.slice(page, page + input.limit)
          const results: Matcher.UnifiedResult[] = window.map((item) => ({
            kind: "file" as const,
            path: item.path,
            type: item.type,
            score: item.score,
            positions: mentionPositions(item.path, input.query),
            baseOffset: item.path.lastIndexOf("/", item.path.length - 2) + 1,
          }))
          return {
            files: [],
            symbols: [],
            results,
            hasMore: page + window.length < items.length,
            total: items.length,
          }
        }),
    })
  }),
)

// highlight indices of the (single-token lowercased) query inside text,
// computed post-hoc for backends that rank without exposing positions
function mentionPositions(text: string, query: string): number[] | undefined {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter((t) => t.length > 0)
  if (tokens.length === 0) return undefined
  const lower = text.toLowerCase()
  const out: number[] = []
  for (const tok of tokens) {
    let from = 0
    for (const ch of tok) {
      const idx = lower.indexOf(ch, from)
      if (idx < 0) break
      out.push(idx)
      from = idx + 1
    }
  }
  if (out.length === 0) return undefined
  out.sort((a, b) => a - b)
  return [...new Set(out)]
}

const indexLayer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const index = yield* SearchIndex.Service
    const location = yield* Location.Service
    const fs = yield* FSUtil.Service
    const ripgrep = yield* Ripgrep.Service
    const config = yield* Config.Service
    return Service.of({
      glob: (input) =>
        Effect.gen(function* () {
          const target = path.resolve(location.directory, input.path ?? ".")
          const info = yield* fs.stat(target).pipe(Effect.orDie)
          const cwd = info.type === "File" ? path.dirname(target) : target
          return yield* ripgrep.glob({ cwd, pattern: input.pattern, limit: input.limit ?? Number.MAX_SAFE_INTEGER }).pipe(
            Effect.map((result) => result.map((entry) => FileSystem.Entry.make({ path: RelativePath.make(path.relative(location.directory, path.resolve(cwd, entry.path))), type: entry.type }))),
            Effect.orDie,
          ) as Effect.Effect<FileSystem.Entry[]>
        }),
      grep: (input) =>
        Effect.gen(function* () {
          const target = path.resolve(location.directory, input.path ?? ".")
          const info = yield* fs.stat(target).pipe(Effect.orDie)
          const cwd = info.type === "File" ? path.dirname(target) : target
          return yield* ripgrep.grep({ cwd, pattern: input.pattern, file: info.type === "File" ? path.basename(target) : undefined, include: input.include, limit: input.limit ?? Number.MAX_SAFE_INTEGER }).pipe(Effect.orDie)
        }),
      find: (input) =>
        Effect.gen(function* () {
          const snapshot = yield* (index.loadAll().pipe(Effect.orDie) as Effect.Effect<{ paths: SearchIndex.PathEntry[]; symbols: never[] }>)
          const targets = snapshot.paths
            .filter((entry) => input.type === undefined || (input.type === "directory") === entry.isDir)
            .map((entry) => (entry.isDir ? entry.path + path.sep : entry.path))
          return fuzzysort.go(input.query, targets, { limit: input.limit ?? 50 }).map((item) => {
            const relative = item.target
            const isDir = relative.endsWith(path.sep)
            return FileSystem.Entry.make({ path: RelativePath.make(relative), type: isDir ? "directory" : "file" })
          })
        }),
      searchMentions: (input) =>
        Effect.gen(function* () {
          const snapshot = yield* (index.loadAll().pipe(Effect.orDie) as Effect.Effect<{
            paths: SearchIndex.PathEntry[]
            symbols: Matcher.SymbolEntry[]
          }>)
          // Prompt Input V2 is file-only. Do not build the full trigram/prefix
          // matcher on its first keystroke: at 100k paths Matcher.prepare is
          // seconds of cold latency while a bounded scan is low-millisecond and
          // preserves the structural ranking users care about. Symbol-enabled
          // callers keep the richer prepared matcher/session.
          const page = input.symbols
            ? mentionsFromEntries(index, snapshot.paths, snapshot.paths, snapshot.symbols, input)
            : searchFileMentionsFast(snapshot.paths, input)
          if (!input.symbols && snapshot.paths.length >= 100_000) {
            const watcherIgnore = (yield* config.entries())
              .filter((entry): entry is Config.Document => entry.type === "document")
              .flatMap((entry) => entry.info.watcher?.ignore ?? [])
            if (watcherIgnore.length === 0) {
              let visiblePaths: Set<string> | undefined
              yield* compareEverythingShadow({
                root: location.directory,
                query: input.query,
                count: Math.min(10_000, Math.max(512, input.limit + input.offset, (input.limit + input.offset) * 8)),
                native: page.results,
                corpus: snapshot.paths,
                limit: input.limit,
                offset: input.offset,
                // Build this lazily inside detached shadow work. SearchIndex is
                // still the semantic owner; Everything may only propose rows
                // already present in the query-time authoritative snapshot.
                ignore: (relative) => {
                  visiblePaths ??= new Set(snapshot.paths.map((entry) => entry.path))
                  return !visiblePaths.has(relative)
                },
              }).pipe(
                Effect.flatMap((shadow) =>
                  shadow.measured
                    ? Effect.logDebug("everything mention shadow", {
                        corpus: snapshot.paths.length,
                        queryLength: input.query.length,
                        limit: input.limit,
                        offset: input.offset,
                        candidateCount: shadow.candidateCount,
                        complete: shadow.complete,
                        requiredCount: shadow.requiredCount,
                        exhaustible: shadow.exhaustible,
                        providerMs: shadow.providerMs,
                        recall: shadow.recall,
                        orderedExact: shadow.orderedExact,
                        proofFloor: shadow.proofFloor,
                        omittedScoreUpperBound: shadow.omittedScoreUpperBound,
                        provenTopK: shadow.provenTopK,
                        missing: shadow.missing.slice(0, 8),
                      })
                    : Effect.logDebug("everything mention shadow skipped", {
                        corpus: snapshot.paths.length,
                        queryLength: input.query.length,
                        reason: shadow.skippedReason,
                        unavailableReason: shadow.unavailableReason,
                        detail: shadow.detail,
                      }),
                ),
                Effect.ignore,
                Effect.forkDetach,
              )
            }
          }
          // Prompt Input V2 requests file-only results. Blend a bounded, live
          // mtime prior into those rows after lexical matching so ordinary saves
          // never force an expensive Matcher.prepare rebuild. This is O(K log K)
          // over the returned page (K <= API limit), with O(1) metadata lookups.
          if (input.symbols) return page
          return { ...page, results: rankFileMentionResults(page.results, index.fileMetadata) }
        }),
    })
  }),
)

// Path-derived store wiring: layerWith composes the chunk-store statically so
// its connection finalizer attaches to the consumer scope (unwrap here only
// defers the path derivation until Location is available).
const indexComposite = Layer.unwrap(
  Effect.gen(function* () {
    const location = yield* Location.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const root = yield* fs.realPath(location.directory).pipe(Effect.orDie)
    return indexLayer.pipe(Layer.provideMerge(SearchIndex.layerWith(ChunkStore.dbPathFor(root, global.data))))
  }),
)
const baseLayer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* Config.Service
    const watcherIgnore = (yield* config.entries())
      .filter((entry): entry is Config.Document => entry.type === "document")
      .flatMap((entry) => entry.info.watcher?.ignore ?? [])
    return searchBackend({
      disableFff: Flag.OPENCODE_DISABLE_FFF,
      available: Fff.available(),
      watcherIgnore,
    }) === "ripgrep"
      ? ripgrepLayer
      : fffLayer
  }),
)
const layer = Layer.unwrap(
  Effect.gen(function* () {
    if (!Flag.OPENCODE_SEARCH_INDEX) return baseLayer
    const config = yield* Config.Service
    const watcherIgnore = (yield* config.entries())
      .filter((entry): entry is Config.Document => entry.type === "document")
      .flatMap((entry) => entry.info.watcher?.ignore ?? [])
    // SearchIndex's materialized candidate set has its own ownership and does
    // not consume location watcher exclusions. Keep configured-ignore
    // workspaces on the ignore-aware per-location backend.
    return useSearchIndex({ enabled: true, watcherIgnore }) ? (indexComposite as unknown as typeof baseLayer) : baseLayer
  }),
)

export const locationLayer = layer

export const node = makeLocationNode({ service: Service, layer, deps: [FSUtil.node, Location.node, Ripgrep.node, EventV2.node, Global.node, Config.node] })
