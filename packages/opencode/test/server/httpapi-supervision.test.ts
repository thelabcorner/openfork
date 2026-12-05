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
import { Supervision } from "@opencode-ai/schema/supervision"
import * as SupervisionRepository from "@opencode-ai/core/supervision/repository"
import { Schema } from "effect"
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
    SupervisionRepository.node,
    SessionExecutionOwner.node,
    GoalAutomation.node,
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

describe("supervision control HttpApi (T07)", () => {
  it.instance("explicit reviewer repair reconciles a committed but unbound pair without another enable or model call", () =>
    Effect.gen(function* () {
      const session = yield* Session.use.create({ title: "CSM unbound reviewer recovery" })
      const repo = yield* SupervisionRepository.Service
      const scope = Schema.decodeUnknownSync(Supervision.Scope)({
        workerSessionID: session.id,
        projectID: session.projectID,
        workspaceID: session.workspaceID ?? null,
        directory: session.directory,
      })
      const pair = yield* repo.enable({
        scope,
        expectedRevision: 0,
        consent: { experimentalOptIn: true, dataSharing: false },
        policy: Schema.decodeUnknownSync(Supervision.Policy)({
          tier: "guidance",
          model: { providerID: "opencode-go", id: "hungerg-free" },
          allowCrossRoute: false,
        }),
      })
      expect(pair.auditorSessionID).toBeNull()
      const before = yield* requestJson<{ enabled: boolean; phase: string; blocked: string | null }>(
        `/session/${session.id}/supervision`,
      )
      expect(before).toMatchObject({ enabled: true, phase: "degraded", blocked: "auditor_not_provisioned" })
      const post = (expectedRevision: number) => request(`/session/${session.id}/supervision/repair`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedRevision }),
      })
      const repaired = yield* requestJson<{
        enabled: boolean; revision: number; epoch: number; auditorSessionID: string | null
      }>(`/session/${session.id}/supervision/repair`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedRevision: pair.revision }),
      })
      expect(repaired.enabled).toBe(true)
      expect(repaired.auditorSessionID).toStartWith("ses_sa_supervisionauditor_")
      expect(repaired.epoch).toBe(pair.key.epoch)
      expect(repaired.revision).toBe(pair.revision + 1)
      const again = yield* requestJson<{ revision: number; auditorSessionID: string | null }>(
        `/session/${session.id}/supervision/repair`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ expectedRevision: repaired.revision }),
        },
      )
      expect(again.revision).toBe(repaired.revision)
      expect(again.auditorSessionID).toBe(repaired.auditorSessionID)
      expect((yield* post(pair.revision)).status).toBe(409)
      const disabled = yield* requestJson<{ revision: number }>(`/session/${session.id}/supervision/disable`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedRevision: repaired.revision }),
      })
      expect((yield* post(disabled.revision)).status).toBe(409)
      yield* Session.use.remove(session.id).pipe(Effect.ignore)
    }),
    { git: false, config: { formatter: false, lsp: false } },
    45_000,
  )
  it.instance("exposes durable supervision status without bootstrapping a workspace instance", () =>
    Effect.gen(function* () {
      const session = yield* Session.use.create({ title: "supervision status probe" })
      const store = yield* InstanceStore.Service
      let loads = 0
      const original = store.load.bind(store)
      const counting = (...args: Parameters<typeof original>) =>
        Effect.suspend(() => {
          loads += 1
          return original(...args)
        })
      // @ts-expect-error probe hook only
      store.load = counting
      try {
        const status = yield* requestJson<unknown>(`/session/${session.id}/supervision`)
        expect(loads).toBe(0)
        expect(status).toMatchObject({ workerSessionID: session.id, enabled: false })
      } finally {
        // @ts-expect-error probe hook only
        store.load = original
      }
      yield* Session.use.remove(session.id).pipe(Effect.ignore)
    }),
    { git: false, config: { formatter: false, lsp: false } },
  15_000,
  )

  it.instance("refuses enable when the feature is explicitly disabled", () =>
    Effect.gen(function* () {
      const session = yield* Session.use.create({ title: "supervision gated probe" })
      const res = yield* request(`/session/${session.id}/supervision/enable`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          policy: {
            tier: "guidance",
            model: { providerID: "opencode-go", modelID: "hungerg-free" },
            allowCrossRoute: false,
          },
          expectedRevision: 0,
          consent: { experimentalOptIn: true, dataSharing: false },
        }),
      })
      expect(res.status).toBe(400)
      yield* Session.use.remove(session.id).pipe(Effect.ignore)
    }),
    { git: false, config: { formatter: false, lsp: false, experimental: { continuous_supervision: false } } },
  15_000,
  )

  it.instance("enables supervision with no experimental config entry, idempotently with per-session consent", () =>
    Effect.gen(function* () {
      const session = yield* Session.use.create({ title: "supervision enable probe" })
      const payload = {
        policy: {
          tier: "guidance",
          model: { providerID: "opencode-go", modelID: "hungerg-free" },
          allowCrossRoute: false,
        },
        expectedRevision: 0,
        consent: { experimentalOptIn: true, dataSharing: false },
      }
      const headers = { "content-type": "application/json" }
      const first = yield* requestJson<{ revision: number; enabled: boolean; auditorSessionID: string | null }>(`/session/${session.id}/supervision/enable`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      })
      const second = yield* requestJson<{ revision: number; enabled: boolean }>(
        `/session/${session.id}/supervision/enable`,
        { method: "POST", headers, body: JSON.stringify(payload) },
      )
      expect(first.enabled).toBe(true)
      expect(second.revision).toBe(first.revision)
      // User-visible special-agent identity must exist immediately after the
      // explicit enable; it must not depend on the first successful LLM route.
      expect(first.auditorSessionID).toStartWith("ses_sa_supervisionauditor_")
      const child = yield* Session.use.get(SessionID.make(first.auditorSessionID!))
      expect(child.parentID).toBe(session.id)
      expect((child.metadata as { specialAgent?: string } | undefined)?.specialAgent).toBe("supervision_auditor")
      // Session hover previews are built from anchored SessionGroup snapshots,
      // not from a raw parent-child query. Verify the actual discovery surface.
      let previewMember: { id: string; specialAgent?: string; locked?: boolean } | undefined
      for (let retry = 0; retry < 15 && !previewMember; retry++) {
        const groups = yield* requestJson<Array<{
          group: { anchorSessionID?: string }
          sessions: Array<{ id: string; specialAgent?: string; locked?: boolean }>
        }>>("/session-group/details")
        previewMember = groups.filter(detail => detail.group.anchorSessionID === session.id)
          .flatMap(group => group.sessions).find(member => member.id === first.auditorSessionID)
        if (!previewMember) yield* Effect.sleep("200 millis")
      }
      expect(previewMember?.specialAgent).toBe("supervision_auditor")
      expect(previewMember?.locked).toBe(true)
      const liveCapabilities = yield* requestJson<{ capabilities: { completionReview: boolean } }>(
        `/session/${session.id}/supervision`,
      )
      // A stored experimental pair and a bound child do not constitute a
      // separately opted-in host completion/finalization handshake.
      expect(liveCapabilities.capabilities.completionReview).toBe(false)
      yield* Session.use.remove(session.id).pipe(Effect.ignore)
    }),
    { git: false, config: { formatter: false, lsp: false } },
  15_000,
  )

  it.instance("refuses unsupported cross-provider route without sharing consent", () =>
    Effect.gen(function* () {
      const session = yield* Session.use.create({ title: "supervision consent probe" })
      const res = yield* request(`/session/${session.id}/supervision/enable`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          policy: {
            tier: "guidance",
            model: { providerID: "some-other-provider", modelID: "other-model" },
            allowCrossRoute: true,
          },
          expectedRevision: 0,
          consent: { experimentalOptIn: true, dataSharing: false },
        }),
      })
      expect([400, 403, 409, 422].includes(res.status)).toBe(true)
      yield* Session.use.remove(session.id).pipe(Effect.ignore)
    }),
    { git: false, config: enabledConfig },
  15_000,
  )

  it.instance("disables supervision and reads disabled status without instance bootstrap", () =>
    Effect.gen(function* () {
      const session = yield* Session.use.create({ title: "supervision disable probe" })
      const store = yield* InstanceStore.Service
      let loads = 0
      const original = store.load.bind(store)
      const counting = (...args: Parameters<typeof original>) =>
        Effect.suspend(() => {
          loads += 1
          return original(...args)
        })
      // @ts-expect-error probe hook only
      store.load = counting
      try {
        const headers = { "content-type": "application/json" }
        const enablePayload = {
          policy: {
            tier: "guidance",
            model: { providerID: "opencode-go", modelID: "hungerg-free" },
            allowCrossRoute: false,
          },
          expectedRevision: 0,
          consent: { experimentalOptIn: true, dataSharing: false },
        }
        const enabled = yield* requestJson<{ enabled: boolean; revision: number; epoch: number; auditorSessionID: string | null }>(
          `/session/${session.id}/supervision/enable`,
          { method: "POST", headers, body: JSON.stringify(enablePayload) },
        )
        expect(enabled.enabled).toBe(true)
        const disabled = yield* requestJson<{ enabled: boolean; revision: number; epoch: number }>(`/session/${session.id}/supervision/disable`, {
          method: "POST",
          headers,
          body: JSON.stringify({ expectedRevision: enabled.revision }),
        })
        expect(disabled.enabled).toBe(false)
        const status = yield* requestJson<{ enabled: boolean; phase: string; pair: { revision: number } }>(`/session/${session.id}/supervision`)
        expect(status).toMatchObject({ enabled: false, phase: "disabled" })
        expect(status.pair.revision).toBe(disabled.revision)
        // The original regression escaped every enable-only test: a retired
        // epoch retains its bound child identity, so the next epoch must
        // reconcile the SAME host-owned child without a new model request.
        const reenabled = yield* requestJson<{ enabled: boolean; revision: number; epoch: number; auditorSessionID: string | null }>(
          `/session/${session.id}/supervision/enable`, {
            method: "POST", headers,
            body: JSON.stringify({ ...enablePayload, expectedRevision: status.pair.revision }),
          },
        )
        expect(reenabled.enabled).toBe(true)
        expect(reenabled.epoch).toBe(disabled.epoch + 1)
        expect(reenabled.auditorSessionID).toBe(enabled.auditorSessionID)
        expect(reenabled.revision).toBe(disabled.revision + 1)
        const next = yield* requestJson<{ enabled: boolean; pair: { epoch: number; auditorSessionID: string | null } }>(`/session/${session.id}/supervision`)
        expect(next.enabled).toBe(true)
        expect(next.pair.epoch).toBe(reenabled.epoch)
        expect(next.pair.auditorSessionID).toBe(enabled.auditorSessionID)
        expect(loads).toBe(0)
      } finally {
        // @ts-expect-error probe hook only
        store.load = original
      }
      yield* Session.use.remove(session.id).pipe(Effect.ignore)
    }),
    { git: false, config: enabledConfig },
  15_000,
  )
})

afterEach(async () => {
  Flag.OPENCODE_EXPERIMENTAL_WORKSPACES = originalWorkspaces
  await disposeAllInstances()
  await resetDatabase()
})
