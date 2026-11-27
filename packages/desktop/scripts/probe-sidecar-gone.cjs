// Isolated Electron utility-process termination ordering probe.
// No OpenFork server, database, renderer, client or credentials.
const { app, utilityProcess } = require("electron")
const path = require("node:path")
const fs = require("node:fs")
const os = require("node:os")
if (!app?.whenReady) throw new Error("Electron API unavailable; unset ELECTRON_RUN_AS_NODE")
app.setPath("userData", fs.mkdtempSync(path.join(os.tmpdir(), "openfork-termination-probe-")))

app.whenReady().then(async () => {
  const serviceName = "openfork-termination-probe"
  const child = utilityProcess.fork(
    path.join(__dirname, "probe-sidecar-heap-child.cjs"),
    [],
    { serviceName, stdio: "pipe" },
  )
  const seen = []
  const record = (event, detail) => {
    seen.push({ event, ...detail })
  }
  let ended = false
  const onGone = (_event, detail) => {
    record("child-process-gone", {
      type: detail.type,
      reason: detail.reason,
      exitCode: detail.exitCode,
      serviceName: detail.serviceName ?? null,
      name: detail.name ?? null,
    })
  }
  app.on("child-process-gone", onGone)
  child.on("message", (message) => {
    if (message?.event !== "probe" || ended) return
    record("utility-ready", { expectedServiceName: serviceName })
    child.kill()
  })
  child.once("exit", (code) => {
    record("utility-exit", { code })
    ended = true
  })
  child.once("error", (error) => {
    record("utility-error", { name: error.name })
    ended = true
  })
  await new Promise((resolve) => setTimeout(resolve, 1800))
  app.off("child-process-gone", onGone)
  console.log(JSON.stringify({ probe: "isolated-electron-utility-termination", seen }))
  app.exit(0)
}).catch((error) => {
  console.error(JSON.stringify({ probe: "failure", name: error instanceof Error ? error.name : "unknown" }))
  app.exit(1)
})
