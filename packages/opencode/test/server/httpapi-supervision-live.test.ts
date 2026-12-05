import { afterEach, describe, expect } from "bun:test"
import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { SessionExecutionOwner } from "@opencode-ai/core/session/execution-owner"
import { Config, Deferred, Effect, Fiber, Layer } from "effect"
import { Config as HostConfig } from "../../src/config/config"
import { SessionID } from "@/session/schema"
import { HttpClient, HttpClientRequest, HttpClientResponse, HttpRouter, HttpServer } from "effect/unstable/http"
import { layerWebSocketConstructorGlobal } from "effect/unstable/socket/Socket"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import * as AppBackgroundJob from "../../src/background/job"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Database } from "@opencode-ai/core/database/database"
import { GoalAutomation } from "@opencode-ai/core/goal/automation"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { SessionTelemetry } from "@opencode-ai/core/session/telemetry"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Goal } from "@opencode-ai/core/goal"
import { GoalContext } from "@opencode-ai/core/goal/context"
import * as CurrentParts from "@opencode-ai/core/session/current-parts"
import { InstanceBootstrap as InstanceBootstrapService } from "../../src/project/bootstrap-service"
import { InstanceStore } from "../../src/project/instance-store"
import { Project } from "../../src/project/project"
import { Workspace } from "../../src/control-plane/workspace"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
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
import { Agent as AgentSvc } from "../../src/agent/agent"
import { Command } from "../../src/command"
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
import { Skill } from "../../src/skill"
import { Snapshot } from "../../src/snapshot"
import { Todo } from "../../src/session/todo"
import { ToolInterrupt } from "@/tool/interrupt"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ProjectID } from "@opencode-ai/schema/project-id"
import { WorkspaceID } from "@opencode-ai/schema/workspace-id"
import { Model } from "@opencode-ai/schema/model"
import { Provider } from "@opencode-ai/schema/provider"
import * as SupervisionRepository from "@opencode-ai/core/supervision/repository"
import { EventV2 } from "@opencode-ai/core/event"
import { SessionInputTable } from "@opencode-ai/core/session/sql"
import { eq } from "drizzle-orm"
import { SupervisionRuntimeGraph } from "../../src/supervision/runtime-graph"
import { makeCompletionOperatorHost, prepareOperatorControl, applyPreparedOperatorControl } from "../../src/supervision/operator-control"
import { makeNativeCompletionConfirmation } from "../../../desktop/src/main/completion-confirmation"
import { createCompletionControlClient } from "../../../desktop/src/main/completion-control-client"
import { dispatchCompletionControl } from "../../../desktop/src/main/completion-control-dispatch"
import { parseSidecarCommand } from "../../../desktop/src/main/sidecar-protocol"
import { queueReviewedDraft } from "../../../app/src/components/supervision-completion-control"
import { SupervisionIntervention } from "@opencode-ai/core/supervision/intervention"
import { SpecialAgentSession } from "@opencode-ai/core/special-agent-session"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { TestInstance } from "../fixture/fixture"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"
import { raw, TestLLMServer } from "../lib/llm-server"
import path from "path"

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
const summary = Layer.succeed(SessionSummary.Service, SessionSummary.Service.of({ summarize: () => Effect.void, diff: () => Effect.succeed([]), computeDiff: () => Effect.succeed([]) }))
const runtimeFlags = RuntimeFlags.layer({ experimentalEventSystem: true })
const ref = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") }
const cfgBase = { provider: { test: { name: "Test", id: "test", env: [], npm: "@ai-sdk/openai-compatible", models: { "test-model": { id: "test-model", name: "Test Model", attachment: false, reasoning: false, temperature: false, tool_call: true, release_date: "2025-01-01", limit: { context: 100000, output: 10000 }, cost: { input: 0, output: 0 }, options: {} } }, options: { apiKey: "test-key", baseURL: "http://localhost:1/v1" } } } }
function providerCfg(url: string) { return { provider: { test: { ...cfgBase.provider.test, options: { ...cfgBase.provider.test.options, baseURL: url } } } } }
const testLLMServerNode = LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] })

const originalWorkspaces = Flag.OPENCODE_EXPERIMENTAL_WORKSPACES
const noopBootstrapLayer = Layer.succeed(
  InstanceBootstrapService.Service,
  InstanceBootstrapService.Service.of({ gate: Effect.void, warmup: Effect.void }),
)
const appLayer = AppNodeBuilder.build(
  LayerNode.group([
    testLLMServerNode,
    InstanceStore.node,
    Project.node,
    Session.node,
    Workspace.node,
    Database.node,
    SessionTelemetry.node,
    SessionExecutionOwner.node,
    GoalAutomation.node,
    Goal.node,
    GoalContext.node,
    SessionRunState.node,
    SessionProjector.node,
    SessionCompaction.node,
    Instruction.node,
    SystemPrompt.node,
    SessionPrompt.node,
    SessionProcessor.node,
    SessionRevert.node,
    Session.node,
    MessageV2.node,
    LLM.node,
    Env.node,
    AgentSvc.node,
    Command.node,
    Permission.node,
    Plugin.node,
    HostConfig.node,
    ProviderSvc.node,
    LSP.node,
    MCP.node,
    FSUtil.node,
    AppBackgroundJob.node,
    SessionStatus.node,
    EventV2Bridge.node,
    Question.node,
    Todo.node,
    ToolRegistry.node,
    ToolInterrupt.node,
    Skill.node,
    Git.node,
    Ripgrep.node,
    Format.node,
    Truncate.node,
    Image.node,
    CrossSpawnSpawner.node,
    RuntimeFlags.node,
    SupervisionRepository.node,
    SupervisionRuntimeGraph.node,
    EventV2.node,
    SupervisionIntervention.node,
    SpecialAgentSession.node,
  ]),
  [
    [InstanceStore.bootstrapNode, noopBootstrapLayer],
    [SessionSummary.node, summary],
    [LSP.node, lsp],
    [MCP.node, mcp],
    [RuntimeFlags.node, runtimeFlags],
  ],
)
const servedRoutes: Layer.Layer<never, Config.ConfigError, HttpServer.HttpServer> = HttpRouter.serve(
  HttpApiApp.routes,
  { disableListenLog: true, disableLogger: true },
)
const httpApiLayer = servedRoutes.pipe(
  Layer.provide(layerWebSocketConstructorGlobal),
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provideMerge(NodeServices.layer),
)
const it = testEffect(Layer.mergeAll(appLayer, httpApiLayer))

function requestJson<T>(p: string, init?: RequestInit) {
  const url = new URL(p, "http://localhost")
  return HttpClientRequest.fromWeb(new Request(url, init)).pipe(
    HttpClientRequest.setUrl(url.pathname),
    HttpClient.execute,
    Effect.flatMap((response) => {
      if (response.status !== 200)
        return response.text.pipe(Effect.flatMap((text) => Effect.die(new Error(`${response.status}: ${text}`))))
      return response.json.pipe(Effect.map((value) => value as T))
    }),
  )
}

const waitForBusy = (sessionID: SessionID) => pollWithTimeout(Effect.gen(function* () {
  const status = yield* SessionStatus.Service
  const s = yield* status.get(sessionID)
  return s.type === "busy" ? (true as const) : undefined
}), `session ${sessionID} never became busy`, "5 seconds")
const deferredAsPromise = <A>(deferred: Deferred.Deferred<A>) => Effect.runPromise(Deferred.await(deferred))
const writeText = Effect.fn("test.writeText")(function* (file: string, text: string) { const fs = yield* FSUtil.Service; yield* fs.writeWithDirs(file, text) })

type SupervisionStatusJson = {
  enabled: boolean
  phase: string
  coverage: null | { producedThrough: number; reviewedThrough: number }
  pair: null | { supervisionID: string; epoch: number; auditorSessionID: string | null }
  completion?: { state: string; reason: string | null; independentTaskProof: false; decisionID: string | null }
}

/**
 * Same-process live-API projection: a worker driven through the direct host
 * path while the HTTP status endpoint reads a live observing/reviewing
 * projection from the same process graph. No live models; all provider I/O
 * is the mock TestLLMServer.
 */
describe("CSM same-process live API projection", () => {
  it.instance("T11 native confirmation through private command dispatch and conditional HTTP wake", () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const llm = yield* TestLLMServer
      yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({
        $schema: "https://opencode.ai/config.json", ...providerCfg(llm.url),
        experimental: { continuous_supervision: true },
      }))
      const sessions = yield* Session.Service
      const repository = yield* SupervisionRepository.Service
      const config = yield* HostConfig.Service
      const events = yield* EventV2.Service
      const graph = yield* SupervisionRuntimeGraph.Service
      const { db } = yield* Database.Service
      const worker = yield* sessions.create({ title: "Native reviewed wake", agent: "build",
        model: { providerID: ref.providerID, id: ref.modelID, variant: "default" } })
      const scope = { workerSessionID: worker.id, projectID: ProjectID.make(worker.projectID),
        workspaceID: worker.workspaceID ? WorkspaceID.make(worker.workspaceID) : null, directory: worker.directory }
      const pair = yield* repository.enable({ scope, expectedRevision: 0,
        policy: { tier: "guidance", allowCrossRoute: true, model: Model.Ref.make({
          providerID: Provider.ID.make("test"), id: Model.ID.make("test-model"),
        }) }, consent: { experimentalOptIn: true, dataSharing: true } })
      const rows = () => db.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, worker.id)).all()
      const host = makeCompletionOperatorHost({
        preview: raw => Effect.runPromise(prepareOperatorControl(raw).pipe(
          Effect.provideService(Session.Service, sessions), Effect.provideService(SupervisionRepository.Service, repository),
          Effect.provideService(HostConfig.Service, config))),
        apply: prepared => Effect.runPromise(applyPreparedOperatorControl(prepared).pipe(
          Effect.provideService(EventV2.Service, events), Effect.provideService(SupervisionRepository.Service, repository),
          Effect.provideService(HostConfig.Service, config), Effect.provideService(SupervisionRuntimeGraph.Service, graph))),
      })
      // Real renderer helper, main-owned modal orchestration, desktop
      // correlation/parser and sidecar dispatcher. Only the IPC transport and
      // the human's modal response are substituted in this disposable fixture.
      let deliver: (value: unknown) => void = () => {}
      let close!: () => void
      const exit = new Promise<void>(resolve => { close = resolve })
      yield* Effect.addFinalizer(() => Effect.sync(close))
      const owner = { CompletionOperatorHost: host }
      const commands: string[] = []
      const client = createCompletionControlClient({
        send: value => {
          const cmd = parseSidecarCommand(JSON.parse(JSON.stringify(value)))
          if (cmd?.type !== "completion-control") throw new Error("Unexpected command")
          commands.push(cmd.request.action)
          void dispatchCompletionControl({ current: () => owner, stopping: () => false,
            postMessage: response => deliver(JSON.parse(JSON.stringify(response))) }, cmd.id, cmd.request)
        },
        listen: listener => { deliver = listener; return () => { deliver = () => {} } },
        exit,
      })
      const intent = { action: "queue" as const, workerSessionID: worker.id,
        supervisionID: pair.key.supervisionID, epoch: pair.key.epoch, expectedRevision: pair.revision,
        task: "Return the exact fixture result.", acceptanceCriteria: ["Report the verified result."], allowOneCorrection: false }
      const url = "http://127.0.0.1:4096"
      let approve = false
      let cleared = 0
      const native = makeNativeCompletionConfirmation({
        localTarget: () => ({ url, client }),
        confirm: async (_intent, detail) => {
          expect(detail).toContain(intent.task)
          expect(detail).toContain(intent.acceptanceCriteria[0]!)
          expect(await Effect.runPromise(rows())).toHaveLength(0)
          return approve
        },
      })
      const queue = () => queueReviewedDraft({ url, intent,
        platform: { available: async () => true, confirm: (server, raw) => native(server, raw, () => true) },
        clearIfUnchanged: () => { cleared++ },
      })
      expect(yield* Effect.promise(queue)).toEqual({ state: "cancelled" })
      expect(commands).toEqual(["prepare", "cancel"])
      expect(cleared).toBe(0)
      expect(yield* rows()).toHaveLength(0)
      approve = true
      const receipt = yield* Effect.promise(queue)
      if (receipt.state !== "applied" || !receipt.queuedRootMessageID) throw new Error("No confirmed root")
      const root = receipt.queuedRootMessageID
      expect(commands).toEqual(["prepare", "cancel", "prepare", "commit"])
      expect(cleared).toBe(1)
      expect(yield* rows()).toHaveLength(1)
      expect((yield* rows())[0]?.promoted_seq).toBeNull()
      expect(yield* llm.hits).toHaveLength(0)
      const statusURL = `/session/${worker.id}/supervision`
      expect((yield* requestJson<SupervisionStatusJson>(statusURL)).completion?.reason).toBe("human_root_not_promoted")
      const wake = (rootMessageID: string, expectedRevision = receipt.revision) => {
        const endpoint = `/session/${worker.id}/wake-reviewed-task`
        return HttpClientRequest.fromWeb(new Request("http://localhost" + endpoint, {
          method: "POST", headers: { "content-type": "application/json", "x-opencode-directory": dir },
          body: JSON.stringify({ rootMessageID, supervisionID: pair.key.supervisionID,
            epoch: pair.key.epoch, expectedRevision }),
        })).pipe(HttpClientRequest.setUrl(endpoint), HttpClient.execute)
      }
      expect((yield* wake("msg_wrong_root")).status).toBe(400)
      expect((yield* wake(root, pair.revision)).status).toBe(400)
      // A durable Pause wins over a delayed click. Unlike Resume, the
      // conditional wake must never clear it or promote the queued root.
      const pausedAt = Date.now()
      yield* sessions.setPaused({ sessionID: worker.id, pausedAt })
      expect((yield* wake(root)).status).toBe(400)
      expect((yield* sessions.get(worker.id)).pausedAt).toBe(pausedAt)
      expect((yield* rows())[0]?.promoted_seq).toBeNull()
      expect(yield* llm.hits).toHaveLength(0)
      // Explicit fixture unpause, without waking anything.
      yield* sessions.setPaused({ sessionID: worker.id, pausedAt: undefined })
      const terminal = { id: "chatcmpl-reviewed-wake", object: "chat.completion.chunk",
        choices: [{ delta: { tool_calls: [{ index: 0, id: "call-reviewed-wake", type: "function",
          function: { name: "supervision_decision", arguments: "" } }] }, finish_reason: "tool_calls" }] }
      yield* llm.pushMatch(hit => {
        const body = JSON.stringify(hit.body)
        const ref = body.match(/csm_final_[a-f0-9]{64}/)?.[0]
        if (!ref || !body.includes("supervision_decision")) return false
        terminal.choices[0]!.delta.tool_calls[0]!.function.arguments = JSON.stringify({
          kind: "observe", confidence: "medium", reason: "No specific objection.", evidenceRefs: [ref],
        })
        return true
      }, raw({ head: [{ id: "chatcmpl-reviewed-wake", object: "chat.completion.chunk",
        choices: [{ delta: { role: "assistant" } }] }], tail: [terminal] }))
      yield* llm.toolMatch(hit => JSON.stringify(hit.body).includes("supervision_decision"),
        "supervision_decision", { kind: "observe", confidence: "medium", reason: "Continue.", evidenceRefs: [] })
      yield* llm.text("The verified fixture result.")
      expect((yield* wake(root)).status).toBe(204)
      const settled = yield* pollWithTimeout(requestJson<SupervisionStatusJson>(statusURL).pipe(
        Effect.map(s => s.completion?.state === "no_objection" ? s : undefined)),
        "Confirmed task did not reach terminal review via HTTP wake", "15 seconds")
      expect(settled.completion?.independentTaskProof).toBe(false)
      expect((yield* rows())[0]?.promoted_seq).not.toBeNull()
      expect((yield* llm.hits).filter(hit => JSON.stringify(hit.body).includes("csm_final_"))).toHaveLength(1)
      expect((yield* wake(root)).status).toBe(400)
      expect(yield* rows()).toHaveLength(1)
    }),
    { git: false, config: { formatter: false, lsp: false, experimental: { continuous_supervision: true } } as never },
    40_000,
  )

  it.instance("HTTP completion status is pending only during an exact live review; disable cancels it without cancelling the worker", () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const llm = yield* TestLLMServer
      yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({
        $schema: "https://opencode.ai/config.json", ...providerCfg(llm.url),
        experimental: { continuous_supervision: true },
      }))
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const repository = yield* SupervisionRepository.Service
      const worker = yield* sessions.create({ title: "Terminal review HTTP projection" })
      const scope = { workerSessionID: worker.id, projectID: ProjectID.make(worker.projectID),
        workspaceID: worker.workspaceID ? WorkspaceID.make(worker.workspaceID) : null, directory: worker.directory }
      const pair = yield* repository.enable({ scope, expectedRevision: 0,
        policy: { tier: "guidance", model: Model.Ref.make({ id: Model.ID.make("test-model"), providerID: Provider.ID.make("test") }), allowCrossRoute: true },
        consent: { experimentalOptIn: true, dataSharing: true } })
      const root = yield* prompt.prompt({ sessionID: worker.id, agent: "build", model: ref, noReply: true,
        parts: [{ type: "text", text: "Verify the fixture." }] })
      yield* repository.grantCompletionConsent({ scope, key: pair.key, expectedRevision: pair.revision,
        rootMessageID: SessionMessage.ID.make(root.info.id), explicitOptIn: true, allowOneCorrection: true,
        objective: "Verify the fixture.", acceptanceCriteria: ["Provide verification evidence."] })
      const gate = yield* Deferred.make<void>()
      let dispatched = false
      yield* llm.pushMatch(hit => {
        if (!JSON.stringify(hit.body).includes("csm_final_")) return false
        dispatched = true
        return true
      }, raw({
        head: [{ id: "chatcmpl-terminal-http", object: "chat.completion.chunk",
          choices: [{ delta: { role: "assistant" } }] }],
        wait: deferredAsPromise(gate),
        tail: [{ id: "chatcmpl-terminal-http", object: "chat.completion.chunk",
          choices: [{ delta: {}, finish_reason: "stop" }] }],
      }))
      yield* llm.toolMatch(hit => JSON.stringify(hit.body).includes("supervision_decision"),
        "supervision_decision", { kind: "observe", confidence: "medium", reason: "Continue.", evidenceRefs: [] })
      yield* llm.text("The fixture is finished.")
      const endpoint = `/session/${worker.id}/supervision`
      const run = yield* prompt.loop({ sessionID: worker.id }).pipe(Effect.forkChild)
      try {
        yield* pollWithTimeout(Effect.sync(() => dispatched ? true : undefined), "Terminal auditor not dispatched", "5 seconds")
        const seen = yield* requestJson<SupervisionStatusJson>(endpoint)
        expect(seen.completion?.state).toBe("review_pending")
        expect(seen.completion?.independentTaskProof).toBe(false)
        expect((yield* repository.status(scope))?.completion?.state).toBe("outcome_unknown")
        const current = (yield* repository.current(scope))!
        yield* requestJson<unknown>(endpoint + "/disable", { method: "POST",
          headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedRevision: current.revision }) })
        // The provider gate stays CLOSED. Disable must wake the terminal
        // reviewer, not merely wait out its three-second timeout.
        const result = yield* Fiber.join(run).pipe(Effect.timeout("2 seconds"))
        expect(result.info.role).toBe("assistant")
        const after = yield* requestJson<SupervisionStatusJson>(endpoint)
        expect(after.enabled).toBe(false)
        expect(after.completion?.state).toBe("stale")
        expect((yield* repository.history(scope, 20)).filter(r => r.decision.kind === "object_completion")).toEqual([])
        expect((yield* llm.hits).filter(hit => !JSON.stringify(hit.body).includes("supervision_decision"))).toHaveLength(1)
      } finally {
        yield* Deferred.succeed(gate, undefined)
      }
    }),
    { git: false, config: { formatter: false, lsp: false, experimental: { continuous_supervision: true } } as never },
    30_000,
  )

  it.instance("HTTP status reports live observing coverage during a held worker attempt", () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const llm = yield* TestLLMServer
      yield* writeText(path.join(dir, "opencode.json"), JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        ...providerCfg(llm.url),
        experimental: { continuous_supervision: true },
      }))
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const repository = yield* SupervisionRepository.Service
      const worker = yield* sessions.create({ title: "Same-process live worker" })
      const live = yield* sessions.get(worker.id)
      const scope = { workerSessionID: worker.id, projectID: ProjectID.make(live.projectID), workspaceID: live.workspaceID ? WorkspaceID.make(live.workspaceID) : null, directory: live.directory }
      const policy = { tier: "guidance" as const, model: Model.Ref.make({ id: Model.ID.make("test-model"), providerID: Provider.ID.make("test") }), allowCrossRoute: true }
      yield* repository.enable({ scope, policy, expectedRevision: 0, consent: { experimentalOptIn: true, dataSharing: true } })
      const prefix = "Same-process live worker prefix that is long enough to wake the review scheduler promptly."
      const guidance = "Same-process: verify the drafted result before finishing."
      const workerGate = yield* Deferred.make<void>()
      yield* llm.push(raw({ head: [{ id: "chatcmpl-live-worker", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] }, { id: "chatcmpl-live-worker", object: "chat.completion.chunk", choices: [{ delta: { content: prefix } }] }], wait: deferredAsPromise(workerGate), tail: [{ id: "chatcmpl-live-worker", object: "chat.completion.chunk", choices: [{ delta: { content: " natural finish" }, finish_reason: "stop" }] }] }))
      yield* llm.pushMatch(
        (hit) => JSON.stringify(hit.body).includes("supervision_decision"),
        raw({
          head: [{ id: "chatcmpl-live-auditor", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] }],
          tail: [{ id: "chatcmpl-live-auditor", object: "chat.completion.chunk", choices: [{ delta: { tool_calls: [{ index: 0, id: "call-live-auditor", type: "function", function: { name: "supervision_decision", arguments: JSON.stringify({ kind: "steer", confidence: "medium", reason: "Held prefix omits verification.", evidenceRefs: ["csm_ev_2"], guidance }) } }] }, finish_reason: "tool_calls" }] }],
        }),
      )
      yield* llm.text("after-live-steer")
      const run = yield* prompt.hostPrompt({ sessionID: worker.id, agent: "build", model: ref, parts: [{ type: "text", text: "Draft it live." }] }).pipe(Effect.forkChild)
      try {
        yield* llm.wait(1)
        yield* waitForBusy(worker.id)
        const seen = yield* pollWithTimeout(requestJson<SupervisionStatusJson>(`/session/${worker.id}/supervision`).pipe(
          Effect.map((status): SupervisionStatusJson | undefined =>
            status.enabled && status.pair && status.coverage && status.coverage.producedThrough >= 2 &&
            ["observing", "reviewing", "degraded"].includes(status.phase)
              ? status
              : undefined,
          ),
        ), "HTTP status never reported live observing coverage during the held attempt", "20 seconds")
        expect(["observing", "reviewing"]).toContain(seen.phase)
        expect(seen.pair?.auditorSessionID).not.toBeNull()
        expect(seen.pair?.auditorSessionID).not.toBe(worker.id)
        yield* Deferred.succeed(workerGate, undefined as void)
        yield* Fiber.join(run)
        yield* llm.wait(3)
        const after = yield* requestJson<SupervisionStatusJson>(`/session/${worker.id}/supervision`)
        expect(after.enabled).toBe(true)
      } finally {
        yield* Deferred.succeed(workerGate, undefined as void)
      }
    }),
    { git: false, config: { formatter: false, lsp: false, experimental: { continuous_supervision: true } } as never },
    50_000,
  )
})

afterEach(async () => {
  Flag.OPENCODE_EXPERIMENTAL_WORKSPACES = originalWorkspaces
  await disposeAllInstances()
  await resetDatabase()
})
