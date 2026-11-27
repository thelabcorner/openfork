/**
 * End-to-end mutation-invalidation gate for the Tier-2 agent catalog.
 *
 * Runs the REAL `Server.listen` in a child process whose XDG roots and database
 * live under a throwaway temp directory, so `/global/config/agent/:id` writes a
 * disposable global config instead of user state. The child proves:
 *   - `/agent` and durable Session admission share one catalog build;
 *   - PUT/DELETE of a global agent is visible to `/agent` and `/agent/summary`
 *     without a restart (no 60-minute staleness);
 *   - description/hidden/model identity follow the write exactly.
 *
 * The child also refuses to be a proxy for user state: the parent owns every
 * path and never runs the server in-process.
 */
import { afterAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import net from "node:net"
import path from "node:path"

// Keep every disposable path inside the repository's gitignored tmp/ tree.
// The child server writes a global config here, so it must never be a user
// directory or an external scratch location.
const packageRoot = path.resolve(import.meta.dir, "../..")
await mkdir(path.join(packageRoot, "tmp"), { recursive: true })
const root = await mkdtemp(path.join(packageRoot, "tmp", "agent-catalog-config-"))
const project = path.join(root, "project")
const secondProject = path.join(root, "project-two")
await mkdir(project, { recursive: true })
await mkdir(secondProject, { recursive: true })

// Project-local configs prove the shared map cannot bleed one project's
// catalog into another: each directory has its own local agent identity.
await Bun.write(
  path.join(project, "openfork.json"),
  JSON.stringify({
    agents: {
      "project-alpha": { description: "Alpha local agent", mode: "primary", prompt: "Alpha local prompt." },
    },
  }),
)
await Bun.write(
  path.join(secondProject, "openfork.json"),
  JSON.stringify({
    agents: {
      "project-beta": { description: "Beta local agent", mode: "subagent", prompt: "Beta local prompt." },
    },
  }),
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

describe("agent catalog config mutation", () => {
  test(
    "a changed global agent is visible to /agent and /agent/summary without restart",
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
        cwd: path.resolve(import.meta.dir, "../.."),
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
        throw new Error("agent catalog config probe timed out")
      }

      const stdout = await new Response(child.stdout).text()
      const stderr = await new Response(child.stderr).text()
      if (finished.code !== 0) throw new Error(`probe failed (${finished.code}):\n${stderr}\n${stdout}`)

      const line = stdout
        .split(/\r?\n/)
        .map((value) => value.trim())
        .filter(Boolean)
        .at(-1)
      if (!line) throw new Error(`probe produced no result: ${stderr}`)
      const result = JSON.parse(line) as Record<string, any>

      expect(result.before).toBe(false)
      // Two-project isolation through one shared map: each directory resolves
      // only its own local agent.
      expect(result.firstProjectHasAlpha).toBe(true)
      expect(result.firstProjectHasBeta).toBe(false)
      expect(result.secondProjectHasAlpha).toBe(false)
      expect(result.secondProjectHasBeta).toBe(true)
      expect(result.sessionStatus).toBe(200)
      // One catalog map: durable admission for the same directory must reuse
      // the catalog the agent route already built.
      expect(result.buildsFromSessionAdmission).toBe(0)

      expect(result.putStatus).toBe(200)
      expect(result.created).toMatchObject({
        description: "Agent catalog probe",
        mode: "primary",
        hidden: false,
        model: { providerID: "test-provider", modelID: "probe-model" },
        prompt: "Probe system prompt.",
      })
      expect(result.createdSummary).toMatchObject({
        description: "Agent catalog probe",
        mode: "primary",
        hidden: false,
        model: { providerID: "test-provider", modelID: "probe-model" },
        hasPrompt: false,
      })

      expect(result.updateStatus).toBe(200)
      expect(result.updated).toMatchObject({
        description: "Agent catalog probe v2",
        hidden: true,
        model: { providerID: "test-provider", modelID: "probe-model-v2" },
      })

      // Race: concurrent reads while the config write bumps the revision must
      // all complete and converge on the new generation.
      expect(result.raceStatuses.every((status: number) => status === 200)).toBe(true)
      expect(result.raceFinal).toMatchObject({
        description: "Agent catalog probe race",
        model: { providerID: "test-provider", modelID: "probe-model-race" },
      })

      expect(result.deleteStatus).toBe(200)
      expect(result.afterDelete).toBe(false)
      expect(result.afterDeleteSummary).toBe(false)

      // Shared-owner gate: /directory/metadata, /agent, and durable Session
      // admission must all reuse the one catalog for this project. A private
      // map in any consumer adds a build here and fails this assertion.
      expect(result.directoryMetadataStatus).toBe(200)
      expect(result.directoryMetadataExtraBuilds).toBe(0)

      // One build per project for the isolation reads (project + project-two),
      // then one rebuild per mutation (create/update/race/delete). Summary
      // reads, directory metadata, and admission all reuse a rebuilt catalog.
      expect(result.catalogBuilds).toBe(6)
    },
    180_000,
  )
})
