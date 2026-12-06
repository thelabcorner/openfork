import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Effect, Layer, Context, Schema } from "effect"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Snapshot } from "@/snapshot"
import { Session } from "./session"
import { MessageV2 } from "./message-v2"
import { SessionID, MessageID } from "./schema"
import { Config } from "@/config/config"

function unquoteGitPath(input: string) {
  if (!input.startsWith('"')) return input
  if (!input.endsWith('"')) return input
  const body = input.slice(1, -1)
  const bytes: number[] = []

  for (let i = 0; i < body.length; i++) {
    const char = body[i]!
    if (char !== "\\") {
      bytes.push(char.charCodeAt(0))
      continue
    }

    const next = body[i + 1]
    if (!next) {
      bytes.push("\\".charCodeAt(0))
      continue
    }

    if (next >= "0" && next <= "7") {
      const chunk = body.slice(i + 1, i + 4)
      const match = chunk.match(/^[0-7]{1,3}/)
      if (!match) {
        bytes.push(next.charCodeAt(0))
        i++
        continue
      }
      bytes.push(parseInt(match[0], 8))
      i += match[0].length
      continue
    }

    const escaped =
      next === "n"
        ? "\n"
        : next === "r"
          ? "\r"
          : next === "t"
            ? "\t"
            : next === "b"
              ? "\b"
              : next === "f"
                ? "\f"
                : next === "v"
                  ? "\v"
                  : next === "\\" || next === '"'
                    ? next
                    : undefined

    bytes.push((escaped ?? next).charCodeAt(0))
    i++
  }

  return Buffer.from(bytes).toString()
}

export interface Interface {
  readonly summarize: (input: { sessionID: SessionID; messageID: MessageID }) => Effect.Effect<void>
  readonly diff: (input: { sessionID: SessionID; messageID?: MessageID }) => Effect.Effect<Snapshot.FileDiff[]>
  readonly computeDiff: (input: { messages: SessionV1.WithParts[] }) => Effect.Effect<Snapshot.FileDiff[]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionSummary") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const snapshot = yield* Snapshot.Service
    const events = yield* EventV2Bridge.Service
    const config = yield* Config.Service
    const database = yield* Database.Service

    const computeDiff = Effect.fn("SessionSummary.computeDiff")(function* (input: { messages: SessionV1.WithParts[] }) {
      const { from, to } = MessageV2.snapshotBounds((function* () {
        for (const item of input.messages) yield* item.parts
      })())
      if (from && to) return yield* snapshot.diffFull(from, to)
      return []
    })

    const settleTurn = Effect.fnUntraced(function* (input: {
      sessionID: SessionID
      messageID: MessageID
    }) {
      const { target, from, to } = yield* MessageV2.turnSnapshotEnvelope(input).pipe(
        Effect.provideService(Database.Service, database), Effect.orDie,
      )
      // Diff ownership follows the structural V1 turn parent, so a host-owned
      // synthetic role=user continuation may legitimately own an assistant
      // diff. This is not a human/user attribution check.
      if (!target) return
      const msgDiffs = from && to ? yield* snapshot.diffFull(from, to) : []
      target.summary = { ...target.summary, diffs: msgDiffs }
      yield* sessions.updateMessage(target)
    })

    const summarize = Effect.fn("SessionSummary.summarize")(function* (input: {
      sessionID: SessionID
      messageID: MessageID
    }) {
      yield* sessions.setSummary({
        sessionID: input.sessionID,
        summary: {
          additions: 0,
          deletions: 0,
          files: 0,
        },
      })
      yield* events.publish(Session.Event.Diff, { sessionID: input.sessionID, diff: [] })
      if ((yield* config.get()).snapshot === false) return
      yield* settleTurn(input)
    })

    const diff = Effect.fn("SessionSummary.diff")(function* (input: { sessionID: SessionID; messageID?: MessageID }) {
      if (!input.messageID) return []
      // The selected message ID is already known. Reading the entire history
      // on every diff inspector request hydrates unrelated tool/Part payloads.
      const message = yield* sessions.messageInfo({ sessionID: input.sessionID, messageID: input.messageID })
      if (!message || message.role !== "user") return []
      const stored = message.summary?.diffs ?? []
      // The summary projector is asynchronous. When the completed mutating
      // tool's immutable step boundaries are already durable but MessageUpdated
      // has not projected its diff, recover from the narrow V1 turn envelope
      // instead of exposing a transient (or permanently stale) empty diff.
      // Do not hydrate the whole Session history for this inspector request.
      let diffs = stored
      if (stored.length === 0) {
        const { from, to } = yield* MessageV2.turnSnapshotEnvelope({
          sessionID: input.sessionID,
          messageID: input.messageID,
        }).pipe(Effect.provideService(Database.Service, database), Effect.orDie)
        if (from && to && from !== to) diffs = yield* snapshot.diffFull(from, to)
      }
      return diffs.map((item) => {
        if (item.file === undefined) return item
        const file = unquoteGitPath(item.file)
        if (file === item.file) return item
        return { ...item, file }
      })
    })

    return Service.of({ summarize, diff, computeDiff })
  }),
)

export const DiffInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
})
export type DiffInput = Schema.Schema.Type<typeof DiffInput>

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [Session.node, Snapshot.node, EventV2Bridge.node, Config.node, Database.node],
})

export * as SessionSummary from "./summary"
