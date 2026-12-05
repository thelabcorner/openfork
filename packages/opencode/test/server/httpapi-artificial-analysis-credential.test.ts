import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { afterAll, beforeAll, describe, expect } from "bun:test"
import { Effect, Layer, Option, Ref } from "effect"
import { HttpClient, HttpClientResponse, HttpRouter } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { Auth } from "../../src/auth"
import { ServerAuth } from "../../src/server/auth"
import {
  ArtificialAnalysisApi,
  ArtificialAnalysisPaths,
} from "../../src/server/routes/instance/httpapi/groups/artificial-analysis"
import { artificialAnalysisHandlers } from "../../src/server/routes/instance/httpapi/handlers/artificial-analysis"
import { authorizationLayer } from "../../src/server/routes/instance/httpapi/middleware/authorization"
import { testEffect } from "../lib/effect"
import { request } from "./httpapi-layer"

const previous = {
  normal: process.env.ARTIFICIAL_ANALYSIS_API_KEY,
  alias: process.env.AA_API_KEY,
}
beforeAll(() => {
  delete process.env.ARTIFICIAL_ANALYSIS_API_KEY
  delete process.env.AA_API_KEY
})
afterAll(() => {
  if (previous.normal === undefined) delete process.env.ARTIFICIAL_ANALYSIS_API_KEY
  else process.env.ARTIFICIAL_ANALYSIS_API_KEY = previous.normal
  if (previous.alias === undefined) delete process.env.AA_API_KEY
  else process.env.AA_API_KEY = previous.alias
})

const secret = Ref.makeUnsafe<Auth.Info | undefined>(undefined)
const fetchedKeys = Ref.makeUnsafe<string[]>([])
const mockAuth = Layer.succeed(
  Auth.Service,
  Auth.Service.of({
    get: (id: string) =>
      Ref.get(secret).pipe(Effect.map((value) => (id === "artificial-analysis" ? value : undefined))),
    all: () =>
      Ref.get(secret).pipe(
        Effect.map((value): Record<string, Auth.Info> => (value ? { "artificial-analysis": value } : {})),
      ),
    set: (id: string, value: Auth.Info) => (id === "artificial-analysis" ? Ref.set(secret, value) : Effect.void),
    remove: (id: string) => (id === "artificial-analysis" ? Ref.set(secret, undefined) : Effect.void),
  }),
)
const fakeHttp = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((req) =>
    Effect.gen(function* () {
      yield* Ref.update(fetchedKeys, (keys) => [...keys, req.headers["x-api-key"] ?? ""])
      return HttpClientResponse.fromWeb(
        req,
        new Response(
          JSON.stringify({
            intelligence_index_version: 4,
            pagination: { page: 1, has_more: false },
            data: [
              {
                slug: "model-test",
                name: "Model Test",
                model_creator: { name: "Test" },
                evaluations: { artificial_analysis_intelligence_index: 42 },
              },
            ],
          }),
          { headers: { "content-type": "application/json" } },
        ),
      )
    }),
  ),
)
const layer = HttpRouter.serve(
  HttpApiBuilder.layer(ArtificialAnalysisApi).pipe(
    Layer.provide(artificialAnalysisHandlers),
    Layer.provide(authorizationLayer),
    Layer.provide(fakeHttp),
    Layer.provide(mockAuth),
    Layer.provide(ServerAuth.Config.configLayer({ password: Option.none(), username: "opencode", publicUrl: "" })),
  ),
  { disableListenLog: true, disableLogger: true },
).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.provideMerge(NodeServices.layer))
const it = testEffect(layer)

const put = (key: string) =>
  request(ArtificialAnalysisPaths.credential, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key }),
  })

describe("Artificial Analysis in-app credential CRUD", () => {
  it.live("saves/replaces/removes secret without reflecting it and invalidates snapshot", () =>
    Effect.gen(function* () {
      yield* Ref.set(secret, undefined)
      yield* Ref.set(fetchedKeys, [])
      const before = yield* request(ArtificialAnalysisPaths.credential)
      expect(before.status).toBe(200)
      expect(yield* before.json).toEqual({ configured: false, saved: false, source: "none" })

      const invalid = yield* put("   ")
      expect(invalid.status).toBe(400)
      expect(JSON.stringify(yield* invalid.json)).not.toContain("AA-TEST-SUPERSECRET")

      const saved = yield* put("AA-TEST-SUPERSECRET-ONE")
      expect(saved.status).toBe(200)
      expect(yield* saved.json).toEqual({ configured: true, saved: true, source: "saved" })
      const models = yield* request(ArtificialAnalysisPaths.models)
      expect(models.status).toBe(200)
      expect(((yield* models.json) as { models: unknown[] }).models).toHaveLength(1)
      expect(yield* Ref.get(fetchedKeys)).toEqual(["AA-TEST-SUPERSECRET-ONE"])

      const replaced = yield* put("AA-TEST-SUPERSECRET-TWO")
      expect(replaced.status).toBe(200)
      expect(JSON.stringify(yield* replaced.json)).not.toContain("AA-TEST-SUPERSECRET-TWO")
      const refreshed = yield* request(ArtificialAnalysisPaths.models)
      expect(refreshed.status).toBe(200)
      expect(yield* Ref.get(fetchedKeys)).toEqual(["AA-TEST-SUPERSECRET-ONE", "AA-TEST-SUPERSECRET-TWO"])

      process.env.AA_API_KEY = "AA-TEST-ENV"
      const overridden = yield* request(ArtificialAnalysisPaths.credential)
      expect(yield* overridden.json).toEqual({ configured: true, saved: true, source: "environment" })
      delete process.env.AA_API_KEY

      const removed = yield* request(ArtificialAnalysisPaths.credential, { method: "DELETE" })
      expect(removed.status).toBe(200)
      expect(yield* removed.json).toEqual({ configured: false, saved: false, source: "none" })
      const none = yield* request(ArtificialAnalysisPaths.models)
      expect(((yield* none.json) as { status: string }).status).toBe("unconfigured")
    }),
  )
})
