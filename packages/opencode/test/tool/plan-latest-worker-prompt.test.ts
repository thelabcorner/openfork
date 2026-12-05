import { describe, expect } from "bun:test"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { MessageTable, PartTable } from "@opencode-ai/core/session/sql"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionTurnProvenance } from "@opencode-ai/core/v1/session-turn-provenance"
import { Effect, Option } from "effect"
import { Session as SessionNs } from "@/session/session"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, type SessionID } from "../../src/session/schema"
import { latestModeledWorkerPrompt } from "../../src/tool/plan"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([SessionNs.node, MessageV2.node, SessionProjector.node])))

const ref = {
  providerID: ProviderV2.ID.make("test"),
  modelID: ModelV2.ID.make("test-model"),
}

type TurnInput = {
  readonly sessionID: SessionID
  readonly created: number
  readonly provenance?: SessionV1.UserTurnProvenance
  readonly model?: SessionV1.User["model"]
  readonly text?: string
  readonly synthetic?: boolean
  readonly compaction?: boolean
}

const addTurn = Effect.fn("Test.addTurn")(function* (input: TurnInput) {
  const session = yield* SessionNs.Service
  const id = MessageID.ascending()
  yield* session.updateMessage({
    id,
    sessionID: input.sessionID,
    role: "user",
    time: { created: input.created },
    agent: "build",
    model: input.model ?? ref,
    ...(input.provenance ? { provenance: input.provenance } : {}),
  } satisfies SessionV1.User)
  yield* session.updatePart(
    input.compaction
      ? {
          id: PartID.ascending(),
          messageID: id,
          sessionID: input.sessionID,
          type: "compaction",
          auto: false,
        }
      : {
          id: PartID.ascending(),
          messageID: id,
          sessionID: input.sessionID,
          type: "text",
          text: input.text ?? "prompt",
          ...(input.synthetic ? { synthetic: true } : {}),
        },
  )
  return id
})

const fullHistoryLatest = Effect.fn("Test.fullHistoryLatest")(function* (sessionID: SessionID) {
  const session = yield* SessionNs.Service
  const messages = yield* session.messages({ sessionID })
  return messages.findLast(
    (item) => SessionTurnProvenance.isWorkerPromptTurn(item) && item.info.role === "user" && !!item.info.model,
  )?.info.id
})

/** Persist a pre-model-field legacy row exactly as an old database would hold it. */
const insertLegacyModelless = Effect.fn("Test.insertLegacyModelless")(function* (
  sessionID: SessionID,
  created: number,
  text: string,
) {
  const session = yield* SessionNs.Service
  const database = yield* Database.Service
  const id = MessageID.ascending()
  yield* database.db
    .insert(MessageTable)
    .values({
      id,
      session_id: sessionID,
      time_created: created,
      data: {
        role: "user",
        time: { created },
        agent: "build",
        provenance: SessionTurnProvenance.user(SessionTurnProvenance.Source.Prompt),
      } as unknown as (typeof MessageTable.$inferInsert)["data"],
    })
    .run()
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: id,
    sessionID,
    type: "text",
    text,
  })
  return id
})

const selectedID = (sessionID: SessionID) =>
  Effect.gen(function* () {
    const session = yield* SessionNs.Service
    // The Pick shape is the whole point: the selector can only reach the
    // owner's bounded newest-first search, never Session.messages.
    const bounded: Pick<SessionNs.Interface, "findMessage"> = { findMessage: session.findMessage }
    const picked = yield* latestModeledWorkerPrompt(bounded, sessionID)
    return Option.isSome(picked) ? picked.value.info.id : undefined
  })

const withSession = <A, E, R>(fn: (sessionID: SessionID) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const created = yield* session.create({})
      return { session, sessionID: created.id }
    }),
    (input) => fn(input.sessionID),
    (input) => input.session.remove(input.sessionID).pipe(Effect.ignore),
  )

describe("plan latest modeled worker prompt", () => {
  it.instance("selects the newest eligible worker prompt exactly like full-history findLast", () =>
    withSession((sessionID) =>
      Effect.gen(function* () {
        const base = 1_700_000_000_000
        const legacyHuman = yield* addTurn({ sessionID, created: base + 1, text: "legacy human question" })
        const userPrompt = yield* addTurn({
          sessionID,
          created: base + 2,
          text: "explicit human question",
          provenance: SessionTurnProvenance.user(SessionTurnProvenance.Source.Prompt),
        })
        const hostPrompt = yield* addTurn({
          sessionID,
          created: base + 3,
          text: "host-admitted worker prompt",
          synthetic: true,
          provenance: SessionTurnProvenance.host(SessionTurnProvenance.Source.HostPrompt),
        })
        const planApproval = yield* addTurn({
          sessionID,
          created: base + 4,
          text: "plan approved",
          synthetic: true,
          provenance: SessionTurnProvenance.user(SessionTurnProvenance.Source.PlanApproval),
        })
        const goalContinuation = yield* addTurn({
          sessionID,
          created: base + 5,
          text: "continue the goal",
          synthetic: true,
          provenance: SessionTurnProvenance.host(SessionTurnProvenance.Source.GoalContinuation, {
            sourceMessageID: userPrompt,
          }),
        })
        const compaction = yield* addTurn({
          sessionID,
          created: base + 6,
          compaction: true,
          provenance: SessionTurnProvenance.host(SessionTurnProvenance.Source.Compaction, {
            sourceMessageID: userPrompt,
          }),
        })
        // Legacy persistence compatibility: ownership must come from parts, not
        // from the provider role. Synthetic-only and the legacy shell sentinel
        // are host-owned and therefore not worker prompts.
        const legacySynthetic = yield* addTurn({
          sessionID,
          created: base + 7,
          text: "synthetic host continuation",
          synthetic: true,
        })
        const legacyShell = yield* addTurn({
          sessionID,
          created: base + 8,
          text: "The following tool was executed by the user",
          synthetic: true,
        })
        const historical = yield* addTurn({
          sessionID,
          created: base + 9,
          text: "historical imported prompt",
          provenance: {
            ...SessionTurnProvenance.user(SessionTurnProvenance.Source.Prompt),
            lifetime: "historical",
          },
        })

        expect(yield* selectedID(sessionID)).toBe(hostPrompt)
        expect(yield* fullHistoryLatest(sessionID)).toBe(hostPrompt)

        // Selection is not inferred from position or role alone: the expected
        // newer excluded turns are all present in the durable timeline.
        expect(
          [legacyHuman, planApproval, goalContinuation, compaction, legacySynthetic, legacyShell, historical].every(
            (id) => id !== hostPrompt,
          ),
        ).toBe(true)
      }),
    ),
  )

  it.instance("skips the newest worker prompt when it has no provider model", () =>
    withSession((sessionID) =>
      Effect.gen(function* () {
        const base = 1_700_000_100_000
        const modeled = yield* addTurn({
          sessionID,
          created: base + 1,
          text: "modeled human question",
          provenance: SessionTurnProvenance.user(SessionTurnProvenance.Source.Prompt),
        })
        yield* insertLegacyModelless(sessionID, base + 2, "legacy row without a model")

        expect(yield* selectedID(sessionID)).toBe(modeled)
        expect(yield* fullHistoryLatest(sessionID)).toBe(modeled)
      }),
    ),
  )

  it.instance("returns none for an empty session and agrees with full-history findLast", () =>
    withSession((sessionID) =>
      Effect.gen(function* () {
        expect(yield* selectedID(sessionID)).toBeUndefined()
        expect(yield* fullHistoryLatest(sessionID)).toBeUndefined()
      }),
    ),
  )
})

const seedHistory = Effect.fn("Test.seedHistory")(function* (
  sessionID: SessionID,
  count: number,
  prefix: string,
) {
  const database = yield* Database.Service
  const base = 1_690_000_000_000
  const messages: (typeof MessageTable.$inferInsert)[] = []
  const parts: (typeof PartTable.$inferInsert)[] = []
  for (let index = 0; index < count; index++) {
    const id = MessageID.make(`msg_${prefix}_${String(index).padStart(8, "0")}`)
    const createdAt = base + index
    messages.push({
      id,
      session_id: sessionID,
      time_created: createdAt,
      data: {
        role: "user",
        time: { created: createdAt },
        agent: "build",
        model: ref,
        provenance: SessionTurnProvenance.user(SessionTurnProvenance.Source.Prompt),
      } as unknown as (typeof MessageTable.$inferInsert)["data"],
    })
    parts.push({
      id: PartID.make(`prt_${prefix}_${String(index).padStart(8, "0")}`),
      message_id: id,
      session_id: sessionID,
      time_created: createdAt,
      data: { type: "text", text: `prompt ${index}` } as unknown as (typeof PartTable.$inferInsert)["data"],
    })
  }
  for (let offset = 0; offset < count; offset += 500) {
    const messageBatch = messages.slice(offset, offset + 500)
    const partBatch = parts.slice(offset, offset + 500)
    yield* database.db.transaction((tx) =>
      Effect.gen(function* () {
        yield* tx.insert(MessageTable).values(messageBatch).run()
        yield* tx.insert(PartTable).values(partBatch).run()
      }),
    )
  }
  return { sessionID, newest: messages.at(-1)!.id as MessageID }
})
const measure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const started = performance.now()
    const value = yield* effect
    return { value, ms: performance.now() - started }
  })

/**
 * Disposable 5k/20k before/after harness. It is a measurement, not an installed
 * p95 claim: the newest worker prompt is deliberately at the head, so the
 * bounded path reads one page while the old path hydrates the full timeline.
 */
describe("bounded latest worker prompt read", () => {
  it.instance(
    "5k/20k: full-history hydration versus one newest-first page",
    () =>
      Effect.gen(function* () {
        const session = yield* SessionNs.Service
        for (const count of [5_000, 20_000]) {
          const created = yield* session.create({})
          const sessionID = created.id
          try {
            const prefix = crypto.randomUUID().replaceAll("-", "").slice(0, 12)
            const seeded = yield* seedHistory(sessionID, count, prefix)

            const full = yield* measure(session.messages({ sessionID }))
            expect(full.value.length).toBe(count)

            const firstPage = yield* MessageV2.historyPage({ sessionID, limit: 50 })
            expect(firstPage.items.length).toBe(50)
            expect(firstPage.more).toBe(true)

            const bounded = yield* measure(selectedID(sessionID))
            expect(bounded.value).toBe(seeded.newest)

            const noMatch = yield* measure(
              session.findMessage(sessionID, () => false).pipe(Effect.map(Option.isNone)),
            )
            expect(noMatch.value).toBe(true)

            yield* Effect.sync(() =>
              console.log(
                JSON.stringify({
                  messages: count,
                  fullHistoryHydrated: full.value.length,
                  fullHistoryMs: Number(full.ms.toFixed(1)),
                  boundedPageItems: firstPage.items.length,
                  boundedMs: Number(bounded.ms.toFixed(1)),
                  noMatchFullScanMs: Number(noMatch.ms.toFixed(1)),
                }),
              ),
            )
          } finally {
            yield* session.remove(sessionID).pipe(Effect.ignore)
          }
        }
      }),
    120_000,
  )
})
