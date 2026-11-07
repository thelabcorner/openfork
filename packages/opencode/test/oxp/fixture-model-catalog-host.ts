import fs from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"

const xdg = await import("xdg-basedir")
const expectedConfig = process.env.XDG_CONFIG_HOME
if (!expectedConfig || path.resolve(xdg.xdgConfig!) !== path.resolve(expectedConfig)) {
  throw new Error("OXP model-catalog fixture is not isolated from the user configuration")
}
const testRoot = process.env.OXP_CATALOG_FIXTURE_ROOT
if (!testRoot) throw new Error("Missing isolated model-catalog root")

let ok = false
let client: Client | undefined
let server: import("../../src/server/server").Server.Listener | undefined
let host: typeof import("../../src/oxp/host").OxpHost | undefined
const bundle = process.env.OXP_CATALOG_BUNDLE_FILE
// Only a checksum-verified copy inside the uniquely owned disposable fixture
// tree may be imported. The test parent stages the exact compiled bytes plus
// the Desktop ABI-specific native package and the JSON parser external.
const expectedBundle = path.resolve(testRoot, "../bundle/node.js")
if (bundle && path.resolve(bundle) !== expectedBundle) {
  throw new Error("OXP compiled fixture path must remain inside its disposable root")
}
try {
  await fs.mkdir(testRoot, { recursive: true })
  const runtime = bundle
    ? await import(pathToFileURL(expectedBundle).href) as {
        OxpHost: typeof import("../../src/oxp/host").OxpHost
        Server: typeof import("../../src/server/server").Server
      }
    : {
        OxpHost: (await import("../../src/oxp/host")).OxpHost,
        Server: (await import("../../src/server/server")).Server,
      }
  host = runtime.OxpHost
  // Reproduce the deployed topology: the API listener may have initialized
  // the process-global native graph before the first OXP model catalog call.
  if (process.env.OXP_CATALOG_PREBOOT_SERVER === "1") {
    server = await runtime.Server.listen({ hostname: "127.0.0.1", port: 0 })
    const health = await fetch(new URL("/global/health", server.url))
    if (health.status !== 200) throw new Error("Isolated API server preboot health failed")
    // Enter native V1 provider discovery through HTTP *before* entering the
    // same project through OXP. This is the production-specific asymmetry:
    // HTTP works on live main whereas a later catalog via OXP fails.
    const route = new URL("/config/providers", server.url)
    route.searchParams.set("directory", testRoot)
    const providers = await fetch(route, { headers: { "x-opencode-directory": testRoot } })
    if (providers.status !== 200) throw new Error("Isolated HTTP provider preboot failed")
    console.log("OXP_HTTP_PREBOOT", JSON.stringify({ healthy: true, providers: true }))
  }
  const approved = await host.approveRoot(testRoot, "catalogfixture")
  const rootID = approved.roots.find((root) => root.alias === "catalogfixture")?.id
  if (!rootID) throw new Error("Fixture root was not approved")
  await host.setGrant({ read: true, delegation: "spawn" })
  const enabled = await host.setEnabled(true)
  if (enabled.endpoint.state !== "ready" || !enabled.endpoint.url) {
    throw new Error("Isolated OXP endpoint failed to start")
  }

  client = new Client(
    { name: "oxp-model-catalog-host-fixture", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  )
  await client.connect(new StreamableHTTPClientTransport(new URL(enabled.endpoint.url)))
  for (const index of Array.from({ length: process.env.OXP_CATALOG_PREBOOT_SERVER === "1" ? 2 : 1 }, (_, i) => i)) {
    const result = await client.callTool({
      name: "openfork_worker",
      arguments: { action: "model_catalog", rootID, limit: 10 },
    })
    if (result.isError) {
      const code = (result.structuredContent as { error?: { code?: string; metadata?: unknown } } | undefined)?.error
      console.error("OXP_MODEL_FAILURE", JSON.stringify({ index, code: code?.code ?? "unknown", metadata: code?.metadata ?? null }))
      throw new Error("Real OXP model catalog request returned an error")
    }
    const body = (result.structuredContent as { data?: { models?: unknown[]; total?: number; discovery?: unknown } } | undefined)?.data
    if (!body || !Array.isArray(body.models)) throw new Error("Real OXP model catalog returned no structured model list")
    console.log("OXP_MODEL_CATALOG", JSON.stringify({
      listed: true,
      index,
      total: body.total,
      returned: body.models.length,
      degraded: body.discovery !== undefined,
      // No account, credentials, or session content is emitted by the fixture.
    }))
  }
  ok = true
} catch (error) {
  if (!ok) {
    console.error("OXP_MODEL_HOST_ERROR", error instanceof Error ? error.name : "UnknownError")
    // Only the disposable compiled-artifact fixture may emit a bounded
    // resolution error. Never project provider/account exceptions or secrets
    // from a live OXP process through this diagnostic.
    if (bundle && error instanceof Error) {
      console.error("OXP_BUNDLE_IMPORT_DIAGNOSTIC", JSON.stringify({
        kind: error.name,
        message: String(error.message).slice(0, 700),
      }))
    }
  }
} finally {
  await client?.close().catch(() => undefined)
  await host?.stop().catch(() => undefined)
  await host?.dispose().catch(() => undefined)
  await server?.stop(true).catch(() => undefined)
  // The compiled bundle's instance module is private to its own graph.
  // Avoid importing a second source runtime for cleanup in this mode;
  // the isolated fixture child exits immediately below.
  if (!bundle) {
    const { disposeAllInstances } = await import("../../src/project/instance-runtime")
    await disposeAllInstances().catch(() => undefined)
  }
  // This is an isolated child with disposable XDG roots. The native app owns
  // watchers that legitimately outlive the connector and require process exit.
  process.exit(ok ? 0 : 1)
}
