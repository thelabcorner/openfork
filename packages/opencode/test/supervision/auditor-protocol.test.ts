import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Fiber } from "effect"
import * as Stream from "effect/Stream"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { LLMEvent, Message } from "@opencode-ai/llm"
import { SessionSchema as CoreSessionSchema } from "@opencode-ai/core/session/schema"
import { Provider } from "@/provider/provider"
import { LLM } from "@/session/llm"
import { makeSupervisionAuditorRuntime } from "@/supervision/auditor-runtime"
import { buildAuditorPrompt } from "@opencode-ai/core/supervision/auditor-prompt"
import { SessionID } from "@/session/schema"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { Supervision } from "@opencode-ai/schema/supervision"
import { ProviderTest } from "../fake/provider"

const workerSessionID = SessionID.make("ses_supervision_worker")
const auditorSessionID = CoreSessionSchema.ID.make("ses_supervision_auditor")
const parentRoute = {
  sessionID: CoreSessionSchema.ID.make("ses_supervision_worker"),
  affinityDomain: "opencode-provider/test",
  providerID: ProviderV2.ID.make("test"),
  routeRevision: 1,
  routeKind: "account",
  accountID: "account-test",
} as const
const frontier: Supervision.Frontier = {
  workerSessionID,
  supervisionID: Supervision.ID.make("csm_protocol"),
  epoch: 1,
  objectiveRevision: 1,
  workerRootMessageID: SessionMessage.ID.make("msg_protocol_root"),
  executionGeneration: 1,
  attemptID: "attempt-protocol",
  sequence: 3,
}

function providerFixture() {
  const model = ProviderTest.model({ providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") })
  return ProviderTest.fake({
    model,
    resolveInheritedRoutedModel: (input: { providerID: ProviderV2.ID; modelID: ModelV2.ID }) =>
      Effect.succeed({
        model,
        route: {
          attribution: {
            sessionID: parentRoute.sessionID,
            affinityDomain: parentRoute.affinityDomain,
            providerID: input.providerID,
            routeRevision: parentRoute.routeRevision,
            routeKind: "account",
            accountID: "account-test",
          },
        },
      } as never),
    resolveRoutedModel: () => Effect.die("maintenance overrides must not resolve a durable Session route"),
    resolveTransientRoutedModel: () => Effect.succeed(undefined as never),
  })
}

function llmWithTerminalCall(name: string, input: Record<string, unknown>) {
  const call = LLMEvent.toolCall({ id: "call-decision", name, input: input as never })
  return LLM.Service.of({
    stream: (request) => {
      if (!request.tools || !(request.tools as Record<string, unknown>)["supervision_decision"]) {
        return Stream.fail(new Error(`missing supervision_decision tool: ${Object.keys((request.tools ?? {}) as Record<string, unknown>).join(",")}`)) as never
      }
      const events = [call, LLMEvent.finish({ reason: "stop" })]
      return Stream.fromIterable(events).pipe(
        Stream.tap((event) => Effect.sync(() => { collected.push(event.type) })),
      )
    },
  })
}
const collected: string[] = []

test("CSM private review decodes exactly one supervision verdict tool", async () => {
  const provider = providerFixture()
  const prompt = buildAuditorPrompt({
    anchor: frontier,
    objective: "Keep the worker on the accepted implementation.",
    constraints: [],
    observations: [{ ref: "ev-prefix", sequence: 2, kind: "text_delta", text: "partial-prefix" }],
    allowed: ["observe", "steer"],
    actions: [],
    completeEvidence: true,
    maxBytes: 16_384,
  })
  expect(prompt.ok).toBe(true)
  if (!prompt.ok) throw new Error(prompt.reason)
  const published: unknown[] = []
  const resolved = await Effect.runPromise(
    Effect.gen(function* () {
      const svc = yield* Provider.Service
      const runtime = makeSupervisionAuditorRuntime(svc, { sessionID: parentRoute.sessionID, route: parentRoute })
      const resolution = yield* runtime.resolveModel({
        model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
        crossRouteConsented: false,
      })
      const llm = llmWithTerminalCall("supervision_decision", {
        kind: "steer",
        confidence: "medium",
        reason: "Prefix omits the required evidence check.",
        evidenceRefs: ["ev-prefix"],
        guidance: "Re-check the accepted result before continuing.",
      })
      return yield* runtime.generate({
        sessionID: auditorSessionID,
        model: resolution,
        system: prompt.value.system,
        prompt: prompt.value.user,
        messages: [Message.user("review")],
        context: prompt.value.context,
        publish: (event: unknown) => Effect.sync(() => { published.push(event) }),
        llm,
      } as never)
    }).pipe(Effect.provide(provider.layer)),
  )
  expect(published.length).toBeGreaterThan(0)
  expect(collected).toEqual(["tool-call", "finish"])
  expect(resolved.kind).toBe("steer")
  expect(resolved.anchor).toEqual(frontier)
})

test("CSM private review mints a stable host decision identity for the same review", async () => {
  const provider = providerFixture()
  const prompt = buildAuditorPrompt({
    anchor: frontier,
    objective: "Keep the worker on the accepted implementation.",
    constraints: [],
    observations: [{ ref: "ev-prefix", sequence: 2, kind: "text_delta", text: "partial-prefix" }],
    allowed: ["observe"],
    actions: [],
    completeEvidence: true,
    maxBytes: 16_384,
  })
  expect(prompt.ok).toBe(true)
  if (!prompt.ok) throw new Error(prompt.reason)
  const run = () => Effect.runPromise(
    Effect.gen(function* () {
      const svc = yield* Provider.Service
      const runtime = makeSupervisionAuditorRuntime(svc, { sessionID: parentRoute.sessionID, route: parentRoute })
      const resolution = yield* runtime.resolveModel({
        model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
        crossRouteConsented: false,
      })
      const llm = llmWithTerminalCall("supervision_decision", { kind: "observe", confidence: "low", reason: "Prefix is sound so far.", evidenceRefs: [] })
      return yield* runtime.generate({ sessionID: auditorSessionID, model: resolution, system: prompt.value.system, prompt: prompt.value.user, messages: [Message.user("review")], context: prompt.value.context, publish: () => Effect.void, llm })
    }).pipe(Effect.provide(provider.layer)),
  )
  const first = await run()
  const second = await run()
  expect(first.id).toBe(second.id)
  expect(first.id.startsWith("csd_")).toBe(true)
})

test("CSM auditor publishes an intermediate event while the provider response remains unfinished", async () => {
  const provider = providerFixture()
  const prompt = buildAuditorPrompt({
    anchor: frontier,
    objective: "Independently observe the unfinished worker.",
    constraints: [],
    observations: [],
    allowed: ["observe"],
    actions: [],
    completeEvidence: true,
    maxBytes: 16_384,
  })
  expect(prompt.ok).toBe(true)
  if (!prompt.ok) throw new Error(prompt.reason)
  await Effect.runPromise(Effect.gen(function* () {
    const svc = yield* Provider.Service
    const runtime = makeSupervisionAuditorRuntime(svc, { sessionID: parentRoute.sessionID, route: parentRoute })
    const resolved = yield* runtime.resolveModel({
      model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
      crossRouteConsented: false,
    })
    const holdFinish = yield* Deferred.make<void>()
    const firstPublished = yield* Deferred.make<void>()
    const decision = LLMEvent.toolCall({
      id: "call-streaming-auditor", name: "supervision_decision",
      input: { kind: "observe", confidence: "low", reason: "The worker remains productive.", evidenceRefs: [] },
    })
    const llm = LLM.Service.of({
      stream: () => Stream.make(decision).pipe(
        Stream.concat(
          Stream.fromEffect(Deferred.await(holdFinish)).pipe(
            Stream.map(() => LLMEvent.finish({ reason: "stop" })),
          ),
        ),
      ),
    })
    const observed: string[] = []
    const executing = yield* runtime.generate({
      sessionID: auditorSessionID,
      model: resolved,
      system: prompt.value.system,
      prompt: prompt.value.user,
      messages: [Message.user("review")],
      context: prompt.value.context,
      publish: (event) => Effect.gen(function* () {
        const value = event as { type?: string }
        observed.push(value.type ?? "unknown")
        if (value.type === "tool-call") yield* Deferred.succeed(firstPublished, undefined)
      }),
      llm,
    }).pipe(Effect.forkChild)
    // This must resolve while the upstream provider stream is still held.
    // Publishing only after Stream.runCollect would deadlock until holdFinish.
    yield* Deferred.await(firstPublished).pipe(Effect.timeout("3 seconds"))
    expect(observed).toEqual(["tool-call"])
    yield* Deferred.succeed(holdFinish, undefined)
    expect((yield* Fiber.join(executing)).kind).toBe("observe")
    expect(observed).toEqual(["tool-call", "finish"])
  }).pipe(Effect.provide(provider.layer)))
})

test("CSM auditor cannot use its worker's Session ID as its own transcript", async () => {
  const provider = providerFixture()
  let openedRequests = 0
  const error = await Effect.runPromise(Effect.gen(function* () {
    const svc = yield* Provider.Service
    const runtime = makeSupervisionAuditorRuntime(svc, { sessionID: parentRoute.sessionID, route: parentRoute })
    const resolution = yield* runtime.resolveModel({
      model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
      crossRouteConsented: false,
    })
    const llm = LLM.Service.of({ stream: () => {
      openedRequests++
      return Stream.fail(new Error("worker's Session wrongly accepted as auditor"))
    } })
    return yield* runtime.generate({
      // Attack: the auditor request is attributed to the worker Session.
      sessionID: workerSessionID,
      model: resolution, system: "audit", prompt: "{}",
      messages: [Message.user("review")],
      context: { anchor: frontier, evidenceRefs: [], offeredActions: [], allowed: ["observe"] },
      publish: () => Effect.void,
      llm,
    }).pipe(Effect.flip)
  }).pipe(Effect.provide(provider.layer)))
  expect(String(error)).toContain("own worker Session")
  expect(openedRequests).toBe(0)
})

test("CSM private review rejects unexpected provider-executed tools", async () => {
  const provider = providerFixture()
  const error = await Effect.runPromise(
    Effect.gen(function* () {
      const svc = yield* Provider.Service
      const runtime = makeSupervisionAuditorRuntime(svc, { sessionID: parentRoute.sessionID, route: parentRoute })
      const resolution = yield* runtime.resolveModel({
        model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
        crossRouteConsented: false,
      })
      const llm = llmWithTerminalCall("read", { path: "src/index.ts" })
      return yield* runtime.generate({
        sessionID: auditorSessionID,
        model: resolution,
        system: "audit",
        prompt: "{}",
        messages: [Message.user("review")],
        context: { anchor: frontier, evidenceRefs: [], offeredActions: [], allowed: ["observe"] },
        publish: () => Effect.void,
        llm,
      } as never)
    }).pipe(Effect.provide(provider.layer), Effect.flip),
  )
  expect(String(error)).toMatch(/protocol violation: (missing|extra-tools)/)
})
