import "./init-projectors"

import { NodeHttpServer } from "@effect/platform-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { memoMap } from "@opencode-ai/core/effect/memo-map"
import { ConfigProvider, Context, Effect, Exit, Layer, Scope } from "effect"
import { HttpRouter, HttpServer } from "effect/unstable/http"
import { OpenApi } from "effect/unstable/httpapi"
import { createServer } from "node:http"
import { MDNS } from "./mdns"
import { HttpApiApp } from "./routes/instance/httpapi/server"
import { disposeMiddleware } from "./routes/instance/httpapi/lifecycle"
import { WebSocketTracker } from "./routes/instance/httpapi/websocket-tracker"
import { PublicApi } from "./routes/instance/httpapi/public"
import type { CorsOptions } from "@opencode-ai/server/cors"
import { lazy } from "@/util/lazy"
import { publishServiceDescriptor } from "./service-discovery"
import { ServerAuth } from "./auth"

// @ts-ignore This global is needed to prevent ai-sdk from logging warnings to stdout https://github.com/vercel/ai/blob/2dc67e0ef538307f21368db32d5a12345d98831b/packages/ai/src/logger/log-warnings.ts#L85
globalThis.AI_SDK_LOG_WARNINGS = false

export type Listener = {
  hostname: string
  port: number
  url: URL
  stop: (close?: boolean) => Promise<void>
}

type ServerApp = {
  fetch(request: Request): Response | Promise<Response>
  request(input: string | URL | Request, init?: RequestInit): Response | Promise<Response>
}

type ListenOptions = CorsOptions & {
  port: number
  hostname: string
  mdns?: boolean
  mdnsDomain?: string
}
type ListenerState = {
  scope: Scope.Scope
  server: Context.Service.Shape<typeof HttpServer.HttpServer>
  http: ListenerServer
  websockets: WebSocketTracker.Interface
}
type EffectListener = Omit<Listener, "stop"> & {
  stop: (close?: boolean) => Effect.Effect<void>
}

interface ListenerServer {
  readonly closeAll: Effect.Effect<void>
}

class ListenerServerService extends Context.Service<ListenerServerService, ListenerServer>()(
  "@opencode/ListenerServer",
) {}

export const Default = lazy(() => {
  const handler = HttpApiApp.webHandler().handler
  const app: ServerApp = {
    fetch: (request: Request) => handler(request, HttpApiApp.context),
    request(input, init) {
      return app.fetch(input instanceof Request ? input : new Request(new URL(input, "http://localhost"), init))
    },
  }
  return { app }
})

export async function openapi() {
  return OpenApi.fromApi(PublicApi)
}

export let url: URL | undefined

export async function listen(opts: ListenOptions): Promise<Listener> {
  // Preflight before any listener, mDNS broadcast, session service or global
  // mutable router is created. ConfigProvider reads this same environment
  // variable at listener-layer construction.
  ServerAuth.assertSafeListenHost(opts.hostname, process.env.OPENCODE_SERVER_PASSWORD)
  const listener = await Effect.runPromise(listenEffect(opts))
  return {
    hostname: listener.hostname,
    port: listener.port,
    url: listener.url,
    stop: (close?: boolean) => Effect.runPromiseExit(listener.stop(close)).then(() => undefined),
  }
}

const listenEffect: (opts: ListenOptions) => Effect.Effect<EffectListener, unknown> = Effect.fn("Server.listen")(
  function* (opts: ListenOptions) {
    const state = yield* startWithPortFallback(opts)
    const address = yield* tcpAddress(state)
    const listenerUrl = makeURL(opts.hostname, address.port)
    const unpublishMdns = yield* setupMdns(opts, address.port, state.scope)
    url = listenerUrl
    const discovery = yield* Effect.tryPromise({
      try: () => publishServiceDescriptor(listenerUrl),
      catch: (cause) => cause,
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("failed to publish OpenFork service discovery descriptor", { cause }).pipe(
          Effect.as(undefined),
        ),
      ),
    )
    if (discovery) {
      yield* Scope.addFinalizer(
        state.scope,
        Effect.tryPromise({
          try: () => discovery.revoke(),
          catch: (cause) => cause,
        }).pipe(Effect.ignore),
      )
    }

    return {
      hostname: opts.hostname,
      port: address.port,
      url: listenerUrl,
      stop: yield* makeStop(state, unpublishMdns, listenerUrl),
    }
  },
)

function listenerLayer(opts: ListenOptions, port: number) {
  // A process-wide memoMap preserves global DB/session owners, but the static
  // HttpRouter.layer inside HttpRouter.serve also caches its mutable router.
  // Reusing it across Default().app and sequential listeners pins the first
  // route/middleware graph (including CORS options) to later listeners.
  // Supply a distinct router layer per listener without freshening native
  // services or changing the shared memo map.
  const router = Layer.effect(HttpRouter.HttpRouter)(HttpRouter.make)
  return Effect.map(HttpRouter.HttpRouter, (service) =>
    HttpServer.serve(service.asHttpEffect(), disposeMiddleware),
  ).pipe(
    Layer.unwrap,
    Layer.provideMerge(HttpApiApp.createRoutes(opts)),
    Layer.provide(router),
  ).pipe(
    Layer.provideMerge(AppNodeBuilder.build(WebSocketTracker.node)),
    Layer.provideMerge(serverLayer({ port, hostname: opts.hostname })),
    // Install a fresh `ConfigProvider` per listener so `Config.string(...)`
    // reads reflect the current `process.env`. Effect's default
    // `ConfigProvider` snapshots `process.env` on first read and caches the
    // result on a module-singleton Reference; without overriding it here,
    // every later `Server.listen()` keeps observing that initial snapshot.
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv())),
  )
}

function startWithPortFallback(opts: ListenOptions) {
  if (opts.port !== 0) return startListener(opts, opts.port)
  // Match the legacy listener port-resolution behavior: explicit `0` prefers
  // 4096 first, then any free port.
  return startListener(opts, 4096).pipe(Effect.catch(() => startListener(opts, 0)))
}

function startListener(opts: ListenOptions, port: number) {
  const scope = Scope.makeUnsafe()
  return Layer.buildWithMemoMap(listenerLayer(opts, port), memoMap, scope).pipe(
    Effect.provide(HttpApiApp.context),
    Effect.onError(() => Scope.close(scope, Exit.void).pipe(Effect.ignore)),
    Effect.map(
      (ctx): ListenerState => ({
        scope,
        server: Context.get(ctx, HttpServer.HttpServer),
        http: Context.get(ctx, ListenerServerService),
        websockets: Context.get(ctx, WebSocketTracker.Service),
      }),
    ),
  )
}

function tcpAddress(state: ListenerState) {
  return Effect.gen(function* () {
    if (state.server.address._tag === "TcpAddress") return state.server.address
    yield* Scope.close(state.scope, Exit.void).pipe(Effect.ignore)
    return yield* Effect.die(new Error(`Unexpected HttpServer address tag: ${state.server.address._tag}`))
  })
}

function makeURL(hostname: string, port: number) {
  const result = new URL("http://localhost")
  result.hostname = hostname
  result.port = String(port)
  return result
}

function setupMdns(opts: ListenOptions, port: number, scope: Scope.Scope) {
  return Effect.gen(function* () {
    const publish =
      opts.mdns && port && opts.hostname !== "127.0.0.1" && opts.hostname !== "localhost" && opts.hostname !== "::1"
    if (publish) {
      const unpublish = yield* Effect.cached(Effect.sync(() => MDNS.unpublish()))
      yield* Effect.sync(() => MDNS.publish(port, opts.mdnsDomain))
      yield* Scope.addFinalizer(scope, unpublish)
      return unpublish
    }
    if (opts.mdns) {
      yield* Effect.logWarning("mDNS enabled but hostname is loopback; skipping mDNS publish")
    }
    return Effect.void
  })
}

function makeStop(state: ListenerState, unpublishMdns: Effect.Effect<void>, listenerUrl: URL) {
  // Explicit diagnostic only. This is the process-owner shutdown boundary:
  // distinguish socket force-close from Scope.close, which can hold thousands
  // of service finalizers. Never enable in ordinary server operation.
  const mark = (phase: string) => {
    if (process.env.OPENFORK_ACP_MEMORY_PROFILE !== "1") return
    const m = process.memoryUsage()
    const scopeState = state.scope.state
    console.error(`[server-stop-profile] ${phase} rssMiB=${Math.round(m.rss / 1048576)} heapMiB=${Math.round(m.heapUsed / 1048576)} heapTotalMiB=${Math.round(m.heapTotal / 1048576)} finalizers=${scopeState._tag === "Open" ? scopeState.finalizers.size : 0} scope=${scopeState._tag}`)
  }
  return Effect.gen(function* () {
    const forceCloseOnce = yield* Effect.cached(forceClose(state).pipe(Effect.ignore))
    const closeScopeOnce = yield* Effect.cached(
      Scope.close(state.scope, Exit.void).pipe(
        Effect.ignore,
        Effect.ensuring(
          Effect.sync(() => {
            if (url === listenerUrl) url = undefined
          }),
        ),
      ),
    )

    return (close?: boolean) =>
      Effect.gen(function* () {
        mark("start")
        yield* unpublishMdns
        mark("mdns")
        if (close) yield* forceCloseOnce
        mark("transport-close")
        yield* closeScopeOnce
        mark("scope-close")
      })
  })
}

function forceClose(state: ListenerState) {
  return Effect.all([state.http.closeAll, state.websockets.closeAll], { concurrency: "unbounded", discard: true })
}

// SSE connections write a heartbeat every 10s (see the event handler), which keeps
// resetting Node's own idle/write timers even when the peer is long gone (laptop
// sleep, wifi drop, VPN blip -- no FIN/RST ever arrives). Without OS-level TCP
// keepalive, a dead SSE connection's socket -- and the GlobalBus listener + queue
// tied to it via the request fiber -- can live forever, accumulating over a long
// session until GlobalBus.emit() (called on every published event) is slow enough
// to make even the health check miss its window. keepalive probes independently of
// application read/write activity, so the OS actually notices a half-open peer and
// closes the socket, which triggers the fiber's cleanup and drops the listener.
// Kept short: this is the window during which a half-open SSE connection's
// listener sits in event.ts's global `listeners` array before the OS notices
// the peer is gone and closes the socket, triggering cleanup. notify() runs
// that array on every published event, so a longer delay directly extends how
// long each dead connection adds overhead to every request server-wide.
const SOCKET_KEEPALIVE_DELAY_MS = 5_000

// Node's http.Server tears down an idle keep-alive socket after 5s
// (server.keepAliveTimeout default) with no new request on it. The
// renderer's own fetch keep-alive pool is willing to hold a loopback
// connection open much longer than that, so every request burst separated
// by more than ~5s of idle time (e.g. switch tabs, pause, switch again) was
// forced to pay a fresh TCP handshake -- the server closed the socket before
// the client ever tried to reuse it. On Windows especially, high-churn
// localhost connection setup/teardown accumulates TIME_WAIT sockets, adding
// yet another source of tab-switch stutter under heavy use. Raising this
// lets the server hold sockets open as long as the client is willing to.
const KEEP_ALIVE_TIMEOUT_MS = 60_000
// Must exceed keepAliveTimeout: Node times out waiting for the next
// request's headers using the same per-socket clock, and a headersTimeout
// at or below keepAliveTimeout could cut a connection off right as we've
// told it to stay alive.
const HEADERS_TIMEOUT_MS = KEEP_ALIVE_TIMEOUT_MS + 5_000
const REQUEST_TIMEOUT_MS = 30_000
const MAX_CONNECTIONS = 256

function serverLayer(opts: { port: number; hostname: string }) {
  const server = createServer()
  server.on("connection", (socket) => socket.setKeepAlive(true, SOCKET_KEEPALIVE_DELAY_MS))
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS
  server.headersTimeout = HEADERS_TIMEOUT_MS
  server.maxConnections = MAX_CONNECTIONS
  // Bound the time allowed to receive a complete request. Streaming responses
  // remain open after their request has completed, while slow request bodies
  // cannot hold a tunneled listener indefinitely.
  server.requestTimeout = REQUEST_TIMEOUT_MS
  const serverRef = { closeStarted: false, forceStop: false }
  const close = server.close.bind(server)
  // Keep shutdown owned by NodeHttpServer, but honor listener.stop(true) by
  // force-closing active HTTP sockets when its finalizer calls server.close().
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- Node's overloads don't preserve a monkey-patched method assignment.
  server.close = ((callback?: Parameters<typeof server.close>[0]) => {
    serverRef.closeStarted = true
    const result = close(callback)
    if (serverRef.forceStop) server.closeAllConnections()
    return result
  }) as typeof server.close

  return Layer.mergeAll(
    NodeHttpServer.layer(() => server, { port: opts.port, host: opts.hostname, gracefulShutdownTimeout: "1 second" }),
    Layer.succeed(ListenerServerService)(
      ListenerServerService.of({
        closeAll: Effect.sync(() => {
          serverRef.forceStop = true
          // Request fibers can hold service finalizers open. Begin transport
          // shutdown before Scope.close drains those services, rather than
          // waiting for the server's finalizer to eventually call close().
          if (!serverRef.closeStarted) server.close(() => undefined)
          server.closeAllConnections()
        }),
      }),
    ),
  )
}

export * as Server from "./server"
