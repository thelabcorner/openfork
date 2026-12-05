import { describe, expect, test } from "bun:test"
import { artificialAnalysisKeyRequest, parseArtificialAnalysisKeyStatus } from "./artificial-analysis-credential"

const status = { configured: true, saved: true, source: "saved" as const }
const server = { url: "http://127.0.0.1:12345/", username: "opencode", password: "test-password" }

describe("Artificial Analysis credential settings transport", () => {
  test("only accepts a coherent status with no key projection", () => {
    expect(parseArtificialAnalysisKeyStatus(status)).toEqual(status)
    expect(parseArtificialAnalysisKeyStatus({ source: "none", configured: true, saved: false })).toBeUndefined()
    expect(parseArtificialAnalysisKeyStatus({ source: "secret", configured: true, saved: true })).toBeUndefined()
    expect(parseArtificialAnalysisKeyStatus({ source: "saved", saved: "yes" })).toBeUndefined()
  })

  test("sends secret only in authenticated PUT body; never in URL or response", async () => {
    const calls: Array<{ url: string; method: string; headers: Headers; body: string | undefined }> = []
    const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "",
        headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? init.body : undefined,
      })
      return new Response(JSON.stringify(status), { status: 200, headers: { "Content-Type": "application/json" } })
    }) as unknown as typeof fetch
    const result = await artificialAnalysisKeyRequest(server, "save", {
      key: "test-secret-123",
      transport,
    })
    expect(result).toEqual(status)
    expect(calls[0]?.url).toBe("http://127.0.0.1:12345/experimental/artificial-analysis-credential")
    expect(calls[0]?.url).not.toContain("test-secret-123")
    expect(calls[0]?.headers.get("authorization")).toMatch(/^Basic /)
    expect(calls[0]?.body).toBe(JSON.stringify({ key: "test-secret-123" }))
    expect(JSON.stringify(result)).not.toContain("test-secret-123")

    await artificialAnalysisKeyRequest(server, "status", { transport })
    await artificialAnalysisKeyRequest(server, "remove", { transport })
    expect(calls.map((item) => item.method)).toEqual(["PUT", "GET", "DELETE"])
    expect(calls.slice(1).every((call) => call.body === undefined)).toBe(true)
  })

  test("refuses to transmit secrets or Basic auth to a remote plaintext HTTP server", async () => {
    let called = false
    const transport = (async () => {
      called = true
      return new Response(JSON.stringify(status))
    }) as unknown as typeof fetch
    await expect(
      artificialAnalysisKeyRequest({ ...server, url: "http://192.168.1.7:4096" }, "save", {
        key: "sensitive-secret",
        transport,
      }),
    ).rejects.toThrow("requires HTTPS")
    expect(called).toBe(false)
  })

  test("old server is identified without assuming the key was saved", async () => {
    const transport = (async () => new Response("", { status: 404 })) as unknown as typeof fetch
    await expect(artificialAnalysisKeyRequest(server, "save", { key: "test-secret", transport })).rejects.toThrow(
      "does not support",
    )
  })
})
