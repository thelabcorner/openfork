import { describe, expect, test } from "bun:test"
import { isAllowedMutationOrigin } from "../../src/server/shared/mutation-origin"
import { Server } from "../../src/server/server"

const request = (origin?: string, host = "127.0.0.1:4096", method = "POST") => ({
  method,
  origin,
  host,
})

describe("HTTP browser mutation Origin enforcement", () => {
  test("allows harmless browser preflights and reads", () => {
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      expect(isAllowedMutationOrigin(request("https://evil.example", "127.0.0.1:4096", method))).toBe(true)
    }
  })

  test("permits native clients without browser metadata but rejects Origin-free cross-site browser mutations", () => {
    expect(isAllowedMutationOrigin(request())).toBe(true)
    expect(isAllowedMutationOrigin({ ...request(), fetchSite: "same-origin" })).toBe(true)
    expect(isAllowedMutationOrigin({ ...request(), fetchSite: "cross-site" })).toBe(false)
    expect(isAllowedMutationOrigin({ ...request(), fetchSite: "CROSS-SITE" })).toBe(false)
  })

  test("rejects forged and opaque Origins even when a Host header matches", () => {
    for (const [origin, host] of [
      ["https://evil.example", "127.0.0.1:4096"],
      ["https://evil.example", "evil.example"],
      ["null", "127.0.0.1:4096"],
      ["not an origin", "127.0.0.1:4096"],
      ["http://localhost:4096@evil.example", "evil.example"],
      ["http://127.0.0.1:4096/path", "127.0.0.1:4096"],
      ["oc://renderer.attacker.example", "127.0.0.1:4096"],
      ["http://localhost.evil.test:4096", "localhost.evil.test:4096"],
    ]) {
      expect(isAllowedMutationOrigin(request(origin, host))).toBe(false)
    }
  })

  test("permits trusted same-origin loopback and numeric LAN requests", () => {
    for (const [origin, host] of [
      ["http://localhost", "localhost"],
      ["http://127.0.0.1:4096", "127.0.0.1:4096"],
      ["http://192.168.1.15:4096", "192.168.1.15:4096"],
      ["http://[::1]:4096", "[::1]:4096"],
    ]) {
      expect(isAllowedMutationOrigin(request(origin, host))).toBe(true)
    }
  })

  test("explicit configured CORS and desktop origins remain usable", () => {
    for (const origin of ["oc://renderer", "tauri://localhost", "http://tauri.localhost", "https://app.opencode.ai"]) {
      expect(isAllowedMutationOrigin(request(origin))).toBe(true)
    }
    expect(
      isAllowedMutationOrigin({ ...request("https://custom.example"), cors: { cors: ["https://custom.example"] } }),
    ).toBe(true)
    expect(isAllowedMutationOrigin(request("https://custom.example"))).toBe(false)
  })

  test("live route middleware rejects an attacker Origin before the public pairing mutation executes", async () => {
    const denied = await Promise.resolve(
      Server.Default().app.request("/pair/claim", {
        method: "POST",
        headers: { origin: "https://evil.example", "content-type": "application/json" },
        body: JSON.stringify({ code: "irrelevant" }),
      }),
    )
    expect(denied.status).toBe(403)
    const allowed = await Promise.resolve(
      Server.Default().app.request("/pair/claim", {
        method: "POST",
        headers: { origin: "http://localhost:4096", "content-type": "application/json" },
        body: JSON.stringify({ code: "irrelevant" }),
      }),
    )
    // The test's invalid pairing payload must still be checked by the real
    // handler; browser Origin policy alone must not grant device access.
    expect(allowed.status).not.toBe(403)
    expect(allowed.status).not.toBe(200)
  }, 30_000)

  test("listener-specific CORS is honored for mutations, but unauthorized browser Origins are refused", async () => {
    let listener: Awaited<ReturnType<typeof Server.listen>> | undefined
    try {
      listener = await Server.listen({
        hostname: "127.0.0.1",
        port: 0,
        cors: ["https://approved.example"],
      })
      const send = (headers: Record<string, string>) =>
        fetch(new URL("/pair/claim", listener!.url), {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify({ code: "invalid" }),
        })
      const denied = await send({ origin: "https://attacker.example" })
      expect(denied.status).toBe(403)
      const omittedOrigin = await send({ "sec-fetch-site": "cross-site" })
      expect(omittedOrigin.status).toBe(403)
      const authorizedOrigin = await send({ origin: "https://approved.example" })
      expect(authorizedOrigin.status).not.toBe(403)
      expect(authorizedOrigin.status).not.toBe(200)
    } finally {
      if (listener) await listener.stop(true)
    }
  }, 45_000)
})
