/**
 * Disposable real-host ACP HTTP probe.
 *
 * Starts the real `Server.listen` in this child, creates the generated unified
 * SDK against it, and runs `ACPService.make(...).newSession(...)` for one
 * disposable project. Records SDK request paths so the parent can prove the
 * production directory path used `GET /directory/metadata` and did not issue
 * the legacy five metadata calls.
 */
const [project, portArg] = Bun.argv.slice(2)
if (!project || !portArg) throw new Error("usage: acp-directory-http-probe <project> <port>")
const port = Number(portArg)
const base = `http://127.0.0.1:${port}`

const { Server } = await import("../../src/server/server")
const ACPService = await import("../../src/acp/service")
const { createOpencodeClient } = await import("@opencode-ai/sdk/v2")
const { Effect } = await import("effect")

const paths: string[] = []
const recordingFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = input instanceof Request ? input : new Request(input, init)
  const url = new URL(request.url)
  paths.push(url.pathname)
  return globalThis.fetch(request)
}) as typeof fetch

const server = await Server.listen({ hostname: "127.0.0.1", port })
const result: Record<string, unknown> = {}
try {
  const sdk = createOpencodeClient({ baseUrl: base, directory: project, fetch: recordingFetch })
  const service = ACPService.make({ sdk })
  const metadataStart = paths.length
  const session = await Effect.runPromise(service.newSession({ cwd: project, mcpServers: [] }))
  result.sessionId = session.sessionId
  result.metadataPaths = paths.slice(metadataStart)
  result.legacyMetadataCalls = paths
    .slice(metadataStart)
    .filter((path) =>
      ["/config/providers", "/agent", "/command", "/skill", "/config"].some((legacy) => path === legacy || path.startsWith(`${legacy}/`)),
    )
} finally {
  await server.stop(true)
}

process.stdout.write(JSON.stringify(result) + "\n")
process.exit(0)
