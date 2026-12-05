/**
 * Fake runtime backend used as `artifact.runtimeModule`.
 *
 * Stands in for the independently built artifact (DR10) so the tests exercise
 * the real child bootstrap: handshake, loopback bind, health route, request
 * handling, and graceful stop.
 *
 * `FAKE_RUNTIME_MODE` selects a failure or stall behavior:
 *   healthy (default) | slow-ready | crash-on-listen | unhealthy | hang-request
 */
import * as http from "node:http"

const mode = process.env.FAKE_RUNTIME_MODE ?? "healthy"

export const Server = {
  async listen(options: {
    port: number
    hostname: string
    username: string
    password: string
    cors?: string[]
  }) {
    if (mode === "crash-on-listen") {
      throw new Error("EADDRINUSE: address already in use 127.0.0.1:0")
    }
    if (mode === "slow-ready") {
      await new Promise((resolve) => setTimeout(resolve, 60_000))
    }

    let healthy = mode !== "unhealthy"
    const server = http.createServer((request, response) => {
      const authorization = request.headers.authorization
      const expected = `Basic ${Buffer.from(`${options.username}:${options.password}`).toString("base64")}`
      if (authorization !== expected) {
        response.writeHead(401).end()
        return
      }
      if (request.url === "/global/health") {
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify({ healthy }))
        return
      }
      if (request.url === "/api/health") {
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify({ healthy }))
        return
      }
      if (request.url === "/unauthorized-health") {
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify({ healthy: true }))
        return
      }
      response.writeHead(404).end()
    })

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(options.port, options.hostname, resolve)
    })

    const address = server.address()
    const port = typeof address === "object" && address ? address.port : options.port

    if (mode === "hang-request") {
      // Never answer a correlated request; the host must time it out.
    }

    return {
      url: `http://${options.hostname}:${port}`,
      async stop() {
        healthy = false
        await new Promise<void>((resolve) => server.close(() => resolve()))
      },
      // Test hooks reachable over the host channel.
      _echo: (payload: unknown) => payload,
      _fail: (message: string) => {
        throw new Error(message)
      },
      _setHealthy: (value: boolean) => {
        healthy = value
      },
      _hang: () => true,
      _identity: { runtimeVersion: "9.9.9-fake", runtimeBuild: "fake-build" },
    }
  },
}
