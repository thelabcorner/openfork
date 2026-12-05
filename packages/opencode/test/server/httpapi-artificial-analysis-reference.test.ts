import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { afterAll, beforeAll, describe, expect } from "bun:test"
import { Effect, Layer, Option, Ref } from "effect"
import { HttpClient, HttpClientResponse, HttpRouter } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { ServerAuth } from "../../src/server/auth"
import {
  ArtificialAnalysisApi,
  ArtificialAnalysisPaths,
} from "../../src/server/routes/instance/httpapi/groups/artificial-analysis"
import { artificialAnalysisHandlers } from "../../src/server/routes/instance/httpapi/handlers/artificial-analysis"
import { authorizationLayer } from "../../src/server/routes/instance/httpapi/middleware/authorization"
import { testEffect } from "../lib/effect"
import { request } from "./httpapi-layer"

const oldKey = process.env.AA_API_KEY
const oldExplicitKey = process.env.ARTIFICIAL_ANALYSIS_API_KEY
beforeAll(() => {
  delete process.env.ARTIFICIAL_ANALYSIS_API_KEY
  process.env.AA_API_KEY = "nonsecret-test-key"
})
afterAll(() => {
  if (oldKey === undefined) delete process.env.AA_API_KEY
  else process.env.AA_API_KEY = oldKey
  if (oldExplicitKey === undefined) delete process.env.ARTIFICIAL_ANALYSIS_API_KEY
  else process.env.ARTIFICIAL_ANALYSIS_API_KEY = oldExplicitKey
})

const calls = Ref.makeUnsafe(0)
const seenPages = Ref.makeUnsafe<number[]>([])
const fakeHttp = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((req) =>
    Effect.gen(function* () {
      const page = Number(new URL(req.url).searchParams.get("page"))
      yield* Ref.update(calls, (n) => n + 1)
      yield* Ref.update(seenPages, (pages) => [...pages, page])
      // Prove the bearer never goes to the renderer. The fixture only
      // checks that upstream receives it, not the key's literal value.
      expect(req.headers["x-api-key"]).toBe("nonsecret-test-key")
      yield* Effect.sleep("10 millis")
      const row = {
        slug: page === 1 ? "gpt-6" : "gemini-4-pro",
        name: page === 1 ? "GPT-6" : "Gemini 4 Pro",
        model_creator: { name: page === 1 ? "OpenAI" : "Google" },
        evaluations: { artificial_analysis_intelligence_index: page === 1 ? 57.2 : 62.1 },
      }
      return HttpClientResponse.fromWeb(
        req,
        new Response(
          JSON.stringify({
            intelligence_index_version: 5,
            pagination: { page, has_more: page === 1 },
            data: [row],
          }),
          { headers: { "content-type": "application/json" } },
        ),
      )
    }),
  ),
)
const ownershipLayer = HttpRouter.serve(
  HttpApiBuilder.layer(ArtificialAnalysisApi).pipe(
    Layer.provide(artificialAnalysisHandlers),
    Layer.provide(authorizationLayer),
    Layer.provide(fakeHttp),
    Layer.provide(ServerAuth.Config.configLayer({ password: Option.none(), username: "opencode", publicUrl: "" })),
  ),
  { disableListenLog: true, disableLogger: true },
).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.provideMerge(NodeServices.layer))
const it = testEffect(ownershipLayer)

describe("Artificial Analysis Tier-0 reference transport", () => {
  it.live("paginates, caches and single-flights without a workspace Instance", () =>
    Effect.gen(function* () {
      yield* Ref.set(calls, 0)
      yield* Ref.set(seenPages, [])
      const responses = yield* Effect.all(
        [request(ArtificialAnalysisPaths.models), request(ArtificialAnalysisPaths.models)],
        { concurrency: "unbounded" },
      )
      const snapshots = yield* Effect.all(responses.map((result) => result.json))
      expect(responses.map((result) => result.status)).toEqual([200, 200])
      for (const payload of snapshots) {
        const snapshot = payload as { models: unknown[]; indexVersion: number; status: string }
        expect(snapshot.models).toHaveLength(2)
        expect(snapshot.indexVersion).toBe(5)
        expect(["fresh", "cached"]).toContain(snapshot.status)
        expect(JSON.stringify(snapshot)).not.toContain("nonsecret-test-key")
      }
      const again = yield* request(ArtificialAnalysisPaths.models)
      expect(again.status).toBe(200)
      expect(((yield* again.json) as { status: string }).status).toBe("cached")
      expect(yield* Ref.get(seenPages)).toEqual([1, 2])
      expect(yield* Ref.get(calls)).toBe(2)
    }),
  )

  it.live("rehydrates the complete weekly snapshot without any new AA request on a new handler", () =>
    Effect.gen(function* () {
      const before = yield* Ref.get(calls)
      expect(before).toBe(2)
      const response = yield* request(ArtificialAnalysisPaths.models)
      expect(response.status).toBe(200)
      const payload = (yield* response.json) as { status: string; models: unknown[]; indexVersion: number }
      expect(payload.status).toBe("cached")
      expect(payload.models).toHaveLength(2)
      expect(payload.indexVersion).toBe(5)
      expect(yield* Ref.get(calls)).toBe(before)
    }),
  )
})
