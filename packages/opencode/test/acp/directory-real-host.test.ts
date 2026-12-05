/**
 * ACP-owned real-host regression for the shared Tier-2 agent catalog.
 *
 * This intentionally does not edit agent-catalog's tracked probe test. It
 * spawns the existing disposable `Server.listen` probe and asserts the exact
 * zero-extra-build contract from the ACP directory consumer:
 *   /agent first builds once -> /session admission reuses -> /directory/metadata
 *   reuses the same catalog map for the same directory.
 */
import { afterAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import net from "node:net"
import path from "node:path"

const packageRoot = path.resolve(import.meta.dir, "../..")
await mkdir(path.join(packageRoot, "tmp"), { recursive: true })
const root = await mkdtemp(path.join(packageRoot, "tmp", "acp-directory-probe-"))
const project = path.join(root, "project")
const secondProject = path.join(root, "project-two")
await mkdir(project, { recursive: true })
await mkdir(secondProject, { recursive: true })
await Bun.write(
  path.join(project, "openfork.json"),
  JSON.stringify({ agents: { "project-alpha": { description: "Alpha", mode: "primary", prompt: "Alpha" } } }),
)
await Bun.write(
  path.join(secondProject, "openfork.json"),
  JSON.stringify({ agents: { "project-beta": { description: "Beta", mode: "subagent", prompt: "Beta" } } }),
)

afterAll(() => rm(root, { recursive: true, force: true }))

async function freePort() {
  const server = net.createServer()
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  await new Promise<void>((resolve) => server.close(() => resolve()))
  if (!port) throw new Error("failed to allocate a test port")
  return port
}

describe("ACP directory real-host shared catalog", () => {
  test(
    "GET /agent -> POST /session -> GET /directory/metadata has zero extra catalog builds",
    async () => {
      const env: Record<string, string | undefined> = {
        ...process.env,
        XDG_CONFIG_HOME: path.join(root, "config"),
        XDG_DATA_HOME: path.join(root, "data"),
        XDG_STATE_HOME: path.join(root, "state"),
        XDG_CACHE_HOME: path.join(root, "cache"),
        OPENCODE_DB: path.join(root, "catalog-config.db"),
        OPENCODE_DISABLE_SHARE: "true",
      }
      delete env.OPENCODE_SERVER_PASSWORD
      delete env.OPENCODE_SERVER_USERNAME
      delete env.OPENCODE_CONFIG_DIR

      const fixture = path.join(import.meta.dir, "../fixtures/agent-catalog-config-probe.ts")
      const child = Bun.spawn(["bun", fixture, root, project, secondProject, String(await freePort())], {
        cwd: packageRoot,
        env,
        stdout: "pipe",
        stderr: "pipe",
      })
      const finished = await Promise.race([
        child.exited.then((code) => ({ code })),
        Bun.sleep(120_000).then(() => ({ timeout: true as const })),
      ])
      if ("timeout" in finished) {
        child.kill()
        throw new Error("ACP real-host probe timed out")
      }
      const stdout = await new Response(child.stdout).text()
      const stderr = await new Response(child.stderr).text()
      expect(finished.code).toBe(0)
      if (finished.code !== 0) throw new Error(`probe failed: ${stderr}`)
      const result = JSON.parse(stdout.trim().split("\n").at(-1)!) as {
        directoryMetadataStatus: number
        directoryMetadataExtraBuilds: number
        buildsFromSessionAdmission: number
        catalogBuilds: number
      }
      expect(result.directoryMetadataStatus).toBe(200)
      expect(result.directoryMetadataExtraBuilds).toBe(0)
      expect(result.buildsFromSessionAdmission).toBe(0)
      expect(result.catalogBuilds).toBe(6)
    },
    180_000,
  )
})
