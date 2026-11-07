import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

// A disposable OXP host must never inherit real provider tokens, API keys,
// account material, NODE_OPTIONS, or user app-data paths from its test runner.
const systemEnvKeys = new Set([
  "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "PATH", "PATHEXT",
  "TEMP", "TMP", "OS", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS",
])
function isolatedSystemEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key, value]) =>
      value !== undefined && systemEnvKeys.has(key.toUpperCase()),
    ),
  ) as Record<string, string>
}

describe("production OXP model discovery over isolated MCP transport", () => {
  // Compiled bundle verification is an explicit release gate after the
  // sidecar build. Ordinary source-only tests must stay runnable on CI.
  const modes = process.env.OPENFORK_VERIFY_BUNDLED_OXP === "1" ? [false, true] : [false]
  for (const bundled of modes) for (const prebootServer of [false, true]) test(
    (bundled ? "compiled Node bundle: " : "source graph: ") + (
      prebootServer
        ? "enumerates native models after real HTTP provider initialization"
        : "opens worker model catalog with isolated state"
    ),
    async () => {
    const nodeBundle = path.resolve(import.meta.dir, "../../dist/node/node.js")
    if (bundled && !(await fs.stat(nodeBundle).catch(() => undefined))?.isFile()) {
      throw new Error("Build the local Node sidecar before bundled OXP verification")
    }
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
    const stagedNodeBundle = path.join(dir, "bundle", "node.js")
    if (bundled) {
      // Desktop's Node build leaves exactly two external packages. Run the
      // unchanged, checksum-matched node.js bytes inside this test-owned
      // directory, with the same platform PTY package that Electron Vite
      // resolves through opencode:node-pty-narrower. No source/build artifact,
      // package install, or protected main checkout is mutated.
      const stageDir = path.dirname(stagedNodeBundle)
      await fs.mkdir(stageDir, { recursive: true })
      for (const asset of await fs.readdir(path.dirname(nodeBundle))) {
        if (!["node.js", "compress-worker.js", "decompress-worker.js"].includes(asset) && !asset.endsWith(".wasm")) continue
        const source = path.join(path.dirname(nodeBundle), asset)
        if (!(await fs.lstat(source)).isFile()) throw new Error("Compiled bundle contained a non-regular asset")
        await fs.copyFile(source, path.join(stageDir, asset))
      }
      const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
      if (digest(await fs.readFile(nodeBundle)) !== digest(await fs.readFile(stagedNodeBundle))) {
        throw new Error("Staged executable Node sidecar differs from built artifact")
      }
      const externals = [
        {
          source: path.resolve(import.meta.dir, `../../../desktop/node_modules/@lydell/node-pty-${process.platform}-${process.arch}`),
          destination: path.join(stageDir, "node_modules", "@lydell", "node-pty"),
        },
        {
          source: path.resolve(import.meta.dir, "../../node_modules/jsonc-parser"),
          destination: path.join(stageDir, "node_modules", "jsonc-parser"),
        },
      ]
      for (const dependency of externals) {
        // Bun workspace package entries are junctions. Resolve their canonical
        // source, then copy *contents* to the unique fixture, never a junction.
        const canonical = await fs.realpath(dependency.source)
        if (!(await fs.stat(canonical)).isDirectory()) throw new Error("Compiled fixture dependency is not a directory")
        await fs.mkdir(path.dirname(dependency.destination), { recursive: true })
        await fs.cp(canonical, dependency.destination, { recursive: true })
      }
    }
    const child = Bun.spawn([process.execPath, path.resolve(import.meta.dir, "fixture-model-catalog-host.ts")], {
      cwd: path.resolve(import.meta.dir, "../.."),
       env: {
         ...isolatedSystemEnv(),
         USERPROFILE: path.join(dir, "home"),
         HOME: path.join(dir, "home"),
         APPDATA: path.join(dir, "appdata"),
         LOCALAPPDATA: path.join(dir, "localappdata"),
         XDG_CONFIG_HOME: path.join(dir, "config"),
        XDG_DATA_HOME: path.join(dir, "data"),
        XDG_STATE_HOME: path.join(dir, "state"),
        XDG_CACHE_HOME: path.join(dir, "cache"),
        OPENCODE_TEST_HOME: path.join(dir, "home"),
        OPENCODE_DISABLE_MODELS_FETCH: "true",
        OXP_CATALOG_FIXTURE_ROOT: path.join(dir, "workspace"),
        ...(prebootServer ? { OXP_CATALOG_PREBOOT_SERVER: "1" } : {}),
        ...(bundled ? { OXP_CATALOG_BUNDLE_FILE: stagedNodeBundle } : {}),
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    // Kill only the test's own child on timeout, never production OpenFork.
    const deadline = setTimeout(() => child.kill(), bundled ? 90_000 : prebootServer ? 55_000 : 30_000)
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
  }, bundled ? 105_000 : prebootServer ? 65_000 : 45_000)
})
