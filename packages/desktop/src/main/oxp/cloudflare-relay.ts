import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { timingSafeEqual } from "node:crypto"
import { Readable } from "node:stream"

/**
 * Stable, loopback-only origin for a user-managed Cloudflare Tunnel.
 * The secret OXP path is the only route forwarded. Cloudflare's public Host
 * header is deliberately replaced with the local Host accepted by OXP.
 */
export type OxpCloudflareRelay = {
  port: number
  setTarget(url: string | undefined, publicUrl?: string): void
  setRoutes(url: string | undefined, routes: readonly OxpCloudflareRoute[]): void
  stop(): Promise<void>
}

export type OxpCloudflareRoute = {
  path: string
  publicUrl: string
}

function reply(res: ServerResponse, status: number, message: string) {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" })
  res.end(message)
}

export async function startOxpCloudflareRelay(port = 42991): Promise<OxpCloudflareRelay> {
  let target: URL | undefined
  let routes: Array<{ path: string; external: URL }> = []
  let closed: Promise<void> | undefined
  const server = createServer((incoming, outgoing) => {
    const current = target
    if (!current) {
      incoming.resume()
      reply(outgoing, 503, "OXP endpoint is not ready")
      return
    }
    const pathname = (incoming.url ?? "").split("?", 1)[0]
    const metadataPrefix = "/.well-known/oauth-protected-resource"
    const isMetadata = pathname?.startsWith(metadataPrefix) ?? false
    const offeredRoute = isMetadata ? pathname!.slice(metadataPrefix.length) : (pathname ?? "")
    if (!offeredRoute.startsWith("/mcp/")) {
      incoming.resume()
      reply(outgoing, 404, "Not found")
      return
    }
    // The route token is a bearer secret. Compare it without early exit.
    const offered = Buffer.from(offeredRoute)
    let external: URL | undefined
    for (const route of routes) {
      const expected = Buffer.from(route.path)
      if (offered.length === expected.length && timingSafeEqual(offered, expected)) external = route.external
    }
    if (!external) {
      incoming.resume()
      reply(outgoing, 404, "Not found")
      return
    }
    const localPath = isMetadata ? `/.well-known/oauth-protected-resource${current.pathname}` : current.pathname
    const query = (incoming.url ?? "").includes("?")
      ? (incoming.url ?? "").slice((incoming.url ?? "").indexOf("?"))
      : ""
    const url = new URL(`${localPath}${query}`, current.origin)
    const headers = new Headers()
    for (const [name, value] of Object.entries(incoming.headers)) {
      const normalized = name.toLowerCase()
      if (
        value === undefined ||
        ["content-length", "transfer-encoding", "connection", "host", "origin"].includes(normalized)
      )
        continue
      if (Array.isArray(value)) value.forEach((item) => headers.append(name, item))
      else headers.set(name, value)
    }
    headers.set("host", current.host)
    // The local listener only accepts loopback HTTP origins. A public HTTPS
    // Origin is not needed for MCP and must not be trusted at this boundary.
    const upstream = fetch(url, {
      method: incoming.method,
      headers,
      body:
        incoming.method === "GET" || incoming.method === "HEAD"
          ? undefined
          : (Readable.toWeb(incoming) as unknown as BodyInit),
      // Node requires duplex for streaming request bodies.
      ...(incoming.method === "GET" || incoming.method === "HEAD" ? {} : { duplex: "half" as const }),
      redirect: "manual",
    })
    void upstream
      .then(async (response) => {
        if (outgoing.destroyed) return
        if (isMetadata && response.ok) {
          const body = await response.text()
          let rewritten = body
          try {
            const metadata = JSON.parse(body) as Record<string, unknown>
            if (typeof metadata.resource === "string" && external) metadata.resource = external.toString()
            rewritten = JSON.stringify(metadata)
          } catch {
            // Preserve the upstream response if it is not the metadata shape.
          }
          outgoing.writeHead(response.status, {
            "content-type": "application/json",
            "cache-control": "no-store",
            "content-length": Buffer.byteLength(rewritten),
          })
          outgoing.end(rewritten)
          return
        }
        const responseHeaders: Record<string, string> = {}
        response.headers.forEach((value, key) => {
          if (key.toLowerCase() === "transfer-encoding" || key.toLowerCase() === "connection") return
          responseHeaders[key] = value
        })
        outgoing.writeHead(response.status, responseHeaders)
        if (!response.body) return outgoing.end()
        const reader = response.body.getReader()
        try {
          while (true) {
            const part = await reader.read()
            if (part.done || outgoing.destroyed) break
            if (!outgoing.write(Buffer.from(part.value)))
              await new Promise<void>((resolve) => outgoing.once("drain", resolve))
          }
          if (!outgoing.destroyed) outgoing.end()
        } finally {
          reader.releaseLock()
        }
      })
      .catch(() => {
        if (!outgoing.headersSent) reply(outgoing, 502, "OXP endpoint unavailable")
        else outgoing.destroy()
      })
  })
  server.headersTimeout = 30_000
  server.requestTimeout = 300_000
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })
  const address = server.address() as AddressInfo
  const updateRoutes = (value: string | undefined, nextRoutes: readonly OxpCloudflareRoute[]) => {
    let nextTarget: URL | undefined
    const next: Array<{ path: string; external: URL }> = []
    const seen = new Set<string>()
    if (value !== undefined) {
      const url = new URL(value)
      if (
        url.protocol !== "http:" ||
        url.hostname !== "127.0.0.1" ||
        !url.pathname.startsWith("/mcp/") ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      ) {
        throw new Error("Cloudflare relay target must be a secret loopback OXP URL")
      }
      nextTarget = url
    }
    for (const route of nextRoutes) {
      if (!/^\/mcp\/[A-Za-z0-9._~-]{8,256}$/.test(route.path)) {
        throw new Error("Cloudflare relay routes must use a secret bearer path")
      }
      if (seen.has(route.path)) throw new Error("Cloudflare relay routes must be unique")
      const remote = new URL(route.publicUrl)
      if (
        remote.protocol !== "https:" ||
        remote.pathname !== route.path ||
        remote.username ||
        remote.password ||
        remote.search ||
        remote.hash
      ) {
        throw new Error("Cloudflare backup URL must match its HTTPS bearer route")
      }
      seen.add(route.path)
      next.push({ path: route.path, external: remote })
    }
    target = nextTarget
    routes = value === undefined ? [] : next
  }
  return {
    port: address.port,
    setTarget(value, publicUrl) {
      updateRoutes(value, value && publicUrl ? [{ path: new URL(publicUrl).pathname, publicUrl }] : [])
    },
    setRoutes: updateRoutes,
    stop() {
      return (closed ??= new Promise<void>((resolve) => server.close(() => resolve())))
    },
  }
}
