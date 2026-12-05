import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { Auth } from "../../src/auth"
import { HttpClient } from "effect/unstable/http"
import { decodeXaiGrpcWeb, xai, xaiAccessTokenExpired, type XaiFetch } from "../../src/quota/providers/xai"

function authWith(entries: Record<string, Auth.Info>): Auth.Interface {
  return {
    get: (providerID) => Effect.succeed(entries[providerID]),
    all: () => Effect.succeed(entries),
    set: () => Effect.void,
    remove: () => Effect.void,
  }
}

const run = <A>(effect: Effect.Effect<A>) => Effect.runPromise(effect)
const unusedHttp = HttpClient.make(() => Effect.die("quota must use the injected fetch, not HttpClient"))
const grpcResponse = (bytes: Uint8Array, status = 200) =>
  new Response(bytes as unknown as BodyInit, { status, headers: { "content-type": "application/grpc-web+proto" } })

/** OAuth entry whose stored deadline is already past: forces the refresh path. */
function expiredOAuth(overrides?: Partial<Extract<Auth.Info, { type: "oauth" }>>): Extract<Auth.Info, { type: "oauth" }> {
  return {
    type: "oauth",
    access: "stale-access",
    refresh: "refresh-token",
    expires: Date.now() - 60_000,
    ...overrides,
  }
}

/**
 * Wire fixtures for the xAI gRPC-Web decoder, pinned to the contract the
 * adapter scans for: usage-percent fixed32 (IEEE-754 float) at field paths
 * [1] or [1,1], reset epoch-seconds varint at [1,5,1], framed as
 * gRPC-Web [flag:1][length:4be][payload].
 */

function frame(flag: number, payload: Uint8Array): Uint8Array {
  const header = new Uint8Array(5)
  header[0] = flag
  new DataView(header.buffer).setUint32(1, payload.length, false)
  const out = new Uint8Array(5 + payload.length)
  out.set(header, 0)
  out.set(payload, 5)
  return out
}

function fieldFixed32(fieldNumber: number, value: number): Uint8Array {
  const out = new Uint8Array(5)
  out[0] = (fieldNumber << 3) | 5
  new DataView(out.buffer).setFloat32(1, value, true)
  return out
}

function fieldVarint(fieldNumber: number, value: number): Uint8Array {
  return concat(new Uint8Array([(fieldNumber << 3) | 0]), varint(value))
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function varint(value: number): Uint8Array {
  const bytes: number[] = []
  let current = value
  while (current > 0x7f) {
    bytes.push((current & 0x7f) | 0x80)
    current = Math.floor(current / 128)
  }
  bytes.push(current)
  return new Uint8Array(bytes)
}

function lengthDelimited(fieldNumber: number, payload: Uint8Array): Uint8Array {
  return concat(new Uint8Array([(fieldNumber << 3) | 2]), varint(payload.length), payload)
}

describe("xaiGrpcWebDecoder", () => {
  test("reads percent at [1] and resetAt at [1,5,1]", () => {
    const epochSec = 1_800_000_000
    const message = lengthDelimited(1, concat(fieldFixed32(1, 45), lengthDelimited(5, fieldVarint(1, epochSec))))
    const decoded = decodeXaiGrpcWeb(frame(0, message))
    expect(decoded?.percent).toBeCloseTo(45)
    expect(decoded?.resetAt).toBe(epochSec * 1000)
  })

  test("reads nested percent at path [1,1]", () => {
    const outer = lengthDelimited(1, fieldFixed32(1, 87.5))
    const decoded = decodeXaiGrpcWeb(frame(0, outer))
    expect(decoded?.percent).toBeCloseTo(87.5)
  })

  test("ignores trailer frames and returns undefined without a data frame", () => {
    const trailers = frame(0b1000_0000, new TextEncoder().encode("grpc-status: 0\r\n"))
    expect(decodeXaiGrpcWeb(trailers)).toBeUndefined()
    expect(decodeXaiGrpcWeb(new Uint8Array([9, 9, 9]))).toBeUndefined()
  })

  test("truncated frames do not throw", () => {
    const good = frame(0, concat(fieldFixed32(1, 10)))
    const truncated = good.subarray(0, 7)
    expect(() => decodeXaiGrpcWeb(truncated)).not.toThrow()
  })
})

describe("xaiAccessTokenExpired", () => {
  test("past stored deadline forces refresh even for an opaque token", () => {
    expect(xaiAccessTokenExpired(expiredOAuth())).toBe(true)
  })

  test("fresh stored deadline with no JWT expiry does not refresh", () => {
    expect(xaiAccessTokenExpired(expiredOAuth({ expires: Date.now() + 3_600_000 }))).toBe(false)
  })

  test("JWT exp inside the skew window forces refresh", () => {
    const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")
    const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 60 })).toString("base64url")
    const access = `${header}.${payload}.sig`
    expect(xaiAccessTokenExpired(expiredOAuth({ access, expires: Date.now() + 3_600_000 }))).toBe(true)
  })
})

describe("xaiQuotaAdapter", () => {
  test("expired OAuth refreshes before the usage fetch and persists the rotated pair", async () => {
    const message = lengthDelimited(1, fieldFixed32(1, 45))
    const calls: string[] = []
    let persisted: Auth.Info | undefined
    const auth: Auth.Interface = {
      get: (providerID) => Effect.succeed(providerID === "xai" ? expiredOAuth() : undefined),
      all: () => Effect.succeed({}),
      set: (_key, info) => Effect.sync(() => { persisted = info }),
      remove: () => Effect.void,
    }
    const fetchImpl: XaiFetch = async (input) => {
      calls.push(String(input))
      if (String(input).includes("oauth2/token")) {
        return Response.json({ access_token: "fresh-access", refresh_token: "fresh-refresh", expires_in: 3600 })
      }
      return grpcResponse(frame(0, message))
    }
    const result = await run(xai(unusedHttp, auth, fetchImpl).fetch())
    expect(calls[0]).toContain("oauth2/token")
    expect(calls[1]).toContain("GetGrokCreditsConfig")
    expect(result.ok).toBe(true)
    expect(result.usage?.windows.billing_cycle.usedPercent).toBeCloseTo(45)
    expect(persisted?.type).toBe("oauth")
    if (persisted?.type === "oauth") {
      expect(persisted.access).toBe("fresh-access")
      expect(persisted.refresh).toBe("fresh-refresh")
    }
  })

  test("failed refresh surfaces re-auth instead of No quota data", async () => {
    const auth = authWith({ xai: expiredOAuth() })
    const fetchImpl: XaiFetch = async (input) =>
      String(input).includes("oauth2/token") ? new Response("bad", { status: 400 }) : grpcResponse(new Uint8Array())
    const result = await run(xai(unusedHttp, auth, fetchImpl).fetch())
    expect(result.ok).toBe(false)
    expect(result.error).toContain("re-authenticate with xAI")
  })

  test("empty usage payload asks for a retry, not a data absence", async () => {
    const auth = authWith({ xai: expiredOAuth({ expires: Date.now() + 3_600_000 }) })
    const result = await run(xai(unusedHttp, auth, async () => grpcResponse(new Uint8Array())).fetch())
    expect(result.ok).toBe(false)
    expect(result.error).toBe("xAI returned an empty quota response — retry shortly")
  })

  test("trailer-only payload reports a format change", async () => {
    const auth = authWith({ xai: expiredOAuth({ expires: Date.now() + 3_600_000 }) })
    const trailers = frame(0b1000_0000, new TextEncoder().encode("grpc-status: 0\r\n"))
    const result = await run(xai(unusedHttp, auth, async () => grpcResponse(trailers)).fetch())
    expect(result.ok).toBe(false)
    expect(result.error).toContain("quota format changed")
  })

  test("metered subscription without a usage percent stays ok with an active label", async () => {
    const epochSec = 1_800_000_000
    // resetAt at [1,5,1] but no percent leaf anywhere.
    const message = lengthDelimited(1, lengthDelimited(5, fieldVarint(1, epochSec)))
    const auth = authWith({ xai: expiredOAuth({ expires: Date.now() + 3_600_000 }) })
    const result = await run(xai(unusedHttp, auth, async () => grpcResponse(frame(0, message))).fetch())
    expect(result.ok).toBe(true)
    expect(result.usage?.windows.billing_cycle.usedPercent).toBe(null)
    expect(result.usage?.windows.billing_cycle.valueLabel).toBe("Subscription active")
  })

  test("API-key login on a subscription endpoint explains the mismatch", async () => {
    const auth = authWith({ xai: { type: "api", key: "xai-key" } })
    const result = await run(xai(unusedHttp, auth, async () => new Response("unauthorized", { status: 401 })).fetch())
    expect(result.ok).toBe(false)
    expect(result.error).toContain("not a subscription credential")
  })

  test("429 cools down and the second read is served from cache without a new request", async () => {
    const auth = authWith({ xai: expiredOAuth({ expires: Date.now() + 3_600_000 }) })
    let requests = 0
    const adapter = xai(unusedHttp, auth, async () => {
      requests++
      return new Response("slow", { status: 429 })
    })
    const first = await run(adapter.fetch())
    expect(first.ok).toBe(false)
    expect(first.error).toBe("Rate limited")
    const second = await run(adapter.fetch())
    expect(second.ok).toBe(false)
    expect(second.error).toBe("Rate limited")
    expect(second.nextRefreshAt).toBeGreaterThan(Date.now())
    expect(requests).toBe(1)
  })
})
