/**
 * Waiter side of the cross-process exact-turn completion fixture.
 *
 * Runs the real `makeLiveTurnCompletionSource` + `runTurnCompletionWait` against
 * a shared file-backed database opened by a different OS process. There is no
 * publish in this process, so the EventV2 local wake must stay cold; the waiter
 * can only learn about peer commits through the revision-gated reconciliation
 * with the production `DEFAULT_RECONCILE_MS` (250ms).
 *
 * Instrumentation is test-side only:
 * - counts EventV2 publishes performed by this process (must stay 0)
 * - counts local subscription wake callbacks (must stay 0; proves no local bus
 *   wake was mistaken for peer visibility)
 * - counts revision/eventsAfter calls and timestamps
 * - wraps the Drizzle query builder to record every `LIMIT` page size executed
 *   through the database reader used by the production source.
 */
import { Cause, Effect, Exit, Logger, Queue } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import {
  DEFAULT_RECONCILE_MS,
  makeLiveTurnCompletionSource,
  runTurnCompletionWait,
  TurnWaitCancelled,
  type TurnCompletionSource,
} from "../../src/oxp/session-turn-completion"

interface Input {
  readonly db: string
  readonly sessionID: string
  readonly parentMessageID: string
  readonly afterSeq: number
  readonly abortBefore?: boolean
}

const raw = process.argv[2]
if (raw === undefined || raw.length === 0) {
  process.stderr.write("missing waiter child input\n")
  process.exit(2)
}
const input = JSON.parse(raw) as Input

const PROTOCOL_PREFIX = "@@openfork-exact-waiter@@"

const emit = (payload: Record<string, unknown>) => {
  process.stdout.write(PROTOCOL_PREFIX + JSON.stringify(payload) + "\n")
}

const looksBusy = (text: string) =>
  /sqlite_busy|sqlite_busy_snapshot|database is locked|database table is locked/i.test(text)

const commands = (() => {
  const pending: string[] = []
  const waiters: Array<(line: string | null) => void> = []
  const decoder = new TextDecoder()
  let buffer = ""
  let closed = false
  const deliver = (line: string | null) => {
    const waiter = waiters.shift()
    if (waiter) waiter(line)
    else if (line !== null) pending.push(line)
  }
  void (async () => {
    const reader = Bun.stdin.stream().getReader()
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        if (value === undefined) continue
        buffer += decoder.decode(value, { stream: true })
        for (;;) {
          const index = buffer.indexOf("\n")
          if (index < 0) break
          const line = buffer.slice(0, index).trim()
          buffer = buffer.slice(index + 1)
          if (line.length > 0) deliver(line)
        }
      }
    } finally {
      closed = true
      for (const waiter of waiters.splice(0)) waiter(null)
    }
  })()
  return {
    next: () =>
      new Promise<string | null>((resolve) => {
        const queued = pending.shift()
        if (queued !== undefined) resolve(queued)
        else if (closed) resolve(null)
        else waiters.push(resolve)
      }),
  }
})()

const graph = AppNodeBuilder.build(
  LayerNode.group([Database.node, EventV2.node]),
  [[Database.node, Database.layerFromPath(input.db)]],
)

const scalar = (row: Record<string, unknown> | undefined) =>
  row === undefined ? undefined : Object.values(row)[0]

const terminalBuilderMethods = new Set<PropertyKey>(["all", "get", "run", "values", "execute", "then"])

const program = Effect.gen(function* () {
  const events = yield* EventV2.Service
  const database = yield* Database.Service

  const limitCalls: number[] = []
  const scans: Array<{
    after: number
    until: number
    rows: number
    pages: number
    pageSizes: number[]
    at: number
  }> = []
  const revisionLog: Array<{ at: number; revision: number }> = []
  let revisionCalls = 0
  let eventCalls = 0
  let wakeCount = 0
  let publishCalls = 0
  let subscribed = false
  let unsubscribed = false
  let unsubscribeCount = 0
  let initialScanEmitted = false

  const instrumentReadDb = (readDb: unknown): unknown => {
    const wrapBuilder = (builder: any): any =>
      new Proxy(builder, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target)
          if (typeof value !== "function") return value
          if (terminalBuilderMethods.has(prop)) return (...args: any[]) => value.apply(target, args)
          return (...args: any[]) => {
            if (prop === "limit" && typeof args[0] === "number") limitCalls.push(args[0])
            const result = value.apply(target, args)
            return result !== null && typeof result === "object" ? wrapBuilder(result) : result
          }
        },
      })
    return new Proxy(readDb as any, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target)
        if (prop === "select") return (...args: any[]) => wrapBuilder(value.apply(target, args))
        return typeof value === "function" ? value.bind(target) : value
      },
    })
  }

  const instrumentEvents = (source: EventV2.Interface): EventV2.Interface =>
    new Proxy(source, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target)
        if (prop === "publish")
          return (...args: any[]) => {
            publishCalls++
            return (value as any).apply(target, args)
          }
        return typeof value === "function" ? (value as any).bind(target) : value
      },
    })

  const instrumentedDatabase: Database.Interface = {
    ...database,
    readDb: instrumentReadDb(database.readDb) as Database.DatabaseShape,
  }
  const source = makeLiveTurnCompletionSource(instrumentEvents(events), instrumentedDatabase)

  const stats = () => ({
    pid: process.pid,
    revisionCalls,
    eventCalls,
    wakeCount,
    publishCalls,
    subscribed,
    unsubscribed,
    unsubscribeCount,
    scans: scans.slice(),
    revisionLog: revisionLog.slice(),
  })

  const wrappedSource: TurnCompletionSource = {
    revision: (sessionID) =>
      source.revision(sessionID).pipe(
        Effect.tap((revision) =>
          Effect.sync(() => {
            revisionCalls++
            revisionLog.push({ at: Date.now(), revision })
            if (revisionCalls === 1) {
              emit({ type: "enrolled", pid: process.pid, at: Date.now(), reconcileMs: DEFAULT_RECONCILE_MS })
            }
          }),
        ),
      ),
    eventsAfter: (sessionID, after, until) =>
      Effect.gen(function* () {
        eventCalls++
        const before = limitCalls.length
        const rows = yield* source.eventsAfter(sessionID, after, until)
        const pageSizes = limitCalls.slice(before)
        const scan = { after, until, rows: rows.length, pages: pageSizes.length, pageSizes, at: Date.now() }
        scans.push(scan)
        if (!initialScanEmitted) {
          initialScanEmitted = true
          emit({ type: "initial-scan", pid: process.pid, scan })
        }
        return rows
      }),
    subscribe: (sessionID, onWake) =>
      source.subscribe(sessionID, () => {
        wakeCount++
        onWake()
      }).pipe(
        Effect.map((unsubscribe) => {
          subscribed = true
          return Effect.sync(() => {
            unsubscribed = true
            unsubscribeCount++
          }).pipe(Effect.andThen(unsubscribe))
        }),
      ),
  }

  const journalMode = scalar(
    yield* database.db.get<Record<string, unknown>>("PRAGMA journal_mode").pipe(Effect.orDie),
  )
  const sqliteVersion = scalar(
    yield* database.db.get<Record<string, unknown>>("SELECT sqlite_version() AS version").pipe(Effect.orDie),
  )
  const busyTimeout = scalar(
    yield* database.db.get<Record<string, unknown>>("PRAGMA busy_timeout").pipe(Effect.orDie),
  )

  emit({
    type: "ready",
    role: "waiter",
    pid: process.pid,
    filename: database.filename,
    requestedDB: input.db,
    journalMode,
    sqliteVersion,
    busyTimeout,
    reconcileMs: DEFAULT_RECONCILE_MS,
  })

  const controller = new AbortController()
  if (input.abortBefore === true) controller.abort()

  const commandQueue = yield* Queue.unbounded<string | null>()
  yield* Effect.forkScoped(
    Effect.gen(function* () {
      for (;;) {
        const line = yield* Effect.promise(() => commands.next())
        if (line === null) {
          yield* Queue.offer(commandQueue, null)
          return
        }
        if (line === "abort") {
          controller.abort()
          continue
        }
        if (line === "snapshot") {
          emit({ type: "snapshot", pid: process.pid, at: Date.now(), stats: stats() })
          continue
        }
        yield* Queue.offer(commandQueue, line)
      }
    }),
  )

  const outcome = yield* Effect.exit(
    runTurnCompletionWait({
      source: wrappedSource,
      sessionID: input.sessionID,
      parentMessageID: input.parentMessageID,
      afterSeq: input.afterSeq,
      isPaused: Effect.succeed(false),
      signal: controller.signal,
    }),
  )

  if (Exit.isSuccess(outcome)) {
    emit({
      type: "completed",
      pid: process.pid,
      result: outcome.value,
      stats: stats(),
      completedAt: Date.now(),
    })
  } else {
    const cause = Cause.squash(outcome.cause)
    if (cause instanceof TurnWaitCancelled) {
      emit({
        type: "cancelled",
        pid: process.pid,
        messageID: cause.parentMessageID,
        reason: cause._tag,
        stats: stats(),
        cancelledAt: Date.now(),
      })
    } else {
      emit({
        type: "fatal",
        pid: process.pid,
        message: cause instanceof Error ? (cause.stack ?? cause.message) : String(cause),
        stats: stats(),
      })
      return
    }
  }

  for (;;) {
    const line = yield* Queue.take(commandQueue)
    if (line === null || line === "exit") break
    if (line === "snapshot") {
      emit({ type: "snapshot", pid: process.pid, at: Date.now(), stats: stats() })
      continue
    }
    emit({ type: "error", message: `unknown command: ${line}` })
  }
})

await Effect.runPromise(
  Effect.provideService(Effect.scoped(program.pipe(Effect.provide(graph))), Logger.LogToStderr, true),
).catch((cause: unknown) => {
  const error = cause instanceof Error ? cause : undefined
  const message = error?.message ?? String(cause)
  const stack = error?.stack
  const text = [message, stack].filter((part): part is string => part !== undefined && part.length > 0).join("\n")
  emit({ type: "fatal", message, stack, sqliteBusy: looksBusy(text) })
  process.exit(1)
})
process.exit(0)
