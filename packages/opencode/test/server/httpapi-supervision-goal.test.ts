import { afterEach, describe, expect } from "bun:test"
import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { SessionExecutionOwner } from "@opencode-ai/core/session/execution-owner"
import { Config, Effect, Layer } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse, HttpRouter, HttpServer } from "effect/unstable/http"
import { layerWebSocketConstructorGlobal } from "effect/unstable/socket/Socket"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Database } from "@opencode-ai/core/database/database"
import { GoalAutomation } from "@opencode-ai/core/goal/automation"
import { Goal } from "@opencode-ai/core/goal"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { SessionTelemetry } from "@opencode-ai/core/session/telemetry"
import * as CurrentParts from "@opencode-ai/core/session/current-parts"
import * as AppBackgroundJob from "../../src/background/job"
import { InstanceBootstrap as InstanceBootstrapService } from "../../src/project/bootstrap-service"
import { InstanceStore } from "../../src/project/instance-store"
import { Project } from "../../src/project/project"
import { Workspace } from "../../src/control-plane/workspace"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"
import { SessionRunState } from "@/session/run-state"
import { SessionOperatorRecovery } from "@/session/operator-stop"
import { PendingResponseRegistry } from "@/server/pending-response-registry"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Permission } from "@/permission"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const originalWorkspaces = Flag.OPENCODE_EXPERIMENTAL_WORKSPACES
const noopBootstrapLayer = Layer.succeed(
  InstanceBootstrapService.Service,
  InstanceBootstrapService.Service.of({ gate: Effect.void, warmup: Effect.void }),
)
const appLayer = AppNodeBuilder.build(
  LayerNode.group([
    InstanceStore.node,
    Project.node,
    Session.node,
    Workspace.node,
    Database.node,
    SessionTelemetry.node,
    SessionExecutionOwner.node,
    GoalAutomation.node,
    Goal.node,
    SessionRunState.node,
    SessionOperatorRecovery.node,
    PendingResponseRegistry.node,
    Permission.node,
    EventV2Bridge.node,
    AppBackgroundJob.node,
    CurrentParts.node,
    Ripgrep.node,
  ]),
  [[InstanceStore.bootstrapNode, noopBootstrapLayer]],
)
const servedRoutes: Layer.Layer<never, Config.ConfigError, HttpServer.HttpServer> = HttpRouter.serve(
  HttpApiApp.routes,
  {
    disableListenLog: true,
    disableLogger: true,
  },
)
const httpApiLayer = servedRoutes.pipe(
  Layer.provide(layerWebSocketConstructorGlobal),
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provideMerge(NodeServices.layer),
)
const it = testEffect(Layer.mergeAll(appLayer, httpApiLayer))

function request(path: string, init?: RequestInit) {
  const url = new URL(path, "http://localhost")
  return HttpClientRequest.fromWeb(new Request(url, init)).pipe(
    HttpClientRequest.setUrl(url.pathname),
    HttpClient.execute,
  )
}

function requestJson<T>(path: string, init?: RequestInit) {
  return request(path, init).pipe(
    Effect.flatMap((response) => {
      if (response.status !== 200)
        return response.text.pipe(Effect.flatMap((text) => Effect.die(new Error(`${response.status}: ${text}`))))
      return response.json.pipe(Effect.map((value) => value as T))
    }),
  )
}

const enabledConfig = { formatter: false, lsp: false, experimental: { continuous_supervision: true } } as const

describe("CSM focused Goal HttpApi fencing", () => {
  const payload = {
    policy: {
      tier: "guidance",
      model: { providerID: "opencode-go", modelID: "hungerg-free" },
      allowCrossRoute: false,
    },
    expectedRevision: 0,
    consent: { experimentalOptIn: true, dataSharing: false },
  }
  const enable = (sessionID: string, expectedRevision = 0) => request(`/session/${sessionID}/supervision/enable`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...payload, expectedRevision }),
  })
  const focus = Effect.fn("test.focusActiveGoal")(function* (sessionID: string, projectID: Parameters<Goal.Interface["create"]>[0]["projectID"]) {
    const goals = yield* Goal.Service
    const draft = yield* goals.create({
      projectID,
      title: "Focused Goal conflict fixture",
      objective: "Keep the Goal's independent auditor authoritative",
      criteria: ["Only canonical Goal verification can mark completion"],
    })
    const started = yield* goals.transition({
      id: draft.goal.id, expectedRevision: draft.goal.revision, action: "start",
    })
    yield* goals.focus({ goalID: started.goal.id, sessionID: SessionID.make(sessionID) })
    return started
  })

  it.instance("GET status exposes focused-Goal conflict without workspace instance bootstrap", () =>
    Effect.gen(function* () {
      const session = yield* Session.use.create({ title: "CSM status with focused Goal" })
      const store = yield* InstanceStore.Service
      const original = store.load.bind(store)
      let instanceLoads = 0
      const counting = (...args: Parameters<typeof original>) => Effect.suspend(() => {
        instanceLoads++
        return original(...args)
      })
      // @ts-expect-error isolated read-side probe
      store.load = counting
      try {
        const enabled = yield* enable(session.id)
        expect(enabled.status).toBe(200)
        // Explicit enable provisions a durable auditor identity immediately.
        // Goal focus suppresses live supervision, not that inspectable child.
        const enabledPair = (yield* enabled.json) as { auditorSessionID: string | null }
        expect(enabledPair.auditorSessionID).toStartWith("ses_sa_supervisionauditor_")
        const goal = yield* focus(session.id, session.projectID)
        const current = yield* requestJson<{
          enabled: boolean
          phase: string
          blocked: string | null
          capabilities: { softSteer: boolean; enforce: boolean }
          pair: { auditorSessionID: string | null } | null
        }>(`/session/${session.id}/supervision`)
        expect(current.enabled).toBe(true)
        expect(current.phase).toBe("paused")
        expect(current.blocked).toBe("focused_goal_active")
        expect(current.capabilities.enforce).toBe(false)
        expect(current.pair?.auditorSessionID).toBe(enabledPair.auditorSessionID)
        expect(instanceLoads).toBe(0)
        expect((yield* (yield* Goal.Service).focusedLifecycle(session.id))?.status).toBe("active")
        expect((yield* (yield* Goal.Service).get(goal.goal.id)).goal.status).toBe("active")
      } finally {
        yield* (yield* Goal.Service).unfocus({ sessionID: session.id })
        // @ts-expect-error isolated read-side probe
        store.load = original
        yield* Session.use.remove(session.id).pipe(Effect.ignore)
      }
    }),
    { git: false, config: enabledConfig },
    30_000,
  )

  it.instance("HTTP enable, disable and re-enable are available while Goal is focused; CSM remains on standby", () =>
    Effect.gen(function* () {
      const session = yield* Session.use.create({ title: "CSM Goal enable denied" })
      const goals = yield* Goal.Service
      try {
        const goal = yield* focus(session.id, session.projectID)
        const accepted = yield* enable(session.id)
        expect(accepted.status).toBe(200)
        const enabled = (yield* accepted.json) as { revision: number; epoch: number; auditorSessionID: string | null }
        expect(enabled.auditorSessionID).toStartWith("ses_sa_supervisionauditor_")
        const standby = yield* requestJson<{ enabled: boolean; phase: string; blocked: string | null }>(`/session/${session.id}/supervision`)
        expect(standby).toMatchObject({ enabled: true, phase: "paused", blocked: "focused_goal_active" })
        const disabled = yield* requestJson<{ enabled: boolean; revision: number }>(`/session/${session.id}/supervision/disable`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ expectedRevision: enabled.revision }),
        })
        expect(disabled.enabled).toBe(false)
        const second = yield* enable(session.id, disabled.revision)
        expect(second.status).toBe(200)
        const reenabled = (yield* second.json) as { revision: number; epoch: number; auditorSessionID: string | null }
        expect(reenabled.revision).toBe(disabled.revision + 1)
        expect(reenabled.auditorSessionID).toBe(enabled.auditorSessionID)
        const stillStandby = yield* requestJson<{ enabled: boolean; phase: string; blocked: string | null }>(`/session/${session.id}/supervision`)
        expect(stillStandby).toMatchObject({ enabled: true, phase: "paused", blocked: "focused_goal_active" })
        expect((yield* goals.focusedLifecycle(session.id))?.status).toBe("active")
        expect((yield* goals.get(goal.goal.id)).goal.status).toBe("active")
        yield* goals.unfocus({ sessionID: session.id })
        const after = yield* requestJson<{ enabled: boolean; blocked: string | null }>(`/session/${session.id}/supervision`)
        expect(after.enabled).toBe(true)
        expect(after.blocked).not.toBe("focused_goal_active")
      } finally {
        yield* goals.unfocus({ sessionID: session.id })
        yield* Session.use.remove(session.id).pipe(Effect.ignore)
      }
    }),
    { git: false, config: enabledConfig },
    30_000,
  )
})
afterEach(async () => {
  Flag.OPENCODE_EXPERIMENTAL_WORKSPACES = originalWorkspaces
  await disposeAllInstances()
  await resetDatabase()
})
