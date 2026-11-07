/**
 * Manual release-only probe of another checkout's OXP host source.
 * Must be launched in a child with disposable XDG roots and no user auth.
 * Do not point this at a live process or an existing runtime database.
 */
import fs from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"

const checkout = process.env.OXP_COMPARISON_CHECKOUT
const testRoot = process.env.OXP_CATALOG_FIXTURE_ROOT
const testConfig = process.env.XDG_CONFIG_HOME
if (!checkout || !path.isAbsolute(checkout) || !testRoot || !testConfig) {
  throw new Error("Explicit isolated OXP comparison checkout, root and config are required")
}
const xdg = await import("xdg-basedir")
if (path.resolve(xdg.xdgConfig!) !== path.resolve(testConfig) || testConfig.startsWith(checkout)) {
  throw new Error("OXP comparison may not use source checkout or production configuration")
}

const fromCheckout = (relative: string) =>
  pathToFileURL(path.join(checkout, "packages", "opencode", "src", relative)).href

let ok = false
let client: Client | undefined
let host: typeof import("../../src/oxp/host").OxpHost | undefined
let server: { url: URL; stop: (close?: boolean) => Promise<void> } | undefined
try {
  // Reproduce a live topology without touching the active API listener:
  // the target source's API and OXP host must run in this disposable child.
  if (process.env.OXP_COMPARISON_PREBOOT_SERVER === "1") {
    const module = await import(fromCheckout("server/server.ts")) as typeof import("../../src/server/server")
    server = await module.Server.listen({ hostname: "127.0.0.1", port: 0 })
    const health = await fetch(new URL("/global/health", server.url))
    if (health.status !== 200) throw new Error("Isolated comparison HTTP preboot failed")
    console.log("OXP_COMPARISON_PREBOOT", JSON.stringify({ healthy: true }))
  }
  const module = await import(fromCheckout("oxp/host.ts")) as typeof import("../../src/oxp/host")
  host = module.OxpHost
  await fs.mkdir(testRoot, { recursive: true })
  const approved = await host.approveRoot(testRoot, "comparison")
  const rootID = approved.roots.find((r) => r.alias === "comparison")?.id
  if (!rootID) throw new Error("Comparison root approval failed")
  await host.setGrant({ read: true, delegation: "spawn" })
  const enabled = await host.setEnabled(true)
  if (enabled.endpoint.state !== "ready" || !enabled.endpoint.url) {
    throw new Error("Comparison host activation failed")
  }
  client = new Client(
    { name: "oxp-source-comparison", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  )
  await client.connect(new StreamableHTTPClientTransport(new URL(enabled.endpoint.url)))
  const response = await client.callTool({
    name: "openfork_worker",
    arguments: { action: "model_catalog", rootID, limit: 10 },
  })
  if (response.isError) {
    const failure = (response.structuredContent as { error?: { code?: string; metadata?: unknown } } | undefined)?.error
    console.log("OXP_COMPARISON", JSON.stringify({
      success: false,
      code: failure?.code ?? "unknown",
      metadata: failure?.metadata ?? null,
    }))
  } else {
    const models = (response.structuredContent as { data?: { total?: number; models?: unknown[]; discovery?: unknown } } | undefined)?.data
    console.log("OXP_COMPARISON", JSON.stringify({
      success: !!models && Array.isArray(models.models),
      total: models?.total ?? 0,
      returned: models?.models?.length ?? 0,
      degraded: models?.discovery !== undefined,
    }))
  }
  ok = true
} catch (error) {
  console.log("OXP_COMPARISON", JSON.stringify({
    success: false,
    errorClass: error instanceof Error ? error.name : "unknown",
  }))
} finally {
  await client?.close().catch(() => undefined)
  await host?.stop().catch(() => undefined)
  await host?.dispose().catch(() => undefined)
  await server?.stop(true).catch(() => undefined)
  try {
    const runtime = await import(fromCheckout("project/instance-runtime.ts")) as typeof import("../../src/project/instance-runtime")
    await runtime.disposeAllInstances()
  } catch {
    // No app instance was necessarily admitted. The isolated process exits below.
  }
  process.exit(ok ? 0 : 1)
}
