import { afterEach, expect, test } from "bun:test"
import { createServer } from "node:http"
import { startOxpCloudflareRelay, type OxpCloudflareRelay } from "./cloudflare-relay"

let upstream: ReturnType<typeof createServer> | undefined
let rotated: ReturnType<typeof createServer> | undefined
let relay: OxpCloudflareRelay | undefined

afterEach(async () => {
  await relay?.stop()
  relay = undefined
  if (upstream) await new Promise<void>((resolve) => upstream!.close(() => resolve()))
  upstream = undefined
  if (rotated) await new Promise<void>((resolve) => rotated!.close(() => resolve()))
  rotated = undefined
})

test("Cloudflare relay forwards only the bearer route and translates MCP metadata", async () => {
  let seenPath = ""
  let seenHost = ""
  let sawOrigin = false
  upstream = createServer((request, response) => {
    seenPath = request.url ?? ""
    seenHost = request.headers.host ?? ""
    sawOrigin = request.headers.origin !== undefined
    if (request.url?.startsWith("/.well-known/")) {
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify({ resource: "http://127.0.0.1/resource", authorization_servers: [] }))
      return
    }
    response.setHeader("content-type", "application/json")
    response.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }))
  })
  await new Promise<void>((resolve) => upstream!.listen(0, "127.0.0.1", resolve))
  const address = upstream.address()
  if (!address || typeof address === "string") throw new Error("test upstream did not bind")
  relay = await startOxpCloudflareRelay(0)
  relay.setTarget(`http://127.0.0.1:${address.port}/mcp/local-secret`, "https://mcp.example.test/mcp/backup-secret")

  const response = await fetch(`http://127.0.0.1:${relay.port}/mcp/backup-secret`, {
    method: "POST",
    headers: { host: "mcp.example.test", origin: "https://mcp.example.test", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
  })
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ result: { ok: true } })
  expect(seenPath).toBe("/mcp/local-secret")
  expect(seenHost).toBe(`127.0.0.1:${address.port}`)
  expect(sawOrigin).toBe(false)

  const metadata = await fetch(`http://127.0.0.1:${relay.port}/.well-known/oauth-protected-resource/mcp/backup-secret`, {
    headers: { host: "mcp.example.test" },
  })
  expect(metadata.status).toBe(200)
  expect(await metadata.json()).toMatchObject({ resource: "https://mcp.example.test/mcp/backup-secret" })

  const denied = await fetch(`http://127.0.0.1:${relay.port}/mcp/local-secret`, { headers: { host: "mcp.example.test" } })
  expect(denied.status).toBe(404)
})

test("Cloudflare relay isolates routes, rotates the shared target, and revokes one route independently", async () => {
  upstream = createServer((request, response) => {
    if (request.url?.startsWith("/.well-known/")) {
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify({ resource: "http://127.0.0.1/resource" }))
      return
    }
    response.end("first")
  })
  await new Promise<void>((resolve) => upstream!.listen(0, "127.0.0.1", resolve))
  const firstAddress = upstream.address()
  if (!firstAddress || typeof firstAddress === "string") throw new Error("test upstream did not bind")
  const firstTarget = `http://127.0.0.1:${firstAddress.port}/mcp/local-secret`
  rotated = createServer((request, response) => {
    if (request.url?.startsWith("/.well-known/")) {
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify({ resource: "http://127.0.0.1/resource" }))
      return
    }
    response.end("second")
  })
  await new Promise<void>((resolve) => rotated!.listen(0, "127.0.0.1", resolve))
  const secondAddress = rotated.address()
  if (!secondAddress || typeof secondAddress === "string") throw new Error("rotated upstream did not bind")
  const secondTarget = `http://127.0.0.1:${secondAddress.port}/mcp/rotated-secret`
  const routes = [
    { path: "/mcp/route-one-secret", publicUrl: "https://one.example.test/mcp/route-one-secret" },
    { path: "/mcp/route-two-secret", publicUrl: "https://two.example.test/mcp/route-two-secret" },
  ]
  relay = await startOxpCloudflareRelay(0)
  relay.setRoutes(firstTarget, routes)

  for (const route of routes) {
    const response = await fetch(`http://127.0.0.1:${relay.port}${route.path}`, {
      headers: { host: new URL(route.publicUrl).host },
    })
    expect(response.status).toBe(200)
    expect(await response.text()).toBe("first")
  }

  relay.setRoutes(secondTarget, routes)
  for (const route of routes) {
    const response = await fetch(`http://127.0.0.1:${relay.port}${route.path}`, {
      headers: { host: new URL(route.publicUrl).host },
    })
    expect(response.status).toBe(200)
    expect(await response.text()).toBe("second")
  }

  const metadata = await fetch(`http://127.0.0.1:${relay.port}/.well-known/oauth-protected-resource/mcp/route-two-secret`, {
    headers: { host: "two.example.test" },
  })
  expect(await metadata.json()).toMatchObject({ resource: "https://two.example.test/mcp/route-two-secret" })

  relay.setRoutes(secondTarget, [routes[1]])
  const revoked = await fetch(`http://127.0.0.1:${relay.port}${routes[0].path}`)
  expect(revoked.status).toBe(404)
  const retained = await fetch(`http://127.0.0.1:${relay.port}${routes[1].path}`)
  expect(retained.status).toBe(200)
  expect(await retained.text()).toBe("second")
})

test("Cloudflare relay validates route updates atomically", async () => {
  upstream = createServer((_request, response) => response.end("ok"))
  await new Promise<void>((resolve) => upstream!.listen(0, "127.0.0.1", resolve))
  const address = upstream.address()
  if (!address || typeof address === "string") throw new Error("test upstream did not bind")
  relay = await startOxpCloudflareRelay(0)
  relay.setRoutes(`http://127.0.0.1:${address.port}/mcp/local-secret`, [
    { path: "/mcp/route-one-secret", publicUrl: "https://one.example.test/mcp/route-one-secret" },
  ])
  expect(() => relay!.setRoutes(`http://127.0.0.1:${address.port}/mcp/local-secret`, [
    { path: "/mcp/route-two-secret", publicUrl: "https://two.example.test/mcp/not-the-route" },
  ])).toThrow(/match its HTTPS bearer route/)
  const retained = await fetch(`http://127.0.0.1:${relay.port}/mcp/route-one-secret`)
  expect(retained.status).toBe(200)
  expect(() => relay!.setTarget("https://example.test/mcp/local-secret")).toThrow(/secret loopback OXP URL/)
  expect(() => relay!.setTarget("http://user:pass@127.0.0.1/mcp/local-secret")).toThrow(/secret loopback OXP URL/)
  expect(() => relay!.setTarget(`http://127.0.0.1:${address.port}/mcp/local-secret?secret=1`)).toThrow(/secret loopback OXP URL/)
  expect(() => relay!.setRoutes(`http://127.0.0.1:${address.port}/mcp/local-secret`, [
    { path: "/mcp/route-one-secret", publicUrl: "https://user:pass@one.example.test/mcp/route-one-secret" },
  ])).toThrow(/match its HTTPS bearer route/)
  const stillRetained = await fetch(`http://127.0.0.1:${relay.port}/mcp/route-one-secret`)
  expect(stillRetained.status).toBe(200)
})
