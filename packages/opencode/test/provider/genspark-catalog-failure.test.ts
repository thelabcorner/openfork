import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { fetchConfigPayload } from "@/genspark/catalog"

const url = "https://example.invalid/api/tool_cli/opencode-config"
const apiKey = "test-only-do-not-log"

/** Effect.catch handles recoverable failure, but not an uncaught defect. */
const recover = <A>(effect: Effect.Effect<A, Error>) =>
  effect.pipe(
    Effect.map(() => ({ kind: "success" as const, message: "" })),
    Effect.catch((error) => Effect.succeed({ kind: "failure" as const, message: error.message })),
  )

describe("Genspark optional metadata fetch isolation", () => {
  test("401 is a typed, sanitized failure that the catalog fallback can handle", async () => {
    let header: string | null = null
    const request = fetchConfigPayload({
      url,
      apiKey,
      fetcher: async (_url, init) => {
        header = new Headers(init.headers).get("X-Api-Key")
        return new Response("secret error body must never escape", { status: 401 })
      },
    })
    const result = await Effect.runPromise(recover(request))
    expect(String(header)).toBe(apiKey)
    expect(result.kind).toBe("failure")
    expect(result.message).toContain("HTTP 401")
    expect(result.message).not.toContain(apiKey)
    expect(result.message).not.toContain("secret error")
    const fallback = await Effect.runPromise(
      request.pipe(Effect.orElseSucceed(() => ({ text: "", body: { fallback: true } }))),
    )
    expect(fallback.body).toEqual({ fallback: true })
  })

  test("network rejection is a typed failure, not a defect or key disclosure", async () => {
    const result = await Effect.runPromise(recover(fetchConfigPayload({
      url,
      apiKey,
      fetcher: async () => {
        throw new Error("Bearer confidential-credential")
      },
    })))
    expect(result.kind).toBe("failure")
    expect(result.message).toContain("metadata request failed")
    expect(result.message).not.toContain("confidential-credential")
  })

  test("invalid JSON is handled without aborting unrelated provider discovery", async () => {
    const result = await Effect.runPromise(recover(fetchConfigPayload({
      url,
      apiKey,
      fetcher: async () => new Response("{not-json", { status: 200 }),
    })))
    expect(result.kind).toBe("failure")
    expect(result.message).toContain("not valid JSON")
  })

  test("valid metadata remains intact", async () => {
    const payload = { provider: { genspark: { models: {} } } }
    const result = await Effect.runPromise(fetchConfigPayload({
      url,
      apiKey,
      fetcher: async () => new Response(JSON.stringify(payload), { status: 200 }),
    }))
    expect(result.body).toEqual(payload)
  })
})
