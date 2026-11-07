import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

describe("production OXP model discovery over isolated MCP transport", () => {
  for (const prebootServer of [false, true]) test(
    prebootServer
      ? "enumerates native models after the real API server has booted in the same process"
      : "opens the real worker model catalog without accessing production state",
    async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openfork-oxp-catalog-fixture-"))
    const cache = path.join(dir, "cache", "openfork")
    await fs.mkdir(cache, { recursive: true })
    const model = {
      id: "fixture-chat",
      name: "Fixture Chat",
      primitive: "language",
      release_date: "2026-01-01",
      attachment: false,
      reasoning: false,
      temperature: true,
      tool_call: true,
      cost: { input: 0, output: 0 },
      limit: { context: 8192, output: 1024 },
      modalities: { input: ["text"], output: ["text"] },
      status: "beta",
    }
    await fs.writeFile(path.join(cache, "models.json"), JSON.stringify({
      "opencode-go": {
        id: "opencode-go",
        name: "OpenCode Go",
        env: [],
        models: { "fixture-chat": model },
      },
    }))
    const child = Bun.spawn([process.execPath, path.resolve(import.meta.dir, "fixture-model-catalog-host.ts")], {
      cwd: path.resolve(import.meta.dir, "../.."),
      env: {
        ...process.env,
        XDG_CONFIG_HOME: path.join(dir, "config"),
        XDG_DATA_HOME: path.join(dir, "data"),
        XDG_STATE_HOME: path.join(dir, "state"),
        XDG_CACHE_HOME: path.join(dir, "cache"),
        OPENCODE_TEST_HOME: path.join(dir, "home"),
        OPENCODE_DISABLE_MODELS_FETCH: "true",
        OXP_CATALOG_FIXTURE_ROOT: path.join(dir, "workspace"),
        ...(prebootServer ? { OXP_CATALOG_PREBOOT_SERVER: "1" } : {}),
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    // Kill only the test's own child on timeout, never production OpenFork.
    const deadline = setTimeout(() => child.kill(), prebootServer ? 55_000 : 30_000)
    try {
      const [stdout, stderr, exit] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect(exit, stderr.slice(-2500) + "\n" + stdout.slice(-1200)).toBe(0)
      const line = stdout.split(/\r?\n/).find((part) => part.startsWith("OXP_MODEL_CATALOG "))
      expect(line, stdout).toBeDefined()
      const result = JSON.parse(line!.slice("OXP_MODEL_CATALOG ".length)) as {
        listed: boolean
        total: number
        returned: number
        degraded: boolean
      }
      expect(result.listed).toBe(true)
      expect(result.total).toBeGreaterThan(0)
      expect(result.returned).toBeGreaterThan(0)
      if (prebootServer) {
        expect(stdout).toContain('OXP_HTTP_PREBOOT {"healthy":true,"providers":true}')
        const entries = stdout.split(/\r?\n/).filter((entry) => entry.startsWith("OXP_MODEL_CATALOG "))
        expect(entries).toHaveLength(2)
        const [first, next] = entries.map((entry) =>
          JSON.parse(entry.slice("OXP_MODEL_CATALOG ".length)) as {
            total: number; returned: number; degraded: boolean; index: number
          },
        )
        expect(first).toMatchObject({ index: 0, degraded: false })
        expect(next).toMatchObject({ index: 1, degraded: false })
        expect(next?.total).toBe(first?.total)
        expect(next?.returned).toBe(first?.returned)
      }
    } finally {
      clearTimeout(deadline)
      // Only the uniquely named test-owned temp tree is eligible for cleanup.
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, prebootServer ? 65_000 : 45_000)
})
