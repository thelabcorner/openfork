/**
 * Private source-built sidecar load gate. Same compiled artifact on both hosts;
 * never replace shared dist/node, desktop/out, or an installed runtime.
 * bun scripts/bench-native-sidecar.ts --node <absolute Node 24 executable>
 *   [--hosts node,electron] [--sessions 1,3,6] [--history 5000]
 *   [--hold-ms 30000] [--tool-bytes 0] [--requests 20]
 *   [--cycles 1] [--stream-bytes 0] [--live-read 0] [--recovery 0]
 *   [--cooldown-ms 10000] [--seal-groups 0]
 */
import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, statSync } from "node:fs"
import { join, resolve, basename, isAbsolute } from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
const args = process.argv.slice(2)
const get = (key: string, fallback = "") => {
  const index = args.indexOf(key)
  return index < 0 ? fallback : args[index + 1] ?? ""
}
const desktop = resolve(import.meta.dir, "..")
const opencode = resolve(desktop, "../opencode")
const hosts = get("--hosts", "node,electron").split(",")
if (!hosts.length || hosts.some(host => host !== "node" && host !== "electron")) throw new Error("invalid --hosts")
const node = get("--node")
if (hosts.includes("node") && (!isAbsolute(node) || !statSync(node, { throwIfNoEntry: false })?.isFile())) throw new Error("Provide absolute Node 24 executable")
const electron = join(desktop, "node_modules", "electron", "dist", "electron.exe")
if (hosts.includes("electron") && !existsSync(electron)) throw new Error("Electron executable unavailable")
const models = join(opencode, ".cache", "models.dev.json")
if (!existsSync(models)) throw new Error("Cached models.dev snapshot required; no network build input")
const counts = get("--sessions", "1,3,6").split(",").map(Number)
const history = Number(get("--history", "5000"))
const hold = Number(get("--hold-ms", "30000"))
const toolBytes = Number(get("--tool-bytes", "0"))
const requests = Number(get("--requests", "20"))
const cycles = Number(get("--cycles", "1"))
const streamBytes = Number(get("--stream-bytes", "0"))
const liveRead = Number(get("--live-read", "0"))
const recovery = Number(get("--recovery", "0"))
const cooldown = Number(get("--cooldown-ms", "10000"))
const sealGroups = Number(get("--seal-groups", "0"))
const bounded = (n: number, min: number, max: number) => Number.isSafeInteger(n) && n >= min && n <= max
if (counts.some(n => !bounded(n,1,6)) || !bounded(history,100,20000) || !bounded(hold,10000,120000) || !bounded(toolBytes,0,1048576) || !bounded(requests,3,100) || !bounded(cycles,1,6) || !bounded(streamBytes,0,8192) || !bounded(liveRead,0,1) || !bounded(recovery,0,1) || !bounded(cooldown,10000,30000) || !bounded(sealGroups,0,12)) throw new Error("Invalid bounded workload")
// Only OS/toolchain inputs; no inherited provider keys, proxies or storage overrides.
const allowed = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|PROCESSOR_ARCHITECTURE|PROCESSOR_IDENTIFIER|NUMBER_OF_PROCESSORS|OS|TEMP|TMP|LANG|LC_ALL|USERPROFILE|HOME|APPDATA|LOCALAPPDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMW6432|PROGRAMDATA)$/i
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key)))
const buildEnv = { ...baseEnv, OPENCODE_CHANNEL: "dev", MODELS_DEV_API_JSON: models, OPENCODE_FORCE_NODE_BUILD: "1" }
const dist = join(opencode, "dist")
mkdirSync(dist, { recursive: true })
const artifact = mkdtempSync(join(dist, ".native-load-"))
const fixture = mkdtempSync(join(desktop, "scripts", ".native-load-"))
const script = join(opencode, "script", "build-node-native-load-" + randomUUID() + ".ts")
const hash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex")
const run = (exe: string, argv: string[], cwd: string, env: NodeJS.ProcessEnv, timeout: number) => {
  const result = spawnSync(exe, argv, { cwd, env, encoding: "utf8", timeout, maxBuffer: 12 * 1024 * 1024, windowsHide: true })
  if (result.error) throw new Error("isolated child failed: " + result.error.name)
  return result
}
try {
  const original = readFileSync(join(opencode, "script", "build-node.ts"), "utf8")
  const relative = "dist/" + basename(artifact)
  const copied = original.replaceAll('"dist/node/', '"' + relative + '/').replaceAll('"./dist/node"', '"./' + relative + '"')
  if (copied === original || copied.includes('"dist/node/') || copied.includes('"./dist/node"')) throw new Error("private artifact routing did not apply")
  writeFileSync(script, copied, { flag: "wx" })
  const build = run(process.execPath, [script], opencode, buildEnv, 300000)
  if (build.status !== 0) throw new Error("private canonical Node build failed (" + build.status + "): " + (build.stderr || build.stdout).slice(-3500))
  const nodeArtifact = join(artifact, "node.js")
  if (!statSync(nodeArtifact).size) throw new Error("empty private Node artifact")
  const nodeHash = hash(nodeArtifact)
  const out = join(fixture, "out")
  const config = join(fixture, "electron-vite.config.ts")
  writeFileSync(config, `
import base from "../../electron.vite.config.ts"
import { pathToFileURL } from "node:url"
export default (env) => {
  const config = typeof base === "function" ? base(env) : base
  const override = { name: "private-native-load-backend", enforce: "pre", resolveId(id) {
    if (id === "virtual:opencode-server") return { id: pathToFileURL(process.env.OPENFORK_NATIVE_LOAD_ARTIFACT).href, external: true }
  } }
  config.main.plugins = [override, ...(config.main.plugins ?? []).filter(plugin => plugin && plugin.name !== "opencode:copy-server-assets")]
  config.main.build.rollupOptions.input = { sidecar: "src/main/sidecar.ts" }
  config.preload = undefined
  config.renderer = undefined
  return config
}
`)
  const bundle = run(process.execPath, ["x", "electron-vite", "build", "--config", config, "--outDir", out, "--logLevel", "warn"], desktop, { ...buildEnv, OPENFORK_NATIVE_LOAD_ARTIFACT: nodeArtifact }, 240000)
  if (bundle.status !== 0) throw new Error("private sidecar wrapper build failed: " + (bundle.stderr || bundle.stdout).slice(-3500))
  const entry = join(out, "main", "sidecar.js")
  const sidecarHash = hash(entry)
  if (hash(nodeArtifact) !== nodeHash) throw new Error("private backend changed after build")
  console.log(JSON.stringify({ event: "artifacts", nodeHash, sidecarHash, backendBytes: statSync(nodeArtifact).size }))
  let failed = false
  for (const sessions of counts) for (const host of hosts) {
    const probe = join(desktop, "scripts", "bench-native-sidecar.cjs")
    const root = mkdtempSync(join(tmpdir(), "openfork-native-load-"))
    const result = run(host === "node" ? node : electron, host === "node" ? [probe] : ["--disable-gpu", probe], desktop, {
      ...baseEnv, OPENFORK_NATIVE_LOAD_ENTRY: entry, OPENFORK_NATIVE_LOAD_SESSIONS: String(sessions),
      OPENFORK_NATIVE_LOAD_ROOT: root,
      OPENFORK_NATIVE_LOAD_HISTORY: String(history), OPENFORK_NATIVE_LOAD_HOLD_MS: String(hold),
      OPENFORK_NATIVE_LOAD_TOOL_BYTES: String(toolBytes), OPENFORK_NATIVE_LOAD_REQUESTS: String(requests), OPENFORK_NATIVE_LOAD_HOST: host,
      OPENFORK_NATIVE_LOAD_CYCLES: String(cycles), OPENFORK_NATIVE_LOAD_STREAM_BYTES: String(streamBytes),
      OPENFORK_NATIVE_LOAD_LIVE_READ: String(liveRead), OPENFORK_NATIVE_LOAD_RECOVERY: String(recovery),
      OPENFORK_NATIVE_LOAD_COOLDOWN_MS: String(cooldown),
      OPENFORK_NATIVE_LOAD_SEAL_GROUPS: String(sealGroups),
    }, 120000 + (sealGroups ? 180000 : 0) + cycles * (hold + cooldown + 150000))
    const marker = result.stdout.split(/\r?\n/).find(line => line.startsWith("OPENFORK_NATIVE_LOAD_RESULT "))
    // Only delete a fixture when the measured host confirms that its owned
    // sidecar exited. A missing result must not authorize removal of a DB
    // potentially still open in an orphaned process.
    const report = marker ? JSON.parse(marker.slice("OPENFORK_NATIVE_LOAD_RESULT ".length)) : { host, sessions, passed: false, stage: "no-result", exitCode: result.status }
    let cleanup = false
    if (report.exited === true && result.status !== null) {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
        cleanup = !existsSync(root)
      } catch {}
    }
    report.cleanup = cleanup
    if (!cleanup) {
      report.failure ??= "cleanup-unverified"
      report.passed = false
      report.retainedFixture = root
    }
    console.log(JSON.stringify(report))
    if (result.status !== 0 || report.passed !== true) failed = true
    if (hash(nodeArtifact) !== nodeHash || hash(entry) !== sidecarHash) throw new Error("private artifacts changed during workload")
  }
  if (failed) process.exitCode = 1
} finally {
  rmSync(script, { force: true })
  rmSync(fixture, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 })
  rmSync(artifact, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 })
}
