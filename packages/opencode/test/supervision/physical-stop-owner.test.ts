import { describe, expect } from "bun:test"
import type { WorkerAttemptIdentity } from "../../src/supervision/processor-tap"
import type { PhysicalAttemptStop } from "../../src/supervision/attempt-interrupt"
import { Deferred, Duration, Effect, Fiber, Layer, Stream } from "effect"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { TestInstance } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"
import { raw, TestLLMServer } from "../lib/llm-server"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Agent as AgentSvc } from "../../src/agent/agent"
import { Command } from "../../src/command"
import { Config } from "../../src/config/config"
import { Env } from "../../src/env"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { Format } from "../../src/format"
import { Git } from "../../src/git"
import { Image } from "../../src/image/image"
import { LSP } from "@/lsp/lsp"
import { MCP } from "../../src/mcp"
import { Permission } from "../../src/permission"
import { Plugin } from "../../src/plugin"
import { Provider as ProviderSvc } from "../../src/provider/provider"
import { Question } from "../../src/question"
import { Session } from "@/session/session"
import { LLM } from "../../src/session/llm"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionCompaction } from "../../src/session/compaction"
import { Instruction } from "../../src/session/instruction"
import { SessionProcessor } from "../../src/session/processor"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionRevert } from "../../src/session/revert"
import { SessionRunState } from "../../src/session/run-state"
import { SessionStatus } from "../../src/session/status"
import { SessionSummary } from "../../src/session/summary"
import { SystemPrompt } from "../../src/session/system"
import { Skill } from "../../src/skill"
import { Snapshot } from "../../src/snapshot"
import { Todo } from "../../src/session/todo"
import { ToolInterrupt } from "@/tool/interrupt"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Database } from "@opencode-ai/core/database/database"
import { EventTable } from "@opencode-ai/core/event/sql"
import { MaintenanceUsageTable, UsageRecordTable } from "@opencode-ai/core/usage/sql"
import { and, eq } from "drizzle-orm"
import { SessionInputTable } from "@opencode-ai/core/session/sql"
import { SessionTurnProvenance } from "@opencode-ai/schema/session-turn-provenance"
import { SessionExecutionOwner } from "@opencode-ai/core/session/execution-owner"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Goal } from "@opencode-ai/core/goal"
import { GoalContext } from "@opencode-ai/core/goal/context"
import { GoalAutomation } from "@opencode-ai/core/goal/automation"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { BackgroundJob } from "@/background/job"
import { MessageID, SessionID } from "@/session/schema"
import { SessionTurnProvenance as V1TurnProvenance } from "@opencode-ai/core/v1/session-turn-provenance"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import path from "path"
import { createObservationRelay } from "../../src/supervision/observation-relay"
import { observeWorkerAttempt, observeWorkerSession, type WorkerAttemptSignal } from "../../src/supervision/processor-tap"
import * as SupervisionRepository from "@opencode-ai/core/supervision/repository"
import { SupervisionIntervention } from "@opencode-ai/core/supervision/intervention"
import { ProjectID } from "@opencode-ai/schema/project-id"
import { WorkspaceID } from "@opencode-ai/schema/workspace-id"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { WorkspaceTable } from "@opencode-ai/core/control-plane/workspace.sql"
import { Model } from "@opencode-ai/schema/model"
import { Provider } from "@opencode-ai/schema/provider"
import { makeSupervisionAuditorRuntime } from "../../src/supervision/auditor-runtime"
import { SupervisionRuntimeGraph, type WorkerSupervisionContext } from "../../src/supervision/runtime-graph"
import { buildAuditorPrompt } from "@opencode-ai/core/supervision/auditor-prompt"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { Supervision } from "@opencode-ai/schema/supervision"
import { Message, LLMEvent } from "@opencode-ai/llm"

const summary = Layer.succeed(SessionSummary.Service, SessionSummary.Service.of({ summarize: () => Effect.void, diff: () => Effect.succeed([]), computeDiff: () => Effect.succeed([]) }))
const lsp = Layer.succeed(LSP.Service, LSP.Service.of({ init: () => Effect.void, status: () => Effect.succeed([]), hasClients: () => Effect.succeed(false), touchFile: () => Effect.void, diagnostics: () => Effect.succeed({}), diagnosticsFor: () => Effect.succeed({}), hover: () => Effect.succeed(undefined), definition: () => Effect.succeed([]), references: () => Effect.succeed([]), implementation: () => Effect.succeed([]), documentSymbol: () => Effect.succeed([]), workspaceSymbol: () => Effect.succeed([]), prepareCallHierarchy: () => Effect.succeed([]), incomingCalls: () => Effect.succeed([]), outgoingCalls: () => Effect.succeed([]) }))
const mcp = Layer.mock(MCP.Service)({
  status: () => Effect.succeed({}),
  clients: () => Effect.succeed({}),
  instructions: () => Effect.succeed([]),
  tools: () => Effect.succeed({}),
  exactTools: () => Effect.succeed([]),
  invokeTool: () => Effect.die("unexpected MCP"),
  prompts: () => Effect.succeed({}),
  resources: () => Effect.succeed({}),
  resourceTemplates: () => Effect.succeed({}),
  add: () => Effect.succeed({ status: {} }),
  connect: () => Effect.void,
  disconnect: () => Effect.void,
  getPrompt: () => Effect.succeed(undefined),
  readResource: () => Effect.succeed(undefined),
  startAuth: () => Effect.die("unexpected auth"),
  authenticate: () => Effect.die("unexpected auth"),
  finishAuth: () => Effect.die("unexpected auth"),
  removeAuth: () => Effect.void,
  supportsOAuth: () => Effect.succeed(false),
  hasStoredTokens: () => Effect.succeed(false),
  getAuthStatus: () => Effect.succeed("not_authenticated"),
})
const runtimeFlags = RuntimeFlags.layer({ experimentalEventSystem: true })
const ref = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") }
const cfg = { provider: { test: { name: "Test", id: "test", env: [], npm: "@ai-sdk/openai-compatible", models: { "test-model": { id: "test-model", name: "Test Model", attachment: false, reasoning: false, temperature: false, tool_call: true, release_date: "2025-01-01", limit: { context: 100000, output: 10000 }, cost: { input: 0, output: 0 }, options: {} } }, options: { apiKey: "test-key", baseURL: "http://localhost:1/v1" } } } }
function providerCfg(url: string) { return { ...cfg, provider: { ...cfg.provider, test: { ...cfg.provider.test, options: { ...cfg.provider.test.options, baseURL: url } } } } }
const testLLMServerNode = LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] })
const root = LayerNode.group([SessionPrompt.node, Goal.node, GoalContext.node, GoalAutomation.node, Session.node, SessionProjector.node, MessageV2.node, Snapshot.node, LLM.node, Env.node, AgentSvc.node, Command.node, Permission.node, Plugin.node, Config.node, ProviderSvc.node, LSP.node, MCP.node, FSUtil.node, BackgroundJob.node, SessionStatus.node, SessionRunState.node, SessionExecutionOwner.node, Database.node, SupervisionRepository.node, SupervisionIntervention.node, SupervisionRuntimeGraph.node, EventV2Bridge.node, Question.node, Todo.node, ToolRegistry.node, ToolInterrupt.node, Skill.node, Git.node, Ripgrep.node, Format.node, Truncate.node, SessionProcessor.node, Image.node, SessionCompaction.node, SessionRevert.node, Instruction.node, SystemPrompt.node, CrossSpawnSpawner.node, RuntimeFlags.node])
type TestControl = {
  readonly attempt: WorkerAttemptIdentity
  readonly request: PhysicalAttemptStop["request"]
  readonly source: WorkerSupervisionContext
  closed: boolean
}
let captured: TestControl | undefined
const mockGraph = Layer.succeed(SupervisionRuntimeGraph.Service, SupervisionRuntimeGraph.Service.of({
  provisionAuditor: (pair) => Effect.succeed(pair),
  liveStatus: () => undefined,
  liveCompletion: () => undefined,
  activationFailure: () => undefined,
  stopPair: () => Effect.void,
  cancelCompletionReview: () => Effect.void,
  startAttempt: ({ attempt, source, requestInterrupt }) => Effect.sync(() => {
    if (!requestInterrupt) throw new Error("physical attempt did not supply an interrupt control")
    const current: TestControl = { attempt, source, request: requestInterrupt, closed: false }
    captured = current
    return {
      close: () => Effect.sync(() => { current.closed = true }),
      status: () => { throw new Error("unused fake-graph status") },
    }
  }),
}))
const compiled = LayerNode.compile(LayerNode.group([root, testLLMServerNode]), [
  [SessionSummary.node, summary], [LSP.node, lsp], [MCP.node, mcp],
  [RuntimeFlags.node, runtimeFlags], [SupervisionRuntimeGraph.node, mockGraph],
])
const it = testEffect(compiled)

/** A genuine normalized native provider-executed tool, not an SSE imitation. */
let nativeScenario: {
  readonly reachedTextAfterSettledTool: Deferred.Deferred<void>
  readonly release: Deferred.Deferred<void>
} | undefined
const nativeProviderWithSettledTool = Layer.succeed(LLM.Service, LLM.Service.of({
  stream: () => {
    const scenario = nativeScenario
    if (!scenario) return Stream.fail(new Error("native tool fixture is not armed"))
    return Stream.make(
      LLMEvent.stepStart({ index: 0 }),
      LLMEvent.toolInputStart({ id: "native-remote-tool", name: "remote_lookup" }),
      LLMEvent.toolInputEnd({ id: "native-remote-tool", name: "remote_lookup" }),
      LLMEvent.toolCall({ id: "native-remote-tool", name: "remote_lookup", input: { x: "a" }, providerExecuted: true }),
      LLMEvent.toolResult({
        id: "native-remote-tool", name: "remote_lookup",
        result: { type: "json", value: { answer: "completed-by-provider" } },
        providerExecuted: true,
      }),
      LLMEvent.textStart({ id: "safe-looking-text" }),
      LLMEvent.textDelta({ id: "safe-looking-text", text: "Provider output AFTER remote effect." }),
    ).pipe(
      Stream.concat(Stream.fromEffect(Deferred.succeed(scenario.reachedTextAfterSettledTool, undefined)
        .pipe(Effect.andThen(Deferred.await(scenario.release)))).pipe(Stream.drain)),
      Stream.concat(Stream.make(
        LLMEvent.textEnd({ id: "safe-looking-text" }),
        LLMEvent.stepFinish({ index: 0, reason: "stop" }),
        LLMEvent.finish({ reason: "stop" }),
      )),
    )
  },
}))
const compiledNativeTool = LayerNode.compile(LayerNode.group([root, testLLMServerNode]), [
  [SessionSummary.node, summary], [LSP.node, lsp], [MCP.node, mcp],
  [RuntimeFlags.node, runtimeFlags], [SupervisionRuntimeGraph.node, mockGraph],
  [LLM.node, nativeProviderWithSettledTool],
])
const itNativeTool = testEffect(compiledNativeTool)
const writeText = Effect.fn("test.writeText")(function* (file: string, text: string) { const fs = yield* FSUtil.Service; yield* fs.writeWithDirs(file, text) })
const useServerConfig = Effect.fn("test.useServerConfig")(function* () { const { directory: dir } = yield* TestInstance; const llm = yield* TestLLMServer; yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({ $schema: "https://opencode.ai/config.json", ...providerCfg(llm.url) })); return { dir, llm } })
const waitForBusy = (sessionID: SessionID, duration: Duration.Input = "5 seconds") => pollWithTimeout(Effect.gen(function* () { const status = yield* SessionStatus.Service; const s = yield* status.get(sessionID); return s.type === "busy" ? (true as const) : undefined }), `session ${sessionID} never became busy`, duration)
const deferredAsPromise = <A>(deferred: Deferred.Deferred<A>) => Effect.runPromise(Deferred.await(deferred))

describe("CSM actual V1 physical stop owner", () => {
  it.instance("host-owned exact attempt request stops a silent physical stream without another provider event", () =>
    Effect.gen(function* () {
      captured = undefined
      const { dir, llm } = yield* useServerConfig()
      yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        ...providerCfg(llm.url),
        experimental: { continuous_supervision: true },
      }))
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const status = yield* SessionStatus.Service
      const worker = yield* sessions.create({ title: "T09 processor physical request" })
      const workerGate = yield* Deferred.make<void>()
      const signals: WorkerAttemptSignal[] = []
      const release = observeWorkerAttempt(worker.id, (signal) => signals.push(signal))
      yield* llm.push(raw({
        head: [
          { id: "chatcmpl-physical-stopped", object: "chat.completion.chunk",
            choices: [{ delta: { role: "assistant" } }] },
          { id: "chatcmpl-physical-stopped", object: "chat.completion.chunk",
            choices: [{ delta: {
              content: "The worker visibly starts useful text before the separate host hard-stop request."
            } }] },
        ],
        wait: deferredAsPromise(workerGate),
        tail: [{
          id: "chatcmpl-physical-stopped", object: "chat.completion.chunk",
          choices: [{ delta: { content: " SHOULD_NOT_BE_REACHED", finish_reason: "stop" } }],
        }],
      }))
      // If the canonical prompt loop requests a normal continuation, bound
      // it to a separate fake provider response; never let a missing test
      // fixture masquerade as a cancellation/settlement failure.
      yield* llm.push(raw({
        head: [{ id: "chatcmpl-physical-follow", object: "chat.completion.chunk",
          choices: [{ delta: { role: "assistant" } }] }],
        tail: [{
          id: "chatcmpl-physical-follow", object: "chat.completion.chunk",
          choices: [{ delta: { content: "normal additional turn", finish_reason: "stop" } }],
        }],
      }))
      const run = yield* prompt.hostPrompt({
        sessionID: worker.id, agent: "build", model: ref,
        parts: [{ type: "text", text: "Create a harmless short answer." }],
      }).pipe(Effect.forkChild)
      try {
        yield* llm.wait(1)
        const handle = yield* pollWithTimeout(Effect.sync(() => captured),
          "no exact physical controller was attached", "6 seconds")
        yield* pollWithTimeout(Effect.sync(() =>
          signals.some((signal) => signal.kind === "event" && signal.event.kind === "text_delta")
            ? true : undefined
        ), "provider prefix not observable before cancellation", "8 seconds")
        // Separate the cancellation from the prior event stop-check. The
        // next event is held indefinitely until the test's finally block.
        yield* Effect.sleep("50 millis")
        expect((yield* status.get(worker.id)).type).toBe("busy")
        expect(yield* handle.request({ ...handle.attempt, attemptID: "retry_which_does_not_exist" }))
          .toBe("wrong_attempt")
        expect(handle.closed).toBe(false)
        expect(yield* handle.request(handle.attempt)).toBe("requested")
        yield* pollWithTimeout(Effect.sync(() => handle.closed ? true : undefined),
          "physical worker attempt failed to close during provider silence", "8 seconds")
        expect(signals.some((signal) => signal.kind === "finished" &&
          signal.attempt.attemptID === handle.attempt.attemptID)).toBe(true)
        expect(yield* handle.request(handle.attempt)).toBe("retired")
        yield* Fiber.join(run).pipe(Effect.timeout("12 seconds"))
        const requests = yield* llm.inputs
        // A physical hard stop alone must not invent an autonomous retry.
        // A separately authorized host correction is needed to continue.
        expect(requests.length).toBe(1)
      } finally {
        release()
        yield* Deferred.succeed(workerGate, undefined)
      }
    }), 50_000)

  it.instance("host-admitted corrective steer survives a physical stop and enters the same worker continuation once", () =>
    Effect.gen(function* () {
      captured = undefined
      const { dir, llm } = yield* useServerConfig()
      yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        ...providerCfg(llm.url),
        experimental: { continuous_supervision: true },
      }))
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const worker = yield* sessions.create({ title: "T09 admitted correction during physical stop" })
      const workerGate = yield* Deferred.make<void>()
      const signals: WorkerAttemptSignal[] = []
      const release = observeWorkerAttempt(worker.id, (signal) => signals.push(signal))
      yield* llm.push(raw({
        head: [
          { id: "chatcmpl-admitted-worker", object: "chat.completion.chunk",
            choices: [{ delta: { role: "assistant" } }] },
          { id: "chatcmpl-admitted-worker", object: "chat.completion.chunk",
            choices: [{ delta: { content: "The first worker provider request remains blocked after this incomplete prefix." } }] },
        ],
        wait: deferredAsPromise(workerGate),
        tail: [{ id: "chatcmpl-admitted-worker", object: "chat.completion.chunk",
          choices: [{ delta: { content: " THIS_TAIL_SHOULD_NEVER_APPEAR", finish_reason: "stop" } }] }],
      }))
      yield* llm.push(raw({
        head: [{ id: "chatcmpl-admitted-resume", object: "chat.completion.chunk",
          choices: [{ delta: { role: "assistant" } }] }],
        tail: [{ id: "chatcmpl-admitted-resume", object: "chat.completion.chunk",
          choices: [{ delta: { content: "Verified correction applied.", finish_reason: "stop" } }] }],
      }))
      const run = yield* prompt.hostPrompt({
        sessionID: worker.id, agent: "build", model: ref,
        parts: [{ type: "text", text: "Complete a harmless sample answer." }],
      }).pipe(Effect.forkChild)
      try {
        yield* llm.wait(1)
        const control = yield* pollWithTimeout(Effect.sync(() => captured),
          "physical owner did not capture the host callback", "7 seconds")
        yield* pollWithTimeout(Effect.sync(() =>
          signals.some(s => s.kind === "event" && s.event.kind === "text_delta") ? true : undefined
        ), "real provider prefix missing before admitted correction", "7 seconds")
        yield* Effect.sleep("50 millis")
        const guidance = "T09_CORRECTIVE_GUIDANCE_RUN_VERIFICATION_BEFORE_COMPLETION"
        // The mock HOST supplies a decision to the existing canonical steer
        // lane; it bypasses Core decision authorization only in this fixture.
        // Production must NOT expose interrupt until durable host gating lands.
        const decision: Supervision.Decision = {
          id: Supervision.DecisionID.create(),
          kind: "steer",
          confidence: "high",
          reason: "The initial visible partial answer lacked a required verification step.",
          guidance,
          evidenceRefs: ["csm_ev_2"],
          anchor: {
            workerSessionID: worker.id,
            supervisionID: Supervision.ID.create(),
            epoch: 1, objectiveRevision: 1, executionGeneration: 1,
            workerRootMessageID: control.source.workerRootMessageID,
            attemptID: control.attempt.attemptID,
            sequence: 2,
          },
        }
        const admitted = yield* control.source.admit(decision)
        expect(admitted.sessionID).toBe(worker.id)
        expect(control.closed).toBe(false)
        expect(yield* control.request(control.attempt)).toBe("requested")
        yield* pollWithTimeout(Effect.sync(() => control.closed ? true : undefined),
          "physical attempt did not retire after authorized test steer", "7 seconds")
        yield* pollWithTimeout(Effect.gen(function* () {
          const inputs = yield* llm.inputs
          return inputs.length >= 2 ? true : undefined
        }), "same worker failed to continue with admitted correction", "10 seconds")
        yield* Fiber.join(run).pipe(Effect.timeout("12 seconds"))
        const inputs = yield* llm.inputs
        expect(inputs).toHaveLength(2)
        const first = JSON.stringify(inputs[0])
        const second = JSON.stringify(inputs[1])
        expect(first).not.toContain(guidance)
        expect(second).toContain(guidance)
        expect(second.split(guidance)).toHaveLength(2)
        expect(second).not.toContain("THIS_TAIL_SHOULD_NEVER_APPEAR")
      } finally {
        release()
        yield* Deferred.succeed(workerGate, undefined)
      }
    }), 55_000)

  it.instance("user Stop wins over a late exact-attempt interrupt and never restarts a provider", () =>
    Effect.gen(function* () {
      captured = undefined
      const { dir, llm } = yield* useServerConfig()
      yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        ...providerCfg(llm.url),
        experimental: { continuous_supervision: true },
      }))
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const worker = yield* sessions.create({ title: "T09 user Stop authority" })
      const held = yield* Deferred.make<void>()
      yield* llm.push(raw({
        head: [
          { id: "chatcmpl-userstop-worker", object: "chat.completion.chunk",
            choices: [{ delta: { role: "assistant" } }] },
          { id: "chatcmpl-userstop-worker", object: "chat.completion.chunk",
            choices: [{ delta: { content: "The worker remains active when the human chooses Stop." } }] },
        ],
        wait: deferredAsPromise(held),
        tail: [{ id: "chatcmpl-userstop-worker", object: "chat.completion.chunk",
          choices: [{ delta: { content: " SHOULD_NOT_RESTART", finish_reason: "stop" } }] }],
      }))
      const run = yield* prompt.hostPrompt({
        sessionID: worker.id, agent: "build", model: ref,
        parts: [{ type: "text", text: "Produce a short harmless response." }],
      }).pipe(Effect.forkChild)
      try {
        yield* llm.wait(1)
        const control = yield* pollWithTimeout(Effect.sync(() => captured),
          "physical stop control never attached before human Stop", "7 seconds")
        yield* Effect.sleep("50 millis")
        expect(control.closed).toBe(false)
        yield* prompt.cancel(worker.id)
        yield* pollWithTimeout(Effect.sync(() => control.closed ? true : undefined),
          "human Stop did not retire the physical attempt owner", "7 seconds")
        expect(yield* control.request(control.attempt)).toBe("retired")
        expect(yield* control.request({ ...control.attempt, attemptID: "another_attempt" }))
          .toBe("retired")
        // The cancelled worker's fiber may terminate with a typed
        // interruption; await Exit rather than treating it as a test error.
        yield* Fiber.await(run).pipe(Effect.timeout("8 seconds"))
        expect((yield* llm.inputs)).toHaveLength(1)
      } finally {
        yield* Deferred.succeed(held, undefined)
      }
    }), 45_000)

  it.instance("V1 reasoning seen before visible text permanently denies an otherwise healthy physical hard stop", () =>
    Effect.gen(function* () {
      captured = undefined
      const { dir, llm } = yield* useServerConfig()
      const reasoningConfig = JSON.parse(JSON.stringify(providerCfg(llm.url)))
      reasoningConfig.provider.test.models["test-model"].reasoning = true
      yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        ...reasoningConfig,
        experimental: { continuous_supervision: true },
      }))
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const worker = yield* sessions.create({ title: "T09 text following reasoning cannot be hard stopped" })
      const gate = yield* Deferred.make<void>()
      const signals: WorkerAttemptSignal[] = []
      const release = observeWorkerAttempt(worker.id, (signal) => signals.push(signal))
      yield* llm.push(raw({
        head: [
          { id: "chatcmpl-reason-stop", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] },
          { id: "chatcmpl-reason-stop", object: "chat.completion.chunk", choices: [{ delta: {
            reasoning_content: "Previous private provider reasoning must preserve its replay integrity."
          } }] },
          { id: "chatcmpl-reason-stop", object: "chat.completion.chunk", choices: [{ delta: {
            content: "Visible work continues after native reasoning has been emitted."
          } }] },
        ],
        wait: deferredAsPromise(gate),
        tail: [{ id: "chatcmpl-reason-stop", object: "chat.completion.chunk", choices: [{
          delta: { content: " natural finish" }, finish_reason: "stop",
        }] }],
      }))
      const run = yield* prompt.hostPrompt({
        sessionID: worker.id, agent: "build", model: ref,
        parts: [{ type: "text", text: "Complete text after private reasoning." }],
      }).pipe(Effect.forkChild)
      try {
        yield* llm.wait(1)
        const control = yield* pollWithTimeout(Effect.sync(() => captured),
          "no physical owner for reasoning veto", "7 seconds")
        yield* pollWithTimeout(Effect.sync(() =>
          signals.some(s => s.kind === "event" && s.event.kind === "reasoning_delta")
          && signals.some(s => s.kind === "event" && s.event.kind === "text_delta") ? true : undefined
        ), "provider reasoning and visible text were not both normalized", "8 seconds")
        yield* Effect.sleep("40 millis")
        expect(yield* control.request(control.attempt)).toBe("unsafe")
        expect(control.closed).toBe(false)
        yield* Deferred.succeed(gate, undefined)
        yield* Fiber.join(run).pipe(Effect.timeout("12 seconds"))
        expect(control.closed).toBe(true)
        expect((yield* llm.inputs)).toHaveLength(1)
      } finally {
        release()
        yield* Deferred.succeed(gate, undefined)
      }
    }), 50_000)

  itNativeTool.instance("V1 settled provider-executed tool permanently forbids later text-only interrupt", () =>
    Effect.gen(function* () {
      captured = undefined
      const { dir, llm } = yield* useServerConfig()
      yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        ...providerCfg(llm.url),
        experimental: { continuous_supervision: true },
      }))
      const reachedTextAfterSettledTool = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      nativeScenario = { reachedTextAfterSettledTool, release }
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const worker = yield* sessions.create({ title: "T09 native provider execution fence" })
      const run = yield* prompt.hostPrompt({
        sessionID: worker.id, agent: "build", model: ref,
        parts: [{ type: "text", text: "Summarize the lookup result without local tool execution." }],
      }).pipe(Effect.forkChild)
      try {
        yield* Deferred.await(reachedTextAfterSettledTool).pipe(Effect.timeout("8 seconds"))
        const control = yield* pollWithTimeout(Effect.sync(() => captured),
          "native provider worker never attached a physical attempt", "8 seconds")
        yield* pollWithTimeout(Effect.gen(function* () {
          const parts = yield* MessageV2.parts(MessageID.make(control.attempt.assistantMessageID))
          return parts.some(part => part.type === "tool" &&
            part.state.status === "completed" &&
            part.metadata?.providerExecuted === true) ? true : undefined
        }), "V1 provider-executed remote tool never reached durable settled state", "8 seconds")
        yield* Effect.sleep("40 millis")
        expect(control.closed).toBe(false)
        // The runtime's live tool maps were cleared by settlement. If the
        // attempt-hazard latch accidentally mirrors only those maps this
        // request will incorrectly succeed and abort provider-owned work.
        expect(yield* control.request(control.attempt)).toBe("unsafe")
        expect(control.closed).toBe(false)
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(run).pipe(Effect.timeout("15 seconds"))
        expect(control.closed).toBe(true)
      } finally {
        nativeScenario = undefined
        yield* Deferred.succeed(release, undefined)
      }
    }), 55_000)

  it.instance("user Stop after an accepted wake never resumes the cancelled worker", () =>
    Effect.gen(function* () {
      captured = undefined
      const { dir, llm } = yield* useServerConfig()
      yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({
        $schema: "https://opencode.ai/config.json", ...providerCfg(llm.url),
        experimental: { continuous_supervision: true },
      }))
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const worker = yield* sessions.create({ title: "T09 user Stop against already accepted wake" })
      const release = yield* Deferred.make<void>()
      yield* llm.push(raw({
        head: [
          { id: "chatcmpl-accepted-then-stop", object: "chat.completion.chunk",
            choices: [{ delta: { role: "assistant" } }] },
          { id: "chatcmpl-accepted-then-stop", object: "chat.completion.chunk",
            choices: [{ delta: { content: "This text is still incomplete." } }] },
        ],
        wait: deferredAsPromise(release),
        tail: [{ id: "chatcmpl-accepted-then-stop", object: "chat.completion.chunk",
          choices: [{ delta: { content: " UNEXPECTED_TAIL", finish_reason: "stop" } }] }],
      }))
      const run = yield* prompt.hostPrompt({
        sessionID: worker.id, agent: "build", model: ref,
        parts: [{ type: "text", text: "A user may always stop me." }],
      }).pipe(Effect.forkChild)
      try {
        yield* llm.wait(1)
        const control = yield* pollWithTimeout(Effect.sync(() => captured),
          "missing current attempt in accepted-wake Stop race", "8 seconds")
        yield* Effect.sleep("70 millis")
        expect(control.closed).toBe(false)
        expect(yield* control.request(control.attempt)).toBe("requested")
        // The human explicit Stop must not be superseded by an earlier
        // untrusted-model-derived hard wake, even if the stream is already
        // tearing down and the provider body remains held.
        yield* prompt.cancel(worker.id)
        yield* Fiber.await(run).pipe(Effect.timeout("12 seconds"))
        expect(control.closed).toBe(true)
        expect(yield* control.request(control.attempt)).toBe("retired")
        expect((yield* llm.inputs)).toHaveLength(1)
      } finally {
        yield* Deferred.succeed(release, undefined)
      }
    }), 50_000)
})
