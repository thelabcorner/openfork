/**
 * Bootstrap-free durable Memory reader (Tier 1).
 *
 * OXP and other Exchange clients have already established their own authority.
 * A memory read needs only project identity, the durable DB, and the Memory
 * service; it must not load an Instance or execute workspace plugins.
 *
 * Share the process-global memoMap with AppRuntime so Database/Memory retain
 * their singleton ownership instead of competing over a second SQLite handle.
 */
import { Effect, ManagedRuntime } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { memoMap } from "@opencode-ai/core/effect/memo-map"
import { Memory } from "@opencode-ai/core/memory"
import { MemorySchema } from "@opencode-ai/core/memory/schema"
import { ProjectV2 } from "@opencode-ai/core/project"
import { Database, type DatabaseShape } from "@opencode-ai/core/database/database"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { WorkspaceContext } from "@/control-plane/workspace-context"
import { ExchangeMemory } from "./memory"
import { ExchangeMemorySession } from "./memory-session"

const createRuntime = () =>
  ManagedRuntime.make(AppNodeBuilder.build(LayerNode.group([Memory.node, ProjectV2.node, Database.node])), { memoMap })
type ReaderRuntime = ReturnType<typeof createRuntime>

// OXP and AppRuntime can deactivate/reactivate the Tier-1 reader in one
// process. A disposed ManagedRuntime is terminal; own one generation at a
// time, and prevent new leases while the former generation is closing.
let runtime: ReaderRuntime | undefined
let closing: Promise<void> | undefined
let inFlight = 0
const idleWaiters = new Set<() => void>()

async function lease(): Promise<ReaderRuntime> {
  while (closing) await closing
  const current = runtime ?? (runtime = createRuntime())
  inFlight++
  return current
}

function release() {
  inFlight--
  if (inFlight === 0) {
    for (const resolve of idleWaiters) resolve()
    idleWaiters.clear()
  }
}

/** Quiesce and close only the current generation. Later authorized reads
 * acquire a fresh owner, never the permanently disposed former instance. */
export async function dispose(): Promise<void> {
  if (closing) return closing
  const previous = runtime
  runtime = undefined
  const task = (async () => {
    if (inFlight > 0) await new Promise<void>((resolve) => idleWaiters.add(resolve))
    if (previous) await previous.dispose()
  })()
  closing = task
  try {
    await task
  } finally {
    if (closing === task) closing = undefined
  }
}

export async function execute(
  input: ExchangeMemory.Input,
  context: ExchangeMemory.RuntimeContext,
): Promise<ExchangeMemory.Result> {
  const result = await (async () => {
    const owner = await lease()
    try {
      return await owner.runPromise(
        Effect.gen(function* () {
          const started = performance.now()
          const project = yield* ProjectV2.Service
          const resolved = yield* project.resolve(AbsolutePath.make(context.rootPath))
          const resolvedAt = performance.now()

          // V1 owns legacy ID migration. A stale cached repo identity must go
          // through its canonical path rather than silently returning no memories.
          if (resolved.previous && resolved.previous !== resolved.id) {
            return { kind: "legacy" as const }
          }

          const memory = yield* Memory.Service
          const { scanDb, withScanDb } = yield* Database.Service
          const readSearch =
            withScanDb ??
            (<A, E, R>(run: (reader: DatabaseShape) => Effect.Effect<A, E, R>) => Effect.flatMap(scanDb(), run))
          const scope = MemorySchema.Context.make({
            projectID: resolved.id,
            workspaceID: WorkspaceContext.workspaceID ?? null,
          })
          const data = yield* ExchangeMemory.execute(
            memory,
            scope,
            input,
            {
              // A durable read must never enqueue background access-counter writes.
              trackAccess: false,
              discoverySurface: context.discoverySurface,
              sessionSearchStatus: context.sessionSearchAuthorized ? undefined : "not_authorized",
              ...(context.sessionSearchAuthorized
                ? {
                    searchSessions: (query: string, limit: number, ranking: "recent" | "relevance") =>
                      readSearch((reader) =>
                        ExchangeMemorySession.search(reader, {
                          query,
                          limit,
                          ranking,
                          directoryPrefixes: [context.rootPath],
                        }),
                      ),
                  }
                : {}),
            },
            context.signal,
          )
          return {
            kind: "result" as const,
            data: {
              ...data,
              metadata: {
                ...data.metadata,
                runtimeTimingMs: {
                  identity: Math.round(resolvedAt - started),
                  operation: Math.round(performance.now() - resolvedAt),
                },
              },
            },
          }
        }),
        context.signal ? { signal: context.signal } : undefined,
      )
    } finally {
      release()
    }
  })()

  if (result.kind === "result") return result.data
  // Read-only fallback on genuine identity drift. This is not a general
  // fallback on empty results, which would reintroduce the bootstrap cost.
  return Effect.runPromise(
    ExchangeMemory.executeRuntimeLegacy(input, context),
    context.signal ? { signal: context.signal } : undefined,
  )
}
