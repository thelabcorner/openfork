import { describe, expect, test } from "bun:test"
import { createServer } from "node:http"
import { probeRuntimeHealth, RUNTIME_HEALTH_ROUTES, waitForRuntimeHealth } from "../src/health.ts"
import type { RuntimeCredentials, RuntimeEndpoint } from "../src/types.ts"

const endpoint: RuntimeEndpoint = { origin: "http://127.0.0.1:51234" }
const credentials: RuntimeCredentials = {
  username: "opencode",
  hostname: "127.0.0.1",
  port: 51234,
  password: "s3cret",
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

function recordingFetch(handler: (url: URL, init?: RequestInit) => Response | Promise<Response>) {
  const seen: string[] = []
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    seen.push(url.pathname)
    return handler(url, init)
  }) as unknown as typeof fetch
  return { impl, seen }
}

describe("probeRuntimeHealth", () => {
  test("prefers the bootstrap-free /global/health route", async () => {
    const { impl, seen } = recordingFetch(() => jsonResponse({ healthy: true }))
    const report = await probeRuntimeHealth(endpoint, credentials, { fetchImpl: impl })
    expect(report.healthy).toBe(true)
    expect(report.route).toBe("/global/health")
    expect(seen).toEqual(["/global/health"])
  })

  test("sends basic auth derived from the handle credentials", async () => {
    // Collected in an array rather than a `let`: the assignment happens inside a
    // callback, so control-flow analysis would otherwise narrow the variable to
    // its initializer and make the assertion a type error.
    const seenAuth: Array<string | null> = []
    const { impl } = recordingFetch((_url, init) => {
      seenAuth.push(new Headers(init?.headers).get("authorization"))
      return jsonResponse({ healthy: true })
    })
    await probeRuntimeHealth(endpoint, credentials, { fetchImpl: impl })
    const expected = `Basic ${Buffer.from(`opencode:${credentials.password}`).toString("base64")}`
    expect(seenAuth).toEqual([expected])
  })

  /**
   * Spec §4 forbids a loopback URL reaching a renderer. The report is the value
   * Electron main is most likely to log or forward, so it must carry no URL.
   */
  test("never returns a URL in the report", async () => {
    const { impl } = recordingFetch(() => jsonResponse({ healthy: true }))
    const report = await probeRuntimeHealth(endpoint, credentials, { fetchImpl: impl })
    const serialized = JSON.stringify(report)
    expect(serialized).not.toContain("127.0.0.1")
    expect(serialized).not.toContain("51234")
    expect(serialized).not.toContain("http://")
    expect(Object.keys(report).sort()).toEqual(["checkedAt", "healthy", "latencyMs", "route", "status"])
  })

  test("fails closed on an explicit unhealthy payload", async () => {
    const { impl, seen } = recordingFetch(() => jsonResponse({ healthy: false }))
    const report = await probeRuntimeHealth(endpoint, credentials, { fetchImpl: impl })
    expect(report.healthy).toBe(false)
    expect(report.route).toBeNull()
    // Falls through to the secondary route rather than accepting a bad payload.
    expect(seen).toEqual(["/global/health", "/api/health"])
  })

  test("tolerates a route that signals only via status", async () => {
    const { impl } = recordingFetch(() => new Response("ok", { status: 200 }))
    const report = await probeRuntimeHealth(endpoint, credentials, { fetchImpl: impl })
    expect(report.healthy).toBe(true)
  })

  /**
   * Regression guard for a fail-open that an in-memory `Response` hides.
   *
   * The probe reads the `{ healthy }` flag and then drains the body. If the body
   * is cancelled FIRST, `clone().json()` has nothing left to read, the flag
   * degrades to "absent", and the status-only compatibility path admits a 200 as
   * healthy. A constructed `Response` has no stream to cancel, so only a real
   * listener reproduces it — this test therefore uses one.
   */
  test("an explicit unhealthy payload over a real connection is never admitted healthy", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ healthy: false }))
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const address = server.address()
    const port = typeof address === "object" && address ? address.port : 0
    try {
      const report = await probeRuntimeHealth(
        { origin: `http://127.0.0.1:${port}` },
        { username: "opencode", hostname: "127.0.0.1", port, password: "pw" },
      )
      expect(report.healthy).toBe(false)
      expect(report.route).toBeNull()
      expect(report.error).toBe("unhealthy payload")
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  test("an explicit healthy payload over a real connection is accepted", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ healthy: true }))
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const address = server.address()
    const port = typeof address === "object" && address ? address.port : 0
    try {
      const report = await probeRuntimeHealth(
        { origin: `http://127.0.0.1:${port}` },
        { username: "opencode", hostname: "127.0.0.1", port, password: "pw" },
      )
      expect(report.healthy).toBe(true)
      expect(report.route).toBe("/global/health")
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  test("a real connection with no healthy field stays status-only compatible", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain" })
      response.end("ok")
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const address = server.address()
    const port = typeof address === "object" && address ? address.port : 0
    try {
      const report = await probeRuntimeHealth(
        { origin: `http://127.0.0.1:${port}` },
        { username: "opencode", hostname: "127.0.0.1", port, password: "pw" },
      )
      expect(report.healthy).toBe(true)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  test("falls through to /api/health when the preferred route 404s", async () => {
    const { impl, seen } = recordingFetch((url) =>
      url.pathname === "/global/health" ? new Response("nope", { status: 404 }) : jsonResponse({ healthy: true }),
    )
    const report = await probeRuntimeHealth(endpoint, credentials, { fetchImpl: impl })
    expect(report.healthy).toBe(true)
    expect(report.route).toBe("/api/health")
    expect(seen).toEqual(["/global/health", "/api/health"])
  })

  test("reports unhealthy when every route fails", async () => {
    const { impl } = recordingFetch(() => {
      throw new Error("ECONNREFUSED")
    })
    const report = await probeRuntimeHealth(endpoint, credentials, { fetchImpl: impl })
    expect(report.healthy).toBe(false)
    expect(report.error).toContain("ECONNREFUSED")
    expect(report.latencyMs).toBeGreaterThanOrEqual(0)
  })

  test("short-circuits when the caller's signal is already aborted", async () => {
    const controller = new AbortController()
    controller.abort()
    let called = 0
    const { impl } = recordingFetch(() => {
      called++
      return jsonResponse({ healthy: true })
    })
    const report = await probeRuntimeHealth(endpoint, credentials, { fetchImpl: impl, signal: controller.signal })
    expect(report.healthy).toBe(false)
    expect(called).toBe(0)
  })

  test("returns an unhealthy report for a malformed endpoint instead of throwing", async () => {
    const report = await probeRuntimeHealth({ origin: "not a url" }, credentials)
    expect(report.healthy).toBe(false)
    expect(report.error).toBe("invalid endpoint origin")
  })

  test("only ever probes bootstrap-free routes", () => {
    for (const route of RUNTIME_HEALTH_ROUTES) expect(route.startsWith("/global/") || route === "/api/health").toBe(true)
  })
})

describe("waitForRuntimeHealth", () => {
  test("resolves once a probe succeeds", async () => {
    let attempts = 0
    await waitForRuntimeHealth(
      async () => {
        attempts++
        return attempts >= 2
      },
      new Promise<number>(() => {}),
      { intervalMs: 1 },
    )
    expect(attempts).toBe(2)
  })

  test("rejects when the runtime exits first, rather than polling forever", async () => {
    const exited = new Promise<number>((resolve) => setTimeout(() => resolve(3), 5))
    await expect(
      waitForRuntimeHealth(async () => false, exited, { intervalMs: 50 }),
    ).rejects.toThrow(/exited before health check passed with code 3/)
  })

  test("abandons the retry loop on the losing branch of the race", async () => {
    let probes = 0
    const exited = new Promise<number>((resolve) => setTimeout(() => resolve(1), 5))
    await expect(
      waitForRuntimeHealth(
        async () => {
          probes++
          return false
        },
        exited,
        { intervalMs: 1 },
      ),
    ).rejects.toThrow()
    const atRejection = probes
    await new Promise((resolve) => setTimeout(resolve, 30))
    // A poll loop left running would keep incrementing after the race settled.
    expect(probes).toBe(atRejection)
  })

  test("honors a caller abort signal", async () => {
    const controller = new AbortController()
    const pending = waitForRuntimeHealth(async () => false, new Promise<number>(() => {}), {
      intervalMs: 5,
      signal: controller.signal,
    })
    controller.abort()
    await pending
  })
})
