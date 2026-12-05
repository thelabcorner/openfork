// Invoke with the repository's Electron executable (not ELECTRON_RUN_AS_NODE)
// with the bundle and profile paths supplied by the synchronous supervisor.
const { app, utilityProcess } = require("electron")
const { mkdirSync, statSync, readdirSync } = require("node:fs")
const { isAbsolute, join } = require("node:path")
if (!app || process.versions.node?.split(".")[0] !== "24") throw new Error("Expected actual Electron Node 24 main")
const entry = process.env.OPENFORK_NATIVE_CANCEL_ENTRY
const root = process.env.OPENFORK_NATIVE_CANCEL_ROOT
// A top-level uncaught Electron main error can leave a modal crash dialog
// and an otherwise idle Electron process. Fail explicitly before startup.
if (!entry || !isAbsolute(entry) || !entry.endsWith(".mjs") || !statSync(entry, { throwIfNoEntry: false })?.isFile() ||
    !root || !isAbsolute(root) || !statSync(root, { throwIfNoEntry: false })?.isDirectory() || readdirSync(root).length !== 0) {
  console.error("Native HTTP fixture bundle is missing")
  app.exit(1)
} else {
const dir = name => { const p = join(root, name); mkdirSync(p); return p }
app.setPath("userData", dir("profile"))
app.setPath("sessionData", dir("session"))
const allowed = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|OS)$/i
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key))),
  TEMP: dir("temp"), TMP: join(root, "temp"), HOME: dir("home"), USERPROFILE: join(root, "home"),
  APPDATA: dir("appdata"), LOCALAPPDATA: dir("localappdata"), XDG_DATA_HOME: dir("data"),
  XDG_CACHE_HOME: dir("cache"), XDG_CONFIG_HOME: dir("config"), XDG_STATE_HOME: dir("state") }
app.whenReady().then(async () => {
  let child, exited = false, status = 1, timer
  try {
    child = utilityProcess.fork(entry, [], { cwd: root, env, serviceName: "OpenFork HTTP cancellation fixture", stdio: "pipe" })
    let output = ""
    child.stdout?.on("data", chunk => { output += String(chunk); process.stdout.write(chunk) })
    child.stderr?.on("data", chunk => process.stderr.write(chunk))
    const exit = new Promise(resolve => child.once("exit", code => { exited = true; resolve(code) }))
    const code = await Promise.race([exit, new Promise(resolve => { timer = setTimeout(() => resolve(-1), 30000) })])
    if (code !== 0) throw new Error("Electron utility fixture failed or exceeded deadline: " + code)
    const marker = output.split(/\r?\n/).find(line => line.startsWith("NATIVE_HTTP_READER_CANCEL_RESULT "))
    const result = marker && JSON.parse(marker.slice("NATIVE_HTTP_READER_CANCEL_RESULT ".length))
    if (!result?.passed || result.electron !== process.versions.electron) throw new Error("Missing native Electron utility evidence")
    status = 0
  } catch (error) {
    console.error(error.message)
  } finally {
    clearTimeout(timer)
    if (child && !exited) {
      child.kill()
      for (let i = 0; i < 30 && !exited; i++) await new Promise(resolve => setTimeout(resolve, 100))
    }
    // Chromium still owns profile files until the Electron main exits on
    // Windows. The supervisor waits for this exit before removing its root.
    app.exit(status)
  }
}, () => { app.exit(1) })
}
