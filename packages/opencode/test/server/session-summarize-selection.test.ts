import { describe, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionTurnProvenance } from "@opencode-ai/core/v1/session-turn-provenance"
import { Effect, Option } from "effect"
import { Session as SessionNs } from "@/session/session"
import { SessionRevert } from "../../src/session/revert"
import { MessageID, PartID, type SessionID } from "../../src/session/schema"
import { findLatestWorkerPrompt } from "../../src/server/routes/instance/httpapi/handlers/session"
import { Snapshot } from "../../src/snapshot"
import { testEffect } from "../lib/effect"

const it = testEffect(
  LayerNode.compile(
    LayerNode.group([SessionNs.node, SessionRevert.node, Snapshot.node, SessionProjector.node, CrossSpawnSpawner.node]),
  ),
)

const ref = {
  providerID: ProviderV2.ID.make("test"),
  modelID: ModelV2.ID.make("test-model"),
}

type TurnInput = {
  readonly sessionID: SessionID
  readonly created: number
  readonly provenance?: SessionV1.UserTurnProvenance
  readonly text?: string
  readonly synthetic?: boolean
  readonly compaction?: boolean
}

const addTurn = Effect.fn("Test.summarize.addTurn")(function* (input: TurnInput) {
  const session = yield* SessionNs.Service
  const id = MessageID.ascending()
  yield* session.updateMessage({
    id,
    sessionID: input.sessionID,
    role: "user",
    time: { created: input.created },
    agent: "build",
    model: ref,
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

const addAssistant = Effect.fn("Test.summarize.addAssistant")(function* (
  sessionID: SessionID,
  parentID: MessageID,
  created: number,
) {
  const session = yield* SessionNs.Service
  const id = MessageID.ascending()
  yield* session.updateMessage({
    id,
    sessionID,
    role: "assistant",
    mode: "build",
    agent: "build",
    path: { cwd: "/", root: "/" },
    cost: 0,
    tokens: { output: 0, input: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: ref.modelID,
    providerID: ref.providerID,
    parentID,
    time: { created },
    finish: "end_turn",
  })
  return id
})

const fullHistoryLatest = Effect.fn("Test.summarize.fullHistoryLatest")(function* (sessionID: SessionID) {
  const session = yield* SessionNs.Service
  const messages = yield* session.messages({ sessionID })
  return messages.findLast(SessionTurnProvenance.isWorkerPromptTurn)?.info.id
})

const compactAnchor = (sessionID: SessionID) =>
  Effect.gen(function* () {
    const session = yield* SessionNs.Service
    // Production summarize passes the service itself; this Pick makes it
    // impossible for the selector to perform a full-timeline read.
    const bounded: Pick<SessionNs.Interface, "findMessage"> = { findMessage: session.findMessage }
    const picked = yield* findLatestWorkerPrompt(bounded, sessionID)
    return Option.isSome(picked) && picked.value.info.role === "user" ? picked.value.info.id : undefined
  })

const withSession = <A, E, R>(fn: (input: { session: SessionNs.Interface; sessionID: SessionID }) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const created = yield* session.create({})
      return { session, sessionID: created.id }
    }),
    fn,
    (input) => input.session.remove(input.sessionID).pipe(Effect.ignore),
  )

describe("manual summarize latest worker prompt", () => {
  it.instance("selects the human host-admitted worker root, not newer derived turns", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const base = 1_700_001_000_000
        yield* addTurn({
          sessionID,
          created: base + 1,
          text: "human worker prompt",
          provenance: SessionTurnProvenance.user(SessionTurnProvenance.Source.Prompt),
        })
        const hostPrompt = yield* addTurn({
          sessionID,
          created: base + 2,
          text: "host-admitted worker prompt",
          synthetic: true,
          provenance: SessionTurnProvenance.host(SessionTurnProvenance.Source.HostPrompt),
        })
        yield* addTurn({
          sessionID,
          created: base + 3,
          text: "plan approval is not a new worker root",
          synthetic: true,
          provenance: SessionTurnProvenance.user(SessionTurnProvenance.Source.PlanApproval),
        })
        yield* addTurn({
          sessionID,
          created: base + 4,
          text: "goal continuation keeps its causal parent",
          synthetic: true,
          provenance: SessionTurnProvenance.host(SessionTurnProvenance.Source.GoalContinuation, {
            sourceMessageID: hostPrompt,
          }),
        })

        expect(yield* compactAnchor(sessionID)).toBe(hostPrompt)
        expect(yield* fullHistoryLatest(sessionID)).toBe(hostPrompt)
      }),
    ),
  )

  it.instance("anchors manual compaction on the latest worker prompt before a compaction turn", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const base = 1_700_001_100_000
        const human = yield* addTurn({
          sessionID,
          created: base + 1,
          text: "the prompt that authorized this work",
          provenance: SessionTurnProvenance.user(SessionTurnProvenance.Source.Prompt),
        })
        yield* addTurn({
          sessionID,
          created: base + 2,
          compaction: true,
          provenance: SessionTurnProvenance.host(SessionTurnProvenance.Source.Compaction, {
            sourceMessageID: human,
          }),
        })
        yield* addTurn({
          sessionID,
          created: base + 3,
          text: "compaction replay is host-derived",
          synthetic: true,
          provenance: SessionTurnProvenance.host(SessionTurnProvenance.Source.CompactionReplay, {
            sourceMessageID: human,
          }),
        })

        expect(yield* compactAnchor(sessionID)).toBe(human)
        expect(yield* fullHistoryLatest(sessionID)).toBe(human)
      }),
    ),
  )

  it.instance("returns none for a session with no worker prompt", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        expect(yield* compactAnchor(sessionID)).toBeUndefined()
        expect(yield* fullHistoryLatest(sessionID)).toBeUndefined()

        yield* addTurn({
          sessionID,
          created: 1_700_001_200_000,
          text: "synthetic-only host continuation",
          synthetic: true,
        })
        expect(yield* compactAnchor(sessionID)).toBeUndefined()
        expect(yield* fullHistoryLatest(sessionID)).toBeUndefined()
      }),
    ),
  )

  it.instance("selects after revert cleanup removes newer worker prompts", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const revert = yield* SessionRevert.Service
        const base = 1_700_001_300_000
        const first = yield* addTurn({
          sessionID,
          created: base + 1,
          text: "first human prompt",
          provenance: SessionTurnProvenance.user(SessionTurnProvenance.Source.Prompt),
        })
        yield* addAssistant(sessionID, first, base + 2)
        const second = yield* addTurn({
          sessionID,
          created: base + 3,
          text: "second human prompt",
          provenance: SessionTurnProvenance.user(SessionTurnProvenance.Source.Prompt),
        })
        yield* addAssistant(sessionID, second, base + 4)

        // Before cleanup the reverted turn is still durable and remains the
        // latest eligible worker prompt.
        expect(yield* compactAnchor(sessionID)).toBe(second)

        const reverted = yield* revert.revert({ sessionID, messageID: second })
        yield* revert.cleanup(reverted)

        expect(yield* compactAnchor(sessionID)).toBe(first)
        expect(yield* fullHistoryLatest(sessionID)).toBe(first)
        expect((yield* session.messages({ sessionID })).some((message) => message.info.id === second)).toBe(false)
      }),
    ),
    { git: true },
  )
})
