import { describe, expect } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionEvent } from "@opencode-ai/schema/session-event"
import { EventV2 } from "@opencode-ai/core/event"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Deferred, Effect, Exit, Layer } from "effect"
import { Session as SessionNs } from "@/session/session"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionID, MessageID, PartID } from "../../src/session/schema"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { provideInstance, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { GlobalBus } from "@/bus/global"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { InstanceStore } from "@/project/instance-store"
import { InstanceBootstrap } from "@/project/bootstrap"
import fs from "fs/promises"
import { chatsRoot } from "@opencode-ai/core/project/chat-paths"
import { CHAT_PROJECT_ID } from "@opencode-ai/core/project/chat"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      SessionNs.node,
      EventV2Bridge.node,
      SessionProjector.node,
      CrossSpawnSpawner.node,
      InstanceStore.node,
    ]),
    [
      [RuntimeFlags.node, RuntimeFlags.layer({ experimentalWorkspaces: false })],
      [
        InstanceBootstrap.node,
        Layer.succeed(InstanceBootstrap.Service, InstanceBootstrap.Service.of({ gate: Effect.void, warmup: Effect.void })),
      ],
    ],
  ),
)

const awaitDeferred = <T>(deferred: Deferred.Deferred<T>, message: string) =>
  Effect.race(
    Deferred.await(deferred),
    Effect.sleep("2 seconds").pipe(Effect.flatMap(() => Effect.fail(new Error(message)))),
  )

const remove = (id: SessionID) => SessionNs.use.remove(id)
const exists = (target: string) => fs.stat(target).then(
  () => true,
  () => false,
)

describe("session.created event", () => {
  it.instance("batches addressed V1 Session reads with identical decoding and no fabricated missing rows", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const first = yield* session.create({ title: "batched-session-first" })
      const second = yield* session.create({ title: "batched-session-second" })
      return yield* Effect.ensuring(
        Effect.gen(function* () {
          if (!session.getMany) return yield* Effect.die("Production Session.getMany is unavailable")
          const unknown = SessionID.make("ses_batched_session_unknown")
          const batched = yield* session.getMany([first.id, second.id, first.id, unknown])
          expect(batched.size).toBe(2)
          expect(batched.get(first.id)).toEqual(yield* session.get(first.id))
          expect(batched.get(second.id)).toEqual(yield* session.get(second.id))
          expect(batched.has(unknown)).toBe(false)
          expect(yield* session.getMany([])).toEqual(new Map())
          if (!session.workerOriginsMany) return yield* Effect.die("Production Session.workerOriginsMany is unavailable")
          // Ordinary human-owned Sessions must not become delegated workers
          // merely because a caller asks for their ID in an origin batch.
          expect(yield* session.workerOriginsMany([first.id, second.id, unknown, first.id])).toEqual(new Map())
          expect(yield* session.workerOriginsMany([])).toEqual(new Map())
        }),
        Effect.all([session.remove(second.id), session.remove(first.id)], { discard: true }).pipe(Effect.ignore),
      )
    }),
  )

  it.instance("should emit session.created event when session is created", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const events = yield* EventV2Bridge.Service
      const received = yield* Deferred.make<SessionNs.Info>()

      const unsub = yield* events.listen((event) => {
        if (event.type === SessionNs.Event.Created.type)
          Deferred.doneUnsafe(
            received,
            Effect.succeed((event.data as typeof SessionNs.Event.Created.data.Type).info as SessionNs.Info),
          )
        return Effect.void
      })
      yield* Effect.addFinalizer(() => unsub)

      const info = yield* session.create({})
      const receivedInfo = yield* awaitDeferred(received, "timed out waiting for session.created")

      expect(receivedInfo.id).toBe(info.id)
      expect(receivedInfo.projectID).toBe(info.projectID)
      expect(receivedInfo.directory).toBe(info.directory)
      expect(receivedInfo.path).toBe(info.path)
      expect(receivedInfo.title).toBe(info.title)

      yield* session.remove(info.id)
    }),
  )

  it.instance("session.created event should be emitted before session.updated", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const source = yield* EventV2Bridge.Service
      const events: string[] = []
      const received = yield* Deferred.make<string[]>()
      const push = (event: string) => {
        events.push(event)
        if (events.includes("created") && events.includes("updated")) {
          Deferred.doneUnsafe(received, Effect.succeed(events))
        }
      }

      const unsubscribe = yield* source.listen((event) => {
        if (event.type === SessionNs.Event.Created.type) push("created")
        if (event.type === SessionNs.Event.Updated.type) push("updated")
        return Effect.void
      })
      yield* Effect.addFinalizer(() => unsubscribe)

      const info = yield* session.create({})
      yield* session.setTitle({ sessionID: info.id, title: "updated" })
      const receivedEvents = yield* awaitDeferred(received, "timed out waiting for session created/updated events")

      expect(receivedEvents).toContain("created")
      expect(receivedEvents).toContain("updated")
      expect(receivedEvents.indexOf("created")).toBeLessThan(receivedEvents.indexOf("updated"))

      yield* session.remove(info.id)
    }),
  )

  it.instance("publishes canonical Core rename even when a V1 user reapplies the same title", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const events = yield* EventV2Bridge.Service
      const info = yield* session.create({ title: "Unchanged title" })
      const renamed = yield* Deferred.make<SessionEvent.Renamed["data"]>()
      const unsubscribe = yield* events.listenType(SessionEvent.Renamed, (event) => {
        if (event.data.sessionID === info.id) {
          Deferred.doneUnsafe(renamed, Effect.succeed(event.data))
        }
        return Effect.void
      })
      yield* Effect.addFinalizer(() => unsubscribe)

      yield* session.setTitle({ sessionID: info.id, title: "Unchanged title" })
      expect(yield* awaitDeferred(renamed, "V1 same-text rename did not reach Core")).toMatchObject({
        sessionID: info.id,
        title: "Unchanged title",
      })
      expect((yield* session.get(info.id)).title).toBe("Unchanged title")
      yield* session.remove(info.id)
    }),
  )

  it.instance("emits legacy global sync payload", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const received = yield* Deferred.make<{ syncEvent: EventV2.SerializedEvent }>()
      const listener = (event: { payload: { type?: string; syncEvent?: EventV2.SerializedEvent } }) => {
        if (event.payload.type === "sync" && event.payload.syncEvent)
          Deferred.doneUnsafe(received, Effect.succeed({ syncEvent: event.payload.syncEvent }))
      }
      GlobalBus.on("event", listener)
      yield* Effect.addFinalizer(() => Effect.sync(() => GlobalBus.off("event", listener)))

      const info = yield* session.create({})
      const event = yield* awaitDeferred(received, "timed out waiting for legacy global sync event")

      expect(event.syncEvent).toMatchObject({
        type: EventV2.versionedType(SessionNs.Event.Created.type, 1),
        seq: 0,
        aggregateID: info.id,
        data: { sessionID: info.id },
      })

      yield* session.remove(info.id)
    }),
  )
})

describe("trusted managed root creation", () => {
  it.instance("is exact-retry idempotent and preserves provider account identity", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const id = SessionID.make("ses_swarm_managed_root_retry")
      const model = {
        providerID: ProviderV2.ID.make("workbuddy"),
        id: ModelV2.ID.make("deepseek-v4.1-flash"),
        accountID: "wb-managed-account",
        variant: "max",
      }
      const input = { id, title: "managed researcher", agent: "build", model }

      const first = yield* session.createManagedRoot(input)
      const retried = yield* session.createManagedRoot(input)

      expect(retried.id).toBe(first.id)
      expect(retried.parentID).toBeUndefined()
      expect(retried.model).toEqual(model)
      expect(retried.directory).toBe(first.directory)
      yield* session.remove(id)
    }),
  )

  it.instance("rejects incompatible adoption of an existing deterministic identity", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const id = SessionID.make("ses_swarm_managed_root_conflict")
      const base = {
        id,
        title: "managed researcher",
        agent: "build",
        model: {
          providerID: ProviderV2.ID.make("workbuddy"),
          id: ModelV2.ID.make("deepseek-v4.1-flash"),
          accountID: "wb-account-a",
        },
      }
      yield* session.createManagedRoot(base)

      const conflict = yield* session
        .createManagedRoot({
          ...base,
          model: { ...base.model, accountID: "wb-account-b" },
        })
        .pipe(Effect.flip)

      expect(conflict._tag).toBe("Session.ManagedRootConflictError")
      expect(conflict.reason).toContain("provider account mismatch")
      yield* session.remove(id)
    }),
  )

  it.instance("converges concurrent exact retries onto one durable root", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const id = SessionID.make("ses_swarm_managed_root_concurrent")
      const input = {
        id,
        title: "managed researcher",
        agent: "build",
        model: {
          providerID: ProviderV2.ID.make("test"),
          id: ModelV2.ID.make("test-model"),
        },
      }

      const created = yield* Effect.all(
        Array.from({ length: 8 }, () => session.createManagedRoot(input)),
        { concurrency: "unbounded" },
      )

      expect(new Set(created.map((item) => item.id))).toEqual(new Set([id]))
      expect((yield* session.get(id)).parentID).toBeUndefined()
      yield* session.remove(id)
    }),
  )
})

describe("step-finish token propagation via event", () => {
  it.instance(
    "non-zero tokens propagate through PartUpdated event",
    () =>
      Effect.gen(function* () {
        const session = yield* SessionNs.Service
        const events = yield* EventV2Bridge.Service
        const info = yield* session.create({})

        const messageID = MessageID.ascending()
        yield* session.updateMessage({
          id: messageID,
          sessionID: info.id,
          role: "user",
          time: { created: Date.now() },
          agent: "user",
          model: { providerID: "test", modelID: "test" },
          tools: {},
          mode: "",
        } as unknown as SessionV1.Info)

        // Event subscribers receive readonly Schema.Type payloads; `SessionV1.Part`
        // is the mutable domain type. Cast bridges the two — safe because the
        // test only reads the value afterwards.
        const received = yield* Deferred.make<SessionV1.Part>()
        const unsub = yield* events.listen((event) => {
          if (event.type === MessageV2.Event.PartUpdated.type)
            Deferred.doneUnsafe(
              received,
              Effect.succeed((event.data as typeof MessageV2.Event.PartUpdated.data.Type).part as SessionV1.Part),
            )
          return Effect.void
        })
        yield* Effect.addFinalizer(() => unsub)

        const tokens = {
          total: 1500,
          input: 500,
          output: 800,
          reasoning: 200,
          cache: { read: 100, write: 50 },
        }

        const partInput = {
          id: PartID.ascending(),
          messageID,
          sessionID: info.id,
          type: "step-finish" as const,
          reason: "stop",
          cost: 0.005,
          tokens,
        }

        yield* session.updatePart(partInput)
        const receivedPart = yield* awaitDeferred(received, "timed out waiting for message.part.updated")

        expect(receivedPart.type).toBe("step-finish")
        const finish = receivedPart as SessionV1.StepFinishPart
        expect(finish.tokens.input).toBe(500)
        expect(finish.tokens.output).toBe(800)
        expect(finish.tokens.reasoning).toBe(200)
        expect(finish.tokens.total).toBe(1500)
        expect(finish.tokens.cache.read).toBe(100)
        expect(finish.tokens.cache.write).toBe(50)
        expect(finish.cost).toBe(0.005)
        expect(receivedPart).not.toBe(partInput)

        yield* session.remove(info.id)
      }),
    { timeout: 30000 },
  )
})

describe("Session", () => {
  it.instance("resolves persisted code ToolParts by PartID with their physical replay scope", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const info = yield* session.create({ title: "code-run-owner" })
      const messageID = MessageID.ascending()
      const partID = PartID.ascending()

      yield* session.updateMessage({
        id: messageID,
        sessionID: info.id,
        role: "user",
        time: { created: Date.now() },
        agent: "user",
        model: { providerID: "test", modelID: "test" },
        tools: {},
        mode: "",
      } as unknown as SessionV1.Info)
      yield* session.updatePart({
        id: partID,
        messageID,
        sessionID: info.id,
        type: "tool",
        callID: "call_code_run_owner",
        tool: "code",
        state: {
          status: "completed",
          input: { action: "run", code: "return 42", input: {} },
          output: '{"ok":true}',
          title: "code",
          metadata: { sourceRunID: `run:${partID}`, inputRunID: `run:${partID}` },
          time: { start: Date.now(), end: Date.now() },
        },
      })

      const scope = yield* session.physicalScope(info.id)
      const resolved = yield* session.getCodeToolPart(partID)
      expect(resolved?.part.id).toBe(partID)
      expect(resolved?.part.tool).toBe("code")
      expect(resolved?.part.state.input).toEqual({ action: "run", code: "return 42", input: {} })
      expect(resolved?.scope.key).toBe(scope.key)

      yield* session.remove(info.id)
    }),
  )

  it.instance("searches CodeRun history from the source-free FTS projection with bounded pagination", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const info = yield* session.create({ title: "code run history" })
      const messageID = MessageID.ascending()
      yield* session.updateMessage({
        id: messageID,
        sessionID: info.id,
        role: "user",
        time: { created: Date.now() },
        agent: "user",
        model: { providerID: "test", modelID: "test" },
        tools: {},
        mode: "",
      } as unknown as SessionV1.Info)

      const makeCodePart = (
        id: string,
        input: Record<string, unknown>,
        metadata: Record<string, unknown>,
      ): SessionV1.ToolPart =>
        SessionV1.ToolPart.make({
          id: PartID.make(id),
          messageID,
          sessionID: info.id,
          type: "tool",
          callID: `call_${id}`,
          tool: "code",
          state: {
            status: "completed",
            input,
            output: "{}",
            title: "code",
            metadata,
            time: { start: Date.now(), end: Date.now() },
          },
        }) as SessionV1.ToolPart

      yield* session.updatePart(
        makeCodePart(
          "prt_code_history_a",
          {
            action: "run",
            code: "return 'private_source_history_needle'",
            input: { token: "private_runtime_input_needle" },
          },
          {
            sourceHash: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            sourceRunID: "run:prt_code_history_a",
            dependencies: { literalRefs: ["native:find"], dynamicCallTarget: false },
          },
        ),
      )
      yield* session.updatePart(
        makeCodePart(
          "prt_code_history_b",
          { action: "run", runID: "run:prt_code_history_a" },
          {
            sourceHash: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            replayOf: "run:prt_code_history_a",
            sourceRunID: "run:prt_code_history_a",
            dependencies: { literalRefs: ["mcp:github/list_issues"], dynamicCallTarget: false },
          },
        ),
      )
      yield* session.updatePart(
        makeCodePart(
          "prt_code_history_search",
          { action: "search", query: "private_source_history_needle" },
          {},
        ),
      )

      const dependency = yield* session.searchCodeRuns({
        sessionID: info.id,
        query: "native find",
      })
      expect(dependency.items.map((item) => item.ref)).toEqual(["run:prt_code_history_a"])

      const secretSource = yield* session.searchCodeRuns({
        sessionID: info.id,
        query: "private_source_history_needle",
      })
      expect(secretSource.items).toEqual([])
      const secretInput = yield* session.searchCodeRuns({
        sessionID: info.id,
        query: "private_runtime_input_needle",
      })
      expect(secretInput.items).toEqual([])

      const first = yield* session.searchCodeRuns({ sessionID: info.id, limit: 1 })
      expect(first.items).toHaveLength(1)
      expect(first.next).not.toBeNull()
      expect(first.remaining).toBe(1)
      const second = yield* session.searchCodeRuns({
        sessionID: info.id,
        limit: 1,
        cursor: first.next!,
      })
      expect(second.items).toHaveLength(1)
      expect(second.items[0]?.ref).not.toBe(first.items[0]?.ref)
      expect(second.remaining).toBe(0)
      expect(second.next).toBeNull()

      yield* session.remove(info.id)
    }),
  )

  it.live("isolates root Chat sessions and reclaims scratch directories after the final reference", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const root = chatsRoot()
      yield* Effect.promise(() => fs.mkdir(root, { recursive: true }))

      const first = yield* provideInstance(root)(session.create({ title: "chat-root-a" }))
      const second = yield* provideInstance(root)(session.create({ title: "chat-root-b" }))

      expect(String(first.projectID)).toBe(CHAT_PROJECT_ID)
      expect(String(second.projectID)).toBe(CHAT_PROJECT_ID)
      expect(first.directory).not.toBe(root)
      expect(second.directory).not.toBe(root)
      expect(first.directory).not.toBe(second.directory)
      expect((yield* session.physicalScope(first.id)).key).not.toBe((yield* session.physicalScope(second.id)).key)
      expect(yield* Effect.promise(() => exists(first.directory))).toBe(true)
      expect(yield* Effect.promise(() => exists(second.directory))).toBe(true)

      // Children and forks intentionally share the root conversation's scratch
      // directory. Deleting the original tree must therefore keep the directory
      // alive while the independent fork still references it.
      const child = yield* provideInstance(first.directory)(
        session.create({ parentID: first.id, title: "chat-child" }),
      )
      const fork = yield* provideInstance(first.directory)(session.fork({ sessionID: first.id }))
      expect(child.directory).toBe(first.directory)
      expect(fork.directory).toBe(first.directory)
      expect((yield* session.physicalScope(fork.id)).key).toBe((yield* session.physicalScope(first.id)).key)

      yield* session.remove(first.id)
      expect(yield* Effect.promise(() => exists(first.directory))).toBe(true)
      expect(Exit.isFailure(yield* session.get(child.id).pipe(Effect.exit))).toBe(true)
      expect((yield* session.get(fork.id)).directory).toBe(first.directory)

      yield* session.remove(fork.id)
      expect(yield* Effect.promise(() => exists(first.directory))).toBe(false)
      expect(yield* Effect.promise(() => exists(root))).toBe(true)

      yield* session.remove(second.id)
      expect(yield* Effect.promise(() => exists(second.directory))).toBe(false)
      expect(yield* Effect.promise(() => exists(root))).toBe(true)
    }),
  )

  it.live("remove works without an instance", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const dir = yield* tmpdirScoped({ git: true })
      const info = yield* provideInstance(dir)(session.create({ title: "remove-without-instance" }))

      const removeExit = yield* remove(info.id).pipe(Effect.exit)
      expect(Exit.isSuccess(removeExit)).toBe(true)

      const getExit = yield* session.get(info.id).pipe(Effect.exit)
      expect(Exit.isFailure(getExit)).toBe(true)
    }),
  )

  it.instance("persists metadata and copies it on fork by default", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const meta = { source: "sdk", trace: { id: "abc" } }
      const created = yield* Effect.acquireRelease(session.create({ title: "with-meta", metadata: meta }), (info) =>
        session.remove(info.id).pipe(Effect.ignore),
      )
      const saved = yield* session.get(created.id)
      const fork = yield* Effect.acquireRelease(session.fork({ sessionID: created.id }), (info) =>
        session.remove(info.id).pipe(Effect.ignore),
      )

      expect(saved.metadata).toEqual(meta)
      expect(fork.metadata).toEqual(meta)
      expect(fork.metadata).not.toBe(meta)
    }),
  )

  it.instance("forks the chronological prefix across mixed message ID ordering", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const created = yield* Effect.acquireRelease(session.create({}), (info) =>
        session.remove(info.id).pipe(Effect.ignore),
      )
      const ids = ["msg_z9-before", "msg_z1-before-wrap", "msg_a0-after-wrap", "msg_a1-after"]
      for (const [index, id] of ids.entries()) {
        yield* session.updateMessage({
          id: MessageID.make(id),
          sessionID: created.id,
          role: "user",
          time: { created: index + 1 },
          agent: "user",
          model: { providerID: "test", modelID: "test" },
        } as SessionV1.User)
      }

      const beforeWrap = yield* Effect.acquireRelease(
        session.fork({ sessionID: created.id, messageID: MessageID.make(ids[1]!) }),
        (info) => session.remove(info.id).pipe(Effect.ignore),
      )
      const afterWrap = yield* Effect.acquireRelease(
        session.fork({ sessionID: created.id, messageID: MessageID.make(ids[2]!) }),
        (info) => session.remove(info.id).pipe(Effect.ignore),
      )

      expect((yield* session.messages({ sessionID: beforeWrap.id })).map((msg) => msg.info.time.created)).toEqual([1])
      expect((yield* session.messages({ sessionID: afterWrap.id })).map((msg) => msg.info.time.created)).toEqual([1, 2])
    }),
  )

  it.instance("omits metadata when not provided", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const created = yield* Effect.acquireRelease(session.create({ title: "empty-meta" }), (info) =>
        session.remove(info.id).pipe(Effect.ignore),
      )
      const saved = yield* session.get(created.id)

      expect(created.metadata).toBeUndefined()
      expect(saved.metadata).toBeUndefined()
    }),
  )
})
