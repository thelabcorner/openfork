// Reproducible, non-installing Windows addon ABI and package-copy smoke.
// Runs the *packaged Electron executable* as a Node-only child and invokes
// buildInfo/identity/ownerWindow. No clipboard read/write, no OpenFork startup.
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

if (process.platform !== "win32") throw new Error("Windows-only clipboard packaged ABI smoke")

const here = dirname(fileURLToPath(import.meta.url))
const desktop = resolve(here, "..")
const packageDir = resolve(process.argv[2] ?? join(desktop, "dist", "win-unpacked"))
const exe = join(packageDir, "OpenFork Dev.exe")
const addon = join(packageDir, "resources", "native", "clipboard", "build", "Release", "clipboard_win32.node")
const sourceAddon = join(desktop, "native", "clipboard", "build", "Release", "clipboard_win32.node")
for (const path of [exe, addon, sourceAddon]) {
  if (!existsSync(path)) throw new Error(`Missing packaged clipboard ABI witness: ${path}`)
}
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex")
if (sha256(addon) !== sha256(sourceAddon)) throw new Error("Packaged clipboard addon is stale relative to built native source")

const javascript = [
  `const native=require(${JSON.stringify(addon)});`,
  "const info=native.buildInfo();",
  "const identity=native.identity();",
  "const owner=native.ownerWindow();",
  "const exportsReady=['readiness','currentRevision','readText','replaceText'].every(name=>typeof native[name]==='function');",
  "process.stdout.write(JSON.stringify({addon:info.addon,abi:info.abi,revisionProtocol:info.revisionProtocol,identityOk:identity.ok,ownerReady:owner.ready,ownerKind:owner.kind,exportsReady}));",
].join("")
const run = spawnSync(exe, ["-e", javascript], {
  cwd: packageDir,
  encoding: "utf8",
  timeout: 10_000,
  windowsHide: true,
  env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
})
if (run.error || run.status !== 0) {
  throw new Error(`Packaged Electron could not load the native addon: ${run.error?.message ?? (run.stderr || run.stdout).slice(-1500)}`)
}
const result = JSON.parse(run.stdout.trim())
if (result.addon !== "openfork-clipboard-win32" || result.abi !== "napi" ||
  result.revisionProtocol !== 1 || result.identityOk !== true || result.ownerReady !== true || result.exportsReady !== true) {
  throw new Error(`Packaged clipboard ABI probe returned an invalid contract: ${JSON.stringify(result)}`)
}
console.log(JSON.stringify({
  package: "win-unpacked",
  addonSha256: sha256(addon),
  abi: result.abi,
  revisionProtocol: result.revisionProtocol,
  identityOk: true,
  ownerReady: true,
  exportsReady: true,
  clipboardReadWriteInvoked: false,
  installedRuntimeVerified: false,
}))
