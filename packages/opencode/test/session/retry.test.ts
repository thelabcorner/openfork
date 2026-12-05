import { describe, expect, test } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import type { NamedError } from "@opencode-ai/core/util/error"
import { APICallError } from "ai"
import { setTimeout as sleep } from "node:timers/promises"
import { Effect, Exit, Schedule, Schema } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { SessionRetry } from "../../src/session/retry"
import { MessageV2 } from "../../src/session/message-v2"
import { ProviderError } from "../../src/provider/error"
import { SessionID } from "../../src/session/schema"
import { SessionStatus } from "../../src/session/status"
import { testEffect } from "../lib/effect"
import { ProviderV2 } from "@opencode-ai/core/provider"

const providerID = ProviderV2.ID.make("test")
const retryProvider = "test"
const it = testEffect(LayerNode.compile(LayerNode.group([SessionStatus.node, CrossSpawnSpawner.node])))

function apiError(headers?: Record<string, string>): SessionV1.APIError {
  return Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
    new SessionV1.APIError({
      message: "boom",
      isRetryable: true,
      responseHeaders: headers,
    }).toObject(),
  )
}

function wrap(message: unknown): ReturnType<NamedError["toObject"]> {
  return { name: "", data: { message } }
}

describe("stream EOF retry safety", () => {
  test("premature stream EOF is terminal even if a provider wrapper marks it retryable", () => {
    const error = new SessionV1.APIError({
      message: "Provider stream ended without a terminal finish event",
      isRetryable: true,
      statusCode: 502,
    }).toObject()
    expect(SessionRetry.retryable(error, retryProvider)).toBeUndefined()
    expect(SessionRetry.classify(error, retryProvider)).toMatchObject({
      class: "request-invalid",
      retry: "none",
      routeEffect: "none",
    })
  })

  test("OpenAI-compatible transport-only DONE is terminal rather than replayable", () => {
    for (const message of [
      "OpenAI-compatible stream ended without a recognized finish_reason",
      "OpenAI-compatible stream ended without a completed model step",
    ]) {
      const error = new SessionV1.APIError({
        message,
        isRetryable: true,
        statusCode: 502,
      }).toObject()
      expect(SessionRetry.retryable(error, retryProvider)).toBeUndefined()
      expect(SessionRetry.classify(error, retryProvider)).toMatchObject({
        class: "request-invalid",
        retry: "none",
        routeEffect: "none",
      })
    }
  })

  test("unrelated retryable network and gateway errors keep existing policy", () => {
    const error = new SessionV1.APIError({
      message: "Connection reset",
      statusCode: 502,
      isRetryable: true,
    }).toObject()
    expect(SessionRetry.classify(error, retryProvider).retry).toBe("same-route")
  })
})

describe("session.retry.delay", () => {
  test("caps delay at 30 seconds when headers missing", () => {
    const error = apiError()
    const delays = Array.from({ length: 10 }, (_, index) => SessionRetry.delay(index + 1, error, 0))
    expect(delays).toStrictEqual([2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000, 30000, 30000])
  })

  test("adds jitter to exponential delays", () => {
    const error = apiError()
    expect(SessionRetry.delay(1, error, 0)).toBe(2000)
    expect(SessionRetry.delay(1, error, 1)).toBe(2500)
    expect(SessionRetry.delay(4, error, 1)).toBe(20000)
    expect(SessionRetry.delay(5, error, 1)).toBe(30000)
  })

  test("prefers retry-after-ms when shorter than exponential", () => {
    const error = apiError({ "retry-after-ms": "1500" })
    expect(SessionRetry.delay(4, error)).toBe(1500)
  })

  test("uses retry-after seconds when reasonable", () => {
    const error = apiError({ "retry-after": "30" })
    expect(SessionRetry.delay(3, error)).toBe(30000)
  })

  test("uses the strict case-insensitive reset parser for both delay and deadline", () => {
    const now = Date.UTC(2026, 9, 3, 12)
    const error = apiError({ "ReTrY-AfTeR": "3" })
    expect(SessionRetry.retryResetAt(error, now)).toBe(now + 3000)
    expect(SessionRetry.delay(3, error, 0, now)).toBe(3000)

    const malformed = apiError({ "Retry-After": "2seconds" })
    expect(SessionRetry.retryResetAt(malformed, now)).toBeUndefined()
    expect(SessionRetry.delay(1, malformed, 0, now)).toBe(2000)
  })

  test("accepts http-date retry-after values", () => {
    const date = new Date(Date.now() + 20000).toUTCString()
    const error = apiError({ "retry-after": date })
    const d = SessionRetry.delay(1, error)
    expect(d).toBeGreaterThanOrEqual(19000)
    expect(d).toBeLessThanOrEqual(20000)
  })

  test("ignores invalid retry hints", () => {
    const error = apiError({ "retry-after": "not-a-number" })
    expect(SessionRetry.delay(1, error, 0)).toBe(2000)
  })

  test("ignores malformed date retry hints", () => {
    const error = apiError({ "retry-after": "Invalid Date String" })
    expect(SessionRetry.delay(1, error, 0)).toBe(2000)
  })

  test("ignores past date retry hints", () => {
    const pastDate = new Date(Date.now() - 5000).toUTCString()
    const error = apiError({ "retry-after": pastDate })
    expect(SessionRetry.delay(1, error, 0)).toBe(2000)
  })

  test("uses retry-after values even when exceeding 10 minutes with headers", () => {
    const error = apiError({ "retry-after": "50" })
    expect(SessionRetry.delay(1, error)).toBe(50000)

    const longError = apiError({ "retry-after-ms": "700000" })
    expect(SessionRetry.delay(1, longError)).toBe(700000)
  })

  test("caps oversized header delays to the runtime timer limit", () => {
    const error = apiError({ "retry-after-ms": "999999999999" })
    expect(SessionRetry.delay(1, error)).toBe(SessionRetry.RETRY_MAX_DELAY)
  })

  it.instance("policy updates retry status and increments attempts", () =>
    Effect.gen(function* () {
      const sessionID = SessionID.make("session-retry-test")
      const error = apiError({ "retry-after-ms": "0" })
      const status = yield* SessionStatus.Service

      const step = yield* Schedule.toStepWithMetadata(
        SessionRetry.policy({
          provider: "test",
          parse: Schema.decodeUnknownSync(SessionV1.APIError.Schema),
          set: (info) =>
            status.set(sessionID, {
              type: "retry",
              attempt: info.attempt,
              message: info.message,
              next: info.next,
            }),
        }),
      )
      yield* step(error)
      yield* step(error)

      expect(yield* status.get(sessionID)).toMatchObject({
        type: "retry",
        attempt: 2,
        message: "boom",
      })
    }),
  )

  it.instance("policy stops after five retries", () =>
    Effect.gen(function* () {
      const attempts: number[] = []
      const error = apiError({ "retry-after-ms": "0" })
      const step = yield* Schedule.toStepWithMetadata(
        SessionRetry.policy({
          provider: "test",
          parse: Schema.decodeUnknownSync(SessionV1.APIError.Schema),
          set: (info) =>
            Effect.sync(() => {
              attempts.push(info.attempt)
            }),
        }),
      )

      yield* Effect.forEach(Array.from({ length: SessionRetry.RETRY_MAX_RETRIES + 1 }), () =>
        Effect.ignore(step(error)),
      )

      expect(attempts).toStrictEqual([1, 2, 3, 4, 5])
    }),
  )

  it.instance("upstream 504 idle timeouts terminate immediately, while ordinary 504s retain five retries", () =>
    Effect.gen(function* () {
      const upstreamIdle = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
        new SessionV1.APIError({
          message: "Streaming response failed: [504] Upstream idle timeout exceeded",
          statusCode: 504,
          isRetryable: true,
          responseHeaders: { "retry-after-ms": "0" },
        }).toObject(),
      )
      const ordinaryGateway = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
        new SessionV1.APIError({
          message: "Gateway timeout [504]",
          statusCode: 504,
          isRetryable: true,
          responseHeaders: { "retry-after-ms": "0" },
        }).toObject(),
      )
      const collect = (error: SessionV1.APIError, count: number) =>
        Effect.gen(function* () {
          const attempts: number[] = []
          const step = yield* Schedule.toStepWithMetadata(
            SessionRetry.policy({
              provider: "opencode-go",
              parse: Schema.decodeUnknownSync(SessionV1.APIError.Schema),
              set: ({ attempt }) => Effect.sync(() => { attempts.push(attempt) }),
            }),
          )
          yield* Effect.forEach(Array.from({ length: count }), () => Effect.ignore(step(error)))
          return attempts
        })
      expect(yield* collect(upstreamIdle, 3)).toEqual([])
      expect(yield* collect(ordinaryGateway, SessionRetry.RETRY_MAX_RETRIES + 1)).toEqual([1, 2, 3, 4, 5])
    }),
  )

  it.instance("does not automatically retry a terminal free-limit failure", () =>
    Effect.gen(function* () {
      let attempts = 0
      const sets: number[] = []
      const error = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
        new SessionV1.APIError({
          message: "Free usage exceeded",
          isRetryable: true,
          statusCode: 429,
          responseBody: JSON.stringify({
            type: "error",
            error: { type: "FreeUsageLimitError", message: "Free usage exceeded" },
          }),
        }).toObject(),
      )

      const program = Effect.gen(function* () {
        attempts++
        return yield* Effect.fail(error)
      })

      const exit = yield* Effect.exit(
        program.pipe(
          Effect.retry(
            SessionRetry.policy({
              provider: "opencode",
              route: { routeKind: "public" },
              parse: Schema.decodeUnknownSync(SessionV1.APIError.Schema),
              set: (info) =>
                Effect.sync(() => {
                  sets.push(info.attempt)
                }),
            }),
          ),
        ),
      )

      expect(Exit.isFailure(exit)).toBe(true)
      expect(attempts).toBe(1)
      expect(sets).toStrictEqual([1])
    }),
  )
})

describe("session.retry.retryable", () => {
  test("does not replay prompt-rendering failures or penalize the route even when wrapped in a 5xx", () => {
    const message = "Upstream request failed: [prompt_rendering_failed] The request could not be rendered into a prompt for this model."
    const error = new SessionV1.APIError({
      message,
      isRetryable: true,
      statusCode: 502,
      responseBody: JSON.stringify({ error: { code: "prompt_rendering_failed" } }),
    }).toObject()
    expect(SessionRetry.retryable(error, retryProvider)).toBeUndefined()
    expect(SessionRetry.classify(error, retryProvider)).toMatchObject({
      class: "request-invalid",
      retry: "none",
      routeEffect: "none",
    })

    const echoed = new SessionV1.APIError({
      message: "Upstream temporarily unavailable",
      isRetryable: true,
      statusCode: 502,
      responseBody: JSON.stringify({ error: { code: "server_error" }, echoedUserText: "prompt_rendering_failed" }),
    }).toObject()
    expect(SessionRetry.classify(echoed, retryProvider)).toMatchObject({
      class: "provider-transient",
      retry: "same-route",
      routeEffect: "none",
    })
  })

  test("locally exhausted provider progress deadline is terminal, unlike ordinary network timeouts", () => {
    for (const phase of ["waiting for first content", "provider stream idle"]) {
      const message = `Provider response timed out (${phase}, 90000ms)`
      expect(SessionRetry.retryable(wrap(message), retryProvider)).toBeUndefined()
      expect(SessionRetry.classify(wrap(message), retryProvider)).toMatchObject({
        class: "request-invalid",
        retry: "none",
        routeEffect: "none",
      })
    }
    expect(SessionRetry.retryable(wrap("request timed out"), retryProvider)).toEqual({
      message: "request timed out",
    })
    const localStall = wrap("Local provider event processing stalled (snapshot-post-step, 300000ms)")
    expect(SessionRetry.retryable(localStall, retryProvider)).toBeUndefined()
    expect(SessionRetry.classify(localStall, retryProvider)).toMatchObject({
      class: "request-invalid",
      retry: "none",
      routeEffect: "none",
    })
  })

  test("retries serialized too_many_requests messages", () => {
    const error = wrap(JSON.stringify({ type: "error", error: { type: "too_many_requests" } }))
    expect(SessionRetry.retryable(error, retryProvider)).toEqual({ message: "Too Many Requests" })
  })

  test("retries serialized overloaded provider codes", () => {
    const error = wrap(JSON.stringify({ code: "resource_exhausted" }))
    expect(SessionRetry.retryable(error, retryProvider)).toEqual({ message: "Provider is overloaded" })
  })

  test("retries serialized rate_limit messages", () => {
    const message = JSON.stringify({ type: "error", error: { code: "rate_limit_exceeded" } })
    expect(SessionRetry.retryable(wrap(message), retryProvider)).toEqual({ message })
  })

  test("does not retry unknown json messages", () => {
    const error = wrap(JSON.stringify({ error: { message: "no_kv_space" } }))
    expect(SessionRetry.retryable(error, retryProvider)).toBeUndefined()
  })

  test("does not throw on numeric error codes", () => {
    const error = wrap(JSON.stringify({ type: "error", error: { code: 123 } }))
    const result = SessionRetry.retryable(error, retryProvider)
    expect(result).toBeUndefined()
  })

  test("returns undefined for non-json message", () => {
    const error = wrap("not-json")
    expect(SessionRetry.retryable(error, retryProvider)).toBeUndefined()
  })

  test("retries plain text rate limit errors from Alibaba", () => {
    const msg =
      "Upstream error from Alibaba: Request rate increased too quickly. To ensure system stability, please adjust your client logic to scale requests more smoothly over time."
    const error = wrap(msg)
    expect(SessionRetry.retryable(error, retryProvider)).toEqual({ message: msg })
  })

  test("retries plain text rate limit errors", () => {
    const msg = "Rate limit exceeded, please try again later"
    const error = wrap(msg)
    expect(SessionRetry.retryable(error, retryProvider)).toEqual({ message: msg })
  })

  test("retries too many requests in plain text", () => {
    const msg = "Too many requests, please slow down"
    const error = wrap(msg)
    expect(SessionRetry.retryable(error, retryProvider)).toEqual({ message: msg })
  })

  test.each([
    "Internal server error",
    "internal error",
    "server-error",
    "Provider returned error",
    "provider-returned-error",
    "terminated",
    "fetch failed",
    "network error",
    "network-error",
    "network_error",
    "connection refused",
    "connect ECONNREFUSED",
    "request ETIMEDOUT",
    "failed to fetch",
    "EAI_AGAIN",
    "response timed out",
    "Please retry your request",
    "try your request again",
    "Please try again in a few minutes",
    "The model is currently at capacity due to high demand",
    "The service is temporarily at capacity",
    "upstream returned status 524",
  ])("retries matching API error text: %s", (message) => {
    expect(SessionRetry.retryable(wrap(message), retryProvider)).toEqual({ message })
  })

  test("retries hyphenated service-unavailable errors", () => {
    expect(SessionRetry.retryable(wrap("service-unavailable"), retryProvider)).toEqual({
      message: "Provider is overloaded",
    })
  })

  test("matches retryable API response bodies", () => {
    const error = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
      new SessionV1.APIError({
        message: "Request failed",
        isRetryable: false,
        statusCode: 400,
        responseBody: JSON.stringify({ error: { message: "upstream connection refused" } }),
      }).toObject(),
    )
    expect(SessionRetry.retryable(error, retryProvider)).toEqual({ message: "Request failed" })
  })

  test("retries transport timeout errors", () => {
    const request = MessageV2.fromError(new ProviderError.HeaderTimeoutError(10000), { providerID })
    expect(SessionV1.APIError.isInstance(request)).toBe(true)
    expect(SessionRetry.retryable(request, retryProvider)).toEqual({
      message: "Provider response headers timed out after 10000ms",
    })
  })

  test("retries websocket stream transport errors", () => {
    const request = MessageV2.fromError(
      new ProviderError.ResponseStreamError("WebSocket closed before response.completed (code 1006: Connection ended)"),
      { providerID },
    )
    expect(SessionV1.APIError.isInstance(request)).toBe(true)
    expect(SessionRetry.retryable(request, retryProvider)).toEqual({
      message: "WebSocket closed before response.completed (code 1006: Connection ended)",
    })
  })

  test("does not retry context overflow errors", () => {
    const error = new SessionV1.ContextOverflowError({
      message: "Input exceeds context window of this model",
      responseBody: '{"error":{"code":"context_length_exceeded"}}',
    }).toObject()

    expect(SessionRetry.retryable(error, retryProvider)).toBeUndefined()
  })

  test("retries 500 errors even when isRetryable is false", () => {
    const error = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
      new SessionV1.APIError({
        message: "Internal server error",
        isRetryable: false,
        statusCode: 500,
        responseBody: '{"type":"api_error","message":"Internal server error"}',
      }).toObject(),
    )

    expect(SessionRetry.retryable(error, retryProvider)).toEqual({ message: "Internal server error" })
  })

  test("retries 502 bad gateway errors", () => {
    const error = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
      new SessionV1.APIError({
        message: "Bad gateway",
        isRetryable: false,
        statusCode: 502,
      }).toObject(),
    )

    expect(SessionRetry.retryable(error, retryProvider)).toEqual({ message: "Bad gateway" })
  })

  test("retries 503 service unavailable errors", () => {
    const error = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
      new SessionV1.APIError({
        message: "Service unavailable",
        isRetryable: false,
        statusCode: 503,
      }).toObject(),
    )

    expect(SessionRetry.retryable(error, retryProvider)).toEqual({ message: "Service unavailable" })
  })

  test("does not retry 4xx errors when isRetryable is false", () => {
    const error = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
      new SessionV1.APIError({
        message: "Bad request",
        isRetryable: false,
        statusCode: 400,
      }).toObject(),
    )

    expect(SessionRetry.retryable(error, retryProvider)).toBeUndefined()
  })

  test("retries ZlibError decompression failures", () => {
    const error = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
      new SessionV1.APIError({
        message: "Response decompression failed",
        isRetryable: true,
        metadata: { code: "ZlibError" },
      }).toObject(),
    )

    const retryable = SessionRetry.retryable(error, retryProvider)
    expect(retryable).toBeDefined()
    expect(retryable).toEqual({ message: "Response decompression failed" })
  })

  test("maps free limits to Go upsell action", () => {
    const error = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
      new SessionV1.APIError({
        message: "Free usage exceeded",
        isRetryable: true,
        statusCode: 429,
        responseBody: JSON.stringify({
          type: "error",
          error: { type: "FreeUsageLimitError", message: "Free usage exceeded" },
        }),
      }).toObject(),
    )

    expect(SessionRetry.retryable(error, "opencode")).toEqual({
      message: SessionRetry.GO_UPSELL_MESSAGE,
      terminal: true,
      action: {
        reason: "free_tier_limit",
        provider: "opencode",
        title: "Free limit reached",
        message: "Subscribe to OpenCode Go for reliable access to the best open-source models for $10/month.",
        label: "subscribe",
        link: SessionRetry.GO_UPSELL_URL,
      },
    })
  })

  test("maps Go subscription limits to workspace PAYG upsell", () => {
    const error = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
      new SessionV1.APIError({
        message: "Subscription quota exceeded. You can continue using free models.",
        isRetryable: true,
        statusCode: 429,
        responseHeaders: {
          "retry-after": "19380",
        },
        responseBody: JSON.stringify({
          type: "error",
          error: {
            type: "GoUsageLimitError",
            message: "Subscription quota exceeded. You can continue using free models.",
          },
          metadata: {
            workspace: "wrk_01K6XGM22R6FM8JVABE9XDQXGH",
            limitName: "5 hour",
          },
        }),
      }).toObject(),
    )

    expect(SessionRetry.retryable(error, "opencode-go")).toEqual({
      message:
        "5 hour usage limit reached. It will reset in 5 hours 23 minutes. To continue using this model now, enable usage from your available balance - https://opencode.ai/workspace/wrk_01K6XGM22R6FM8JVABE9XDQXGH/go",
      action: {
        reason: "account_rate_limit",
        provider: "opencode-go",
        title: "Go limit reached",
        message:
          "5 hour usage limit reached. It will reset in 5 hours 23 minutes. To continue using this model now, enable usage from your available balance",
        label: "open settings",
        link: "https://opencode.ai/workspace/wrk_01K6XGM22R6FM8JVABE9XDQXGH/go",
      },
    })
  })

  test("uses the canonical reset parser for Go retry-after-ms display", () => {
    const error = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
      new SessionV1.APIError({
        message: "Subscription quota exceeded. You can continue using free models.",
        isRetryable: true,
        statusCode: 429,
        responseHeaders: {
          "ReTrY-AfTeR-Ms": "19380000",
        },
        responseBody: JSON.stringify({
          type: "error",
          error: {
            type: "GoUsageLimitError",
            message: "Subscription quota exceeded. You can continue using free models.",
          },
          metadata: {
            workspace: "wrk_01K6XGM22R6FM8JVABE9XDQXGH",
            limitName: "5 hour",
          },
        }),
      }).toObject(),
    )

    expect(SessionRetry.retryable(error, "opencode-go")).toMatchObject({
      message:
        "5 hour usage limit reached. It will reset in 5 hours 23 minutes. To continue using this model now, enable usage from your available balance - https://opencode.ai/workspace/wrk_01K6XGM22R6FM8JVABE9XDQXGH/go",
      action: {
        message:
          "5 hour usage limit reached. It will reset in 5 hours 23 minutes. To continue using this model now, enable usage from your available balance",
      },
    })
  })

  test("maps Go subscription limits without limit metadata", () => {
    const error = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
      new SessionV1.APIError({
        message: "Subscription quota exceeded. You can continue using free models.",
        isRetryable: true,
        statusCode: 429,
        responseHeaders: {
          "retry-after": "900",
        },
        responseBody: JSON.stringify({
          type: "error",
          error: {
            type: "GoUsageLimitError",
            message: "Subscription quota exceeded. You can continue using free models.",
          },
          metadata: {
            workspace: "wrk_01K6XGM22R6FM8JVABE9XDQXGH",
          },
        }),
      }).toObject(),
    )

    expect(SessionRetry.retryable(error, "opencode-go")?.action?.message).toBe(
      "Usage limit reached. It will reset in 15 minutes. To continue using this model now, enable usage from your available balance",
    )
  })
})

describe("session.retry.classify", () => {
  const error = (input: {
    message: string
    statusCode?: number
    responseBody?: string
    responseHeaders?: Record<string, string>
    isRetryable?: boolean
  }) =>
    Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
      new SessionV1.APIError({
        message: input.message,
        isRetryable: input.isRetryable ?? true,
        statusCode: input.statusCode,
        responseBody: input.responseBody,
        responseHeaders: input.responseHeaders,
      }).toObject(),
    )

  test("classifies stale encrypted reasoning before transient/rate-limit heuristics", () => {
    const stale = error({
      message: "reasoning `encrypted_content` was not issued to this caller",
      statusCode: 429,
      responseHeaders: { "retry-after": "30" },
      responseBody:
        '{"error":{"type":"invalid_request_error","message":"reasoning `encrypted_content` was not issued to this caller","max_tokens":500}}',
      isRetryable: true,
    })

    expect(SessionRetry.retryable(stale, "opencode")).toBeUndefined()
    expect(SessionRetry.classify(stale, "opencode", { routeKind: "public" })).toEqual({
      class: "request-invalid",
      retry: "none",
      routeEffect: "none",
      message: "reasoning `encrypted_content` was not issued to this caller",
    })
  })

  test("does not retry a raw stale-reasoning failure just because its text contains a 500 marker", () => {
    const stale = wrap("reasoning `encrypted_content` was not issued to this caller; request 500")
    expect(SessionRetry.retryable(stale, "opencode")).toBeUndefined()
    expect(SessionRetry.classify(stale, "opencode")).toEqual({
      class: "request-invalid",
      retry: "none",
      routeEffect: "none",
      message: "reasoning `encrypted_content` was not issued to this caller; request 500",
    })
  })

  const freeLimit = () =>
    error({
      message: "Free usage exceeded",
      statusCode: 429,
      responseBody: JSON.stringify({
        type: "error",
        error: { type: "FreeUsageLimitError", message: "Free usage exceeded" },
      }),
    })

  const goLimit = () =>
    error({
      message: "Subscription quota exceeded",
      statusCode: 429,
      responseHeaders: { "retry-after": "19380" },
      responseBody: JSON.stringify({
        type: "error",
        error: { type: "GoUsageLimitError", message: "Subscription quota exceeded" },
        metadata: { workspace: "wrk_test", limitName: "5 hour" },
      }),
    })

  test("classifies FreeUsageLimitError as Public quota only for a committed Public route", () => {
    const decision = SessionRetry.classify(freeLimit(), "opencode", { routeKind: "public" })
    expect(decision).toMatchObject({
      class: "public-quota",
      retry: "none",
      routeEffect: "public-quota-exhausted",
      action: { reason: "free_tier_limit", provider: "opencode" },
    })
  })

  test("does not manufacture Public quota state from FreeUsageLimitError on an account route", () => {
    expect(
      SessionRetry.classify(freeLimit(), "opencode", {
        routeKind: "account",
        accountID: "acct-a",
      }),
    ).toEqual({
      class: "request-admission",
      retry: "none",
      routeEffect: "none",
      message: "Free usage exceeded",
    })
  })

  test("legacy uncommitted FreeUsageLimitError may keep the action but cannot claim Public health", () => {
    expect(SessionRetry.classify(freeLimit(), "opencode")).toMatchObject({
      class: "request-admission",
      retry: "none",
      routeEffect: "none",
      action: { reason: "free_tier_limit" },
    })
  })

  for (const signal of ["FreeTierError", "MissingSessionID"]) {
    test(`treats ${signal} as deterministic request admission rather than a retryable provider failure`, () => {
      const decision = SessionRetry.classify(
        error({
          message: `${signal}: request rejected`,
          statusCode: 500,
          responseBody: JSON.stringify({ error: { type: signal } }),
        }),
        "opencode",
        { routeKind: "public" },
      )
      expect(decision).toEqual({
        class: "request-admission",
        retry: "none",
        routeEffect: "none",
        message: `${signal}: request rejected`,
      })
    })
  }

  test("classifies GoUsageLimitError as terminal account quota on the committed account with an absolute reset", () => {
    const now = 1_000
    expect(
      SessionRetry.classify(
        goLimit(),
        "opencode-go",
        {
          routeKind: "account",
          accountID: "acct-go",
        },
        now,
      ),
    ).toMatchObject({
      class: "account-quota",
      retry: "none",
      routeEffect: "account-quota-exhausted",
      resetAt: now + 19_380_000,
      action: { reason: "account_rate_limit", provider: "opencode-go" },
    })
  })

  test("distinguishes Go billing exhaustion from transient limits and unrelated request text", () => {
    for (const [statusCode, code] of [[429, "BudgetLimitError"], [402, "CreditLimitExceeded"]] as const) {
      const failure = error({
        message: "Upstream gateway rejected the request",
        statusCode,
        isRetryable: false,
        responseBody: JSON.stringify({ type: "error", error: { type: code, message: "No allowance remains" } }),
      })
      expect(SessionRetry.classify(failure, "opencode-go", { routeKind: "account", accountID: "acct-a" })).toEqual({
        class: "account-quota", retry: "none", routeEffect: "account-quota-exhausted",
        message: "Upstream gateway rejected the request",
      })
      expect(SessionRetry.classify(failure, "opencode-go", { routeKind: "public" })).toMatchObject({
        class: "request-admission", retry: "none", routeEffect: "none",
      })
      expect(SessionRetry.classify(failure, "opencode-go")).toMatchObject({
        class: "request-admission", retry: "none", routeEffect: "none",
      })
    }
    const gateway = error({
      message: "Upstream request failed: [BudgetLimitError] workspace budget reached",
      statusCode: 502,
      responseBody: JSON.stringify({ error: { code: "server_error", message: "Upstream budget reached" } }),
    })
    expect(SessionRetry.classify(gateway, "opencode-go", { routeKind: "account", accountID: "acct-a" })).toMatchObject({
      class: "account-quota", retry: "none", routeEffect: "account-quota-exhausted",
    })
    const unrelated = error({
      message: "Bad gateway",
      statusCode: 502,
      responseBody: JSON.stringify({ error: { code: "server_error" }, echoedUserText: "BudgetLimitError" }),
    })
    expect(SessionRetry.classify(unrelated, "opencode-go", { routeKind: "account", accountID: "acct-a" })).toMatchObject({
      class: "provider-transient", retry: "same-route", routeEffect: "none",
    })
  })

  test("legacy retry helper reports recognized billing exhaustion as terminal", () => {
    const failure = error({
      message: "Upstream request failed: [CreditLimitExceeded] no credits",
      statusCode: 502,
      isRetryable: true,
      responseBody: JSON.stringify({ error: { code: "server_error" } }),
    })
    expect(SessionRetry.retryable(failure, "opencode-go")).toMatchObject({ terminal: true })
  })

  test("parses standardized Retry-After evidence without inventing a durable deadline", () => {
    const now = Date.UTC(2026, 8, 26, 18, 0, 0)
    const seconds = error({
      message: "rate limited",
      statusCode: 429,
      responseHeaders: { "ReTrY-AfTeR": "3" },
    })
    expect(SessionRetry.retryResetAt(seconds, now)).toBe(now + 3_000)

    const milliseconds = error({
      message: "rate limited",
      statusCode: 429,
      responseHeaders: { "retry-after-ms": "125.2" },
    })
    expect(SessionRetry.retryResetAt(milliseconds, now)).toBe(now + 126)

    const date = error({
      message: "rate limited",
      statusCode: 429,
      responseHeaders: { "retry-after": "Sat, 26 Sep 2026 18:05:00 GMT" },
    })
    expect(SessionRetry.retryResetAt(date, now)).toBe(Date.UTC(2026, 8, 26, 18, 5, 0))

    for (const legacy of [
      "Sunday, 06-Nov-94 08:49:37 GMT",
      "Sun Nov  6 08:49:37 1994",
    ]) {
      expect(
        SessionRetry.retryResetAt(
          error({ message: "rate limited", statusCode: 429, responseHeaders: { "retry-after": legacy } }),
          now,
        ),
      ).toBe(Date.UTC(1994, 10, 6, 8, 49, 37))
    }

    const absent = error({ message: "rate limited", statusCode: 429 })
    expect(SessionRetry.retryResetAt(absent, now)).toBeUndefined()

    for (const malformed of ["-1", "2.5", "2seconds", "1e3", "Wed, 21 Oct 2099 07:28:00"]) {
      expect(
        SessionRetry.retryResetAt(
          error({
            message: "rate limited",
            statusCode: 429,
            responseHeaders: { "retry-after": malformed },
          }),
          now,
        ),
      ).toBeUndefined()
    }
    expect(
      SessionRetry.retryResetAt(
        error({
          message: "rate limited",
          statusCode: 429,
          responseHeaders: { "retry-after-ms": "125ms" },
        }),
        now,
      ),
    ).toBeUndefined()
  })

  test("does not project GoUsageLimitError onto account state from a committed Public route", () => {
    expect(SessionRetry.classify(goLimit(), "opencode", { routeKind: "public" })).toEqual({
      class: "request-admission",
      retry: "none",
      routeEffect: "none",
      message: "Subscription quota exceeded",
    })
  })

  test("classifies account auth and generic account rate-limit failures without cross-route retry", () => {
    expect(
      SessionRetry.classify(
        error({ message: "credential rejected", statusCode: 401, isRetryable: false }),
        "opencode",
        { routeKind: "account", accountID: "acct-a" },
      ),
    ).toEqual({
      class: "account-auth",
      retry: "none",
      routeEffect: "account-auth-invalid",
      message: "credential rejected",
    })

    expect(
      SessionRetry.classify(error({ message: "rate limited", statusCode: 429 }), "opencode", {
        routeKind: "account",
        accountID: "acct-a",
      }),
    ).toEqual({
      class: "account-rate-limit",
      retry: "none",
      routeEffect: "account-cooldown",
      message: "rate limited",
    })
  })

  test("classifies an unattributed 429 with trusted Retry-After as terminal recovery without route health", () => {
    const now = Date.UTC(2026, 9, 3, 12)
    expect(
      SessionRetry.classify(
        error({
          message: "rate limited",
          statusCode: 429,
          responseHeaders: { "ReTrY-AfTeR": "60" },
        }),
        "generic-provider",
        undefined,
        now,
      ),
    ).toEqual({
      class: "rate-limit",
      retry: "none",
      routeEffect: "none",
      message: "rate limited",
      resetAt: now + 60_000,
    })
  })

  test("an explicit overloaded 429 is capacity failure, not durable account quota recovery", () => {
    const payload = error({
      message: "Upstream request failed: [overloaded] the server is overloaded; retry shortly",
      statusCode: 429,
      responseHeaders: { "retry-after": "2" },
      isRetryable: true,
    })
    for (const route of [
      undefined,
      { routeKind: "public" as const },
      { routeKind: "account" as const, accountID: "acct-go" },
    ]) {
      const result = SessionRetry.classify(payload, "opencode-go", route)
      expect(result).toEqual({
        class: "provider-transient",
        retry: "same-route",
        routeEffect: "none",
        message: "Upstream request failed: [overloaded] the server is overloaded; retry shortly",
      })
      expect(result.resetAt).toBeUndefined()
    }
    // A normal 429, including an incidental mention of the word "overloaded"
    // outside the provider's structured error code, still uses the account gate.
    for (const message of [
      "rate limited",
      "account quota exceeded (unrelated diagnostic says overloaded)",
    ]) {
      expect(SessionRetry.classify(error({ message, statusCode: 429 }), "opencode-go", {
        routeKind: "account",
        accountID: "acct-go",
      }).class).toBe("account-rate-limit")
    }
  })

  test("keeps genuine transient provider failures on the exact same route", () => {
    const transient = error({ message: "Service unavailable", statusCode: 503 })
    expect(SessionRetry.classify(transient, "opencode", { routeKind: "public" })).toMatchObject({
      class: "provider-transient",
      retry: "same-route",
      routeEffect: "none",
    })
    expect(
      SessionRetry.classify(transient, "opencode", {
        routeKind: "account",
        accountID: "acct-a",
      }),
    ).toMatchObject({
      class: "provider-transient",
      retry: "same-route",
      routeEffect: "none",
    })
  })

  it.instance("account FreeUsageLimitError terminates without publishing a Public upsell action", () =>
    Effect.gen(function* () {
      let attempts = 0
      const sets: number[] = []
      const program = Effect.gen(function* () {
        attempts++
        return yield* Effect.fail(freeLimit())
      })

      const exit = yield* Effect.exit(
        program.pipe(
          Effect.retry(
            SessionRetry.policy({
              provider: "opencode",
              route: { routeKind: "account", accountID: "acct-a" },
              parse: Schema.decodeUnknownSync(SessionV1.APIError.Schema),
              set: (info) =>
                Effect.sync(() => {
                  sets.push(info.attempt)
                }),
            }),
          ),
        ),
      )

      expect(Exit.isFailure(exit)).toBe(true)
      expect(attempts).toBe(1)
      expect(sets).toEqual([])
    }),
  )

  it.instance("account GoUsageLimitError reports its action and route effect exactly once without sleeping to the reset", () =>
    Effect.gen(function* () {
      let attempts = 0
      const sets: Array<{ attempt: number; reason?: string }> = []
      const observations: SessionRetry.ProviderFailureDecision[] = []
      const program = Effect.gen(function* () {
        attempts++
        return yield* Effect.fail(goLimit())
      })

      const exit = yield* Effect.exit(
        program.pipe(
          Effect.retry(
            SessionRetry.policy({
              provider: "opencode-go",
              route: { routeKind: "account", accountID: "acct-go" },
              parse: Schema.decodeUnknownSync(SessionV1.APIError.Schema),
              observe: ({ decision }) =>
                Effect.sync(() => {
                  observations.push(decision)
                }),
              set: (info) =>
                Effect.sync(() => {
                  sets.push({ attempt: info.attempt, reason: info.action?.reason })
                }),
            }),
          ),
        ),
      )

      expect(Exit.isFailure(exit)).toBe(true)
      expect(attempts).toBe(1)
      expect(sets).toEqual([{ attempt: 1, reason: "account_rate_limit" }])
      expect(observations).toHaveLength(1)
      expect(observations[0]).toMatchObject({
        class: "account-quota",
        retry: "none",
        routeEffect: "account-quota-exhausted",
      })
      expect(observations[0]?.resetAt).toBeGreaterThan(Date.now())
    }),
  )
})

describe("session.retry.terminal-rate-limit", () => {
  it.instance("settles a trusted generic Retry-After 429 immediately", () =>
    Effect.gen(function* () {
      let attempts = 0
      const observed: SessionRetry.ProviderFailureDecision[] = []
      const limited = apiError({ "RETRY-AFTER": "3600" })
      const withStatus = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
        new SessionV1.APIError({
          ...limited.data,
          statusCode: 429,
        }).toObject(),
      )
      const exit = yield* Effect.exit(
        Effect.gen(function* () {
          attempts++
          return yield* Effect.fail(withStatus)
        }).pipe(
          Effect.retry(
            SessionRetry.policy({
              provider: "generic-provider",
              parse: Schema.decodeUnknownSync(SessionV1.APIError.Schema),
              observe: ({ decision }) =>
                Effect.sync(() => {
                  observed.push(decision)
                }),
              set: () => Effect.void,
            }),
          ),
        ),
      )

      expect(Exit.isFailure(exit)).toBe(true)
      expect(attempts).toBe(1)
      expect(observed[0]).toMatchObject({ class: "rate-limit", retry: "none", routeEffect: "none" })
      expect(observed[0]?.resetAt).toBeGreaterThan(Date.now())
    }),
  )
})

describe("session.message-v2.fromError", () => {
  test.concurrent(
    "converts ECONNRESET socket errors to retryable APIError",
    async () => {
      using server = Bun.serve({
        port: 0,
        idleTimeout: 8,
        async fetch(_req) {
          return new Response(
            new ReadableStream({
              async pull(controller) {
                controller.enqueue("Hello,")
                await sleep(10000)
                controller.enqueue(" World!")
                controller.close()
              },
            }),
            { headers: { "Content-Type": "text/plain" } },
          )
        },
      })

      const error = await fetch(new URL("/", server.url.origin))
        .then((res) => res.text())
        .catch((e) => e)

      const result = MessageV2.fromError(error, { providerID })

      expect(SessionV1.APIError.isInstance(result)).toBe(true)
      if (!SessionV1.APIError.isInstance(result)) throw new Error("expected APIError")
      expect(result.data.isRetryable).toBe(true)
      expect(result.data.message).toBe("Connection reset by server")
      expect(result.data.metadata?.code).toBe("ECONNRESET")
      expect(result.data.metadata?.message).toInclude("socket connection")
    },
    15_000,
  )

  test("ECONNRESET socket error is retryable", () => {
    const error = Schema.decodeUnknownSync(SessionV1.APIError.Schema)(
      new SessionV1.APIError({
        message: "Connection reset by server",
        isRetryable: true,
        metadata: { code: "ECONNRESET", message: "The socket connection was closed unexpectedly" },
      }).toObject(),
    )

    const retryable = SessionRetry.retryable(error, retryProvider)
    expect(retryable).toBeDefined()
    expect(retryable).toEqual({ message: "Connection reset by server" })
  })

  test("marks OpenAI 404 status codes as retryable", () => {
    const error = new APICallError({
      message: "boom",
      url: "https://api.openai.com/v1/chat/completions",
      requestBodyValues: {},
      statusCode: 404,
      responseHeaders: { "content-type": "application/json" },
      responseBody: '{"error":"boom"}',
      isRetryable: false,
    })
    const result = MessageV2.fromError(error, { providerID: ProviderV2.ID.make("openai") })
    if (!SessionV1.APIError.isInstance(result)) throw new Error("expected APIError")
    expect(result.data.isRetryable).toBe(true)
  })

  test("converts OpenAI server_error stream chunks to retryable APIError", () => {
    const result = MessageV2.fromError(
      {
        message: JSON.stringify({
          type: "error",
          sequence_number: 2,
          error: {
            type: "server_error",
            code: "server_error",
            message: "An error occurred while processing your request.",
            param: null,
          },
        }),
      },
      { providerID: ProviderV2.ID.make("openai") },
    )

    expect(SessionV1.APIError.isInstance(result)).toBe(true)
    if (!SessionV1.APIError.isInstance(result)) throw new Error("expected APIError")
    expect(result.data.isRetryable).toBe(true)
    expect(SessionRetry.retryable(result, retryProvider)).toEqual({
      message: "An error occurred while processing your request.",
    })
  })
})
