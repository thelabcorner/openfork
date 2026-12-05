import { Effect, Option } from "effect"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"
import { Flock } from "@opencode-ai/core/util/flock"
import {
  aaCacheFile,
  aaCanRequest,
  aaFailed,
  aaFresh,
  aaKeyId,
  aaObserveResponse,
  aaReserve,
  readAAState,
  writeAAState,
  AA_FRESH_MS,
  type AAPersisted,
} from "./artificial-analysis-cache"
import { Auth } from "@/auth"
import { Credential } from "@opencode-ai/core/credential"
import { Integration } from "@opencode-ai/schema/integration"
import { HttpClient, HttpClientRequest } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import {
  ArtificialAnalysisApi,
  ArtificialAnalysisCredentialFailure,
  ArtificialAnalysisKeyInvalid,
} from "../groups/artificial-analysis"

const SOURCE = "https://artificialanalysis.ai/api/v2/language/models/free"
// One complete weekly refresh, not a new request on each model-picker open.
// AA's Free REST API has 100 calls per fixed 24-hour window; each page counts.
const CACHE_TTL_MS = AA_FRESH_MS
const MAX_PAGES = 10
const MAX_MODELS = 5_000

export type IntelligenceReferenceModel = {
  slug: string
  name: string
  creator: string
  intelligenceIndex: number
}
type Snapshot = { indexVersion: number | null; fetchedAt: number; models: IntelligenceReferenceModel[] }
type ReferenceResult =
  | ({ status: "fresh" | "cached" | "stale" } & Snapshot)
  | { status: "unavailable"; indexVersion: null; fetchedAt: null; models: [] }
export type IntelligenceStatus = "fresh" | "cached" | "stale" | "unconfigured" | "unavailable"

/** Validate at the trust boundary. Never treat a missing/null index as zero. */
export function parseArtificialAnalysisPage(payload: unknown):
  | {
      indexVersion: number | null
      hasMore: boolean
      totalPages?: number
      models: IntelligenceReferenceModel[]
    }
  | undefined {
  if (!payload || typeof payload !== "object") return
  const data = payload as Record<string, unknown>
  if (!Array.isArray(data.data) || !data.pagination || typeof data.pagination !== "object") return
  const pagination = data.pagination as Record<string, unknown>
  if (typeof pagination.has_more !== "boolean") return
  const declaredTotal = pagination.total_pages
  if (
    declaredTotal !== undefined &&
    (typeof declaredTotal !== "number" || !Number.isSafeInteger(declaredTotal) || declaredTotal < 1)
  )
    return
  const version = data.intelligence_index_version
  const indexVersion = typeof version === "number" && Number.isFinite(version) && version > 0 ? version : null
  const models: IntelligenceReferenceModel[] = []
  for (const candidate of data.data) {
    if (!candidate || typeof candidate !== "object") continue
    const row = candidate as Record<string, unknown>
    const evaluations = row.evaluations as Record<string, unknown> | undefined
    const score = evaluations?.artificial_analysis_intelligence_index
    if (typeof score !== "number" || !Number.isFinite(score) || score < 0) continue
    const slug = row.slug
    const name = row.name
    const creator = (row.model_creator as Record<string, unknown> | undefined)?.name
    if (typeof slug !== "string" || !slug.trim() || slug.length > 256) continue
    if (typeof name !== "string" || !name.trim() || name.length > 256) continue
    if (typeof creator !== "string" || !creator.trim() || creator.length > 128) continue
    models.push({ slug: slug.trim(), name: name.trim(), creator: creator.trim(), intelligenceIndex: score })
  }
  return {
    indexVersion,
    hasMore: pagination.has_more,
    ...(typeof declaredTotal === "number" ? { totalPages: declaredTotal } : {}),
    models,
  }
}

/** The key stays server-side; a missing key degrades presentation only. */
export const artificialAnalysisHandlers = HttpApiBuilder.group(
  ArtificialAnalysisApi,
  "artificialAnalysisReference",
  (handlers) =>
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient
      const auth = Option.getOrUndefined(yield* Effect.serviceOption(Auth.Service))
      const credentials = Option.getOrUndefined(yield* Effect.serviceOption(Credential.Service))
      let snapshot: Snapshot | undefined
      let lastKey: string | undefined
      let inflight: Effect.Effect<ReferenceResult, Error> | undefined
      let generation = 0

      const credential = Effect.fn("ArtificialAnalysisReference.credential")(function* () {
        const environment = process.env.ARTIFICIAL_ANALYSIS_API_KEY?.trim() || process.env.AA_API_KEY?.trim()
        const saved = auth
          ? yield* auth.get("artificial-analysis").pipe(Effect.catch(() => Effect.succeed(undefined)))
          : undefined
        const savedKey = saved?.type === "api" ? saved.key.trim() : undefined
        const stored = credentials
          ? yield* credentials
              .list(Integration.ID.make("artificial-analysis"))
              .pipe(Effect.catch(() => Effect.succeed([] as Credential.Info[])))
          : []
        const picked = stored.find((entry) => entry.active) ?? stored.at(-1)
        const credentialKey = picked?.value.type === "key" ? picked.value.key.trim() : undefined
        const key = environment || savedKey || credentialKey
        return {
          key,
          configured: !!key,
          saved: !!(savedKey || credentialKey),
          source: environment
            ? ("environment" as const)
            : savedKey
              ? ("saved" as const)
              : credentialKey
                ? ("credential" as const)
                : ("none" as const),
        }
      })

      const publicStatus = Effect.fn("ArtificialAnalysisReference.credentialStatus")(function* () {
        const { configured, saved, source } = yield* credential()
        return { configured, saved, source }
      })

      const invalidate = () => {
        generation++
        lastKey = undefined
        snapshot = undefined
        inflight = undefined
      }

      const setKey = Effect.fn("ArtificialAnalysisReference.credentialSet")(function* (ctx: {
        payload: { key: string }
      }) {
        const key = ctx.payload.key.trim()
        if (!key || key.length > 512 || /[\u0000-\u001f\u007f]/.test(key)) {
          return yield* Effect.fail(new ArtificialAnalysisKeyInvalid({ message: "Enter a valid API key." }))
        }
        if (!auth) {
          return yield* Effect.fail(
            new ArtificialAnalysisCredentialFailure({ message: "Credential storage is unavailable." }),
          )
        }
        yield* auth
          .set("artificial-analysis", new Auth.Api({ type: "api", key }))
          .pipe(
            Effect.mapError(
              () => new ArtificialAnalysisCredentialFailure({ message: "Could not save the Artificial Analysis key." }),
            ),
          )
        invalidate()
        return yield* publicStatus()
      })

      const removeKey = Effect.fn("ArtificialAnalysisReference.credentialRemove")(function* () {
        if (!auth) {
          return yield* Effect.fail(
            new ArtificialAnalysisCredentialFailure({ message: "Credential storage is unavailable." }),
          )
        }
        if (credentials) {
          const stored = yield* credentials.list(Integration.ID.make("artificial-analysis")).pipe(
            Effect.mapError(
              () =>
                new ArtificialAnalysisCredentialFailure({
                  message: "Could not read saved Artificial Analysis credentials.",
                }),
            ),
          )
          for (const entry of stored) {
            yield* credentials.remove(entry.id).pipe(
              Effect.mapError(
                () =>
                  new ArtificialAnalysisCredentialFailure({
                    message: "Could not remove saved Artificial Analysis credentials.",
                  }),
              ),
            )
          }
        }
        yield* auth
          .remove("artificial-analysis")
          .pipe(
            Effect.mapError(
              () =>
                new ArtificialAnalysisCredentialFailure({ message: "Could not remove the Artificial Analysis key." }),
            ),
          )
        invalidate()
        return yield* publicStatus()
      })

      const fallback = (value: Snapshot | undefined): ReferenceResult =>
        value
          ? { status: "stale", ...value }
          : { status: "unavailable", indexVersion: null, fetchedAt: null, models: [] }

      const fetchSnapshot = Effect.fn("ArtificialAnalysisReference.fetch")(function* (apiKey: string) {
        return yield* Effect.tryPromise({
          try: async (): Promise<ReferenceResult> => {
            // This lock is shared across OpenFork processes. A second server
            // re-reads the first server's completed weekly snapshot instead of
            // repeating its full paginated request after startup.
            const root = process.env.OPENCODE_TEST_HOME
              ? path.join(process.env.OPENCODE_TEST_HOME, "aa-benchmark-test-cache")
              : process.env.NODE_ENV === "test" || process.env.BUN_TEST
                ? path.join(Global.Path.tmp, "aa-benchmark-test-" + process.pid)
                : Global.Path.cache
            const file = aaCacheFile(apiKey, root)
            return Flock.withLock(
              "aa-intelligence-" + aaKeyId(apiKey),
              async () => {
                // If the ledger is corrupt or unreadable, we intentionally make
                // NO API call rather than resetting quota admission to zero.
                let state: AAPersisted = await readAAState(file)
                if (aaFresh(state.snapshot, Date.now())) {
                  return { status: "cached", ...state.snapshot }
                }
                if (!aaCanRequest(state, Date.now())) return fallback(state.snapshot)

                const models: IntelligenceReferenceModel[] = []
                const seen = new Set<string>()
                let version: number | null = null
                let complete = false
                try {
                  for (let page = 1; page <= MAX_PAGES; page++) {
                    if (!aaCanRequest(state, Date.now())) {
                      throw new Error("Artificial Analysis request budget unavailable")
                    }
                    // Commit admission BEFORE the outgoing request. A crashed
                    // client cannot restart and accidentally repeat the page
                    // without spending another part of its local quota.
                    state = aaReserve(state, Date.now())
                    await writeAAState(file, state)
                    const url = new URL(SOURCE)
                    url.searchParams.set("page", String(page))
                    const request = HttpClientRequest.get(url.toString()).pipe(
                      HttpClientRequest.accept("application/json"),
                      HttpClientRequest.setHeader("x-api-key", apiKey),
                    )
                    const response = await Effect.runPromise(http.execute(request).pipe(Effect.timeout("12 seconds")))
                    state = aaObserveResponse(state, response.status, response.headers, Date.now())
                    await writeAAState(file, state)
                    if (response.status < 200 || response.status >= 300) {
                      throw new Error("Artificial Analysis refused benchmark request")
                    }
                    const parsed = parseArtificialAnalysisPage(await Effect.runPromise(response.json))
                    if (
                      !parsed ||
                      (version !== null && parsed.indexVersion !== null && parsed.indexVersion !== version)
                    ) {
                      throw new Error("Artificial Analysis returned malformed or mixed-version pagination")
                    }
                    // AA publishes total_pages. Abort immediately when the
                    // dataset exceeds our bounded request budget instead of
                    // burning another nine calls on an incomplete snapshot.
                    if (parsed.totalPages !== undefined && parsed.totalPages > MAX_PAGES) {
                      throw new Error("Artificial Analysis pagination would exceed the request ceiling")
                    }
                    if (version === null) version = parsed.indexVersion
                    for (const model of parsed.models) {
                      const identity = model.creator.toLowerCase() + ":" + model.slug.toLowerCase()
                      if (seen.has(identity)) continue
                      seen.add(identity)
                      models.push(model)
                      if (models.length > MAX_MODELS) {
                        throw new Error("Artificial Analysis model limit exceeded")
                      }
                    }
                    if (!parsed.hasMore) {
                      complete = true
                      break
                    }
                  }
                  if (!complete) throw new Error("Artificial Analysis pagination limit exceeded")
                  // Only a COMPLETE, coherent pagination run replaces the last
                  // known good snapshot. Partial/error responses never poison it.
                  const latest = { indexVersion: version, fetchedAt: Date.now(), models } satisfies Snapshot
                  state = { ...state, snapshot: latest, cooldownUntil: 0 }
                  await writeAAState(file, state)
                  return { status: "fresh", ...latest }
                } catch {
                  // 401/403/429 keep their stricter server-advised cooldown.
                  // Ordinary network/parse failures get a 12h retry suppression
                  // (not the previous 5-minute retry storm).
                  state = aaFailed(state, Date.now())
                  await writeAAState(file, state).catch(() => undefined)
                  return fallback(state.snapshot)
                }
              },
              {
                dir: path.join(root, "artificial-analysis-locks"),
                timeoutMs: 15_000,
                staleMs: 10 * 60_000,
              },
            )
          },
          catch: () => new Error("Artificial Analysis reference cache unavailable"),
        })
      })

      const result = Effect.fn("ArtificialAnalysisReference.models")(function* () {
        const { key } = yield* credential()
        if (!key) {
          return { status: "unconfigured" as const, indexVersion: null, fetchedAt: null, models: [] }
        }
        if (key !== lastKey) {
          invalidate()
          lastKey = key
        }
        const observedGeneration = generation
        if (aaFresh(snapshot, Date.now())) {
          return { status: "cached" as const, ...snapshot }
        }
        if (!inflight) {
          // Single-flight on this process; the Flock also deduplicates other
          // OpenFork instances and preserves weekly data across restarts.
          inflight = yield* Effect.cached(fetchSnapshot(key))
        }
        const shared = inflight
        return yield* shared.pipe(
          Effect.map((value) => {
            if (observedGeneration === generation && value.fetchedAt !== null) {
              snapshot = {
                indexVersion: value.indexVersion,
                fetchedAt: value.fetchedAt,
                models: [...value.models],
              }
            }
            return value
          }),
          Effect.catch(() => Effect.sync(() => fallback(snapshot))),
          Effect.ensuring(
            Effect.sync(() => {
              if (inflight === shared) inflight = undefined
            }),
          ),
        )
      })
      return handlers
        .handle("models", result)
        .handle("credentialStatus", publicStatus)
        .handle("credentialSet", setKey)
        .handle("credentialRemove", removeKey)
    }),
)
