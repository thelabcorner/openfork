import { Config as EffectConfig, Context, Effect, FileSystem, Layer } from "effect"
import { HttpApiBuilder, OpenApi } from "effect/unstable/httpapi"
import {
  HttpClient,
  HttpMiddleware,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/unstable/http"
import * as Socket from "effect/unstable/socket/Socket"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import * as Observability from "@opencode-ai/core/observability"
import { Account } from "@/account/account"
import { Agent } from "@/agent/agent"
import { Auth } from "@/auth"
import { ForkCredentials } from "@/fork/credentials"
import { BackgroundJob } from "@/background/job"
import { Command } from "@/command"
import { Config } from "@/config/config"
import { Workspace } from "@/control-plane/workspace"
import { Env } from "@/env"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Format } from "@/format"
import { Git } from "@/git"
import { Installation } from "@/installation"
import { LSP } from "@/lsp/lsp"
import { MCP } from "@/mcp"
import { McpAuth } from "@/mcp/auth"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import { PluginPtyEnvironment } from "@/plugin/pty-environment"
import { Quota } from "@/quota/quota"
import { Capacity } from "@/capacity/capacity"
import { InstanceStore } from "@/project/instance-store"
import { Project } from "@/project/project"
import { Vcs } from "@/project/vcs"
import { ProviderAuth } from "@/provider/auth"
import { Provider } from "@/provider/provider"
import { ProviderRoute } from "@opencode-ai/core/provider-route"
import * as ProviderCatalog from "@/provider/catalog"
import { Question } from "@/question"
import { PendingResponseRegistry } from "@/server/pending-response-registry"
import { SystemOne } from "@/system-one/system-one"
import { SessionCompaction } from "@/session/compaction"
import { Instruction } from "@/session/instruction"
import { LLM } from "@/session/llm"
import { SessionProcessor } from "@/session/processor"
import { SessionPrompt } from "@/session/prompt"
import { GoalAuditRecovery } from "@/session/goal-audit-recovery"
import { GoalContinuationRecovery } from "@/session/goal-continuation-recovery"
import { LimitRecoveryRunner } from "@/session/limit-recovery-runner"
import { SessionRevert } from "@/session/revert"
import { SessionRunState } from "@/session/run-state"
import { Session } from "@/session/session"
import { SessionGroup } from "@/session/group"
import { Goal } from "@opencode-ai/core/goal"
import { GoalContext } from "@opencode-ai/core/goal/context"
import { GoalAutomation } from "@opencode-ai/core/goal/automation"
import { GoalAgent } from "@opencode-ai/core/goal/agent"
import { ScheduledTask } from "@opencode-ai/core/scheduled-task"
import { ScheduledTaskSessionBinding } from "@opencode-ai/core/scheduled-task/session-binding"
import { ScheduledTaskLease } from "@opencode-ai/core/scheduled-task/lease"
import { SwarmRuntimeGraph } from "@/swarm/runtime-graph"
import { SupervisionRuntimeGraph } from "@/supervision/runtime-graph"
import { ScheduledTaskRunner } from "@/scheduled-task/runner"
import { ScheduledTaskExecutor } from "@/scheduled-task/executor"
import * as SessionContextProjector from "@/session/context/projector"
import { SessionStatus } from "@/session/status"
import { SessionSummary } from "@/session/summary"
import { Todo } from "@/session/todo"
import { SessionShare } from "@/share/session"
import { Skill } from "@/skill"
import { SkillCatalog } from "@/skill/catalog"
import { Discovery } from "@/skill/discovery"
import { DirectoryCatalog } from "@/directory/catalog"
import { Snapshot } from "@/snapshot"
import { Storage } from "@/storage/storage"
import { ToolRegistry } from "@/tool/registry"
import { ToolInterrupt } from "@/tool/interrupt"
import { ToolReload } from "@/tool/reload"
import { Truncate } from "@/tool/truncate"
import { Worktree } from "@/worktree"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { MoveSession } from "@opencode-ai/core/control-plane/move-session"
import { DirectoryMaintenanceGuard } from "@opencode-ai/core/directory-maintenance-guard"
import { DirectoryActivityFence } from "@opencode-ai/core/directory-activity-fence"
import { Database } from "@opencode-ai/core/database/database"
import * as CurrentParts from "@opencode-ai/core/session/current-parts"
import { Credential } from "@opencode-ai/core/credential"
import * as CredentialResolver from "@opencode-ai/core/credential/resolver"
import { Device } from "@opencode-ai/core/device"
import * as AgentCatalog from "@opencode-ai/core/agent/catalog"
import { agentCatalogMap } from "@/server/agent-catalog-map"
import { AppNodeBuilderV1 } from "@/effect/app-node-builder-v1"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { httpClient } from "@opencode-ai/core/effect/app-node-platform"
import { EventV2 } from "@opencode-ai/core/event"
import { GlobalIntegrationAuth } from "@opencode-ai/core/integration/global-auth"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { Npm } from "@opencode-ai/core/npm"
import { PermissionSaved } from "@opencode-ai/core/permission/saved"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectCopy } from "@opencode-ai/core/project/copy"
import { PtyTicket } from "@opencode-ai/core/pty/ticket"
import { BrowserHostBroker } from "@opencode-ai/core/browser/host-broker"
import { ClipboardHostBroker } from "@/clipboard/broker"
import { clipboardHostRoute } from "@/server/routes/clipboard-host"
import { PushV2 } from "@opencode-ai/core/push"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import * as SessionExecutionLocal from "@opencode-ai/core/session/execution/local"
import { SessionUsage } from "@opencode-ai/core/session/usage"
import { SessionTelemetry } from "@opencode-ai/core/session/telemetry"
import { UsageRecord } from "@opencode-ai/core/usage/record"
import { RevisionDraft } from "@opencode-ai/core/revision-draft"
import { RevisionProgress } from "@opencode-ai/core/revision-progress"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpActivityInspection } from "@opencode-ai/core/oxp-activity/inspection"
import { OxpHistoryProjector } from "@opencode-ai/core/oxp-activity/projector"
import { OxpAttribution } from "@opencode-ai/core/oxp-attribution/attribution"
import { OfxpInvocation } from "@opencode-ai/core/ofxp-invocation"
import { OfxpPeer } from "@opencode-ai/core/ofxp-peer"
import { Usage } from "@/usage/usage"
import { OfxpRuntime } from "@/ofxp/runtime"
import { OfxpRoot } from "@/ofxp/root"
import { lazy } from "@/util/lazy"
import { WakaTime } from "@opencode-ai/core/wakatime"
import { WakaTimeSessionFlush } from "@/wakatime/session-flush"
import { CorsConfig, isAllowedCorsOrigin, type CorsOptions } from "@opencode-ai/server/cors"
import { serveUIEffect } from "@/server/shared/ui"
import { ServerAuth } from "@/server/auth"
import { InstanceHttpApi, RootHttpApi } from "./api"
import { Api } from "@opencode-ai/server/api"
import { PublicApi } from "./public"
import {
  authorizationLayer,
  authorizationRouterMiddleware,
  ptyConnectAuthorizationLayer,
  serverAuthorizationLayer,
} from "./middleware/authorization"
import { EventApi } from "./groups/event"
import { AgentCatalogApi } from "./groups/agent-catalog"
import { DirectoryMetadataApi } from "./groups/directory-metadata"
import { ProviderCatalogApi } from "./groups/provider-catalog"
import { OpenRouterReferenceApi } from "./groups/openrouter-reference"
import { ArtificialAnalysisApi } from "./groups/artificial-analysis"
import { OpenRouterFreeUsageApi } from "./groups/openrouter-free-usage"
import { SessionReadApi } from "./groups/session-read"
import { SessionCreateApi } from "./groups/session-create"
import { SessionControlApi } from "./groups/session-control"
import { SessionLimitRecoveryApi } from "./groups/session-limit-recovery"
import { SessionSupervisionApi } from "./groups/session-supervision"
import { SessionAttachmentApi } from "./groups/session-attachment"
import { PermissionControlApi } from "./groups/permission"
import { QuestionControlApi } from "./groups/question"
import { SessionExecutionOwner } from "@opencode-ai/core/session/execution-owner"
import * as SupervisionRepository from "@opencode-ai/core/supervision/repository"
import { RuntimeOwner } from "@opencode-ai/core/runtime-owner"
import { SessionOperatorRecovery } from "@/session/operator-stop"
import { PtyConnectApi, PtyShellApi } from "./groups/pty"
import { PairBeginApi, PairClaimApi } from "./groups/pair"
import { DeviceApi } from "./groups/device"
import { eventHandlers } from "./handlers/event"
import { pairHandlers, pairClaimHandlers } from "./handlers/pair"
import { deviceHandlers } from "./handlers/device"
import { configHandlers, configReadHandlers } from "./handlers/config"
import { agentCatalogHandlers } from "./handlers/agent-catalog"
import { directoryMetadataHandlers } from "./handlers/directory-metadata"
import { providerCatalogHandlers } from "./handlers/provider-catalog"
import { openRouterReferenceHandlers } from "./handlers/openrouter-reference"
import { artificialAnalysisHandlers } from "./handlers/artificial-analysis"
import { openRouterFreeUsageHandlers } from "./handlers/openrouter-free-usage"
import { controlHandlers } from "./handlers/control"
import { controlPlaneHandlers } from "./handlers/control-plane"
import { directoryActivityFenceHandlers } from "./handlers/directory-activity-fence"
import { experimentalHandlers } from "./handlers/experimental"
import { forkCredentialHandlers } from "./handlers/fork-credential"
import { fileHandlers } from "./handlers/file"
import { globalHandlers } from "./handlers/global"
import { sessionReadHandlers } from "./handlers/session-read"
import { sessionCreateHandlers } from "./handlers/session-create"
import { sessionControlHandlers } from "./handlers/session-control"
import { permissionControlHandlers, questionControlHandlers } from "./handlers/pending-response-control"
import { instanceHandlers } from "./handlers/instance"
import { pathHandlers } from "./handlers/path"
import { mcpHandlers } from "./handlers/mcp"
import { ofxpHandlers } from "./handlers/ofxp"
import { permissionHandlers } from "./handlers/permission"
import { projectCurrentHandlers, projectHandlers } from "./handlers/project"
import { vcsBranchHandlers } from "./handlers/vcs-branch"
import { projectCopyHandlers } from "./handlers/project-copy"
import { providerHandlers } from "./handlers/provider"
import { providerSettingsHandlers } from "./handlers/provider-settings"
import { ptyConnectHandlers, ptyHandlers, ptyShellHandlers } from "./handlers/pty"
import { questionHandlers } from "./handlers/question"
import { quotaHandlers } from "./handlers/quota"
import { telegramHandlers } from "./handlers/telegram"
import { TelegramApi } from "./groups/telegram"
import * as Telegram from "@/notification/telegram"
import { sessionHandlers } from "./handlers/session"
import { sessionContextHandlers } from "./handlers/session-context"
import { sessionGroupHandlers } from "./handlers/session-group"
import { sessionLimitRecoveryHandlers } from "./handlers/session-limit-recovery"
import { sessionSupervisionHandlers } from "./handlers/session-supervision"
import { sessionAttachmentHandlers } from "./handlers/session-attachment"
import { goalHandlers } from "./handlers/goal"
import { scheduledTaskHandlers } from "./handlers/scheduled-task"
import { swarmHandlers } from "./handlers/swarm"
import { systemOneHandlers } from "./handlers/system-one"
import { syncHandlers } from "./handlers/sync"
import { toolHandlers } from "./handlers/tool"
import { tuiHandlers } from "./handlers/tui"
import { usageHandlers } from "./handlers/usage"
import { wakatimeHandlers } from "./handlers/wakatime"
import { revisionDraftHandlers } from "./handlers/revision-draft"
import { promptRevisionProgressHandlers } from "./handlers/prompt-revision-progress"
import { promptRevisorRunHandlers } from "./handlers/prompt-revisor-runs"
import { handlers } from "@opencode-ai/server/handlers"
import { buildLocationServiceMap, LocationServiceMap } from "@opencode-ai/core/location-services"
import { layer as locationLayer } from "@opencode-ai/server/location"
import { sessionLocationLayer } from "@opencode-ai/server/middleware/session-location"
import { PtyEnvironment } from "@opencode-ai/server/pty-environment"
import { schemaErrorLayer as v2SchemaErrorLayer } from "@opencode-ai/server/middleware/schema-error"
import { workspaceHandlers } from "./handlers/workspace"
import { promptRevisorHandlers } from "./handlers/prompt-revisor"
import { instanceContextLayer } from "./middleware/instance-context"
import { explicitWorkspaceLocationLayer } from "./middleware/explicit-workspace-location"
import { workspaceRoutingLayer } from "./middleware/workspace-routing"
import { disposeMiddleware } from "./lifecycle"
import { memoMap } from "@opencode-ai/core/effect/memo-map"
import { compressionLayer } from "./middleware/compression"
import { corsVaryFix } from "./middleware/cors-vary"
import { instancePin } from "./middleware/instance-pin"
import { errorLayer } from "./middleware/error"
import { fenceLayer } from "./middleware/fence"
import { schemaErrorLayer } from "./middleware/schema-error"
import { INSTANCE_IDENTITY_PATH, instanceIdentity } from "@/server/shared/instance-identity"
import { isAllowedMutationOrigin } from "@/server/shared/mutation-origin"

export const context = Context.makeUnsafe<unknown>(new Map())

const cors = (corsOptions?: CorsOptions) =>
  HttpRouter.middleware(
    HttpMiddleware.cors({
      allowedOrigins: (origin) => isAllowedCorsOrigin(origin, corsOptions),
      maxAge: 86_400,
    }),
    { global: true },
  )

const mutationOriginGuard = (corsOptions?: CorsOptions) =>
  HttpRouter.middleware(
    (effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        if (!isAllowedMutationOrigin({
          method: request.method,
          origin: request.headers.origin,
          host: request.headers.host,
          fetchSite: request.headers["sec-fetch-site"],
          cors: corsOptions,
        })) return HttpServerResponse.empty({ status: 403 })
        return yield* effect
      }),
    { global: true },
  )

const requestBodyLimit = HttpRouter.middleware(
  (effect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const path = new URL(request.url, "http://localhost").pathname
      const maximum = path === "/pair/claim" ? 8 * 1024 : 64 * 1024 * 1024
      return yield* Effect.provideService(effect, HttpServerRequest.MaxBodySize, FileSystem.Size(maximum))
    }),
  { global: true },
)

// Route tree:
// - rootApiRoutes: typed /global/* and control routes; auth is declared by RootHttpApi.
// - eventApiRoutes: typed SSE route with explicit workspace route context and its existing API contract.
// - pairBeginApiRoutes / pairClaimApiRoutes: pairing ceremony; begin is authed, claim is public by design.
// - deviceApiRoutes: paired-device management; authed.
// - ptyConnectApiRoutes: typed WebSocket upgrade route with ticket-aware auth.
// - instanceApiRoutes: remaining typed instance routes.
// - uiRoute: raw catch-all fallback; auth is router middleware so public static assets can bypass it.
// One shared Device layer instance for every consumer (both auth middlewares,
// pair begin/claim handlers, device manager handlers). The pairing-code store
// lives in memory inside the Device service, so a second instance here would
// silently split the ceremony across two maps.
const deviceNodeLayer = AppNodeBuilderV1.build(Device.node)
const authOnlyRouterLayer = authorizationRouterMiddleware.layer.pipe(
  Layer.provide([ServerAuth.Config.layer, deviceNodeLayer]),
)

// Tier-0 authenticated desktop clipboard-host registration. No instance
// middleware: this only records a loopback callback in the process-global broker.
const clipboardHostAuthenticatedRoute = clipboardHostRoute.pipe(Layer.provide(authOnlyRouterLayer))
const httpApiAuthLayer = authorizationLayer.pipe(Layer.provide([ServerAuth.Config.layer, deviceNodeLayer]))
const ptyConnectHttpApiAuthLayer = ptyConnectAuthorizationLayer.pipe(Layer.provide(ServerAuth.Config.layer))
const serverHttpApiAuthLayer = serverAuthorizationLayer.pipe(Layer.provide([ServerAuth.Config.layer, deviceNodeLayer]))
const workspaceRoutingLive = workspaceRoutingLayer.pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal))
const rootApiRoutes = HttpApiBuilder.layer(RootHttpApi).pipe(
  Layer.provide([
    controlHandlers,
    controlPlaneHandlers,
    directoryActivityFenceHandlers,
    forkCredentialHandlers,
    globalHandlers,
    providerSettingsHandlers,
    usageHandlers,
    wakatimeHandlers,
    quotaHandlers,
    ofxpHandlers,
    revisionDraftHandlers,
    promptRevisionProgressHandlers,
    promptRevisorRunHandlers,
    scheduledTaskHandlers,
    swarmHandlers,
  ]),
  Layer.provide(schemaErrorLayer),
  Layer.provide(httpApiAuthLayer),
)
// The notification channel is a separate Tier-0 API; existing RootHttpApi
// fixtures and server owners are not burdened with notification dependencies.
const telegramRoutes = HttpApiBuilder.layer(TelegramApi).pipe(
  Layer.provide(telegramHandlers),
  Layer.provide([schemaErrorLayer, httpApiAuthLayer]),
  // The shared served app graph below owns the single Telegram hub.
  // Do not build a second Telegram.node just for this route: duplicate
  // instances split settings from the active scheduler/delivery receipts.
)
const sessionLimitRecoveryRoutes = HttpApiBuilder.layer(SessionLimitRecoveryApi).pipe(
  Layer.provide(sessionLimitRecoveryHandlers),
  Layer.provide([schemaErrorLayer, httpApiAuthLayer]),
  // Durable session lookup and event delivery only; deliberately no workspace routing or Instance bootstrap.
  Layer.provide(AppNodeBuilderV1.build(LayerNode.group([Database.node, EventV2Bridge.node]))),
)
const sessionSupervisionRoutes = HttpApiBuilder.layer(SessionSupervisionApi).pipe(
  Layer.provide(sessionSupervisionHandlers),
  Layer.provide([schemaErrorLayer, httpApiAuthLayer]),
  // Tier-1 durable supervision projection: Session/Config/Database resolve
  // from the merged served graph; only the Core repository node is added
  // here. Deliberately no workspace routing or Instance bootstrap, so status
  // reads never create execution state.
  Layer.provide(AppNodeBuilderV1.build(LayerNode.group([SupervisionRepository.node]))),
)
const sessionAttachmentRoutes = HttpApiBuilder.layer(SessionAttachmentApi).pipe(
  Layer.provide(sessionAttachmentHandlers),
  Layer.provide([schemaErrorLayer, httpApiAuthLayer]),
  // Tier 1: durable session attachment index only; deliberately no workspace routing or Instance bootstrap.
  Layer.provide(AppNodeBuilderV1.build(LayerNode.group([Database.node]))),
)
const agentCatalogRoutes = HttpApiBuilder.layer(AgentCatalogApi).pipe(
  Layer.provide(agentCatalogHandlers),
  Layer.provide([schemaErrorLayer, httpApiAuthLayer, workspaceRoutingLive]),
)
const directoryMetadataRoutes = HttpApiBuilder.layer(DirectoryMetadataApi).pipe(
  Layer.provide(directoryMetadataHandlers),
  Layer.provide([schemaErrorLayer, httpApiAuthLayer, workspaceRoutingLive]),
)
const providerCatalogRoutes = HttpApiBuilder.layer(ProviderCatalogApi).pipe(
  Layer.provide(providerCatalogHandlers),
  Layer.provide([httpApiAuthLayer]),
  // Keep this Tier-2 service available to the route independently of the
  // workspace Instance graph. Its dependencies are global/cache owners only.
  Layer.provide(
    AppNodeBuilderV1.build(
      LayerNode.group([
        ProviderCatalog.node,
        Database.node,
        Credential.node,
        CredentialResolver.node,
        RuntimeFlags.node,
        httpClient,
      ]),
    ),
  ),
)
const openRouterReferenceRoutes = HttpApiBuilder.layer(OpenRouterReferenceApi).pipe(
  Layer.provide(openRouterReferenceHandlers),
  // Tier 0: authentication + the process-global HTTP client only. No workspace
  // routing and no InstanceContext / InstanceStore acquisition.
  Layer.provide([schemaErrorLayer, httpApiAuthLayer, AppNodeBuilderV1.build(httpClient)]),
)
const artificialAnalysisReferenceRoutes = HttpApiBuilder.layer(ArtificialAnalysisApi).pipe(
  Layer.provide(artificialAnalysisHandlers),
  // Tier 0: existing durable credentials and outbound HTTP only; no Instance.
  Layer.provide([
    schemaErrorLayer,
    httpApiAuthLayer,
    AppNodeBuilderV1.build(LayerNode.group([Auth.node, Credential.node, Database.node])),
    AppNodeBuilderV1.build(httpClient),
  ]),
)
const openRouterFreeUsageRoutes = HttpApiBuilder.layer(OpenRouterFreeUsageApi).pipe(
  Layer.provide(openRouterFreeUsageHandlers),
  // Tier 0: account credentials and the process-global database only. The
  // accepted legacy directory/workspace query fields are ignored; no workspace
  // routing or InstanceContext is involved in an account-wide usage report.
  Layer.provide([
    schemaErrorLayer,
    httpApiAuthLayer,
    AppNodeBuilderV1.build(LayerNode.group([Auth.node, Credential.node, Database.node])),
  ]),
)
const eventApiRoutes = HttpApiBuilder.layer(EventApi).pipe(
  Layer.provide(eventHandlers),
  // Event delivery is directory-scoped process transport. The handler needs
  // WorkspaceRouteContext only; loading an Instance here bootstraps project
  // configuration and starts workspace warmup for every SSE subscriber.
  Layer.provide([httpApiAuthLayer, workspaceRoutingLive]),
)
const sessionReadRoutes = HttpApiBuilder.layer(SessionReadApi).pipe(
  Layer.provide(sessionReadHandlers),
  // Session detail/history reads use durable storage and explicit workspace
  // routing, without creating an execution Instance.
  Layer.provide([httpApiAuthLayer, workspaceRoutingLive]),
)
const sessionCreateRoutes = HttpApiBuilder.layer(SessionCreateApi).pipe(
  Layer.provide(sessionCreateHandlers),
  // Durable Tier-1 admission: resolve only explicit workspace/project metadata,
  // then persist the Session without acquiring an execution Instance.
  Layer.provide([httpApiAuthLayer, workspaceRoutingLive]),
)
const sessionControlRoutes = HttpApiBuilder.layer(SessionControlApi).pipe(
  Layer.provide(sessionControlHandlers),
  // Abort uses durable Session ownership plus RunState's active-handle index;
  // it must remain independent of InstanceContext/bootstrap.
  Layer.provide([httpApiAuthLayer, workspaceRoutingLive]),
  Layer.provide(
    AppNodeBuilderV1.build(
      LayerNode.group([RuntimeOwner.node, SessionExecutionOwner.node, GoalAutomation.node, Database.node, EventV2Bridge.node, SessionStatus.node, SessionOperatorRecovery.node]),
    ),
  ),
)
const permissionControlRoutes = HttpApiBuilder.layer(PermissionControlApi).pipe(
  Layer.provide(permissionControlHandlers),
  Layer.provide([httpApiAuthLayer, workspaceRoutingLive]),
)
const questionControlRoutes = HttpApiBuilder.layer(QuestionControlApi).pipe(
  Layer.provide(questionControlHandlers),
  Layer.provide([httpApiAuthLayer, workspaceRoutingLive]),
)
const pairBeginApiRoutes = HttpApiBuilder.layer(PairBeginApi).pipe(
  Layer.provide(pairHandlers),
  Layer.provide(httpApiAuthLayer),
)
const pairClaimApiRoutes = HttpApiBuilder.layer(PairClaimApi).pipe(
  Layer.provide(pairClaimHandlers),
  // No Authorization middleware on this group (public by design); the layer is
  // provided only so the claim handler can reach the shared Device service.
  Layer.provide(httpApiAuthLayer),
)
const deviceApiRoutes = HttpApiBuilder.layer(DeviceApi).pipe(
  Layer.provide(deviceHandlers),
  Layer.provide(httpApiAuthLayer),
)
const ptyConnectApiRoutes = HttpApiBuilder.layer(PtyConnectApi).pipe(
  Layer.provide(ptyConnectHandlers),
  Layer.provide([ptyConnectHttpApiAuthLayer, workspaceRoutingLive, instanceContextLayer]),
)
const ptyShellApiRoutes = HttpApiBuilder.layer(PtyShellApi).pipe(
  Layer.provide(ptyShellHandlers),
  // Process-level shell discovery uses shared authentication only. It must
  // not cross workspace routing or InstanceContext middleware.
  Layer.provide([httpApiAuthLayer, schemaErrorLayer]),
)
const instanceApiRoutes = HttpApiBuilder.layer(InstanceHttpApi).pipe(
  Layer.provide([
    configHandlers,
    configReadHandlers,
    experimentalHandlers,
    fileHandlers,
    instanceHandlers,
    pathHandlers,
    vcsBranchHandlers,
    mcpHandlers,
    projectHandlers,
    projectCurrentHandlers,
    projectCopyHandlers,
    ptyHandlers,
    questionHandlers,
    permissionHandlers,
    providerHandlers,
    sessionHandlers,
    sessionContextHandlers,
    sessionGroupHandlers,
    goalHandlers,
    systemOneHandlers,
    syncHandlers,
    toolHandlers,
    tuiHandlers,
    workspaceHandlers,
    promptRevisorHandlers,
  ]),
)

const instanceRoutes = instanceApiRoutes.pipe(
  Layer.provide([
    httpApiAuthLayer,
    explicitWorkspaceLocationLayer,
    workspaceRoutingLive,
    instanceContextLayer,
    schemaErrorLayer,
  ]),
)
const serverRoutes = HttpApiBuilder.layer(Api).pipe(
  Layer.provide(handlers),
  Layer.provide(PluginPtyEnvironment.layer),
  Layer.provide([serverHttpApiAuthLayer, v2SchemaErrorLayer]),
)

// `OpenApi.fromApi` is non-trivial; defer until /doc is actually hit so
// processes that never serve it (CLI, scripts) don't pay at module load.
// `HttpServerResponse.jsonUnsafe` runs JSON.stringify eagerly, so caching
// the response also caches the serialized body — every /doc request reuses
// the same Uint8Array instead of re-stringifying the spec.
const docResponse = lazy(() => HttpServerResponse.jsonUnsafe(OpenApi.fromApi(PublicApi)))

const docRoute = HttpRouter.use((router) => router.add("GET", "/doc", () => Effect.succeed(docResponse()))).pipe(
  Layer.provide(authOnlyRouterLayer),
)

// Unauthenticated on purpose, and notably NOT behind `authOnlyRouterLayer`:
// like /pair/claim this runs *before* a client is willing to send credentials.
// It answers one question — "which opencode process are you?" — so a client
// can refuse to bind to a stale port that some other opencode now owns.
// Carries no user data; see server/shared/instance-identity.ts.
const identityRoute = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const ofxp = yield* OfxpRuntime.Service
    yield* router.add("GET", INSTANCE_IDENTITY_PATH, () =>
      Effect.gen(function* () {
        const bootstrap = yield* ofxp.bootstrap()
        return HttpServerResponse.jsonUnsafe(
          {
            ...instanceIdentity(),
            ofxp: bootstrap,
          },
          {
            headers: { "cache-control": "no-store" },
          },
        )
      }),
    )
  }),
)

const uiRoute = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const client = yield* HttpClient.HttpClient
    const flags = yield* RuntimeFlags.Service
    yield* router.add("*", "/*", (request) =>
      serveUIEffect(request, { fs, client, disableEmbeddedWebUi: flags.disableEmbeddedWebUi }),
    )
  }),
).pipe(Layer.provide(authOnlyRouterLayer))

type RouteRequirements =
  | HttpRouter.HttpRouter
  | HttpRouter.Request<"Error", unknown>
  | HttpRouter.Request<"GlobalError", unknown>
  | HttpRouter.Request<"Requires", unknown>
  | HttpRouter.Request<"GlobalRequires", never>

const app = LayerNode.group([
  Npm.node,
  FSUtil.node,
  // Process-global path owner. Tier-0 global handlers (for example the OXP
  // tool-capture routes) yield `Global.Service` per request, so the served graph
  // must export it directly; transitive dependencies of other nodes are not
  // visible to route requirements.
  Global.node,
  Database.node,
  CurrentParts.node,
  // Directory activity fence authority for the dedicated Tier 0 fence endpoints.
  // Registered in the served route graph (not only AppRuntime) so
  // HttpApiApp.routes can resolve DirectoryActivityFence on its own
  // Database/RuntimeOwner authority.
  DirectoryMaintenanceGuard.node,
  DirectoryActivityFence.node,
  Credential.node,
  GlobalIntegrationAuth.node,
  Device.node,
  Auth.node,
  ForkCredentials.node,
  Account.node,
  Config.node,
  Env.node,
  Git.node,
  Ripgrep.node,
  Storage.node,
  Snapshot.node,
  Plugin.node,
  ModelsDev.node,
  Provider.node,
  // ProviderRoute is also consumed directly by prompt-revisor route handlers.
  // Provider.node lists it as a private dependency, which does not export the
  // service to sibling handlers in this served graph.
  ProviderRoute.node,
  ProviderCatalog.node,
  // Tier-2 directory picker producer: explicit-location config/provider/agent/
  // command/skill summaries without the execution Instance graph.
  SkillCatalog.node,
  DirectoryCatalog.node,
  SystemOne.node,
  ProviderAuth.node,
  Agent.node,
  Skill.node,
  Discovery.node,
  Question.node,
  PendingResponseRegistry.node,
  Permission.node,
  PermissionSaved.node,
  Todo.node,
  Session.node,
  RuntimeOwner.node,
  SessionExecutionOwner.node,
  SessionGroup.node,
  Goal.node,
  GoalContext.node,
  GoalAutomation.node,
  GoalAgent.node,
  ScheduledTask.node,
  ScheduledTaskSessionBinding.node,
  ScheduledTaskLease.node,
  ScheduledTaskExecutor.node,
  ScheduledTaskRunner.node,
  // The HTTP sidecar must own the SAME Swarm workers, dispatch and deadlines
  // as direct AppRuntime. Exposing only the DB/wake services strands workers.
  SwarmRuntimeGraph.node,
  SupervisionRuntimeGraph.node,
  SessionProjector.node,
  SessionContextProjector.node,
  SessionStatus.node,
  SessionOperatorRecovery.node,
  SessionUsage.node,
  SessionTelemetry.node,
  OxpActivity.node,
  OxpActivityInspection.node,
  // History admission and settlement need writer-aware pointer projection in
  // the ACTUAL served graph, not only in standalone tests. makeGlobalNode and
  // the shared memo map reuse the singleton when direct AppRuntime also owns it.
  OxpHistoryProjector.node,
  OxpAttribution.node,
  UsageRecord.node,
  RevisionDraft.node,
  RevisionProgress.node,
  BackgroundJob.node,
  RuntimeFlags.node,
  OfxpInvocation.node,
  OfxpPeer.node,
  OfxpRoot.node,
  OfxpRuntime.node,
  EventV2Bridge.node,
  SessionRunState.node,
  SessionProcessor.node,
  SessionCompaction.node,
  SessionRevert.node,
  SessionSummary.node,
  SessionPrompt.node,
  LimitRecoveryRunner.node,
  GoalAuditRecovery.node,
  GoalContinuationRecovery.node,
  Instruction.node,
  LLM.node,
  LSP.node,
  MCP.node,
  McpAuth.node,
  Command.node,
  Truncate.node,
  ToolRegistry.node,
  ToolInterrupt.node,
  ToolReload.node,
  Format.node,
  Project.node,
  Vcs.node,
  Workspace.node,
  Worktree.node,
  Installation.node,
  SessionShare.node,
  InstanceStore.node,
  httpClient,
  EventV2.node,
  ProjectV2.node,
  ProjectCopy.node,
  PtyTicket.node,
  BrowserHostBroker.node,
  ClipboardHostBroker.node,
  PushV2.node,
  Usage.node,
  Quota.node,
  Telegram.node,
  Capacity.node,
  // Tier-0 process-global WakaTime exporter, owned by Core. This served graph
  // (built by both Server.listen and Server.Default()'s in-process fetch, under
  // the shared memoMap) serves the /global/wakatime control surface.
  //
  // AppRuntime also registers WakaTime.node, because direct AppRuntime
  // execution never builds a server graph. That is safe only because Core's
  // node is a process singleton: the first graph to build publishes the live
  // exporter and every later graph reuses that same Interface, so exactly one
  // CodingActivity subscriber exists per process. Never replace this with a
  // second exporter, and never construct the service per request.
  WakaTime.node,
  // Tier-0 process-global settlement flush. The served graph is where sessions
  // actually run for desktop/server/PWA/ACP execution, so this is the graph
  // that must own the single `session.idle` -> `WakaTime.requestFlushSession`
  // listener for a hosted process.
  //
  // AppRuntime also registers it, and that installs exactly one listener. The
  // adapter is a standard `makeGlobalNode` whose scoped acquireRelease owns the
  // one `EventV2.listenType` subscription, and both graphs build it through the
  // shared process-wide `memoMap` — so the second graph reuses the live layer
  // instead of installing a second listener, and the first graph to close
  // releases only its own lease rather than the survivor's subscription. Its
  // Idle callback calls Core's O(1) `requestFlushSession`, never
  // `flushSession`, because EventV2 runs that callback inline on the publish
  // path and settlement must never wait on CLI or network work.
  WakaTimeSessionFlush.node,
])

export function createRoutes(
  corsOptions?: CorsOptions,
): Layer.Layer<never, EffectConfig.ConfigError, RouteRequirements> {
  const locationServiceMapV2 = buildLocationServiceMap()

  return Layer.mergeAll(
    rootApiRoutes,
    telegramRoutes,
    sessionLimitRecoveryRoutes,
    sessionSupervisionRoutes,
    sessionAttachmentRoutes,
    agentCatalogRoutes,
    directoryMetadataRoutes,
    providerCatalogRoutes,
    openRouterReferenceRoutes,
    artificialAnalysisReferenceRoutes,
    openRouterFreeUsageRoutes,
    eventApiRoutes,
    sessionReadRoutes,
    sessionCreateRoutes,
    sessionControlRoutes,
    permissionControlRoutes,
    questionControlRoutes,
    pairBeginApiRoutes,
    pairClaimApiRoutes,
    deviceApiRoutes,
    ptyShellApiRoutes,
    ptyConnectApiRoutes,
    instanceRoutes,
    serverRoutes,
    clipboardHostAuthenticatedRoute,
    docRoute,
    identityRoute,
    uiRoute,
  ).pipe(
    Layer.provide([
      errorLayer,
      // One Tier-2 agent catalog map for the whole served graph. Both the
      // agent-catalog route and durable Session admission consume this exact
      // layer, so a project retains one catalog and both observe the same
      // config revision. Providing it twice (per route group) is what created
      // two catalogs per project.
      agentCatalogMap,
      compressionLayer,
      corsVaryFix,
      instancePin,
      fenceLayer,
      requestBodyLimit,
      mutationOriginGuard(corsOptions),
      cors(corsOptions),
      AppNodeBuilderV1.build(MoveSession.node, [[LocationServiceMap.node, locationServiceMapV2]]),
      HttpServer.layerServices,
    ]),
    Layer.provide(Layer.succeed(CorsConfig)(corsOptions)),
    Layer.provide(sessionLocationLayer),
    Layer.provide(locationLayer),
    Layer.provide(PtyEnvironment.layer),
    Layer.provide(
      AppNodeBuilderV1.build(SessionV2.node, [
        [LocationServiceMap.node, locationServiceMapV2],
        [SessionExecution.node, SessionExecutionLocal.node],
      ]),
    ),
    Layer.provide(locationServiceMapV2),

    // One canonical LocationServiceMap owns every project/location graph in
    // this server. V1 historically constructed its own map while V2 and
    // control-plane services used `locationServiceMapV2`; the same project
    // could therefore own duplicate watcher/index/search/snapshot graphs.
    // Replace by service identity at the V1 app boundary so every consumer
    // shares the server-owned map and its canonicalized location cache.
    Layer.provide(
      AppNodeBuilderV1.build(app, [
        [LocationServiceMap.node, locationServiceMapV2],
        // A Tier-2 consumer that depends on `AgentCatalog.mapNode` (the
        // directory picker catalog once it stops building a private map) must
        // resolve the same process-scoped catalog map as the agent route and
        // durable Session admission. One map, one revision fence.
        [AgentCatalog.mapNode, agentCatalogMap],
      ]),
    ),
    // Must stay last: layers provided later in this pipe build beneath earlier ones,
    // so Observability must come after every service graph. Otherwise eagerly forked
    // fibers (e.g. the ModelsDev background refresh) capture Effect's default stdout
    // logger and corrupt the TUI (#34730).
    Layer.provideMerge(Observability.layer),
  ) as Layer.Layer<never, EffectConfig.ConfigError, RouteRequirements>
}

export const routes = createRoutes()

export const webHandler = lazy(() =>
  HttpRouter.toWebHandler(routes, {
    disableLogger: true,
    memoMap,
    middleware: disposeMiddleware,
  }),
)

export * as HttpApiApp from "./server"
