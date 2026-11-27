// Standalone Electron 42 NodeService heap-cap experiment.
// Run from packages/desktop in PowerShell after clearing ELECTRON_RUN_AS_NODE:\n// Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue\n// & (node -p "require('electron')") scripts/probe-sidecar-heap.cjs
// Creates no OpenFork Session, server, renderer window, or database connection.
const { app, utilityProcess } = require("electron")
const { join } = require("node:path")
const { mkdtempSync } = require("node:fs")
const { tmpdir } = require("node:os")

if (!app?.whenReady) throw new Error("Electron API unavailable; unset ELECTRON_RUN_AS_NODE before running this probe")
const probeData = mkdtempSync(join(tmpdir(), "openfork-utility-heap-probe-"))
app.setPath("userData", probeData)
const childFile = join(__dirname, "probe-sidecar-heap-child.cjs")

async function probe(label, execArgv) {
  return new Promise((resolve) => {
    let settled = false
    const child = utilityProcess.fork(childFile, [], {
      serviceName: "openfork-heap-probe",
      stdio: "pipe",
      execArgv,
    })
    const finish = (record) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      child.kill()
      resolve({ label, ...record })
    }
    child.on("message", (message) => {
      if (message && message.event === "probe") finish({ ok: true, ...message })
    })
    child.once("error", (error) => finish({ ok: false, error: error.name }))
    child.once("exit", (code) => finish({ ok: false, exitCode: code }))
    const timeout = setTimeout(() => finish({ ok: false, error: "timeout" }), 15_000)
  })
}

app.whenReady().then(async () => {
  for (const [label, flags] of [
    ["default", []],
    ["oldspace1024", ["--max-old-space-size=1024"]],
    ["oldspace4096", ["--max-old-space-size=4096"]],
    ["jsflags-oldspace1024", ["--js-flags=--max-old-space-size=1024"]],
    ["jsflags-oldspace2048", ["--js-flags=--max-old-space-size=2048"]],
    ["jsflags-oldspace6144", ["--js-flags=--max-old-space-size=6144"]],
  ]) {
    console.log(JSON.stringify(await probe(label, flags)))
  }
  app.exit(0)
}).catch((error) => {
  console.error(JSON.stringify({ event: "probe-failure", error: error instanceof Error ? error.name : "unknown" }))
  app.exit(1)
})
