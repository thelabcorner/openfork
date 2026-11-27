import { describe, expect } from "bun:test"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { DirectoryCatalog } from "@/directory/catalog"
import { DirectoryMetadataApi } from "@/server/routes/instance/httpapi/groups/directory-metadata"
import { directoryMetadataHandlers } from "@/server/routes/instance/httpapi/handlers/directory-metadata"
import { Authorization } from "@/server/routes/instance/httpapi/middleware/authorization"
import {
  WorkspaceRouteContext,
  WorkspaceRoutingMiddleware,
} from "@/server/routes/instance/httpapi/middleware/workspace-routing"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientRequest, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { NodeHttpServer } from "@effect/platform-node"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { testEffect } from "../lib/effect"
import { Session } from "@/session/session"
import path from "path"

const providerID = ProviderV2.ID.make("test")
const modelID = ModelV2.ID.make("test-model")

const metadata = (directory: string): DirectoryCatalog.Metadata => ({
  directory,
  providers: {
    [providerID]: {
      id: providerID,
      name: "Test",
      source: "config",
      env: [],
      options: {},
      models: {
        [modelID]: {
          id: modelID,
          providerID,
          api: { id: "test-model", url: "https://example.invalid", npm: "@ai-sdk/openai-compatible" },
          name: "Test Model",
          family: "test",
          capabilities: {
            temperature: true,
            reasoning: false,
            attachment: false,
            toolcall: true,
            input: { text: true, audio: false, image: false, video: false, pdf: false },
            output: { text: true, audio: false, image: false, video: false, pdf: false },
            interleaved: false,
          },
          cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
          limit: { context: 128000, output: 4096 },
          status: "active",
          options: {},
          headers: {},
          release_date: "2026-01-01",
        },
      },
    },
  },
  modes: [{ id: "build", name: "build" }],
  defaultModeID: "build",
  commands: [],
  skills: [],
  defaultModel: { providerID, modelID },
  revision: "rev-auth",
  mcpPrompts: "tier3",
})

const explicitWorkspaceRouting = Layer.succeed(
  WorkspaceRoutingMiddleware,
  WorkspaceRoutingMiddleware.of((effect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const url = new URL(request.url, "http://localhost")
      const directory = url.searchParams.get("directory") ?? request.headers["x-opencode-directory"]
      if (!directory || !path.isAbsolute(directory)) {
        return HttpServerResponse.text("an absolute directory is required", { status: 400 })
      }
      return yield* effect.pipe(Effect.provideService(WorkspaceRouteContext, { directory }))
    }),
  ),
)

const authorization = Layer.succeed(
  Authorization,
  Authorization.of((effect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      if (!request.headers.authorization) {
        return HttpServerResponse.text("unauthorized", { status: 401 })
      }
      return yield* effect
    }),
  ),
)

const authHandlers = HttpApiBuilder.group(DirectoryMetadataApi, "directoryMetadata", (handlers) =>
  handlers.handle(
    "get",
    Effect.fn("DirectoryMetadataAuthProbe.get")(function* () {
      const route = yield* WorkspaceRouteContext
      return DirectoryCatalog.pickMetadata(metadata(route.directory))
    }),
  ),
)

const routes = HttpRouter.serve(
  HttpApiBuilder.layer(DirectoryMetadataApi).pipe(
    Layer.provide(authHandlers),
    Layer.provide([
      explicitWorkspaceRouting,
      authorization,
      Layer.succeed(Session.Service, Session.Service.of({} as Session.Interface)),
    ]),
  ),
  { disableListenLog: true, disableLogger: true },
).pipe(Layer.provideMerge(NodeHttpServer.layerTest))

const it = testEffect(routes)

describe("GET /directory/metadata authorization", () => {
  it.live("returns 401 without credentials and 200 with an authorized request", () =>
    Effect.gen(function* () {
      const directory = process.cwd()
      const unauthorized = yield* HttpClientRequest.get(
        `/directory/metadata?directory=${encodeURIComponent(directory)}`,
      ).pipe(HttpClient.execute)
      expect(unauthorized.status).toBe(401)

      const authorized = yield* HttpClientRequest.get(
        `/directory/metadata?directory=${encodeURIComponent(directory)}`,
      ).pipe(
        HttpClientRequest.setHeader("authorization", "Bearer test-token"),
        HttpClient.execute,
      )
      expect(authorized.status).toBe(200)
      const body = (yield* authorized.json) as { revision?: string; providers: Record<string, unknown> }
      expect(body.revision).toBe("rev-auth")
      expect(Object.keys(body.providers)).toEqual(["test"])
    }),
  )
})
