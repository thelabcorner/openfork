/**
 * Publisher side of the cross-process exact-turn completion fixture.
 *
 * Owns the only writer authority in the test: it creates the disposable
 * file-backed database, publishes the admission and the typed MessageUpdated
 * backlog, and later publishes the exact terminal assistant. Emits one JSON
 * object per stdout line and accepts newline-delimited commands on stdin.
 *
 * The parent test never opens the database. The waiter child is a distinct OS
 * process, so this process's EventV2 publish wake cannot reach the waiter;
 * completion must be discovered through the waiter's revision-gated
 * reconciliation.
 */
import { Effect, Logger } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { SessionV1 } from "@opencode-ai/schema/session-v1"
import { Session } from "@opencode-ai/schema/session"
import { Provider } from "@opencode-ai/schema/provider"
import { Model } from "@opencode-ai/schema/model"

interface Input {
  readonly db: string
}

const raw = process.argv[2]
if (raw === undefined || raw.length === 0) {
  process.stderr.write("missing publisher child input\n")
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

const sessionID = Session.ID.create()
const admitted = SessionV1.MessageID.ascending("msg_admitted")
const exact = SessionV1.MessageID.ascending("msg_exact")
const exactError = SessionV1.MessageID.ascending("msg_exact_error")
const after = SessionV1.MessageID.ascending("msg_after_unrelated")

const user = (id: SessionV1.MessageID) =>
  SessionV1.User.make({
    id,
    sessionID,
    role: "user",
    time: { created: 1 },
    agent: "build",
    model: { modelID: Model.ID.make("model"), providerID: Provider.ID.make("provider") },
  })

const assistant = (
  id: SessionV1.MessageID,
  parentID: SessionV1.MessageID,
  completed?: number,
  error?: NonNullable<ReturnType<typeof SessionV1.Assistant.make>>["error"],
) =>
  SessionV1.Assistant.make({
    id,
    sessionID,
    role: "assistant",
    time: { created: 2, ...(completed === undefined ? {} : { completed }) },
    parentID,
    modelID: Model.ID.make("model"),
    providerID: Provider.ID.make("provider"),
    mode: "build",
    agent: "build",
    path: { cwd: "/project", root: "/project" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    ...(error === undefined ? {} : { error }),
  })

const scalar = (row: Record<string, unknown> | undefined) =>
  row === undefined ? undefined : Object.values(row)[0]

const program = Effect.gen(function* () {
  const events = yield* EventV2.Service
  const database = yield* Database.Service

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
    role: "publisher",
    pid: process.pid,
    filename: database.filename,
    requestedDB: input.db,
    journalMode,
    sqliteVersion,
    busyTimeout,
    sessionID: String(sessionID),
    parentMessageID: String(admitted),
  })

  let rollback: Effect.Effect<void> | undefined

  const publish = (info: any, label: string) =>
    Effect.gen(function* () {
      const published = yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info })
      if (published.durable === undefined) throw new Error(`publication lost durable seq for ${label}`)
      return published.durable.seq
    })

  for (;;) {
    const line = yield* Effect.promise(() => commands.next())
    if (line === null || line === "exit") break

    if (line.startsWith("admission")) {
      const seq = yield* publish(user(admitted), "admission")
      const journalAfter = scalar(
        yield* database.db.get<Record<string, unknown>>("PRAGMA journal_mode").pipe(Effect.orDie),
      )
      emit({ type: "admission", seq, journalMode: journalAfter })
      continue
    }

    if (line.startsWith("noise")) {
      const count = Number(line.split(/\s+/)[1] ?? "0")
      if (!Number.isSafeInteger(count) || count <= 0) {
        emit({ type: "error", message: `invalid noise count: ${line}` })
        continue
      }
      let firstSeq: number | undefined
      let lastSeq: number | undefined
      let incompleteMatching = 0
      let unrelatedCompleted = 0
      for (let index = 0; index < count; index++) {
        const bucket = index % 100
        let info: any
        let label: string
        if (bucket < 90) {
          info = user(SessionV1.MessageID.ascending(`msg_filler_${index}`))
          label = "filler-user"
        } else if (bucket < 98) {
          info = assistant(
            SessionV1.MessageID.ascending(`msg_unrelated_${index}`),
            SessionV1.MessageID.ascending(`msg_unrelated_parent_${index}`),
            3,
          )
          unrelatedCompleted++
          label = "unrelated-completed"
        } else {
          // Same admitted parent but deliberately not terminal yet. A waiter
          // that treats any assistant child as completion fails this backlog.
          info = assistant(SessionV1.MessageID.ascending(`msg_incomplete_${index}`), admitted)
          incompleteMatching++
          label = "matching-incomplete"
        }
        const seq = yield* publish(info, label)
        firstSeq ??= seq
        lastSeq = seq
      }
      emit({
        type: "noise",
        count,
        firstSeq,
        lastSeq,
        incompleteMatching,
        unrelatedCompleted,
      })
      continue
    }

    if (line === "special") {
      // Matching parent but provider role user: never an assistant terminal.
      const userSeq = yield* publish(user(SessionV1.MessageID.ascending("msg_matching_user")), "matching-user")
      // Unrelated turn that is terminal but has the wrong parent.
      const unrelatedSeq = yield* publish(
        assistant(SessionV1.MessageID.ascending("msg_other_generation"), SessionV1.MessageID.ascending("msg_other_parent"), 3),
        "other-generation",
      )
      emit({ type: "special", userSeq, unrelatedSeq })
      continue
    }

    if (line === "terminal") {
      const seq = yield* publish(assistant(exact, admitted, 3), "exact-completed")
      emit({ type: "terminal", terminal: "completed", messageID: String(exact), seq, publishedAt: Date.now() })
      continue
    }

    if (line === "terminal-error") {
      const seq = yield* publish(
        assistant(exactError, admitted, undefined, { name: "MessageAbortedError", data: { message: "Interrupted" } }),
        "exact-error",
      )
      emit({
        type: "terminal",
        terminal: "error",
        messageID: String(exactError),
        seq,
        publishedAt: Date.now(),
      })
      continue
    }

    if (line === "after") {
      const seq = yield* publish(
        assistant(after, SessionV1.MessageID.ascending("msg_other_parent"), 3),
        "after-unrelated",
      )
      emit({ type: "after", messageID: String(after), seq, publishedAt: Date.now() })
      continue
    }

    if (line.startsWith("delayed-after")) {
      const delayMs = Number(line.split(/\s+/)[1] ?? "500")
      yield* Effect.sleep(`${Math.max(0, delayMs)} millis`)
      const id = SessionV1.MessageID.ascending(`msg_delayed_${Date.now()}`)
      const seq = yield* publish(assistant(id, SessionV1.MessageID.ascending("msg_other_parent"), 3), "delayed-after")
      emit({ type: "delayed-after", messageID: String(id), seq, publishedAt: Date.now() })
      continue
    }

    if (line === "hold-lock") {
      if (rollback !== undefined) {
        emit({ type: "error", message: "write lock already held" })
        continue
      }
      if (database.controlDb === undefined) {
        emit({ type: "error", message: "controlDb unavailable" })
        continue
      }
      const control = yield* database.controlDb()
      yield* control.run("BEGIN IMMEDIATE").pipe(Effect.orDie)
      rollback = control.run("ROLLBACK").pipe(Effect.orDie)
      emit({ type: "lock-held", pid: process.pid, at: Date.now() })
      continue
    }

    if (line === "release-lock") {
      const release = rollback
      if (release === undefined) {
        emit({ type: "error", message: "no write lock held" })
        continue
      }
      yield* release
      rollback = undefined
      emit({ type: "lock-released", pid: process.pid, at: Date.now() })
      continue
    }

    emit({ type: "error", message: `unknown command: ${line}` })
  }

  if (rollback !== undefined) yield* rollback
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
