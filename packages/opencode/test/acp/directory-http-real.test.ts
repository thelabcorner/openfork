/**
 * ACP-owned end-to-end real-host test for the production directory metadata
 * path. Unlike the unit fake-SDK test, this child runs the real Server.listen,
 * the generated unified SDK, and ACPService.newSession for a disposable
 * project, then records the actual SDK request paths.
 */
import { afterAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import net from "node:net"
import path from "node:path"

const packageRoot = path.resolve(import.meta.dir, "../..")
await mkdir(path.join(packageRoot, "tmp"), { recursive: true })
const root = await mkdtemp(path.join(packageRoot, "tmp", "acp-directory-http-"))
const project = path.join(root, "project")
await mkdir(path.join(project, "skills", "http-skill"), { recursive: true })
await Bun.write(
  path.join(project, "openfork.json"),
  JSON.stringify({
    model: "opencode/gpt-5",
    command: { hello: { template: "hello $ARGUMENTS", description: "Say hello" } },
  }),
)
await Bun.write(
  path.join(project, "skills", "http-skill", "SKILL.md"),
  "---\nname: http-skill\ndescription: HTTP skill\n---\n\nbody\n",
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

describe("ACP directory real HTTP production path", () => {
  test(
    "newSession uses directory.metadata and no legacy five-call fanout",
    async () => {
      const env: Record<string, string | undefined> = {
        ...process.env,
        XDG_CONFIG_HOME: path.join(root, "config"),
        XDG_DATA_HOME: path.join(root, "data"),
        XDG_STATE_HOME: path.join(root, "state"),
        XDG_CACHE_HOME: path.join(root, "cache"),
        OPENCODE_DB: path.join(root, "acp-directory.db"),
        OPENCODE_DISABLE_SHARE: "true",
      }
      delete env.OPENCODE_SERVER_PASSWORD
      delete env.OPENCODE_SERVER_USERNAME
      delete env.OPENCODE_CONFIG_DIR

      const fixture = path.join(import.meta.dir, "../fixtures/acp-directory-http-probe.ts")
      const child = Bun.spawn(["bun", fixture, project, String(await freePort())], {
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
        throw new Error("ACP HTTP probe timed out")
      }
      const stdout = await new Response(child.stdout).text()
      const stderr = await new Response(child.stderr).text()
      expect(finished.code).toBe(0)
      if (finished.code !== 0) throw new Error(`probe failed: ${stderr}`)
      const result = JSON.parse(stdout.trim().split("\n").at(-1)!) as {
        sessionId: string
        metadataPaths: string[]
        legacyMetadataCalls: string[]
      }
      expect(result.sessionId).toMatch(/^ses_/)
      expect(result.metadataPaths).toContain("/directory/metadata")
      expect(result.legacyMetadataCalls).toEqual([])
    },
    180_000,
  )
})
