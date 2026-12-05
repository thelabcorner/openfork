import path from "node:path"
import { pathToFileURL } from "node:url"
import { createHash } from "node:crypto"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import { Client, type ClientOptions } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js"
import {
  ListRootsRequestSchema,
  type LoggingMessageNotification,
  LoggingMessageNotificationSchema,
  type Tool as MCPToolDef,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js"
import { Config } from "@/config/config"
import { ConfigMCPV1 } from "@opencode-ai/core/v1/config/mcp"
import { NamedError } from "@opencode-ai/core/util/error"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { withTimeout } from "@/util/timeout"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { McpOAuthPendingProvider, McpOAuthProvider, OAUTH_CALLBACK_PATH } from "./oauth-provider"
import { PendingOAuthTransportStore } from "./pending-oauth-transport-store"
import { McpOAuthCallback } from "./oauth-callback"
import { McpAuth } from "./auth"
import { EventV2Bridge } from "@/event-v2-bridge"
import { TuiEvent } from "@/server/tui-event"
import { Cause, Duration, Effect, Exit, Layer, Context, Schema, Stream, Semaphore, Schedule } from "effect"
import { EffectBridge } from "@/effect/bridge"
import { InstanceState } from "@/effect/instance-state"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { McpCatalog } from "./catalog"
import { McpEvent } from "@opencode-ai/schema/mcp-event"
import { McpBrowser } from "./browser"

const DEFAULT_TIMEOUT = 30_000
export const OXP_IDLE_TTL_MS = 5 * 60_000
export const NATIVE_CODE_IDLE_TTL_MS = 5 * 60_000
export const NATIVE_MCP_RECONNECT_COOLDOWN_MS = 15_000
const OXP_IDLE_SWEEP_INTERVAL = Duration.seconds(30)
// A replacement may retain a healthy native generation only when the new
// config has precisely the same transport/credential authority. Hash the full
// schema value, including URL, command, headers and OAuth configuration; a
// reordered/changed config errs toward revocation rather than stale routing.
const nativeConfigDigest = (config: ConfigMCPV1.Info) =>
  createHash("sha256").update(JSON.stringify(config)).digest("hex")
const CLIENT_OPTIONS = {
  capabilities: {
    // https://github.com/anomalyco/opencode/issues/11948
    // sampling: {},
    // https://github.com/anomalyco/opencode/issues/23066
    // elicitation: {},
    // https://github.com/anomalyco/opencode/issues/2308
    roots: {},
    // https://github.com/anomalyco/opencode/issues/28567
    // tasks: {},
  },
} satisfies ClientOptions

export const Resource = Schema.Struct({
  name: Schema.String,
  uri: Schema.String,
  description: Schema.optional(Schema.String),
  mimeType: Schema.optional(Schema.String),
  client: Schema.String,
}).annotate({ identifier: "McpResource" })
export type Resource = Schema.Schema.Type<typeof Resource>

export const ToolsChanged = McpEvent.ToolsChanged

export const BrowserOpenFailed = McpEvent.BrowserOpenFailed

export const Failed = NamedError.create("MCPFailed", {
  name: Schema.String,
})

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("MCP.NotFoundError", {
  name: Schema.String,
}) {}

type MCPClient = Client

function createClient(directory: string) {
  const client = new Client({ name: "opencode", version: InstallationVersion }, CLIENT_OPTIONS)
  client.setRequestHandler(ListRootsRequestSchema, () =>
    Promise.resolve({ roots: [{ uri: pathToFileURL(directory).href }] }),
  )
  return client
}

const StatusConnected = Schema.Struct({ status: Schema.Literal("connected") }).annotate({
  identifier: "MCPStatusConnected",
})
const StatusDisabled = Schema.Struct({ status: Schema.Literal("disabled") }).annotate({
  identifier: "MCPStatusDisabled",
})
const StatusFailed = Schema.Struct({ status: Schema.Literal("failed"), error: Schema.String }).annotate({
  identifier: "MCPStatusFailed",
})
const StatusNeedsAuth = Schema.Struct({ status: Schema.Literal("needs_auth") }).annotate({
  identifier: "MCPStatusNeedsAuth",
})
const StatusNeedsClientRegistration = Schema.Struct({
  status: Schema.Literal("needs_client_registration"),
  error: Schema.String,
}).annotate({ identifier: "MCPStatusNeedsClientRegistration" })

export const Status = Schema.Union([
  StatusConnected,
  StatusDisabled,
  StatusFailed,
  StatusNeedsAuth,
  StatusNeedsClientRegistration,
]).annotate({ identifier: "MCPStatus", discriminator: "status" })
export type Status = Schema.Schema.Type<typeof Status>

// Store transports for OAuth servers to allow finishing auth
type TransportWithAuth = StreamableHTTPClientTransport | SSEClientTransport

// Prompt cache types
type PromptInfo = Awaited<ReturnType<MCPClient["listPrompts"]>>["prompts"][number]
type ResourceInfo = Awaited<ReturnType<MCPClient["listResources"]>>["resources"][number]
type ResourceTemplateInfo = Awaited<ReturnType<MCPClient["listResourceTemplates"]>>["resourceTemplates"][number]
type McpEntry = NonNullable<ConfigV1.Info["mcp"]>[string]

function isMcpConfigured(entry: McpEntry): entry is ConfigMCPV1.Info {
  return typeof entry === "object" && entry !== null && "type" in entry
}

function remoteURL(value: string) {
  if (URL.canParse(value)) return new URL(value)
}

interface CreateResult {
  mcpClient?: MCPClient
  status: Status
  defs?: MCPToolDef[]
  instructions?: string
}

interface AuthResult {
  authorizationUrl: string
  oauthState: string
  client?: MCPClient
}

// --- Effect Service ---

interface State {
  config: Record<string, ConfigMCPV1.Info>
  status: Record<string, Status>
  clients: Record<string, MCPClient>
  /** Config authority that actually established each native client. */
  clientConfigDigests: Record<string, string>
  defs: Record<string, MCPToolDef[]>
  instructions: Record<string, string>
  /** Only previously connected, still-authorized native catalogs can be retried. */
  reconnectable: Set<string>
  reconnectAfter: Map<string, number>
  // OXP ephemeral servers never enter the native Session/Code client maps.
  oxp: Record<string, { client?: MCPClient; defs: MCPToolDef[]; status: Status; lastUsedAt: number }>
  manualPins: Set<string>
  codePins: Map<string, Map<string, number>>
  bridge: EffectBridge.Shape
}

export interface ServerInstructions {
  name: string
  instructions: string
  tools: string[]
}

/** An MCP tool in its native shape; consumers adapt it to their own tool format. */
export interface McpTool {
  /** Shared cached definition; consumers must copy rather than mutate it. */
  readonly def: MCPToolDef
  readonly client: MCPClient
  readonly timeout?: number
}

/**
 * Exact MCP tool identity retained at the native owner. Unlike the legacy
 * provider-facing flattened key, server + native tool name cannot collide.
 */
export interface ExactMcpTool {
  readonly server: string
  /** Shared cached definition; consumers must copy rather than mutate it. */
  readonly def: MCPToolDef
  readonly timeout?: number
}

export interface OxpActivation {
  readonly status: "connected" | "failed" | "needs_auth" | "needs_client_registration"
  readonly tools: readonly ExactMcpTool[]
}

export class ToolNotFoundError extends Schema.TaggedErrorClass<ToolNotFoundError>()("MCP.ToolNotFoundError", {
  server: Schema.String,
  tool: Schema.String,
}) {}

export interface Interface {
  readonly status: () => Effect.Effect<Record<string, Status>>
  readonly clients: () => Effect.Effect<Record<string, MCPClient>>
  readonly instructions: () => Effect.Effect<ServerInstructions[]>
  readonly tools: () => Effect.Effect<Record<string, McpTool>>
  /** Collision-free native tool catalog for brokers/adapters. */
  readonly exactTools: () => Effect.Effect<readonly ExactMcpTool[]>
  /** Invoke one exact native server/tool pair. No retry is performed here. */
  readonly invokeTool: (input: {
    readonly server: string
    readonly tool: string
    readonly args: unknown
    readonly signal?: AbortSignal
    readonly codeOwner?: string
  }) => Effect.Effect<Awaited<ReturnType<typeof McpCatalog.invokeTool>>, ToolNotFoundError | Error>
  readonly oxpStatus: () => Effect.Effect<
    readonly {
      name: string
      type: "local" | "remote"
      enabled: boolean
      status: "connected" | "disabled" | "failed" | "needs_auth" | "needs_client_registration"
      nativeStatus: "connected" | "disabled" | "failed" | "needs_auth" | "needs_client_registration"
    }[]
  >
  readonly oxpActivate: (name: string) => Effect.Effect<OxpActivation, NotFoundError | Error>
  readonly oxpCatalog: () => Effect.Effect<readonly ExactMcpTool[]>
  readonly oxpRelease: (name: string) => Effect.Effect<void, NotFoundError>
  readonly oxpCall: (input: {
    readonly server: string
    readonly tool: string
    readonly args: unknown
    readonly signal?: AbortSignal
  }) => Effect.Effect<Awaited<ReturnType<typeof McpCatalog.invokeTool>>, ToolNotFoundError | Error>
  readonly prompts: () => Effect.Effect<Record<string, PromptInfo & { client: string }>>
  readonly resources: (clientName?: string) => Effect.Effect<Record<string, ResourceInfo & { client: string }>>
  readonly resourceTemplates: (
    clientName?: string,
  ) => Effect.Effect<Record<string, ResourceTemplateInfo & { client: string }>>
  readonly add: (name: string, mcp: ConfigMCPV1.Info) => Effect.Effect<{ status: Record<string, Status> | Status }>
  readonly connect: (name: string, codeOwner?: string) => Effect.Effect<void, NotFoundError>
  readonly disconnect: (name: string, codeOwner?: string) => Effect.Effect<void, NotFoundError>
  /** Bounded idle cleanup hook; exposed so deterministic lifecycle tests can advance time. */
  readonly oxpSweepIdle: (now?: number) => Effect.Effect<readonly string[]>
  /** Deterministic native-agent idle lease expiry; manual connections are exempt. */
  readonly codeSweepIdle: (now?: number) => Effect.Effect<readonly string[]>
  readonly getPrompt: (
    clientName: string,
    name: string,
    args?: Record<string, string>,
  ) => Effect.Effect<Awaited<ReturnType<MCPClient["getPrompt"]>> | undefined>
  readonly readResource: (
    clientName: string,
    resourceUri: string,
  ) => Effect.Effect<Awaited<ReturnType<MCPClient["readResource"]>> | undefined>
  readonly startAuth: (
    mcpName: string,
  ) => Effect.Effect<{ authorizationUrl: string; oauthState: string }, NotFoundError>
  readonly authenticate: (
    mcpName: string,
    onAuthorization?: (authorizationUrl: string) => void,
  ) => Effect.Effect<Status, NotFoundError>
  readonly finishAuth: (mcpName: string, authorizationCode: string) => Effect.Effect<Status, NotFoundError>
  readonly removeAuth: (mcpName: string) => Effect.Effect<void>
  readonly supportsOAuth: (mcpName: string) => Effect.Effect<boolean, NotFoundError>
  readonly hasStoredTokens: (mcpName: string) => Effect.Effect<boolean>
  readonly getAuthStatus: (mcpName: string) => Effect.Effect<AuthStatus>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/MCP") {}

export const use = serviceUse(Service)

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const auth = yield* McpAuth.Service
    const events = yield* EventV2Bridge.Service
    const browser = yield* McpBrowser.Service
    const nativePoolGates = new Map<string, ReturnType<typeof Semaphore.makeUnsafe>>()
    const oxpPoolGates = new Map<string, ReturnType<typeof Semaphore.makeUnsafe>>()
    const gateFor = (gates: Map<string, ReturnType<typeof Semaphore.makeUnsafe>>, name: string) => {
      let gate = gates.get(name)
      if (!gate) {
        gate = Semaphore.makeUnsafe(1)
        gates.set(name, gate)
      }
      return gate
    }
    // Pending OAuth transports belong to this instance's MCP service lifetime.
    // A module-global map crosses workspace/runtime ownership boundaries and
    // can retain live sockets after an instance is disposed.
    const pendingOAuthTransports = new PendingOAuthTransportStore<TransportWithAuth, McpOAuthPendingProvider>()

    const closePendingOAuth = (name: string) => {
      return Effect.promise(() => pendingOAuthTransports.close(name))
    }

    type Transport = StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport

    /**
     * Connect a client via the given transport with resource safety:
     * on failure the transport is closed; on success the caller owns it.
     */
    const connectTransport = Effect.fn("MCP.connectTransport")(function* (transport: Transport, timeout: number) {
      const directory = yield* InstanceState.directory
      return yield* Effect.acquireUseRelease(
        Effect.succeed(transport),
        (t) =>
          Effect.tryPromise({
            try: () => {
              const client = createClient(directory)
              return withTimeout(client.connect(t), timeout).then(() => client)
            },
            catch: (e) => (e instanceof Error ? e : new Error(String(e))),
          }),
        (t, exit) => (Exit.isFailure(exit) ? Effect.tryPromise(() => t.close()).pipe(Effect.ignore) : Effect.void),
      )
    })

    const DISABLED_RESULT: CreateResult = { status: { status: "disabled" } }

    const connectRemote = Effect.fn("MCP.connectRemote")(function* (
      key: string,
      mcp: ConfigMCPV1.Info & { type: "remote" },
    ) {
      const oauthDisabled = mcp.oauth === false
      const oauthConfig = typeof mcp.oauth === "object" ? mcp.oauth : undefined
      const url = remoteURL(mcp.url)
      if (!url) {
        return {
          client: undefined as MCPClient | undefined,
          status: { status: "failed" as const, error: `Invalid MCP URL for "${key}"` },
        }
      }
      let authProvider: McpOAuthProvider | undefined

      if (!oauthDisabled) {
        authProvider = new McpOAuthProvider(
          key,
          mcp.url,
          {
            clientId: oauthConfig?.clientId,
            clientSecret: oauthConfig?.clientSecret,
            scope: oauthConfig?.scope,
            callbackPort: oauthConfig?.callbackPort,
            redirectUri: oauthConfig?.redirectUri,
          },
          {
            onRedirect: async () => {},
          },
          auth,
        )
      }

      const transports: Array<{ name: string; transport: TransportWithAuth }> = [
        {
          name: "StreamableHTTP",
          transport: new StreamableHTTPClientTransport(url, {
            authProvider,
            requestInit: mcp.headers ? { headers: mcp.headers } : undefined,
          }),
        },
        {
          name: "SSE",
          transport: new SSEClientTransport(url, {
            authProvider,
            requestInit: mcp.headers ? { headers: mcp.headers } : undefined,
          }),
        },
      ]

      const connectTimeout = mcp.timeout ?? DEFAULT_TIMEOUT
      let lastStatus: Status | undefined

      for (const { name, transport } of transports) {
        const result = yield* connectTransport(transport, connectTimeout).pipe(
          Effect.map((client) => ({ client, transportName: name })),
          Effect.catch((error) => {
            const lastError = error instanceof Error ? error : new Error(String(error))
            const isAuthError =
              error instanceof UnauthorizedError || (authProvider && lastError.message.includes("OAuth"))

            if (isAuthError) {
              if (lastError.message.includes("registration") || lastError.message.includes("client_id")) {
                lastStatus = {
                  status: "needs_client_registration" as const,
                  error: "Server does not support dynamic client registration. Please provide clientId in config.",
                }
                return events
                  .publish(TuiEvent.ToastShow, {
                    title: "MCP Authentication Required",
                    message: `Server "${key}" requires a pre-registered client ID. Add clientId to your config.`,
                    variant: "warning",
                    duration: 8000,
                  })
                  .pipe(Effect.ignore, Effect.as(undefined))
              } else {
                return Effect.promise(() => pendingOAuthTransports.replace(key, { transport })).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      lastStatus = { status: "needs_auth" as const }
                    }),
                  ),
                  Effect.andThen(
                    events
                      .publish(TuiEvent.ToastShow, {
                        title: "MCP Authentication Required",
                        message: `Server "${key}" requires authentication. Run: openfork mcp auth ${key}`,
                        variant: "warning",
                        duration: 8000,
                      })
                      .pipe(Effect.ignore),
                  ),
                )
              }
            }

            lastStatus = { status: "failed" as const, error: lastError.message }
            return Effect.void
          }),
        )
        if (result) return { client: result.client, status: { status: "connected" } as Status }
        // If this was an auth error, stop trying other transports
        if (lastStatus?.status === "needs_auth" || lastStatus?.status === "needs_client_registration") break
      }

      return {
        client: undefined as MCPClient | undefined,
        status: (lastStatus ?? { status: "failed", error: "Unknown error" }) as Status,
      }
    })

    const connectLocal = Effect.fn("MCP.connectLocal")(function* (
      key: string,
      mcp: ConfigMCPV1.Info & { type: "local" },
    ) {
      const [cmd, ...args] = mcp.command
      const baseDir = yield* InstanceState.directory
      const cwd = mcp.cwd ? path.resolve(baseDir, mcp.cwd) : baseDir
      const transport = new StdioClientTransport({
        stderr: "pipe",
        command: cmd,
        args,
        cwd,
        env: {
          ...process.env,
          ...(cmd === "opencode" ? { BUN_BE_BUN: "1" } : {}),
          ...mcp.environment,
        },
      })

      const connectTimeout = mcp.timeout ?? DEFAULT_TIMEOUT
      return yield* connectTransport(transport, connectTimeout).pipe(
        Effect.map((client): { client: MCPClient | undefined; status: Status } => ({
          client,
          status: { status: "connected" },
        })),
        Effect.catch((error): Effect.Effect<{ client: MCPClient | undefined; status: Status }> => {
          const msg = error instanceof Error ? error.message : String(error)
          return Effect.succeed({ client: undefined, status: { status: "failed", error: msg } })
        }),
      )
    })

    const create = Effect.fn("MCP.create")(
      function* (key: string, mcp: ConfigMCPV1.Info) {
        if (mcp.enabled === false) {
          return DISABLED_RESULT
        }

        const { client: mcpClient, status } =
          mcp.type === "remote"
            ? yield* connectRemote(key, mcp as ConfigMCPV1.Info & { type: "remote" })
            : yield* connectLocal(key, mcp as ConfigMCPV1.Info & { type: "local" })

        if (!mcpClient) {
          if (status.status !== "connected" && status.status !== "disabled") {
            yield* Effect.logWarning("server unavailable", { key, type: mcp.type, status: status.status })
          }
          return { status } satisfies CreateResult
        }

        return yield* Effect.gen(function* () {
          const listed = mcpClient.getServerCapabilities()?.tools ? yield* McpCatalog.defs(mcpClient, mcp.timeout) : []
          if (!listed) {
            return yield* Effect.fail(new Error("Failed to get tools"))
          }
          return {
            mcpClient,
            status,
            defs: listed,
            instructions: mcpClient.getInstructions()?.trim(),
          } satisfies CreateResult
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.tryPromise(() => mcpClient.close()).pipe(Effect.ignore, Effect.andThen(Effect.failCause(cause))),
          ),
        )
      },
      Effect.map((result): CreateResult => result),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt
        const error = Cause.squash(cause)
        return Effect.succeed<CreateResult>({
          status: { status: "failed", error: error instanceof Error ? error.message : String(error) },
        })
      }),
    )
    const cfgSvc = yield* Config.Service

    const descendants = Effect.fnUntraced(
      function* (pid: number) {
        if (process.platform === "win32") return [] as number[]
        const pids: number[] = []
        const queue = [pid]
        for (let index = 0; index < queue.length; index++) {
          const current = queue[index]
          const handle = yield* spawner.spawn(ChildProcess.make("pgrep", ["-P", String(current)], { stdin: "ignore" }))
          const text = yield* Stream.mkString(Stream.decodeText(handle.stdout))
          yield* handle.exitCode
          for (const tok of text.split("\n")) {
            const cpid = parseInt(tok, 10)
            if (!isNaN(cpid) && !pids.includes(cpid)) {
              pids.push(cpid)
              queue.push(cpid)
            }
          }
        }
        return pids
      },
      Effect.scoped,
      Effect.catch(() => Effect.succeed([] as number[])),
    )

    function watch(s: State, name: string, client: MCPClient, bridge: EffectBridge.Shape, timeout?: number) {
      // A server may send another list_changed while an earlier tools/list is
      // still outstanding. Only the newest result may become executable.
      let toolsRevision = 0
      client.onclose = () => {
        if (s.clients[name] !== client) return
        toolsRevision++
        delete s.clients[name]
        delete s.clientConfigDigests[name]
        delete s.instructions[name]
        // The saved definitions can guide a *new* call, but never serve as
        // authorization or proof the replacement server still owns that tool.
        // A prior tools/list_changed revocation leaves defs absent: do not
        // resurrect that revoked catalog when the socket subsequently closes.
        const owned = s.manualPins.has(name) || (s.codePins.get(name)?.size ?? 0) > 0
        if (owned && s.defs[name]?.length) s.reconnectable.add(name)
        else {
          delete s.defs[name]
          s.reconnectable.delete(name)
        }
        s.reconnectAfter.delete(name)
        s.status[name] = { status: "failed", error: "Connection closed" }
        bridge.fork(
          Effect.logWarning("MCP connection closed", { server: name }).pipe(
            Effect.andThen(events.publish(ToolsChanged, { server: name })),
            Effect.ignore,
          ),
        )
      }

      client.setNotificationHandler(LoggingMessageNotificationSchema, (notification) =>
        bridge.promise(serverLog(name, notification.params)),
      )

      if (!client.getServerCapabilities()?.tools) return
      client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        if (s.clients[name] !== client || s.status[name]?.status !== "connected") return

        const revision = ++toolsRevision
        // list_changed is also a revocation signal. The previous catalog is
        // no longer authoritative; do not advertise or invoke stale leaves
        // while listing, including when the new list request fails.
        delete s.defs[name]
        await bridge.promise(events.publish(ToolsChanged, { server: name }).pipe(Effect.ignore))
        const listed = await bridge.promise(McpCatalog.defs(client, timeout))
        if (s.clients[name] !== client || s.status[name]?.status !== "connected" || toolsRevision !== revision) return
        if (!listed) {
          bridge.fork(Effect.logWarning("MCP tool catalog invalidated; refresh failed", { server: name }))
          return
        }

        s.defs[name] = listed
        await bridge.promise(events.publish(ToolsChanged, { server: name }).pipe(Effect.ignore))
      })
    }

    function serverLog(name: string, params: LoggingMessageNotification["params"]) {
      const fields = { server: name, logger: params.logger, level: params.level, data: params.data }
      switch (params.level) {
        case "debug":
          return Effect.logDebug("MCP server log", fields)
        case "info":
        case "notice":
          return Effect.logInfo("MCP server log", fields)
        case "warning":
          return Effect.logWarning("MCP server log", fields)
        case "error":
        case "critical":
        case "alert":
        case "emergency":
          return Effect.logError("MCP server log", fields)
      }
    }

    const sweepOxpState = (s: State, now: number) =>
      Effect.forEach(
        Object.keys(s.oxp),
        (name) =>
          gateFor(oxpPoolGates, name).withPermits(1)(
            Effect.gen(function* () {
              const entry = s.oxp[name]
              if (!entry || now - entry.lastUsedAt < OXP_IDLE_TTL_MS) return undefined
              delete s.oxp[name]
              if (entry.client) yield* Effect.tryPromise(() => entry.client!.close()).pipe(Effect.ignore)
              return name
            }),
          ),
        { concurrency: 8 },
      ).pipe(Effect.map((names) => names.filter((name): name is string => name !== undefined)))

    const sweepCodeState = (s: State, now: number) =>
      Effect.forEach(
        [...s.codePins.keys()],
        (name) =>
          gateFor(nativePoolGates, name).withPermits(1)(
            Effect.gen(function* () {
              const pins = s.codePins.get(name)
              if (!pins) return undefined
              for (const [owner, lastUsedAt] of pins) {
                if (now - lastUsedAt >= NATIVE_CODE_IDLE_TTL_MS) pins.delete(owner)
              }
              if (pins.size > 0) return undefined
              s.codePins.delete(name)
              const configured = s.config[name] ?? (yield* cfgSvc.get()).mcp?.[name]
              if (s.manualPins.has(name) || (isMcpConfigured(configured) && configured.enabled !== false))
                return undefined
              yield* closeClient(s, name)
              s.status[name] = { status: "disabled" }
              return name
            }),
          ),
        { concurrency: 8 },
      ).pipe(Effect.map((names) => names.filter((name): name is string => name !== undefined)))

    const state = yield* InstanceState.make<State>(
      Effect.fn("MCP.state")(function* () {
        const cfg = yield* cfgSvc.get()
        const bridge = yield* EffectBridge.make()
        const config = cfg.mcp ?? {}
        const s: State = {
          config: {},
          status: {},
          clients: {},
          clientConfigDigests: {},
          defs: {},
          instructions: {},
          reconnectable: new Set(),
          reconnectAfter: new Map(),
          oxp: {},
          manualPins: new Set(),
          codePins: new Map(),
          bridge,
        }

        yield* Effect.forEach(
          Object.entries(config),
          ([key, mcp]) =>
            Effect.gen(function* () {
              if (!isMcpConfigured(mcp)) {
                yield* Effect.logError("Ignoring MCP config entry without type", { key })
                return
              }

              if (mcp.enabled === false) {
                s.status[key] = { status: "disabled" }
                return
              }

              s.manualPins.add(key)
              const result = yield* create(key, mcp)
              s.status[key] = result.status
              if (result.mcpClient) {
                s.clients[key] = result.mcpClient
                s.clientConfigDigests[key] = nativeConfigDigest(mcp)
                s.defs[key] = result.defs!
                if (result.instructions) s.instructions[key] = result.instructions
                watch(s, key, result.mcpClient, bridge, mcp.timeout)
              }
            }),
          { concurrency: 4 },
        )

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            const clients = [
              ...Object.values(s.clients),
              ...Object.values(s.oxp).flatMap((entry) => (entry.client ? [entry.client] : [])),
            ]
            s.clients = {}
            s.clientConfigDigests = {}
            s.oxp = {}
            s.defs = {}
            s.instructions = {}
            s.reconnectable.clear()
            s.reconnectAfter.clear()
            yield* Effect.forEach(
              clients,
              (client) =>
                Effect.gen(function* () {
                  const pid = client.transport instanceof StdioClientTransport ? client.transport.pid : null
                  if (typeof pid === "number") {
                    const pids = yield* descendants(pid)
                    for (const dpid of pids) {
                      try {
                        process.kill(dpid, "SIGTERM")
                      } catch {}
                    }
                  }
                  yield* Effect.tryPromise(() => client.close()).pipe(Effect.ignore)
                }),
              { concurrency: 8 },
            )
            yield* Effect.promise(() => pendingOAuthTransports.closeAll())
          }),
        )

        // One scoped sweep fiber per MCP instance, not one timer per server.
        // It is cancelled by InstanceState scope disposal; each eviction shares
        // the per-server gate with calls so active RPCs are never interrupted.
        yield* Effect.forkScoped(
          Effect.suspend(() =>
            Effect.all([sweepOxpState(s, Date.now()), sweepCodeState(s, Date.now())], { concurrency: 2 }),
          ).pipe(Effect.repeat(Schedule.spaced(OXP_IDLE_SWEEP_INTERVAL)), Effect.ignore),
        )

        return s
      }),
    )

    function closeClient(s: State, name: string) {
      const client = s.clients[name]
      delete s.clients[name]
      delete s.clientConfigDigests[name]
      delete s.defs[name]
      delete s.instructions[name]
      s.reconnectable.delete(name)
      s.reconnectAfter.delete(name)
      if (!client) return Effect.void
      return Effect.tryPromise(() => client.close()).pipe(Effect.ignore)
    }

    const storeClient = Effect.fnUntraced(function* (
      s: State,
      name: string,
      client: MCPClient,
      listed: MCPToolDef[],
      instructions: string | undefined,
      timeout: number | undefined,
      config: ConfigMCPV1.Info,
    ) {
      const bridge = yield* EffectBridge.make()
      const previous = s.clients[name]
      s.status[name] = { status: "connected" }
      s.reconnectable.delete(name)
      s.reconnectAfter.delete(name)
      s.clients[name] = client
      s.clientConfigDigests[name] = nativeConfigDigest(config)
      s.defs[name] = listed
      if (instructions) s.instructions[name] = instructions
      else delete s.instructions[name]
      watch(s, name, client, bridge, timeout)
      if (previous) yield* Effect.tryPromise(() => previous.close()).pipe(Effect.ignore)
      return s.status[name]
    })

    const status = Effect.fn("MCP.status")(function* () {
      const s = yield* InstanceState.get(state)

      const cfg = yield* cfgSvc.get()
      const config = cfg.mcp ?? {}
      const result: Record<string, Status> = {}

      for (const [key, mcp] of Object.entries(config)) {
        if (!isMcpConfigured(mcp)) continue
        result[key] = s.status[key] ?? { status: "disabled" }
      }

      for (const key of Object.keys(s.config)) {
        result[key] = s.status[key] ?? { status: "disabled" }
      }

      return result
    })

    const clients = Effect.fn("MCP.clients")(function* () {
      const s = yield* InstanceState.get(state)
      return s.clients
    })

    const instructions = Effect.fn("MCP.instructions")(function* () {
      const s = yield* InstanceState.get(state)
      return Object.entries(s.instructions)
        .filter(([name]) => s.status[name]?.status === "connected")
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, item]) => ({
          name,
          instructions: item,
          tools: (s.defs[name] ?? []).map((tool) => McpCatalog.toolName(name, tool.name)),
        }))
    })

    const createAndStoreUnderGate = Effect.fn("MCP.createAndStoreUnderGate")(function* (
      name: string,
      mcp: ConfigMCPV1.Info,
      force = false,
    ) {
      const s = yield* InstanceState.get(state)
      if (!force && s.clients[name] && s.status[name]?.status === "connected") return s.status[name]!
      const result = yield* create(name, mcp)

      // Backport the October failed-replacement continuity fix without its
      // unsafe cross-origin retention: only the *same* configured authority
      // may keep an already healthy transport after a temporary create/list
      // failure. An explicit disable, auth challenge, changed URL/credential,
      // or previously revoked catalog must never gain authority this way.
      if (
        !result.mcpClient &&
        result.status.status === "failed" &&
        s.clients[name] &&
        s.status[name]?.status === "connected" &&
        s.clientConfigDigests[name] === nativeConfigDigest(mcp)
      ) {
        yield* Effect.logWarning("MCP replacement failed; existing native generation retained", { server: name })
        return s.status[name]!
      }
      s.status[name] = result.status
      if (!result.mcpClient) {
        yield* closeClient(s, name)
        return result.status
      }

      return yield* storeClient(s, name, result.mcpClient, result.defs!, result.instructions, mcp.timeout, mcp)
    })

    const createAndStore = Effect.fn("MCP.createAndStore")(function* (
      name: string,
      mcp: ConfigMCPV1.Info,
      force = false,
    ) {
      return yield* gateFor(nativePoolGates, name).withPermits(1)(createAndStoreUnderGate(name, mcp, force))
    })

    const add = Effect.fn("MCP.add")(function* (name: string, mcp: ConfigMCPV1.Info) {
      return yield* gateFor(nativePoolGates, name).withPermits(1)(
        Effect.gen(function* () {
          const s = yield* InstanceState.get(state)
          s.config[name] = mcp
          if (mcp.enabled === false) {
            // Operator disable overrides agent-owned native pins.
            s.manualPins.delete(name)
            s.codePins.delete(name)
          } else s.manualPins.add(name)
          yield* createAndStoreUnderGate(name, mcp, true)
          return { status: s.status }
        }),
      )
    })

    const connect = Effect.fn("MCP.connect")(function* (name: string, codeOwner?: string) {
      return yield* gateFor(nativePoolGates, name).withPermits(1)(
        Effect.gen(function* () {
          const mcp = yield* requireMcpConfig(name)
          const s = yield* InstanceState.get(state)
          if (codeOwner) {
            const owners = s.codePins.get(name) ?? new Map<string, number>()
            owners.set(codeOwner, Date.now())
            s.codePins.set(name, owners)
          } else {
            s.manualPins.add(name)
          }
          const result = yield* createAndStoreUnderGate(name, { ...mcp, enabled: true })
          if (result.status !== "connected") {
            if (codeOwner) {
              const owners = s.codePins.get(name)
              owners?.delete(codeOwner)
              if (owners?.size === 0) s.codePins.delete(name)
            } else {
              s.manualPins.delete(name)
            }
          }
        }),
      )
    })

    const disconnect = Effect.fn("MCP.disconnect")(function* (name: string, codeOwner?: string) {
      yield* requireMcpConfig(name)
      yield* gateFor(nativePoolGates, name).withPermits(1)(
        Effect.gen(function* () {
          const s = yield* InstanceState.get(state)
          if (codeOwner) {
            const owners = s.codePins.get(name)
            owners?.delete(codeOwner)
            if (owners?.size === 0) s.codePins.delete(name)
            const configured = yield* getMcpConfig(name)
            if (s.manualPins.has(name) || (s.codePins.get(name)?.size ?? 0) > 0 || configured?.enabled !== false) return
          } else {
            // Manual Disconnect is authoritative, even if agents hold pins.
            s.manualPins.delete(name)
            s.codePins.delete(name)
          }
          yield* closeClient(s, name)
          delete s.clients[name]
          s.status[name] = { status: "disabled" }
        }),
      )
    })

    function requestTimeout(s: State, name: string, configured: McpEntry | undefined, fallback?: number) {
      const staticTimeout = configured && isMcpConfigured(configured) ? configured.timeout : undefined
      return s.config[name]?.timeout ?? staticTimeout ?? fallback
    }

    function oxpToolsFor(s: State, name: string, cfg: ConfigV1.Info) {
      const entry = s.oxp[name]
      if (!entry?.client || entry.status.status !== "connected") return [] as ExactMcpTool[]
      const timeout = requestTimeout(s, name, cfg.mcp?.[name], cfg.experimental?.mcp_timeout)
      return entry.defs
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((def) => ({
          server: name,
          def,
          ...(timeout !== undefined ? { timeout } : {}),
        }))
    }

    const tools = Effect.fn("MCP.tools")(function* () {
      const result: Record<string, McpTool> = {}
      const s = yield* InstanceState.get(state)

      const cfg = yield* cfgSvc.get()
      const config = cfg.mcp ?? {}
      const defaultTimeout = cfg.experimental?.mcp_timeout

      for (const [clientName, client] of Object.entries(s.clients)) {
        if (s.status[clientName]?.status !== "connected") continue
        const mcpConfig = config[clientName]
        const listed = s.defs[clientName]
        if (!listed) {
          yield* Effect.logWarning("missing cached tools for connected server", { clientName })
          continue
        }
        const timeout = requestTimeout(s, clientName, mcpConfig, defaultTimeout)
        for (const def of listed) {
          result[McpCatalog.toolName(clientName, def.name)] = { def, client, timeout }
        }
      }
      return result
    })

    const exactTools = Effect.fn("MCP.exactTools")(function* () {
      const result: ExactMcpTool[] = []
      const s = yield* InstanceState.get(state)
      const cfg = yield* cfgSvc.get()
      const config = cfg.mcp ?? {}
      const defaultTimeout = cfg.experimental?.mcp_timeout

      for (const clientName of new Set(
        [...Object.keys(s.clients), ...s.reconnectable].sort((a, b) => a.localeCompare(b)),
      )) {
        if (s.status[clientName]?.status !== "connected" && !s.reconnectable.has(clientName)) continue
        const listed = s.defs[clientName]
        if (!listed) continue
        const timeout = requestTimeout(s, clientName, config[clientName], defaultTimeout)
        for (const def of [...listed].sort((a, b) => a.name.localeCompare(b.name))) {
          result.push({
            server: clientName,
            def,
            ...(timeout !== undefined ? { timeout } : {}),
          })
        }
      }
      return result
    })

    const invokeTool = Effect.fn("MCP.invokeTool")(function* (input: {
      readonly server: string
      readonly tool: string
      readonly args: unknown
      readonly signal?: AbortSignal
      readonly codeOwner?: string
    }) {
      return yield* gateFor(nativePoolGates, input.server).withPermits(1)(
        Effect.gen(function* () {
          const s = yield* InstanceState.get(state)
          const saved = s.defs[input.server]?.find((candidate) => candidate.name === input.tool)
          if (!saved) {
            return yield* new ToolNotFoundError({ server: input.server, tool: input.tool })
          }
          // Reconnect BEFORE dispatch; never replay a call whose first transport
          // request may already have reached the remote server. A prior
          // tools/list_changed revocation deleted this catalog, so it cannot
          // pass the saved-tool guard.
          if (!s.clients[input.server] && s.reconnectable.has(input.server)) {
            if (input.signal?.aborted) return yield* Effect.fail(new Error("MCP tool invocation cancelled"))
            if ((s.reconnectAfter.get(input.server) ?? 0) > Date.now()) {
              return yield* Effect.fail(new Error("MCP server is unavailable; reconnect cooldown is active"))
            }
            const configured = yield* getMcpConfig(input.server)
            const pinned = s.manualPins.has(input.server) || (s.codePins.get(input.server)?.size ?? 0) > 0
            if (!configured || !pinned) {
              yield* closeClient(s, input.server)
              s.status[input.server] = { status: "disabled" }
              return yield* new ToolNotFoundError({ server: input.server, tool: input.tool })
            }
            const attempt = yield* create(input.server, { ...configured, enabled: true })
            if (!attempt.mcpClient) {
              s.status[input.server] = attempt.status
              const terminal =
                attempt.status.status !== "failed" ||
                /\b(?:404|410|ENOENT)\b|Invalid MCP URL/i.test(attempt.status.error)
              if (terminal) {
                yield* closeClient(s, input.server)
                s.status[input.server] = attempt.status
                yield* events.publish(ToolsChanged, { server: input.server }).pipe(Effect.ignore)
              } else {
                s.reconnectAfter.set(input.server, Date.now() + NATIVE_MCP_RECONNECT_COOLDOWN_MS)
              }
              return yield* Effect.fail(new Error("MCP server reconnect failed; no tool call was sent"))
            }
            yield* storeClient(
              s,
              input.server,
              attempt.mcpClient,
              attempt.defs!,
              attempt.instructions,
              configured.timeout,
              configured,
            )
            yield* events.publish(ToolsChanged, { server: input.server }).pipe(Effect.ignore)
            const current = s.defs[input.server]?.find((candidate) => candidate.name === input.tool)
            if (
              !current ||
              JSON.stringify([current.inputSchema, current.outputSchema]) !==
                JSON.stringify([saved.inputSchema, saved.outputSchema])
            ) {
              return yield* Effect.fail(
                new Error("MCP tool schema changed during reconnect; rediscover before invoking"),
              )
            }
          }
          const client = s.clients[input.server]
          const def = s.defs[input.server]?.find((candidate) => candidate.name === input.tool)
          if (!client || s.status[input.server]?.status !== "connected" || !def) {
            return yield* new ToolNotFoundError({ server: input.server, tool: input.tool })
          }
          const cfg = yield* cfgSvc.get()
          const timeout = requestTimeout(s, input.server, cfg.mcp?.[input.server], cfg.experimental?.mcp_timeout)
          return yield* Effect.tryPromise({
            try: () => McpCatalog.invokeTool(client, def.name, input.args, { timeout, signal: input.signal }),
            catch: (cause) => (cause instanceof Error ? cause : new Error("Native MCP tool call failed")),
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (!input.codeOwner) return
                const pins = s.codePins.get(input.server)
                if (pins?.has(input.codeOwner)) pins.set(input.codeOwner, Date.now())
              }),
            ),
          )
        }),
      )
    })

    function collectFromConnected<T extends { name: string }>(
      s: State,
      listFn: (c: Client, timeout?: number) => Promise<T[]>,
      label: string,
      key?: (item: T) => string,
      targetClientName?: string,
    ) {
      return Effect.gen(function* () {
        const cfg = yield* cfgSvc.get()
        return yield* Effect.forEach(
          Object.entries(s.clients).filter(
            ([name]) => s.status[name]?.status === "connected" && (!targetClientName || name === targetClientName),
          ),
          ([clientName, client]) =>
            gateFor(nativePoolGates, clientName).withPermits(1)(
              McpCatalog.fetch(
                clientName,
                client,
                (c) => listFn(c, requestTimeout(s, clientName, cfg.mcp?.[clientName], cfg.experimental?.mcp_timeout)),
                label,
                key,
              ).pipe(Effect.map((items) => Object.entries(items ?? {}))),
            ),
          { concurrency: 8 },
        ).pipe(Effect.map((results) => Object.fromEntries<T & { client: string }>(results.flat())))
      })
    }

    const prompts = Effect.fn("MCP.prompts")(function* () {
      return yield* collectFromConnected(yield* InstanceState.get(state), McpCatalog.prompts, "prompts")
    })

    const resources = Effect.fn("MCP.resources")(function* (clientName?: string) {
      return yield* collectFromConnected(
        yield* InstanceState.get(state),
        McpCatalog.resources,
        "resources",
        (resource) => resource.uri,
        clientName,
      )
    })

    const resourceTemplates = Effect.fn("MCP.resourceTemplates")(function* (clientName?: string) {
      return yield* collectFromConnected(
        yield* InstanceState.get(state),
        McpCatalog.resourceTemplates,
        "resource templates",
        (template) => template.uriTemplate,
        clientName,
      )
    })

    const withClient = Effect.fnUntraced(function* <A>(
      clientName: string,
      fn: (client: MCPClient, timeout?: number) => Promise<A>,
      label: string,
      meta?: Record<string, unknown>,
    ) {
      const s = yield* InstanceState.get(state)
      const client = s.clients[clientName]
      if (!client) {
        yield* Effect.logWarning(`client not found for ${label}`, { clientName })
        return undefined
      }
      const cfg = yield* cfgSvc.get()
      return yield* gateFor(nativePoolGates, clientName)
        .withPermits(1)(
          Effect.tryPromise({
            try: () => fn(client, requestTimeout(s, clientName, cfg.mcp?.[clientName], cfg.experimental?.mcp_timeout)),
            catch: (error) => error,
          }),
        )
        .pipe(
          Effect.tapError((error) =>
            Effect.logError(`failed to ${label}`, {
              clientName,
              ...meta,
              error: error instanceof Error ? error.message : String(error),
            }),
          ),
          Effect.orElseSucceed(() => undefined),
        )
    })

    const getPrompt = Effect.fn("MCP.getPrompt")(function* (
      clientName: string,
      name: string,
      args?: Record<string, string>,
    ) {
      return yield* withClient(
        clientName,
        (client, timeout) => client.getPrompt({ name, arguments: args }, { timeout }),
        "getPrompt",
        { promptName: name },
      )
    })

    const readResource = Effect.fn("MCP.readResource")(function* (clientName: string, resourceUri: string) {
      return yield* withClient(
        clientName,
        (client, timeout) => client.readResource({ uri: resourceUri }, { timeout }),
        "readResource",
        { resourceUri },
      )
    })

    const getMcpConfig = Effect.fnUntraced(function* (mcpName: string) {
      const s = yield* InstanceState.get(state)
      if (s.config[mcpName]) return s.config[mcpName]

      const cfg = yield* cfgSvc.get()
      const mcpConfig = cfg.mcp?.[mcpName]
      if (!mcpConfig || !isMcpConfigured(mcpConfig)) return undefined
      return mcpConfig
    })

    const requireMcpConfig = Effect.fnUntraced(function* (mcpName: string) {
      const mcpConfig = yield* getMcpConfig(mcpName)
      if (!mcpConfig) return yield* new NotFoundError({ name: mcpName })
      return mcpConfig
    })

    const startAuth = Effect.fn("MCP.startAuth")(function* (mcpName: string) {
      const mcpConfig = yield* requireMcpConfig(mcpName)
      if (mcpConfig.type !== "remote") throw new Error(`MCP server ${mcpName} is not a remote server`)
      if (mcpConfig.oauth === false) throw new Error(`MCP server ${mcpName} has OAuth explicitly disabled`)
      const url = remoteURL(mcpConfig.url)
      if (!url) throw new Error(`Invalid MCP URL for "${mcpName}"`)

      // OAuth config is optional - if not provided, we'll use auto-discovery
      const oauthConfig = typeof mcpConfig.oauth === "object" ? mcpConfig.oauth : undefined

      // Resolve effective redirect URI: explicit redirectUri > callbackPort shorthand > default
      const effectiveRedirectUri =
        oauthConfig?.redirectUri ??
        (oauthConfig?.callbackPort ? `http://127.0.0.1:${oauthConfig.callbackPort}${OAUTH_CALLBACK_PATH}` : undefined)

      // Start the callback server with custom redirectUri if configured
      yield* Effect.promise(() => McpOAuthCallback.ensureRunning(effectiveRedirectUri))

      const oauthState = Array.from(crypto.getRandomValues(new Uint8Array(32)))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("")
      yield* auth.updateOAuthState(mcpName, oauthState)
      let capturedUrl: URL | undefined
      const authProvider = new McpOAuthPendingProvider(
        mcpName,
        mcpConfig.url,
        {
          clientId: oauthConfig?.clientId,
          clientSecret: oauthConfig?.clientSecret,
          scope: oauthConfig?.scope,
          redirectUri: effectiveRedirectUri,
        },
        {
          onRedirect: async (url) => {
            capturedUrl = url
          },
        },
        auth,
      )

      const transport = new StreamableHTTPClientTransport(url, {
        authProvider,
        requestInit: mcpConfig.headers ? { headers: mcpConfig.headers } : undefined,
      })
      const directory = yield* InstanceState.directory

      return yield* Effect.tryPromise({
        try: () => {
          const client = createClient(directory)
          return client.connect(transport).then(async () => {
            await authProvider.commit()
            return { authorizationUrl: "", oauthState, client } satisfies AuthResult
          })
        },
        catch: (error) => error,
      }).pipe(
        Effect.catch((error) => {
          if (error instanceof UnauthorizedError && capturedUrl) {
            return Effect.promise(() =>
              pendingOAuthTransports.replace(mcpName, { transport, provider: authProvider }),
            ).pipe(Effect.as({ authorizationUrl: capturedUrl.toString(), oauthState } satisfies AuthResult))
          }
          return Effect.die(error)
        }),
      )
    })

    const authenticate = Effect.fn("MCP.authenticate")(function* (
      mcpName: string,
      onAuthorization?: (authorizationUrl: string) => void,
    ) {
      const result = yield* startAuth(mcpName)
      if (!result.authorizationUrl) {
        const client = "client" in result ? result.client : undefined
        const mcpConfig = yield* requireMcpConfig(mcpName).pipe(
          Effect.tapError(() => Effect.tryPromise(() => client?.close() ?? Promise.resolve()).pipe(Effect.ignore)),
        )

        const listed = client
          ? client.getServerCapabilities()?.tools
            ? yield* McpCatalog.defs(client, mcpConfig.timeout)
            : []
          : undefined
        if (!client || !listed) {
          yield* Effect.tryPromise(() => client?.close() ?? Promise.resolve()).pipe(Effect.ignore)
          return { status: "failed", error: "Failed to get tools" } satisfies Status
        }

        const s = yield* InstanceState.get(state)
        yield* auth.clearOAuthState(mcpName)
        return yield* storeClient(
          s,
          mcpName,
          client,
          listed,
          client.getInstructions()?.trim(),
          mcpConfig.timeout,
          mcpConfig,
        )
      }

      const callbackPromise = McpOAuthCallback.waitForCallback(result.oauthState, mcpName)
      onAuthorization?.(result.authorizationUrl)

      yield* browser.open(result.authorizationUrl).pipe(
        Effect.catch(() => {
          return events.publish(BrowserOpenFailed, { mcpName, url: result.authorizationUrl }).pipe(Effect.ignore)
        }),
      )

      const code = yield* Effect.promise(() => callbackPromise)

      const storedState = yield* auth.getOAuthState(mcpName)
      if (storedState !== result.oauthState) {
        yield* auth.clearOAuthState(mcpName)
        throw new Error("OAuth state mismatch - potential CSRF attack")
      }
      yield* auth.clearOAuthState(mcpName)
      return yield* finishAuth(mcpName, code)
    })

    const finishAuth = Effect.fn("MCP.finishAuth")(function* (mcpName: string, authorizationCode: string) {
      yield* requireMcpConfig(mcpName)
      const pending = pendingOAuthTransports.get(mcpName)
      if (!pending) throw new Error(`No pending OAuth flow for MCP server: ${mcpName}`)

      const error = yield* Effect.tryPromise({
        try: () => pending.transport.finishAuth(authorizationCode),
        catch: (error) => error,
      }).pipe(
        Effect.match({
          onFailure: (error) => (error instanceof Error ? error.message : String(error)),
          onSuccess: () => undefined,
        }),
      )

      if (error) {
        yield* closePendingOAuth(mcpName)
        return { status: "failed", error: `OAuth completion failed: ${error}` } satisfies Status
      }

      const commitError = yield* Effect.tryPromise({
        try: () => pending.provider?.commit() ?? Promise.resolve(),
        catch: (error) => error,
      }).pipe(
        Effect.match({
          onFailure: (error) => (error instanceof Error ? error.message : String(error)),
          onSuccess: () => undefined,
        }),
      )
      yield* closePendingOAuth(mcpName)
      if (commitError) return { status: "failed", error: `OAuth completion failed: ${commitError}` } satisfies Status
      yield* auth.clearCodeVerifier(mcpName)

      const mcpConfig = yield* requireMcpConfig(mcpName)

      return yield* createAndStore(mcpName, { ...mcpConfig, enabled: true })
    })

    const removeAuth = Effect.fn("MCP.removeAuth")(function* (mcpName: string) {
      McpOAuthCallback.cancelPending(mcpName)
      yield* closePendingOAuth(mcpName)
      yield* auth.remove(mcpName)
    })

    const supportsOAuth = Effect.fn("MCP.supportsOAuth")(function* (mcpName: string) {
      const mcpConfig = yield* requireMcpConfig(mcpName)
      return mcpConfig.type === "remote" && mcpConfig.oauth !== false
    })

    const hasStoredTokens = Effect.fn("MCP.hasStoredTokens")(function* (mcpName: string) {
      const entry = yield* auth.get(mcpName)
      return !!entry?.tokens
    })

    const getAuthStatus = Effect.fn("MCP.getAuthStatus")(function* (mcpName: string) {
      const runtimeConfig = (yield* InstanceState.has(state))
        ? (yield* InstanceState.get(state)).config[mcpName]
        : undefined
      const mcpConfig = runtimeConfig ?? (yield* cfgSvc.get()).mcp?.[mcpName]
      if (!mcpConfig || !isMcpConfigured(mcpConfig) || mcpConfig.type !== "remote") return "not_authenticated"
      const entry = yield* auth.getForUrl(mcpName, mcpConfig.url)
      if (!entry?.tokens) return "not_authenticated"
      if (entry.tokens.expiresAt && entry.tokens.expiresAt < Date.now() / 1000) return "expired"
      return "authenticated"
    })

    const oxpStatus = Effect.fn("MCP.oxpStatus")(function* () {
      const s = yield* InstanceState.get(state)
      const cfg = yield* cfgSvc.get()
      return Object.entries({ ...(cfg.mcp ?? {}), ...s.config })
        .flatMap(([name, entry]) => {
          if (!isMcpConfigured(entry)) return []
          const status = s.oxp[name]?.status ?? { status: "disabled" as const }
          const nativeStatus = s.status[name] ?? { status: "disabled" as const }
          return [
            {
              name,
              type: entry.type,
              enabled: entry.enabled !== false,
              status: status.status,
              nativeStatus: nativeStatus.status,
            },
          ]
        })
        .sort((a, b) => a.name.localeCompare(b.name))
    })

    const oxpSweepIdle = Effect.fn("MCP.oxpSweepIdle")(function* (now = Date.now()) {
      return yield* sweepOxpState(yield* InstanceState.get(state), now)
    })

    const codeSweepIdle = Effect.fn("MCP.codeSweepIdle")(function* (now = Date.now()) {
      return yield* sweepCodeState(yield* InstanceState.get(state), now)
    })

    const oxpCatalog = Effect.fn("MCP.oxpCatalog")(function* () {
      const s = yield* InstanceState.get(state)
      const cfg = yield* cfgSvc.get()
      const names = Object.keys(s.oxp).sort((a, b) => a.localeCompare(b))
      // Tool discovery is not activity: polling the catalog must not keep
      // an otherwise idle MCP server alive indefinitely.
      const pages = yield* Effect.forEach(
        names,
        (server) => gateFor(oxpPoolGates, server).withPermits(1)(Effect.sync(() => oxpToolsFor(s, server, cfg))),
        { concurrency: 8 },
      )
      return pages.flat()
    })

    const oxpActivate = Effect.fn("MCP.oxpActivate")(function* (name: string) {
      return yield* gateFor(oxpPoolGates, name).withPermits(1)(
        Effect.gen(function* () {
          const s = yield* InstanceState.get(state)
          if (s.oxp[name]?.status.status === "connected") {
            s.oxp[name]!.lastUsedAt = Date.now()
            return { status: "connected", tools: oxpToolsFor(s, name, yield* cfgSvc.get()) } satisfies OxpActivation
          }
          const configured = yield* requireMcpConfig(name)
          const result = yield* create(name, { ...configured, enabled: true })
          s.oxp[name] = {
            client: result.mcpClient,
            defs: result.defs ?? [],
            status: result.status,
            lastUsedAt: Date.now(),
          }
          if (!result.mcpClient) {
            const status =
              result.status.status === "needs_auth" || result.status.status === "needs_client_registration"
                ? result.status.status
                : "failed"
            return { status, tools: [] } satisfies OxpActivation
          }
          const client = result.mcpClient
          let toolsRevision = 0
          client.onclose = () => {
            toolsRevision++
            if (s.oxp[name]?.client === client) delete s.oxp[name]
          }
          if (client.getServerCapabilities()?.tools?.listChanged) {
            client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
              const active = s.oxp[name]
              if (active?.client !== client) return
              const revision = ++toolsRevision
              // An OXP-only catalog is a distinct execution authority from the
              // native inventory. Revoke its old definitions immediately; a
              // failed refresh must never keep an obsolete tool executable.
              active.defs = []
              // Refresh exact identities after server-driven schema changes,
              // serialized against calls/release and without renewing idle time.
              await s.bridge
                .promise(
                  gateFor(oxpPoolGates, name)
                    .withPermits(1)(
                      Effect.gen(function* () {
                        if (s.oxp[name]?.client !== client || toolsRevision !== revision) return
                        const cfg = yield* cfgSvc.get()
                        const defs = yield* McpCatalog.defs(
                          client,
                          requestTimeout(s, name, cfg.mcp?.[name], cfg.experimental?.mcp_timeout),
                        )
                        if (defs && s.oxp[name]?.client === client && toolsRevision === revision)
                          s.oxp[name]!.defs = defs
                      }),
                    )
                    .pipe(Effect.ignore),
                )
                .catch(() => {})
            })
          }
          return { status: "connected", tools: oxpToolsFor(s, name, yield* cfgSvc.get()) } satisfies OxpActivation
        }),
      )
    })

    const oxpRelease = Effect.fn("MCP.oxpRelease")(function* (name: string) {
      return yield* gateFor(oxpPoolGates, name).withPermits(1)(
        Effect.gen(function* () {
          const s = yield* InstanceState.get(state)
          if (!(yield* getMcpConfig(name))) return yield* new NotFoundError({ name })
          const entry = s.oxp[name]
          delete s.oxp[name]
          if (entry?.client) yield* Effect.tryPromise(() => entry.client!.close()).pipe(Effect.ignore)
        }),
      )
    })

    const oxpCall = Effect.fn("MCP.oxpCall")(function* (input: {
      server: string
      tool: string
      args: unknown
      signal?: AbortSignal
    }) {
      return yield* gateFor(oxpPoolGates, input.server).withPermits(1)(
        Effect.gen(function* () {
          const s = yield* InstanceState.get(state)
          const entry = s.oxp[input.server]
          const def = entry?.defs.find((candidate) => candidate.name === input.tool)
          if (!entry?.client || entry.status.status !== "connected" || !def)
            return yield* new ToolNotFoundError({ server: input.server, tool: input.tool })
          entry.lastUsedAt = Date.now()
          const cfg = yield* cfgSvc.get()
          return yield* Effect.tryPromise({
            try: () =>
              McpCatalog.invokeTool(entry.client!, def.name, input.args, {
                timeout: requestTimeout(s, input.server, cfg.mcp?.[input.server], cfg.experimental?.mcp_timeout),
                signal: input.signal,
              }),
            catch: (cause) => (cause instanceof Error ? cause : new Error("OXP MCP call failed")),
          })
        }),
      )
    })

    return Service.of({
      status,
      clients,
      instructions,
      tools,
      exactTools,
      invokeTool,
      oxpStatus,
      oxpSweepIdle,
      codeSweepIdle,
      oxpActivate,
      oxpCatalog,
      oxpRelease,
      oxpCall,
      prompts,
      resources,
      resourceTemplates,
      add,
      connect,
      disconnect,
      getPrompt,
      readResource,
      startAuth,
      authenticate,
      finishAuth,
      removeAuth,
      supportsOAuth,
      hasStoredTokens,
      getAuthStatus,
    })
  }),
)

export type AuthStatus = "authenticated" | "expired" | "not_authenticated"

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [CrossSpawnSpawner.node, McpAuth.node, EventV2Bridge.node, Config.node, McpBrowser.node],
})

export * as MCP from "."
