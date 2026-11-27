// Isolated Node 24 x64 → bundled OpenFork sidecar runtime gate.
// No installed application, existing profile, live DB, or user Session touched.
// Run from packages/desktop using an explicitly selected trusted Node:
//   W:\Toolchains\JS\Node\default\node.exe scripts/probe-external-node-sidecar.cjs
const { fork } = require("node:child_process")
const { randomBytes } = require("node:crypto")
const fs = require("node:fs")
const fsp = require("node:fs/promises")
const net = require("node:net")
const os = require("node:os")
const path = require("node:path")

const HEAP_MIB = 32768
const MAX_START_MS = 90_000
const MAX_STOP_MS = 8_000

async function reservePort() {
  const server = net.createServer()
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  const port = address && typeof address === "object" ? address.port : undefined
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  if (!port) throw new Error("Isolated loopback port unavailable")
  return port
}

async function main() {
  if (process.platform !== "win32" || process.arch !== "x64" || process.versions.node.split(".")[0] !== "24") {
    throw new Error("Probe requires a trusted Windows x64 Node 24 parent")
  }
  const entry = process.argv[2]
    ? path.resolve(process.argv[2])
    : path.resolve(__dirname, "../out/main/sidecar.js")
  if (!fs.statSync(entry, { throwIfNoEntry: false })?.isFile()) {
    throw new Error("Current source-built Electron sidecar entry not found")
  }
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "openfork-node-sidecar-isolated-"))
  const env = {
    ...process.env,
    OPENCODE_DB: path.join(root, "isolated.sqlite"),
    OPENCODE_DISABLE_CHANNEL_DB: "1",
    OPENCODE_DISABLE_EMBEDDED_WEB_UI: "true",
    OPENCODE_DISABLE_AUTOUPDATE: "true",
    OPENCODE_CLIENT: "desktop",
    OPENFORK_SIDECAR_MEMORY_DIAGNOSTICS: "1",
    OPENFORK_SQLITE_WORKER_TIMING: "1",
    HOME: root,
    USERPROFILE: root,
    APPDATA: path.join(root, "appdata"),
    LOCALAPPDATA: path.join(root, "localappdata"),
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_CACHE_HOME: path.join(root, "cache"),
    XDG_STATE_HOME: path.join(root, "state"),
  }
  delete env.NODE_OPTIONS
  delete env.ELECTRON_RUN_AS_NODE
  const port = await reservePort()
  const password = randomBytes(24).toString("hex")
  let child
  let exited = false
  let exitCode
  let stderrBytes = 0
  try {
    child = fork(entry, [], {
      execPath: process.execPath,
      execArgv: [`--max-old-space-size=${HEAP_MIB}`],
      cwd: path.resolve(__dirname, ".."),
      env,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      serialization: "advanced",
      windowsHide: true,
    })
    child.stderr?.on("data", (chunk) => { stderrBytes += chunk.length })
    child.stdout?.on("data", () => {})
    child.once("exit", (code) => { exited = true; exitCode = code })
    const runtime = await new Promise((resolve, reject) => {
      let observedHeap = null
      let ready = false
      const watchdog = setTimeout(() => {
        cleanup()
        reject(new Error("Isolated external sidecar startup exceeded its bounded deadline"))
      }, MAX_START_MS)
      const cleanup = () => {
        clearTimeout(watchdog)
        child.off("message", onMessage)
        child.off("error", onError)
        child.off("exit", onExit)
      }
      const onError = () => { cleanup(); reject(new Error("Isolated sidecar process failed")) }
      const onExit = () => { cleanup(); reject(new Error("Isolated sidecar exited before ready")) }
      const onMessage = (message) => {
        if (message?.type === "runtime-info") {
          observedHeap = message
          return
        }
        if (message?.type === "error") {
          cleanup()
          reject(new Error("Isolated external sidecar reported a startup failure"))
          return
        }
        if (message?.type !== "ready" || ready) return
        ready = true
        cleanup()
        resolve(observedHeap)
      }
      child.on("message", onMessage)
      child.once("error", onError)
      child.once("exit", onExit)
      child.send({ type: "start", hostname: "127.0.0.1", port, password, userDataPath: root }, (error) => {
        if (error) onError()
      })
    })
    if (!runtime || runtime.arch !== "x64" || !String(runtime.nodeVersion).startsWith("24.") ||
        runtime.heapLimitMiB < HEAP_MIB + 128) {
      throw new Error("Real external sidecar failed its 32 GiB heap handshake")
    }
    const response = await fetch(`http://127.0.0.1:${port}/global/health`, {
      headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` },
      signal: AbortSignal.timeout(5_000),
    })
    await response.body?.cancel()
    if (!response.ok) throw new Error("Isolated external sidecar HTTP health check failed")
    console.log(JSON.stringify({
      isolated: true,
      externalNode: true,
      nodeVersion: runtime.nodeVersion,
      heapLimitMiB: runtime.heapLimitMiB,
      healthStatus: response.status,
      sidecarPid: child.pid,
      sqlTimingOptIn: true,
      memoryDiagnosticsOptIn: true,
    }))
  } finally {
    if (child && !exited) {
      try {
        if (child.connected) child.send({ type: "stop" })
      } catch {}
      await Promise.race([
        new Promise((resolve) => child.once("exit", resolve)),
        new Promise((resolve) => setTimeout(resolve, MAX_STOP_MS)),
      ])
      if (!exited) {
        child.kill()
        await Promise.race([
          new Promise((resolve) => child.once("exit", resolve)),
          new Promise((resolve) => setTimeout(resolve, 2_000)),
        ])
      }
    }
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 })
    if (child && !exited) throw new Error("Isolated external sidecar failed to exit after teardown")
  }
}

main().catch((error) => {
  console.error(JSON.stringify({ ok: false, reason: error instanceof Error ? error.message : "unknown" }))
  process.exitCode = 1
})