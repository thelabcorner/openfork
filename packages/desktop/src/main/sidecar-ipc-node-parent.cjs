// Disposable, real Node-parent → Node-child IPC regression harness.
// Bun's child_process IPC semantics are not Electron/Node's; run the parent
// under the explicitly verified Node executable and assert the whole lifecycle.
const { fork } = require("node:child_process")
const path = require("node:path")

const child = fork(path.join(__dirname, "sidecar-ipc-fixture.cjs"), [], {
  execPath: process.execPath,
  execArgv: [],
  stdio: ["ignore", "pipe", "pipe", "ipc"],
  serialization: "advanced",
  env: process.env,
})

let received = false
let valid = false
let stdout = ""
let stderr = ""
let settled = false
const timeout = setTimeout(() => {
  if (settled) return
  settled = true
  child.kill()
  console.error("node parent IPC fixture timed out")
  process.exitCode = 1
}, 7_000)

child.stdout?.on("data", (chunk) => { stdout += String(chunk) })
child.stderr?.on("data", (chunk) => { stderr += String(chunk) })
child.once("error", (error) => {
  if (settled) return
  settled = true
  clearTimeout(timeout)
  child.kill()
  console.error("node parent IPC fixture child failure", error.name)
  process.exitCode = 1
})
child.once("message", (message) => {
  received = true
  const value = message?.value
  valid = message?.type === "probe-response" &&
    value?.bigint === 9007199254740993n &&
    Buffer.isBuffer(value?.bytes) &&
    value.bytes.equals(Buffer.from([0, 127, 255])) &&
    value.date instanceof Date &&
    value.date.toISOString() === "2026-11-22T00:00:00.000Z" &&
    value.map instanceof Map &&
    value.map.get("ready") === true
  child.disconnect()
})
child.once("exit", (code) => {
  if (settled) return
  settled = true
  clearTimeout(timeout)
  const clean = received && valid && code === 0 && stdout.includes("parent-disconnected") && stderr.length === 0
  console.log(JSON.stringify({
    validAdvancedIPC: valid,
    received,
    exitCode: code,
    disconnectHandled: stdout.includes("parent-disconnected"),
    stderrEmpty: stderr.length === 0,
  }))
  process.exitCode = clean ? 0 : 1
})
child.send({ type: "probe" }, (error) => {
  if (error && !settled) {
    settled = true
    clearTimeout(timeout)
    child.kill()
    console.error("node parent IPC send failed", error.name)
    process.exitCode = 1
  }
})