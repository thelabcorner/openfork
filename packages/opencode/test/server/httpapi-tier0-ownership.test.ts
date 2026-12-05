import { NodeHttpServer } from "@effect/platform-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { Database } from "@opencode-ai/core/database/database"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { SessionID } from "@opencode-ai/schema/session-id"
import { eq } from "drizzle-orm"
import { SessionExecutionOwner } from "@opencode-ai/core/session/execution-owner"
import { SessionStatus } from "../../src/session/status"
import { describe, expect } from "bun:test"
import { Context, DateTime, Effect, Layer, Option, Ref } from "effect"
import { HttpBody, HttpClient, HttpClientRequest, HttpRouter } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { Credential } from "@opencode-ai/core/credential"
import { DirectoryActivityFence } from "@opencode-ai/core/directory-activity-fence"
import { EventV2 } from "@opencode-ai/core/event"
import { GlobalIntegrationAuth } from "@opencode-ai/core/integration/global-auth"
import { OfxpInvocation } from "@opencode-ai/core/ofxp-invocation"
import { OfxpPeer } from "@opencode-ai/core/ofxp-peer"
import { ScheduledTask } from "@opencode-ai/core/scheduled-task"
import { ScheduledTaskSessionBinding } from "@opencode-ai/core/scheduled-task/session-binding"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { SessionTelemetry } from "@opencode-ai/core/session/telemetry"
import { SessionUsage } from "@opencode-ai/core/session/usage"
import { MoveSession } from "@opencode-ai/core/control-plane/move-session"
import { RevisionDraft } from "@opencode-ai/core/revision-draft"
import { RevisionProgress } from "@opencode-ai/core/revision-progress"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpActivityInspection } from "@opencode-ai/core/oxp-activity/inspection"
import { OxpAttribution } from "@opencode-ai/core/oxp-attribution/attribution"
import { SwarmV2 } from "@opencode-ai/core/swarm"
import { SwarmProfilePreflight } from "../../src/swarm/profile-preflight"
import { Integration } from "@opencode-ai/schema/integration"
import { Ofxp } from "@opencode-ai/schema/ofxp"
import { Swarm } from "@opencode-ai/schema/swarm"
import { Auth } from "../../src/auth"
import { Config } from "../../src/config/config"
import { ForkCredentials } from "../../src/fork/credentials"
import { Capacity } from "../../src/capacity/capacity"
import * as GeneralUsage from "../../src/capacity/general-usage"
import { InstanceStore } from "../../src/project/instance-store"
import { OfxpRuntime } from "../../src/ofxp/runtime"
import { OfxpRoot } from "../../src/ofxp/root"
import { Usage } from "../../src/usage/usage"
import { Quota } from "../../src/quota/quota"
import { WakaTime } from "@opencode-ai/core/wakatime"
import { Session } from "../../src/session/session"
import { ServerAuth } from "../../src/server/auth"
import { RootHttpApi } from "../../src/server/routes/instance/httpapi/api"
import { GlobalPaths } from "../../src/server/routes/instance/httpapi/groups/global"
import { OfxpPaths } from "../../src/server/routes/instance/httpapi/groups/ofxp"
import { ProviderSettingsPaths } from "../../src/server/routes/instance/httpapi/groups/provider-settings"
import { UsagePaths } from "../../src/server/routes/instance/httpapi/groups/usage"
import { controlHandlers } from "../../src/server/routes/instance/httpapi/handlers/control"
import { controlPlaneHandlers } from "../../src/server/routes/instance/httpapi/handlers/control-plane"
import { directoryActivityFenceHandlers } from "../../src/server/routes/instance/httpapi/handlers/directory-activity-fence"
import { forkCredentialHandlers } from "../../src/server/routes/instance/httpapi/handlers/fork-credential"
import { globalHandlers } from "../../src/server/routes/instance/httpapi/handlers/global"
import { ofxpHandlers } from "../../src/server/routes/instance/httpapi/handlers/ofxp"
import { providerSettingsHandlers } from "../../src/server/routes/instance/httpapi/handlers/provider-settings"
import { revisionDraftHandlers } from "../../src/server/routes/instance/httpapi/handlers/revision-draft"
import { promptRevisionProgressHandlers } from "../../src/server/routes/instance/httpapi/handlers/prompt-revision-progress"
import { promptRevisorRunHandlers } from "../../src/server/routes/instance/httpapi/handlers/prompt-revisor-runs"
import { scheduledTaskHandlers } from "../../src/server/routes/instance/httpapi/handlers/scheduled-task"
import { swarmHandlers } from "../../src/server/routes/instance/httpapi/handlers/swarm"
import { usageHandlers } from "../../src/server/routes/instance/httpapi/handlers/usage"
import { quotaHandlers } from "../../src/server/routes/instance/httpapi/handlers/quota"
import { WakaTimePaths } from "../../src/server/routes/instance/httpapi/groups/wakatime"
import { wakatimeHandlers } from "../../src/server/routes/instance/httpapi/handlers/wakatime"
import { SwarmMemberSessionWake } from "../../src/swarm/member-session-wake"
import { authorizationLayer } from "../../src/server/routes/instance/httpapi/middleware/authorization"
import { schemaErrorLayer } from "../../src/server/routes/instance/httpapi/middleware/schema-error"
import { testEffect } from "../lib/effect"

const capturedTaskCreate = Ref.makeUnsafe<Record<string, unknown> | undefined>(undefined)
const capturedOfxpRotations = Ref.makeUnsafe(0)
const capturedOfxpRotationFinalizations = Ref.makeUnsafe(0)
const capturedOfxpServerSeeds = Ref.makeUnsafe<ReadonlyArray<Record<string, unknown>>>([])
const providerSettingsAttemptID = Integration.AttemptID.create()
const providerSettingsAttemptTime = { created: 100, expires: 600_100 }
const providerSettingsOauthCompletes = Ref.makeUnsafe(0)
const providerSettingsOauthCancels = Ref.makeUnsafe(0)
const ofxpActivityPeerID = Ofxp.PeerID.make(`ofxp_${"B".repeat(43)}`)
const ofxpActivityReceipt: Ofxp.InvocationReceipt = {
  invocationID: Ofxp.InvocationID.create(),
  sourcePeerID: ofxpActivityPeerID,
  operation: "read",
  commitClass: "safe_read",
  state: "committed",
  targetRef: "/private/host/path",
  resultDigest: `sha256:${"a".repeat(64)}`,
  createdAt: 100,
  settledAt: 101,
}
const ofxpPeerRecord: OfxpPeer.Record = {
  info: {
    id: ofxpActivityPeerID,
    realmID: "realm_http",
    label: "HTTP peer",
    fingerprint: Ofxp.PublicKeyFingerprint.make(`sha256:${"b".repeat(64)}`),
    rekeyState: "stable",
    pairedAt: 80,
    lastSeenAt: 200,
    grantRevision: 1,
  },
  publicKeySpki: "fixture-spki",
  grant: { ...Ofxp.DENY_GRANT },
}
const ofxpLocalPeerID = Ofxp.PeerID.make(`ofxp_${"C".repeat(43)}`)
const httpTask = Swarm.Task.make({
  id: Swarm.TaskID.make("swt_http"),
  swarmID: Swarm.ID.make("swr_http"),
  title: "operator task",
  status: "ready",
  priority: 0,
  reservationRevision: 0,
  leaseGeneration: 0,
  semanticRetryCount: 0,
  acceptance: { criteria: [] },
  metadata: {},
  readyAt: DateTime.makeUnsafe(1),
  time: { created: DateTime.makeUnsafe(1), updated: DateTime.makeUnsafe(1) },
})

/**
 * Core owns the exporter. The transport mock therefore exposes exactly the Core
 * `Status` shape — enabled/configured plus the optional resolved CLI and its
 * source — and nothing else. There is deliberately no credential mutation here:
 * enablement authority is the only writable fact on this surface.
 */
const instanceLoads = Ref.makeUnsafe(0)
const wakatimeState = Ref.makeUnsafe<{
  enabled: boolean
  configured: boolean
  cli?: string
  source?: "override" | "system" | "managed"
  failNext: boolean
}>({ enabled: false, configured: true, cli: "/usr/bin/wakatime-cli", source: "system", failNext: false })

const wakatimeStatus = (state: {
  enabled: boolean
  configured: boolean
  cli?: string
  source?: "override" | "system" | "managed"
}) => ({
  enabled: state.enabled,
  configured: state.configured,
  ...(state.cli === undefined ? {} : { cli: state.cli }),
  ...(state.source === undefined ? {} : { source: state.source }),
}) satisfies WakaTime.Status

/**
 * Negative ownership invariant.
 *
 * This layer intentionally does NOT provide InstanceStore, workspace routing,
 * Location, Provider, Plugin, MCP, ToolRegistry, LSP, or any directory runtime.
 * These requests must therefore remain process-global by construction.
 */
const apiLayer = HttpRouter.serve(
  HttpApiBuilder.layer(RootHttpApi).pipe(
    Layer.provide([
      controlHandlers,
      controlPlaneHandlers,
      directoryActivityFenceHandlers,
      forkCredentialHandlers,
      globalHandlers,
      ofxpHandlers,
      providerSettingsHandlers,
      quotaHandlers,
      revisionDraftHandlers,
      promptRevisionProgressHandlers,
      promptRevisorRunHandlers,
      scheduledTaskHandlers,
      swarmHandlers,
      usageHandlers,
      wakatimeHandlers,
    ]),
    Layer.provide([authorizationLayer, schemaErrorLayer]),
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
    HttpRouter.provideRequest(Layer.succeedContext(Context.empty() as Context.Context<unknown>)),
  ),
  { disableListenLog: true, disableLogger: true },
).pipe(
    Layer.provideMerge(NodeHttpServer.layerTest),
    // Root census is owned by durable storage, not a workspace Session mock.
    Layer.provideMerge(AppNodeBuilder.build(Database.node)),
    Layer.provide(Layer.mergeAll(
      Layer.mock(SessionExecutionOwner.Service)({}),
      Layer.mock(SessionStatus.Service)({}),
    )),
  Layer.provide(
    Layer.mock(Auth.Service)({
      all: () =>
        Effect.succeed({
          claude: { type: "api", key: "claude" } as Auth.Info,
          workbuddy: { type: "api", key: "workbuddy-test-marker" } as Auth.Info,
        }),
      get: () => Effect.succeed(undefined),
    }),
  ),
  Layer.provide(
    Layer.mock(Config.Service)({
      getGlobal: () => Effect.succeed({}),
    }),
  ),
  Layer.provide(
    Layer.mock(ForkCredentials.Service)({
      list: () => Effect.succeed([]),
      usageByCredential: () => Effect.succeed({ byCredential: new Map(), unattributed: [] }),
    }),
  ),
  Layer.provide(
    Layer.mock(SessionUsage.Service)({
      windows: () => Effect.succeed([]),
    }),
  ),
  Layer.provide(
    Layer.mock(Quota.Service)({
      providers: () => Effect.succeed({ providers: [] }),
      get: () => Effect.die("unused quota get"),
      resets: ({ from, to }) =>
        Effect.succeed({ from, to, generatedAt: from, occurrences: [], failures: [] }),
    }),
  ),
  Layer.provide(
    Layer.mock(Capacity.Service)({
      go: () =>
        Effect.succeed({
          providerID: "opencode-go",
          priorStatus: "ok",
          priorFetchedAt: 0,
          routed: [],
          accounts: [],
        }),
      general: () => Effect.succeed(GeneralUsage.build([])),
      providers: () => Effect.succeed({ providers: [], generalUsage: GeneralUsage.build([]) }),
    }),
  ),
  Layer.provide(Layer.mock(MoveSession.Service)({})),
  Layer.provide(
    Layer.mock(DirectoryActivityFence.Service, {
      acquire: () => Effect.succeed({ state: "blocked" as const, blocked: [], executing: [] }),
    }),
  ),
  Layer.provide(
    Layer.mock(ModelsDev.Service)({
      get: () => Effect.succeed({}),
      refresh: () => Effect.void,
    }),
  ),
  Layer.provide(
    Layer.mock(Credential.Service)({
      all: () => Effect.succeed([]),
    }),
  ),
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(EventV2.Service)({
        publish: () => Effect.succeed({} as never),
      }),
      Layer.mock(GlobalIntegrationAuth.Service)({
        methods: (integrationID) =>
          Effect.succeed(
            integrationID === Integration.ID.make("opencode")
              ? [
                  {
                    id: Integration.MethodID.make("device"),
                    type: "oauth" as const,
                    label: "OpenCode Console account",
                  },
                  {
                    type: "key" as const,
                    label: "API key (service account)",
                  },
                ]
              : [],
          ),
        oauth: () =>
          Effect.succeed(
            new Integration.Attempt({
              attemptID: providerSettingsAttemptID,
              url: "https://opencode.ai/console/device?user_code=TIER0",
              instructions: "Enter code: TIER0",
              mode: "auto",
              time: providerSettingsAttemptTime,
            }),
          ),
        attempt: {
          status: () =>
            Effect.succeed({
              status: "pending" as const,
              time: providerSettingsAttemptTime,
            }),
          complete: () => Ref.update(providerSettingsOauthCompletes, (count) => count + 1),
          cancel: () => Ref.update(providerSettingsOauthCancels, (count) => count + 1),
        },
      }),
    ),
  ),
  Layer.provide([
    Layer.mock(OfxpInvocation.Service)({
      recentByPeer: () => Effect.succeed([{ sourcePeerID: ofxpActivityPeerID, receipts: [ofxpActivityReceipt] }]),
    }),
    Layer.mock(OfxpRuntime.Service)({
      status: () =>
        Effect.succeed({
          active: true,
          peerID: ofxpLocalPeerID,
          label: "Local OpenFork",
          port: 7331,
          discovery: "active",
          identityRotationSupported: true,
        }),
      rotateIdentity: (expectedPeerID) =>
        expectedPeerID !== ofxpLocalPeerID
          ? Effect.fail(
              new OfxpRuntime.ConflictError({
                detail: `OFXP identity changed concurrently (expected ${expectedPeerID}, current ${ofxpLocalPeerID})`,
              }),
            )
          : Ref.update(capturedOfxpRotations, (count) => count + 1).pipe(
              Effect.as({
                active: true,
                peerID: ofxpLocalPeerID,
                label: "Local OpenFork",
                port: 7331,
                discovery: "active" as const,
                identityRotationSupported: true,
              }),
            ),
      finalizeIdentityRotation: (expectedPeerID) =>
        expectedPeerID !== ofxpLocalPeerID
          ? Effect.fail(
              new OfxpRuntime.ConflictError({
                detail: `OFXP identity changed concurrently (expected ${expectedPeerID}, current ${ofxpLocalPeerID})`,
              }),
            )
          : Ref.update(capturedOfxpRotationFinalizations, (count) => count + 1).pipe(
              Effect.as({
                active: true,
                peerID: ofxpLocalPeerID,
                label: "Local OpenFork",
                port: 7331,
                discovery: "active" as const,
                identityRotationSupported: true,
              }),
            ),
      replaceServerSeeds: (seeds) =>
        Ref.set(capturedOfxpServerSeeds, seeds as unknown as ReadonlyArray<Record<string, unknown>>).pipe(
          Effect.as(seeds.length),
        ),
      candidates: () =>
        Effect.succeed([
          {
            peerID: ofxpActivityPeerID,
            realmID: "realm_http",
            openforkVersion: "1.18.30",
            protocolVersion: 1,
            pairing: true,
            instances: [
              {
                source: "mdns" as const,
                id: "peer.local",
                fqdn: "peer.local",
                endpoint: { host: "peer.local", port: 7443, addresses: ["192.0.2.10"] },
              },
            ],
            lastSeenAt: 200,
          },
        ]),
      connectionStatuses: () =>
        Effect.succeed([
          {
            peerID: ofxpActivityPeerID,
            endpoint: { host: "192.0.2.10", port: 7443 },
            pendingRequests: 2,
          },
        ]),
      pairingPreviews: () => Effect.succeed([]),
    }),
    Layer.mock(OfxpRoot.Service)({
      approve: (peerID, _candidate, alias, source, expectedGrantRevision) =>
        expectedGrantRevision === ofxpPeerRecord.info.grantRevision
          ? Effect.succeed({
              id: Ofxp.RootID.create(),
              alias: Ofxp.RootAlias.make(alias ?? "root"),
              available: true,
              source: source ?? "manual",
              approvedAt: 100,
            })
          : Effect.fail(
              new OfxpPeer.OfxpPeerSchema.StaleRevisionError({
                peerID,
                expectedRevision: expectedGrantRevision ?? 0,
                actualRevision: ofxpPeerRecord.info.grantRevision,
              }),
            ),
    }),
    Layer.mock(OfxpPeer.Service)({
      overview: () => Effect.succeed([{ record: ofxpPeerRecord, roots: [] }]),
      setGrant: (input) =>
        Effect.fail(
          new OfxpPeer.OfxpPeerSchema.StaleRevisionError({
            peerID: input.peerID,
            expectedRevision: input.expectedRevision,
            actualRevision: input.expectedRevision + 1,
          }),
        ),
      revokeFenced: (input) =>
        input.expectedRevision === ofxpPeerRecord.info.grantRevision
          ? Effect.succeed(true)
          : Effect.fail(
              new OfxpPeer.OfxpPeerSchema.StaleRevisionError({
                peerID: input.peerID,
                expectedRevision: input.expectedRevision,
                actualRevision: ofxpPeerRecord.info.grantRevision,
              }),
            ),
      approveRoot: (input) =>
        input.expectedGrantRevision === ofxpPeerRecord.info.grantRevision
          ? Effect.succeed({
              id: Ofxp.RootID.create(),
              alias: Ofxp.RootAlias.make(input.alias),
              available: true,
              source: input.source ?? "manual",
              approvedAt: input.now ?? 100,
            })
          : Effect.fail(
              new OfxpPeer.OfxpPeerSchema.StaleRevisionError({
                peerID: input.peerID,
                expectedRevision: input.expectedGrantRevision ?? 0,
                actualRevision: ofxpPeerRecord.info.grantRevision,
              }),
            ),
      subscribe: () => () => {},
    }),
  ]),
  Layer.provide(
    Layer.mock(Session.Service)({
      listGlobal: () => Effect.succeed([]),
    }),
  ),
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(ScheduledTask.Service)({}),
      Layer.mock(ScheduledTaskSessionBinding.Service)({}),
    ),
  ),
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(SwarmV2.Service)({
      summaries: () => Effect.succeed([]),
      info: (id) => Effect.succeed({ id } as never),
      update: (input) =>
        Effect.fail(
          new SwarmV2.SwarmSchema.StaleRevisionError({
            swarmID: input.id,
            expectedRevision: input.expectedRevision,
            actualRevision: input.expectedRevision + 1,
          }),
        ),
      configureMember: (input) =>
        Effect.fail(
          new SwarmV2.SwarmSchema.StaleFenceError({
            fence: "member_binding",
            id: input.memberID,
            expectedGeneration: input.expectedBindingGeneration,
            actualGeneration: input.expectedBindingGeneration + 1,
          }),
        ),
      createTask: (input) =>
        Ref.set(capturedTaskCreate, input as unknown as Record<string, unknown>).pipe(
          Effect.as(httpTask),
        ),
      }),
      Layer.mock(SwarmProfilePreflight.Service)({
        check: ({ profile }) =>
          profile.agent === "build" && profile.model.providerID === "test"
            ? Effect.succeed({ model: undefined as never })
            : Effect.die("unexpected Swarm profile preflight in Tier-0 route test"),
      }),
    ),
  ),
  Layer.provide(
    Layer.mock(SwarmMemberSessionWake.Service)({
      request: () => Effect.succeed(false),
    }),
  ),
  // Tier-0 WakaTime service with observable behavior. The mock never loads an
  // Instance; the InstanceStore probe below turns any accidental bootstrap
  // into an explicit, attributable failure.
  Layer.provide(
    Layer.mock(InstanceStore.Service, {
      load: () =>
        Ref.update(instanceLoads, (count) => count + 1).pipe(
          Effect.andThen(Effect.die("Tier-0 WakaTime routes must never load an Instance")),
        ),
    }),
  ),
).pipe(
  Layer.provide(
    Layer.mock(WakaTime.Service)({
      status: () => Ref.get(wakatimeState).pipe(Effect.map(wakatimeStatus)),
      setEnabled: (enabled: boolean) =>
        Ref.get(wakatimeState).pipe(
          Effect.flatMap((state) =>
            state.failNext
              ? Effect.fail(new Error("Unable to persist WakaTime settings"))
              : Ref.update(wakatimeState, (current) => ({ ...current, enabled })).pipe(
                  Effect.andThen(Ref.get(wakatimeState).pipe(Effect.map(wakatimeStatus))),
                ),
          ),
        ),
    }),
  ),
  Layer.provide(
    Layer.mock(OxpActivity.Service)({
      rename: () => Effect.succeed(false),
      archive: () => Effect.succeed(false),
      deleteHistory: () => Effect.succeed(false),
    }),
  ),
  Layer.provide(
    Layer.mock(OxpActivityInspection.Service)({
      list: () => Effect.succeed([]),
      get: () => Effect.succeed(undefined),
      invocations: () =>
        Effect.succeed({ items: [], links: [], more: false }),
      resource: () => Effect.succeed([]),
      invocationDetail: () => Effect.succeed(undefined),
    }),
  ),
  Layer.provide(Layer.mock(OxpAttribution.Service)({})),
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(RevisionDraft.Service)({
        recover: () => Effect.succeed(undefined),
        consume: () => Effect.void,
      }),
      Layer.mock(RevisionProgress.Service)({
        latest: (operationID) =>
          Effect.succeed(
            operationID === "op-live"
              ? { operationID, percent: 42, phase: "reading", updatedAt: 7 }
              : undefined,
          ),
      }),
      Layer.mock(Usage.Service)({
        summary: () => Effect.die("unused usage summary"),
        workload: (request) => Effect.succeed({
          since: request.since, until: request.until,
          providerID: request.providerID ?? null, modelID: request.modelID ?? null, projectID: request.projectID ?? null,
          watermark: { generationCompletedAt: null, toolCompletedAt: null },
          generation: {
            settlements: 0,
            quantiles: "exact" as const,
            requestToFirstToken: { samples: 0, sumMs: 0, p50Ms: null, p95Ms: null },
            clientToFirstToken: { samples: 0, sumMs: 0, p50Ms: null, p95Ms: null },
            streamedGeneration: { samples: 0, sumMs: 0, p50Ms: null, p95Ms: null },
            providerInternalTTFT: null,
          },
          tools: {
            provenance: "unavailable" as const, coverage: "unavailable" as const, firstRecordedAt: null,
            quantiles: "unavailable" as const,
            totals: { calls: 0, success: 0, error: 0, abort: 0, denied: 0, timeout: 0, unknown: 0,
              duration: { samples: 0, sumMs: 0, p50Ms: null, p95Ms: null } },
            rows: [], topFailingRows: [], topSlowRows: [], totalTools: 0, omittedTools: 0,
          },
          projects: {
            provenance: "unavailable" as const, coverage: "unavailable" as const, quantiles: "unavailable" as const,
            totals: { calls: 0, success: 0, error: 0, abort: 0, denied: 0, timeout: 0, unknown: 0,
              duration: { samples: 0, sumMs: 0, p50Ms: null, p95Ms: null } },
            rows: [], topFailingRows: [], topSlowRows: [], totalProjects: 0, omittedProjects: 0,
          },
          generationProjects: {
            provenance: "unavailable" as const, coverage: "unavailable" as const,
            totals: { settlements: 0, generationMs: 0, generationRecords: 0, tokenRecords: 0,
              tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 } },
            unattributed: { settlements: 0, generationMs: 0, generationRecords: 0, tokenRecords: 0,
              tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 } },
            rows: [], totalProjects: 0, omittedProjects: 0,
          },
        }),
        modelProfile: () => Effect.succeed({ models: [] }),
        pricingCatalog: () => Effect.succeed({ models: [] }),
        sessionContext: (sessionID) =>
          Effect.succeed({
            sessionID,
            createdAt: 100,
            updatedAt: 200,
            counts: { all: 3, user: 1, assistant: 1 },
            systemPrompt: null,
            totals: {
              messages: 1,
              toolCalls: 0,
              cost: 0,
              freeMessages: 1,
              tokens: { input: 12, cacheRead: 0, cacheWrite: 0, output: 4, reasoning: 0 },
              freeTokens: { input: 12, cacheRead: 0, cacheWrite: 0, output: 4, reasoning: 0 },
              generatedMs: 10,
              toolMs: 0,
              ttftMs: 2,
              ttftRecords: 1,
              upstreamTTFTMs: 1,
              upstreamTTFTRecords: 1,
            },
            models: [],
            breakdown: {
              system: 0,
              user: 12,
              synthetic: 0,
              shell: 0,
              compaction: 0,
              assistant: 4,
              tool: 0,
              other: 0,
            },
          }),
        sessionUsage: (sessionID) =>
          Effect.succeed(
            sessionID === "ses_tier0_usage_compact"
              ? {
                  sessionID,
                  totalCost: 3.75,
                  timeUpdated: 200,
                  latestAssistant: {
                    messageID: "msg_tier0_usage_compact_b",
                    providerID: "openai",
                    modelID: "gpt-4o",
                    cost: 2.25,
                    tokens: { input: 30, output: 4, reasoning: 1, cache: { read: 2, write: 3 } },
                  },
                }
              : undefined,
          ),
        recordMaintenance: () => Effect.void,
      }),
      Layer.mock(SessionTelemetry.Service)({
        snapshot: () => Effect.succeed({}),
      }),
      ServerAuth.Config.configLayer({ password: Option.none(), username: "opencode", publicUrl: "" }),
    ),
  ),
)

const it = testEffect(apiLayer)

describe("Tier-0 root ownership", () => {
  it.live("serves provider settings without a workspace runtime", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get("/provider-settings").pipe(HttpClient.execute)
      expect(response.status).toBe(200)
      expect(yield* response.json).toEqual({
        providers: [
          {
            id: "claude",
            name: "Claude Subscription",
            source: "custom",
            connected: false,
            hasPaidModels: false,
            connections: [],
          },
          {
            id: "workbuddy",
            name: "WorkBuddy",
            source: "custom",
            connected: true,
            hasPaidModels: false,
            connections: [],
          },
        ],
      })
    }),
  )

  it.live("serves the directory activity fence route without any workspace runtime", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.post("/experimental/directory-activity-fence/acquire").pipe(
        HttpClientRequest.setBody(HttpBody.jsonUnsafe({ guardId: "guard-tier0", directories: ["/one", "/two"] })),
        HttpClient.execute,
      )
      expect(response.status).toBe(200)
      expect(yield* response.json).toEqual({
        fenceProtocolVersion: 1,
        state: "blocked",
        blocked: [],
        executing: [],
      })
    }),
  )

  it.live("serves provider settings models without a workspace runtime", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get("/provider-settings/models").pipe(HttpClient.execute)
      expect(response.status).toBe(200)
      expect(yield* response.json).toEqual({ models: [] })
    }),
  )

  it.live("serves provider auth methods without a workspace runtime", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(
        ProviderSettingsPaths.auth.replace(":providerID", "opencode"),
      ).pipe(HttpClient.execute)
      expect(response.status).toBe(200)
      expect(yield* response.json).toEqual({
        methods: [
          {
            id: "device",
            type: "oauth",
            label: "OpenCode Console account",
          },
          {
            type: "key",
            label: "API key (service account)",
          },
        ],
      })
    }),
  )

  it.live("runs the provider OAuth attempt lifecycle without a workspace runtime", () =>
    Effect.gen(function* () {
      yield* Ref.set(providerSettingsOauthCompletes, 0)
      yield* Ref.set(providerSettingsOauthCancels, 0)

      const start = yield* HttpClientRequest.post(
        ProviderSettingsPaths.connectOauth.replace(":providerID", "opencode"),
      ).pipe(
        HttpClientRequest.setBody(
          HttpBody.jsonUnsafe({
            methodID: "device",
            inputs: {},
            label: "Personal",
          }),
        ),
        HttpClient.execute,
      )
      expect(start.status).toBe(200)
      expect(yield* start.json).toEqual({
        attemptID: providerSettingsAttemptID,
        url: "https://opencode.ai/console/device?user_code=TIER0",
        instructions: "Enter code: TIER0",
        mode: "auto",
        time: providerSettingsAttemptTime,
      })

      const status = yield* HttpClientRequest.get(
        ProviderSettingsPaths.oauthAttempt.replace(":attemptID", providerSettingsAttemptID),
      ).pipe(HttpClient.execute)
      expect(status.status).toBe(200)
      expect(yield* status.json).toEqual({
        status: "pending",
        time: providerSettingsAttemptTime,
      })

      const complete = yield* HttpClientRequest.post(
        ProviderSettingsPaths.oauthComplete.replace(":attemptID", providerSettingsAttemptID),
      ).pipe(
        HttpClientRequest.setBody(HttpBody.jsonUnsafe({})),
        HttpClient.execute,
      )
      expect(complete.status).toBe(204)
      expect(yield* Ref.get(providerSettingsOauthCompletes)).toBe(1)

      const cancel = yield* HttpClientRequest.delete(
        ProviderSettingsPaths.oauthAttempt.replace(":attemptID", providerSettingsAttemptID),
      ).pipe(HttpClient.execute)
      expect(cancel.status).toBe(204)
      expect(yield* Ref.get(providerSettingsOauthCancels)).toBe(1)
    }),
  )

  it.live("serves usage model profile without a workspace runtime", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get("/usage/model-profile").pipe(HttpClient.execute)
      expect(response.status).toBe(200)
      expect(yield* response.json).toEqual({ models: [] })
    }),
  )

  it.live("serves filtered workload on Tier 0 without an implicit Instance or directory", () =>
    Effect.gen(function* () {
      const before = yield* Ref.get(instanceLoads)
      const response = yield* HttpClientRequest.get(`${UsagePaths.workload}?since=1&until=100&providerID=p&modelID=m`).pipe(HttpClient.execute)
      expect(response.status).toBe(200)
      const result = (yield* response.json) as { providerID: string; modelID: string; tools: { provenance: string } }
      expect(result.providerID).toBe("p")
      expect(result.modelID).toBe("m")
      expect(result.tools.provenance).toBe("unavailable")
      expect(yield* Ref.get(instanceLoads)).toBe(before)

      const invalid = yield* HttpClientRequest.get(`${UsagePaths.workload}?since=100&until=1`).pipe(HttpClient.execute)
      expect(invalid.status).toBe(400)
      expect(yield* Ref.get(instanceLoads)).toBe(before)
    }),
  )

  it.live("serves session context without InstanceStore or a workspace runtime", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(
        UsagePaths.sessionContext.replace(":sessionID", "ctx-root"),
      ).pipe(HttpClient.execute)
      expect(response.status).toBe(200)
      expect(yield* response.json).toEqual({
        history: {
          sessionID: "ctx-root",
          createdAt: 100,
          updatedAt: 200,
          counts: { all: 3, user: 1, assistant: 1 },
          systemPrompt: null,
          totals: {
            messages: 1,
            toolCalls: 0,
            cost: 0,
            freeMessages: 1,
            tokens: { input: 12, cacheRead: 0, cacheWrite: 0, output: 4, reasoning: 0 },
            freeTokens: { input: 12, cacheRead: 0, cacheWrite: 0, output: 4, reasoning: 0 },
            generatedMs: 10,
            toolMs: 0,
            ttftMs: 2,
            ttftRecords: 1,
            upstreamTTFTMs: 1,
            upstreamTTFTRecords: 1,
          },
          models: [],
          breakdown: {
            system: 0,
            user: 12,
            synthetic: 0,
            shell: 0,
            compaction: 0,
            assistant: 4,
            tool: 0,
            other: 0,
          },
        },
        telemetry: null,
      })
    }),
  )

  it.live("serves compact session usage without an Instance or history hydration", () =>
    Effect.gen(function* () {
      const before = yield* Ref.get(instanceLoads)
      const response = yield* HttpClientRequest.get(
        UsagePaths.sessionUsage.replace(":sessionID", "ses_tier0_usage_compact"),
      ).pipe(HttpClient.execute)
      expect(response.status).toBe(200)
      expect(yield* response.json).toEqual({
        sessionID: "ses_tier0_usage_compact",
        totalCost: 3.75,
        timeUpdated: 200,
        latestAssistant: {
          messageID: "msg_tier0_usage_compact_b",
          providerID: "openai",
          modelID: "gpt-4o",
          cost: 2.25,
          tokens: { input: 30, output: 4, reasoning: 1, cache: { read: 2, write: 3 } },
        },
      })
      expect(yield* Ref.get(instanceLoads)).toBe(before)

      const missing = yield* HttpClientRequest.get(
        UsagePaths.sessionUsage.replace(":sessionID", "ses_tier0_usage_missing"),
      ).pipe(HttpClient.execute)
      expect(missing.status).toBe(404)
      expect(yield* Ref.get(instanceLoads)).toBe(before)
    }),
  )

  it.live("serves the quota reset agenda from the root Tier-0 graph without a workspace runtime", () =>
    Effect.gen(function* () {
      const from = 1_700_000_000_000
      const to = from + 24 * 60 * 60 * 1000
      const response = yield* HttpClientRequest.get(`/quota/resets?from=${from}&to=${to}`).pipe(HttpClient.execute)
      expect(response.status).toBe(200)
      expect(yield* response.json).toEqual({
        from,
        to,
        generatedAt: from,
        occurrences: [],
        failures: [],
      })
    }),
  )

  it.live("serves Go capacity without a workspace runtime", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get("/fork/capacity").pipe(HttpClient.execute)
      expect(response.status).toBe(200)
      expect(yield* response.json).toEqual({
        providerID: "opencode-go",
        priorStatus: "ok",
        priorFetchedAt: 0,
        routed: [],
        accounts: [],
        providers: [
          {
            providerName: "OpenCode Go",
            quotaProviderID: "opencode-go",
            modelProviderIDs: ["opencode-go"],
            status: "ok",
            estimates: [],
            defaultEstimates: [],
            accounts: [],
          },
        ],
        generalUsage: GeneralUsage.build([]),
      })
    }),
  )

  it.live("serves generalized usage without provider quota fan-out or a workspace runtime", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get("/fork/general-usage").pipe(HttpClient.execute)
      expect(response.status).toBe(200)
      expect(yield* response.json).toEqual(GeneralUsage.build([]))
    }),
  )

  it.live("serves OFXP settings state without InstanceStore or a workspace runtime", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(OfxpPaths.state).pipe(HttpClient.execute)
      expect(response.status).toBe(200)
      expect(yield* response.json).toEqual({
        status: {
          active: true,
          peerID: ofxpLocalPeerID,
          label: "Local OpenFork",
          port: 7331,
          discovery: "active",
          identityRotationSupported: true,
        },
        candidates: [
          {
            peerID: ofxpActivityPeerID,
            realmID: "realm_http",
            openforkVersion: "1.18.30",
            protocolVersion: 1,
            pairing: true,
            endpointCount: 1,
            lastSeenAt: 200,
          },
        ],
        pairings: [],
        peers: [
          {
            info: ofxpPeerRecord.info,
            grant: ofxpPeerRecord.grant,
            roots: [],
            online: true,
            openforkVersion: "1.18.30",
            protocolVersion: 1,
            authenticatedEndpoint: {
              host: "192.0.2.10",
              port: 7443,
              pendingRequests: 2,
            },
          },
        ],
        activity: [
          {
            sourcePeerID: ofxpActivityPeerID,
            operation: "read",
            commitClass: "safe_read",
            state: "committed",
            createdAt: 100,
            settledAt: 101,
          },
        ],
      })
    }),
  )

  it.live("rotates OFXP identity through the Tier-0 operator surface without a workspace runtime", () =>
    Effect.gen(function* () {
      yield* Ref.set(capturedOfxpRotations, 0)
      const response = yield* HttpClientRequest.post(OfxpPaths.rotateIdentity).pipe(
        HttpClientRequest.setBody(HttpBody.jsonUnsafe({ expectedPeerID: ofxpLocalPeerID })),
        HttpClient.execute,
      )
      expect(response.status).toBe(200)
      expect(yield* Ref.get(capturedOfxpRotations)).toBe(1)
      expect(yield* response.json).toMatchObject({
        status: {
          active: true,
          peerID: ofxpLocalPeerID,
          identityRotationSupported: true,
        },
      })
    }),
  )

  it.live("reconciles configured-server OFXP discovery seeds without a workspace runtime", () =>
    Effect.gen(function* () {
      yield* Ref.set(capturedOfxpServerSeeds, [])
      const seedPeerID = Ofxp.PeerID.make(`ofxp_${"E".repeat(43)}`)
      const response = yield* HttpClientRequest.put(OfxpPaths.serverSeeds).pipe(
        HttpClientRequest.setBody(
          HttpBody.jsonUnsafe({
            seeds: [
              {
                id: "configured:http://remote.example",
                peerID: seedPeerID,
                realmID: "realm:remote",
                openforkVersion: "1.18.30",
                protocolVersion: 1,
                pairing: true,
                endpoint: {
                  host: "remote.example",
                  port: 9443,
                  addresses: ["192.0.2.44"],
                },
              },
            ],
          }),
        ),
        HttpClient.execute,
      )
      expect(response.status).toBe(200)
      expect(yield* response.json).toEqual({ accepted: 1 })
      expect(yield* Ref.get(capturedOfxpServerSeeds)).toEqual([
        {
          source: "server",
          id: "configured:http://remote.example",
          peerID: seedPeerID,
          realmID: "realm:remote",
          openforkVersion: "1.18.30",
          protocolVersion: 1,
          pairing: true,
          endpoint: {
            host: "remote.example",
            port: 9443,
            addresses: ["192.0.2.44"],
          },
        },
      ])
    }),
  )

  it.live("finalizes OFXP identity rotation through the Tier-0 operator surface without a workspace runtime", () =>
    Effect.gen(function* () {
      yield* Ref.set(capturedOfxpRotationFinalizations, 0)
      const response = yield* HttpClientRequest.post(OfxpPaths.finalizeIdentityRotation).pipe(
        HttpClientRequest.setBody(HttpBody.jsonUnsafe({ expectedPeerID: ofxpLocalPeerID })),
        HttpClient.execute,
      )
      expect(response.status).toBe(200)
      expect(yield* Ref.get(capturedOfxpRotationFinalizations)).toBe(1)
      expect(yield* response.json).toMatchObject({
        status: {
          active: true,
          peerID: ofxpLocalPeerID,
          identityRotationSupported: true,
        },
      })
    }),
  )

  it.live("preserves stale OFXP identity generations as transport-level 409 conflicts", () =>
    Effect.gen(function* () {
      yield* Ref.set(capturedOfxpRotations, 0)
      yield* Ref.set(capturedOfxpRotationFinalizations, 0)
      const stalePeerID = Ofxp.PeerID.make(`ofxp_${"D".repeat(43)}`)

      const rotate = yield* HttpClientRequest.post(OfxpPaths.rotateIdentity).pipe(
        HttpClientRequest.setBody(HttpBody.jsonUnsafe({ expectedPeerID: stalePeerID })),
        HttpClient.execute,
      )
      expect(rotate.status).toBe(409)
      expect(yield* rotate.json).toMatchObject({ _tag: "ConflictError", code: "ofxp_state_changed" })

      const finalize = yield* HttpClientRequest.post(OfxpPaths.finalizeIdentityRotation).pipe(
        HttpClientRequest.setBody(HttpBody.jsonUnsafe({ expectedPeerID: stalePeerID })),
        HttpClient.execute,
      )
      expect(finalize.status).toBe(409)
      expect(yield* finalize.json).toMatchObject({ _tag: "ConflictError", code: "ofxp_state_changed" })
      expect(yield* Ref.get(capturedOfxpRotations)).toBe(0)
      expect(yield* Ref.get(capturedOfxpRotationFinalizations)).toBe(0)
    }),
  )

  it.live("preserves stale OFXP grant revisions as transport-level 409 conflicts", () =>
    Effect.gen(function* () {
      const peerID = Ofxp.PeerID.make(`ofxp_${"A".repeat(43)}`)
      const response = yield* HttpClientRequest.patch(OfxpPaths.grant.replace(":peerID", peerID)).pipe(
        HttpClientRequest.setBody(
          HttpBody.jsonUnsafe({
            expectedRevision: 7,
            grant: Ofxp.DENY_GRANT,
          }),
        ),
        HttpClient.execute,
      )
      const body = yield* response.json
      expect({ status: response.status, body }).toMatchObject({
        status: 409,
        body: {
          _tag: "ConflictError",
          code: "ofxp_stale_grant",
        },
      })
    }),
  )

  it.live("preserves stale OFXP revoke/root generations as transport-level 409 conflicts", () =>
    Effect.gen(function* () {
      const peerPath = OfxpPaths.peer.replace(":peerID", ofxpActivityPeerID)
      const revoke = yield* HttpClientRequest.delete(peerPath).pipe(
        HttpClientRequest.setBody(HttpBody.jsonUnsafe({ expectedRevision: 0 })),
        HttpClient.execute,
      )
      expect(revoke.status).toBe(409)
      expect(yield* revoke.json).toMatchObject({ _tag: "ConflictError", code: "ofxp_stale_peer" })

      const root = yield* HttpClientRequest.post(OfxpPaths.roots.replace(":peerID", ofxpActivityPeerID)).pipe(
        HttpClientRequest.setBody(
          HttpBody.jsonUnsafe({
            expectedRevision: 0,
            alias: "project",
            canonicalPath: "/srv/project",
            source: "project",
          }),
        ),
        HttpClient.execute,
      )
      expect(root.status).toBe(409)
      expect(yield* root.json).toMatchObject({ _tag: "ConflictError", code: "ofxp_stale_root" })
    }),
  )

  it.live("serves revision recovery and acknowledgement without a workspace runtime", () =>
    Effect.gen(function* () {
      const recover = yield* HttpClientRequest.post("/revision-draft/recover").pipe(
        HttpClientRequest.setBody(HttpBody.jsonUnsafe({ kind: "prompt", key: "session:missing" })),
        HttpClient.execute,
      )
      expect(recover.status).toBe(200)
      expect(yield* recover.json).toBeNull()

      const consume = yield* HttpClientRequest.post("/revision-draft/consume").pipe(
        HttpClientRequest.setBody(HttpBody.jsonUnsafe({ id: "revision-draft:missing" })),
        HttpClient.execute,
      )
      expect(consume.status).toBe(200)
    }),
  )

  it.live("serves project-scoped root Session census without a workspace runtime", () =>
    Effect.gen(function* () {
      const query = new URLSearchParams({
        directory: "/canonical/project",
        projectID: "project-tier0",
        limit: "5",
      })
      const response = yield* HttpClientRequest.get(GlobalPaths.sessionRoots + "?" + query).pipe(HttpClient.execute)
      expect(response.status).toBe(200)
      expect(yield* response.json).toEqual([])
    }),
  )

  it.live("archived root census includes grouped OXP workers omitted from active roots", () =>
    Effect.gen(function* () {
      const projectID = ProjectV2.ID.make("project-tier0-oxp-archive")
      const sessionID = SessionID.make("ses_tier0_oxp_archive")
      const directory = FSUtil.resolve("/canonical/tier0-oxp-archive")
      const { db } = yield* Database.Service
      yield* db.insert(ProjectTable).values({
        id: projectID, worktree: AbsolutePath.make(directory), sandboxes: [],
        time_created: 100, time_updated: 100,
      }).run()
      yield* db.insert(SessionTable).values({
        id: sessionID,
        project_id: projectID,
        slug: "tier0-oxp-archive",
        directory,
        title: "Archived delegated work",
        version: "1",
        metadata: { workerDelegation: { producer: "oxp" } },
        group_id: "grp_oxp_archived_fixture",
        time_created: 100,
        time_updated: 200,
        time_archived: 300,
      }).run()
      const archived = yield* HttpClientRequest.post(GlobalPaths.archivedSessionRoots).pipe(
        HttpClientRequest.setBody(HttpBody.jsonUnsafe({ directories: [directory], limit: 1 })),
        HttpClient.execute,
      )
      expect(archived.status).toBe(200)
      const payload = (yield* archived.json) as unknown as {
        items: Array<{ id: string }>
        more: boolean
      }
      expect(payload.items.map((row) => row.id)).toContain(sessionID)
      expect(payload.more).toBe(false)
      expect(yield* Ref.get(instanceLoads)).toBe(0)
      // The fixture is independent of the native user DB; tidy its rows so
      // other Tier-0 tests never inherit a synthetic archived Session.
      yield* db.delete(ProjectTable).where(eq(ProjectTable.id, projectID)).run()
    }),
  )

  it.live("serves live prompt revision progress without an Instance", () =>
    Effect.gen(function* () {
      const live = yield* HttpClientRequest.get(
        "/prompt/revise/progress?operationID=" + encodeURIComponent("op-live"),
      ).pipe(HttpClient.execute)
      expect(live.status).toBe(200)
      expect(yield* live.json).toEqual({ operationID: "op-live", percent: 42, phase: "reading", updatedAt: 7 })

      const idle = yield* HttpClientRequest.get(
        "/prompt/revise/progress?operationID=" + encodeURIComponent("op-idle"),
      ).pipe(HttpClient.execute)
      expect(idle.status).toBe(200)
      expect(yield* idle.json).toBeNull()
      // Negative ownership invariant: this Tier-0 read must create zero
      // workspace Instances, even with no directory query parameter at all.
      expect(yield* Ref.get(instanceLoads)).toBe(0)
    }),
  )

  it.live("serves detached revision run status and cancel without an Instance", () =>
    Effect.gen(function* () {
      const key = `tier0-run-${crypto.randomUUID()}`
      const status = yield* HttpClientRequest.get(
        "/prompt/revise/run?kind=prompt&key=" + encodeURIComponent(key),
      ).pipe(HttpClient.execute)
      expect(status.status).toBe(200)
      expect(yield* status.json).toBeNull()

      const cancel = yield* HttpClientRequest.post("/prompt/revise/cancel").pipe(
        HttpClientRequest.setBody(HttpBody.jsonUnsafe({ kind: "prompt", key })),
        HttpClient.execute,
      )
      expect(cancel.status).toBe(200)
      expect(yield* cancel.json).toBe(false)
      // Negative ownership invariant: run lifecycle reads/controls are
      // process-global registry state and must never create Instances.
      expect(yield* Ref.get(instanceLoads)).toBe(0)
    }),
  )

  it.live("serves Swarm summaries without InstanceStore or a workspace runtime", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get("/swarm?limit=25").pipe(HttpClient.execute)
      expect(response.status).toBe(200)
      expect(yield* response.json).toEqual([])
    }),
  )

  it.live("preserves stale Swarm revisions as transport-level 409 conflicts", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.patch("/swarm/swr_http_stale").pipe(
        HttpClientRequest.setBody(HttpBody.jsonUnsafe({ expectedRevision: 7, status: "paused" })),
        HttpClient.execute,
      )
      expect(response.status).toBe(409)
      expect(yield* response.json).toMatchObject({
        _tag: "ConflictError",
        resource: "swr_http_stale",
        code: "swarm_stale_revision",
      })
    }),
  )

  it.live("preserves stale managed-member binding generations as transport-level 409 conflicts", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.patch("/swarm/swr_http/member/swm_http/configure").pipe(
        HttpClientRequest.setBody(
          HttpBody.jsonUnsafe({
            expectedBindingGeneration: 3,
            desiredProfile: {
              agent: "build",
              model: { providerID: "test", id: "test-model" },
              permissionBoundary: [],
            },
            workspacePolicy: { mode: "shared-read" },
          }),
        ),
        HttpClient.execute,
      )
      expect(response.status).toBe(409)
      expect(yield* response.json).toMatchObject({
        _tag: "ConflictError",
        resource: "swm_http",
        code: "swarm_stale_fence",
      })
    }),
  )

  it.live("does not allow operator task creation to spoof member authorship", () =>
    Effect.gen(function* () {
      yield* Ref.set(capturedTaskCreate, undefined)
      const response = yield* HttpClientRequest.post("/swarm/swr_http/task").pipe(
        HttpClientRequest.setBody(
          HttpBody.jsonUnsafe({
            title: "operator task",
            createdByMemberID: "swm_spoofed",
          }),
        ),
        HttpClient.execute,
      )
      const responseBody = yield* response.text
      const captured = yield* Ref.get(capturedTaskCreate)
      expect({ status: response.status, body: responseBody, captured }).toEqual({
        status: 200,
        body: expect.any(String),
        captured: expect.any(Object),
      })
      // Effect schema may either reject the unknown field at the boundary or
      // strip it before the handler. In neither case can it become member
      // provenance in Core.
      if (captured) {
        expect(captured.swarmID).toBe(Swarm.ID.make("swr_http"))
        expect(captured.title).toBe("operator task")
        expect("createdByMemberID" in captured).toBe(false)
      }
    }),
  )

  it.live("serves OXP parent activity history without a workspace runtime", () =>
    Effect.gen(function* () {
      const list = yield* HttpClientRequest.get(
        GlobalPaths.oxpActivities,
      ).pipe(HttpClient.execute)
      expect(list.status).toBe(200)
      expect(yield* list.json).toEqual([])

      const get = yield* HttpClientRequest.get(
        GlobalPaths.oxpActivity.replace(":activityID", "oxpa_missing"),
      ).pipe(HttpClient.execute)
      expect(get.status).toBe(200)
      expect(yield* get.json).toBeNull()

      const history = yield* HttpClientRequest.get(
        GlobalPaths.oxpInvocations.replace(
          ":activityID",
          "oxpa_missing",
        ),
      ).pipe(HttpClient.execute)
      expect(history.status).toBe(200)
      expect(yield* history.json).toEqual({ items: [], more: false })

      const invocationDetail = yield* HttpClientRequest.get(
        GlobalPaths.oxpInvocationDetail.replace(
          ":invocationID",
          "oxpi_missing",
        ),
      ).pipe(HttpClient.execute)
      const invocationDetailBody = yield* invocationDetail.text
      console.info("OXP invocation detail response", invocationDetail.status, invocationDetailBody)
      expect(invocationDetail.status).toBe(200)
      expect(invocationDetailBody).toBe("null")

      const provenance = yield* HttpClientRequest.get(
        GlobalPaths.oxpResource + "?kind=session&ref=ses_missing",
      ).pipe(HttpClient.execute)
      expect(provenance.status).toBe(200)
      expect(yield* provenance.json).toEqual([])
    }),
  )
})

describe("Tier-0 WakaTime opt-in surface", () => {
  const configuredStatus = { enabled: false, configured: true, cli: "/usr/bin/wakatime-cli", source: "system" as const }
  const resetWakaTime = Ref.set(wakatimeState, { ...configuredStatus, failNext: false })

  it.live("serves WakaTime status without a workspace runtime", () =>
    Effect.gen(function* () {
      yield* resetWakaTime
      const response = yield* HttpClientRequest.get(WakaTimePaths.status).pipe(HttpClient.execute)
      expect(response.status).toBe(200)
      // Exactly Core's Status projection: opt-in, configuration, resolved CLI,
      // and how that CLI was found. No queue depth, no last-send telemetry.
      expect(yield* response.json).toEqual({
        enabled: false,
        configured: true,
        cli: "/usr/bin/wakatime-cli",
        source: "system",
      })
      expect(yield* Ref.get(instanceLoads)).toBe(0)
    }),
  )

  it.live("omits the CLI and source when no binary is resolved yet", () =>
    Effect.gen(function* () {
      yield* Ref.set(wakatimeState, { enabled: false, configured: false, failNext: false })
      const response = yield* HttpClientRequest.get(WakaTimePaths.status).pipe(HttpClient.execute)
      expect(response.status).toBe(200)
      expect(yield* response.json).toEqual({ enabled: false, configured: false })
      expect(yield* Ref.get(instanceLoads)).toBe(0)
    }),
  )

  it.live("toggles WakaTime opt-in through Core without a workspace runtime", () =>
    Effect.gen(function* () {
      yield* resetWakaTime
      const response = yield* HttpClientRequest.patch(WakaTimePaths.status).pipe(
        HttpClientRequest.setBody(HttpBody.jsonUnsafe({ enabled: true })),
        HttpClient.execute,
      )
      expect(response.status).toBe(200)
      expect(yield* response.json).toEqual({
        enabled: true,
        configured: true,
        cli: "/usr/bin/wakatime-cli",
        source: "system",
      })
      expect((yield* Ref.get(wakatimeState)).enabled).toBe(true)
      expect(yield* Ref.get(instanceLoads)).toBe(0)
    }),
  )

  it.live("maps a Core settings failure to an internal error without leaking state", () =>
    Effect.gen(function* () {
      yield* Ref.set(wakatimeState, { ...configuredStatus, failNext: true })
      const response = yield* HttpClientRequest.patch(WakaTimePaths.status).pipe(
        HttpClientRequest.setBody(HttpBody.jsonUnsafe({ enabled: true })),
        HttpClient.execute,
      )
      expect(response.status).toBe(500)
      expect(JSON.parse(yield* response.text)).toMatchObject({ message: "Unable to persist WakaTime settings" })
    }),
  )

  it.live("exposes no credential write path on the WakaTime surface", () =>
    Effect.gen(function* () {
      // Core holds no API-key store, so the transport must not offer one. Any
      // request aimed at a key/flush path has to fail as an unknown route.
      yield* resetWakaTime
      for (const path of ["/global/wakatime/key", "/global/wakatime/flush"]) {
        const response = yield* HttpClientRequest.post(path).pipe(HttpClient.execute)
        expect({ path, status: response.status }).toEqual({ path, status: 404 })
      }
      expect(yield* Ref.get(instanceLoads)).toBe(0)
    }),
  )
})
