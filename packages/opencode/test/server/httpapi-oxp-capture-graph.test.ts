import { expect } from "bun:test"
import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { Config, Effect, Layer, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpRouter, HttpServer } from "effect/unstable/http"
import { layerWebSocketConstructorGlobal } from "effect/unstable/socket/Socket"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { GlobalPaths, OxpCapturePatch } from "../../src/server/routes/instance/httpapi/groups/global"
import { testEffect } from "../lib/effect"

// The production served graph, not a hand-assembled handler layer. Hand-built
// fixtures omit whatever the served graph itself must provide, which is how a
// Tier-0 handler's `Global.Service` requirement shipped unsatisfied.
const served: Layer.Layer<never, Config.ConfigError, HttpServer.HttpServer> =
  HttpRouter.serve(HttpApiApp.routes, { disableListenLog: true, disableLogger: true })
const routes = served.pipe(
  Layer.provide(layerWebSocketConstructorGlobal),
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provideMerge(NodeServices.layer),
)
const it = testEffect(routes)

// Read-only: capture is always active and the test never mutates user data.
it.live("served graph answers the Tier-0 OXP tool-capture state", () =>
  Effect.gen(function* () {
    const response = yield* HttpClient.execute(HttpClientRequest.get(GlobalPaths.oxpCapture))
    expect(response.status).toBe(200)
    expect(yield* response.json).toMatchObject({
      enabled: true,
      sensitive: true,
      storedFiles: expect.any(Number),
      storedBytes: expect.any(Number),
      maxFiles: expect.any(Number),
      maxBytes: expect.any(Number),
    })
  }),
)

it.live("legacy capture PATCH rejects requests to disable always-on recording", Effect.sync(() => {
  expect(Schema.decodeUnknownSync(OxpCapturePatch)({ enabled: true })).toEqual({ enabled: true })
  expect(() => Schema.decodeUnknownSync(OxpCapturePatch)({ enabled: false })).toThrow()
}))
