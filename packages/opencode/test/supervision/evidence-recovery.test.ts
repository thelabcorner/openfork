import { describe, expect, test } from "bun:test"
import { Deferred, Duration, Effect, Fiber, Layer } from "effect"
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
import { MessageID, PartID, SessionID } from "@/session/schema"
import { MessageTable } from "@opencode-ai/core/session/sql"
import { utf8Bytes } from "@opencode-ai/core/supervision/observation"
import { readCanonicalWorkerText, createLiveWorkerTextRecovery, formatCanonicalRecovery, MAX_RECOVERED_UTF8_BYTES, MAX_RECOVERY_SUMMARY_BYTES } from "../../src/supervision/evidence-recovery"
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
import { SupervisionRuntimeGraph } from "../../src/supervision/runtime-graph"
import { buildAuditorPrompt } from "@opencode-ai/core/supervision/auditor-prompt"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { Supervision } from "@opencode-ai/schema/supervision"
import { Message } from "@opencode-ai/llm"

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
const compiled = LayerNode.compile(LayerNode.group([root, testLLMServerNode]), [[SessionSummary.node, summary], [LSP.node, lsp], [MCP.node, mcp], [RuntimeFlags.node, runtimeFlags]])
const it = testEffect(compiled)
const writeText = Effect.fn("test.writeText")(function* (file: string, text: string) { const fs = yield* FSUtil.Service; yield* fs.writeWithDirs(file, text) })
const useServerConfig = Effect.fn("test.useServerConfig")(function* () { const { directory: dir } = yield* TestInstance; const llm = yield* TestLLMServer; yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({ $schema: "https://opencode.ai/config.json", ...providerCfg(llm.url) })); return { dir, llm } })
const waitForBusy = (sessionID: SessionID, duration: Duration.Input = "5 seconds") => pollWithTimeout(Effect.gen(function* () { const status = yield* SessionStatus.Service; const s = yield* status.get(sessionID); return s.type === "busy" ? (true as const) : undefined }), `session ${sessionID} never became busy`, duration)
const deferredAsPromise = <A>(deferred: Deferred.Deferred<A>) => Effect.runPromise(Deferred.await(deferred))

describe("CSM bounded canonical evidence recovery", () => {
  test("thousands of active provider chunks retain a bounded tail without cross-attempt access or hidden reasoning", () => {
    const workerSessionID = SessionID.make("ses_t08_recovery")
    const attempt = {
      sessionID: workerSessionID,
      assistantMessageID: "msg_t08_recovery",
      attemptID: "attempt_active",
      requestSentAt: 123,
    }
    const collector = createLiveWorkerTextRecovery({ workerSessionID, attemptID: attempt.attemptID })
    expect(collector.offer({ kind: "event", attempt: { ...attempt, attemptID: "attempt_foreign" },
      event: { kind: "text_delta", text: "FOREIGN_PREFIX", partID: "prt_other" } })).toBe(false)
    for (let i = 0; i < 4096; i++) {
      collector.offer({ kind: "event", attempt,
        event: { kind: "text_delta", text: "a", partID: "prt_active" } })
    }
    collector.offer({ kind: "event", attempt,
      event: { kind: "reasoning_delta", reasoning: "OPAQUE_REASONING_DO_NOT_READ", partID: "prt_reasoning" } })
    collector.offer({ kind: "event", attempt,
      event: { kind: "text_delta", text: " Bearer longsecrettokenwordandbits", partID: "prt_active" } })
    const tail = collector.snapshot({ workerSessionID, attemptID: attempt.attemptID })
    expect(tail.status).toBe("available")
    if (tail.status === "available") {
      expect(tail.complete).toBe(false)
      expect(tail.truncated).toBe(true)
      expect(utf8Bytes(tail.text)).toBeLessThanOrEqual(MAX_RECOVERED_UTF8_BYTES)
      expect(tail.text).toContain("Bearer [redacted]")
      expect(tail.text).not.toContain("longsecrettokenwordandbits")
      expect(tail.text).not.toContain("FOREIGN_PREFIX")
      expect(tail.text).not.toContain("OPAQUE_REASONING_DO_NOT_READ")
    }
    expect(collector.snapshot({ workerSessionID: SessionID.make("ses_another"), attemptID: attempt.attemptID }))
      .toEqual({ status: "unavailable", reason: "stale_attempt" })
    expect(collector.snapshot({ workerSessionID, attemptID: "attempt_stale" }))
      .toEqual({ status: "unavailable", reason: "stale_attempt" })
    collector.close()
    expect(collector.snapshot({ workerSessionID, attemptID: attempt.attemptID }))
      .toEqual({ status: "unavailable", reason: "stale_attempt" })
    expect(collector.offer({ kind: "event", attempt,
      event: { kind: "text_delta", text: "LATE", partID: "prt_active" } })).toBe(false)
  })


  it.instance("real V1 streamed worker text is scoped, redacted and bounded, never tool/reasoning/synthetic/user/other session", () =>
    Effect.gen(function* () {
      yield* useServerConfig()
      const llm = yield* TestLLMServer
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const worker = yield* sessions.create({ title: "T08 bounded text-only recovery" })
      const foreign = yield* sessions.create({ title: "Other unrelated session" })
      const workerGate = yield* Deferred.make<void>()
      const secret = "Bearer verysecretBearerTokenShouldNotEgress"
      const apiKey = "sk-abcdefghijklmnopqrsSECRET"
      const visible = "The assistant is working on the fixture and its visible answer is incomplete. " +
        "α".repeat(4500) + " " + secret + " " + apiKey + " " + "🎯".repeat(60)
      const signals: WorkerAttemptSignal[] = []
      let live: ReturnType<typeof createLiveWorkerTextRecovery> | undefined
      const release = observeWorkerAttempt(worker.id, (signal) => {
        signals.push(signal)
        if (signal.kind === "started") {
          live = createLiveWorkerTextRecovery({ workerSessionID: worker.id, attemptID: signal.attempt.attemptID })
        } else live?.offer(signal)
      })
      yield* llm.push(raw({
        head: [
          { id: "chatcmpl-evidence", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] },
          { id: "chatcmpl-evidence", object: "chat.completion.chunk", choices: [{ delta: { content: visible } }] },
        ],
        wait: deferredAsPromise(workerGate),
        tail: [{
          id: "chatcmpl-evidence", object: "chat.completion.chunk",
          choices: [{ delta: { content: " work completed" }, finish_reason: "stop" }],
        }],
      }))
      try {
        const run = yield* prompt.hostPrompt({
          sessionID: worker.id, agent: "build", model: ref,
          parts: [{ type: "text", text: "Produce only fixture text; this is a bounded source-read test." }],
        }).pipe(Effect.forkChild)
        yield* llm.wait(1)
        const started = yield* pollWithTimeout(Effect.sync(() =>
          signals.find((signal) => signal.kind === "started")
        ), "worker attempt identity not published", "10 seconds")
        const assistantMessageID = MessageID.make(started.attempt.assistantMessageID)
        // The canonical V1 part is intentionally empty during some held
        // provider attempts. Never invent a materialized stream event.
        const canonicalHeld = yield* readCanonicalWorkerText({ workerSessionID: worker.id, assistantMessageID })
        expect(canonicalHeld).toEqual({ status: "unavailable", reason: "visible_text_unavailable" })
        const recovered = yield* pollWithTimeout(Effect.sync(() => {
          const current = live?.snapshot({
            workerSessionID: worker.id, attemptID: started.attempt.attemptID,
          })
          return current?.status === "available" ? current : undefined
        }), "active provider visible-text suffix never captured", "5 seconds")
        expect(recovered.source).toBe("host_observed_text_tail")
        expect(signals.some((signal) => signal.kind === "finished")).toBe(false)
        expect(recovered.status).toBe("available")
        expect(utf8Bytes(recovered.text)).toBeLessThanOrEqual(MAX_RECOVERED_UTF8_BYTES)
        expect(recovered.text).toContain("Bearer [redacted]")
        expect(recovered.text).not.toContain(secret)
        expect(recovered.text).not.toContain(apiKey)
        expect(recovered.complete).toBe(false)
        expect(recovered.truncated).toBe(true)

        const crossSession = yield* readCanonicalWorkerText({
          workerSessionID: foreign.id, assistantMessageID,
        })
        expect(crossSession).toEqual({ status: "unavailable", reason: "message_missing" })
        const root = (yield* MessageV2.page({ sessionID: worker.id, limit: 20 })).items
          .find((message) => message.info.role === "user")
        expect(root).toBeDefined()
        const nonAssistant = yield* readCanonicalWorkerText({
          workerSessionID: worker.id, assistantMessageID: MessageID.make(root!.info.id),
        })
        expect(nonAssistant).toEqual({ status: "unavailable", reason: "not_assistant" })

        yield* sessions.updatePart({
          id: PartID.ascending(), messageID: assistantMessageID,
          sessionID: worker.id, type: "reasoning",
          text: "PRIVATE_REASONING_MUST_NOT_BE_EXPOSED", time: { start: Date.now() },
        })
        yield* sessions.updatePart({
          id: PartID.ascending(), messageID: assistantMessageID,
          sessionID: worker.id, type: "text", synthetic: true,
          text: "SYNTHETIC_TOOL_LIKE_CONTEXT_MUST_NOT_BE_EXPOSED",
        })
        const after = live?.snapshot({
          workerSessionID: worker.id, attemptID: started.attempt.attemptID,
        })
        expect(after?.status).toBe("available")
        if (after?.status === "available") {
          expect(after.text).not.toContain("PRIVATE_REASONING_MUST_NOT_BE_EXPOSED")
          expect(after.text).not.toContain("SYNTHETIC_TOOL_LIKE_CONTEXT_MUST_NOT_BE_EXPOSED")
        }
        const summary = formatCanonicalRecovery({ from: 7, to: 19 }, recovered)
        expect(summary).toContain("missing for sequence 7-19")
        expect(summary).toContain("NOT repaired")
        expect(summary).toContain("untrusted")
        expect(utf8Bytes(summary)).toBeLessThanOrEqual(MAX_RECOVERY_SUMMARY_BYTES)
        expect(summary).not.toContain(secret)

        yield* Deferred.succeed(workerGate, undefined)
        yield* Fiber.join(run)
        const persisted = yield* readCanonicalWorkerText({ workerSessionID: worker.id, assistantMessageID })
        expect(persisted.status).toBe("available")
        if (persisted.status === "available") {
          expect(utf8Bytes(persisted.text)).toBeLessThanOrEqual(MAX_RECOVERED_UTF8_BYTES)
          expect(persisted.text).not.toContain("PRIVATE_REASONING_MUST_NOT_BE_EXPOSED")
          expect(persisted.text).not.toContain("SYNTHETIC_TOOL_LIKE_CONTEXT_MUST_NOT_BE_EXPOSED")
          expect(persisted.text).not.toContain(secret)
        }
        live?.close()
        expect(live?.snapshot({ workerSessionID: worker.id, attemptID: started.attempt.attemptID }))
          .toEqual({ status: "unavailable", reason: "stale_attempt" })
        const { db } = yield* Database.Service
        yield* db.update(MessageTable).set({ context_opaque: true })
          .where(eq(MessageTable.id, assistantMessageID)).run()
        expect(yield* readCanonicalWorkerText({
          workerSessionID: worker.id, assistantMessageID,
        })).toEqual({ status: "unavailable", reason: "opaque_message" })
      } finally {
        release()
        yield* Deferred.succeed(workerGate, undefined)
      }
    }), 45_000)

  it.instance("unknown canonical history reports a truthful incomplete gap, not a fabricated recovery", () =>
    Effect.gen(function* () {
      const missing = {
        status: "unavailable" as const, reason: "history_read_failed" as const,
      }
      const summary = formatCanonicalRecovery({ from: 1, to: 500 }, missing)
      expect(summary).toContain("missing for sequence 1-500")
      expect(summary).toContain("history_read_failed")
      expect(summary).toContain("do not infer the missing events")
      expect(utf8Bytes(summary)).toBeLessThanOrEqual(MAX_RECOVERY_SUMMARY_BYTES)
    }), 10_000)
})
