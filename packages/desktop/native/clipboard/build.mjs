// Builds the Win32 clipboard N-API addon with the repository's real compiler
// (cl.cmd), without node-gyp and without a shell carrying any clipboard payload.
//
// Usage:
//   node ./build.mjs
//   OPENFORK_CL=C:\path\to\cl.cmd node ./build.mjs
//
// Output: build/Release/clipboard_win32.node
// The file is copied to resources/native/clipboard/build/Release/ by electron-builder
// (see electron-builder.config.ts), and loaded lazily by win32-native.ts.

import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))

const fail = (message) => {
  console.error(`[clipboard-native] ${message}`)
  process.exit(1)
}

const version = process.versions.node
const headerCandidates = [
  process.env.OPENFORK_NODE_HEADERS,
  process.env.npm_config_nodedir,
  process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "node-gyp", "Cache", version) : undefined,
  process.env.USERPROFILE ? join(process.env.USERPROFILE, "AppData", "Local", "node-gyp", "Cache", version) : undefined,
].filter(Boolean)

const headers = headerCandidates.find(
  (candidate) => existsSync(join(candidate, "include", "node", "node_api.h")) && existsSync(join(candidate, "x64", "node.lib")),
)
if (!headers) {
  fail(`No Node ${version} headers found. Set OPENFORK_NODE_HEADERS to a node-gyp/NODE_EXE directory.`)
}

const include = join(headers, "include", "node")
const libDir = join(headers, "x64")
const compiler = process.env.OPENFORK_CL ?? "W:\\ToolchainBin\\cl.cmd"
const source = join(here, "src", "clipboard_win32.cc")
const nodeDelayHook = join(here, "src", "win_delay_load_hook.cc")
const outDir = join(here, "build", "Release")
const output = join(outDir, "clipboard_win32.node")

if (!existsSync(source)) fail(`Missing source: ${source}`)
if (!existsSync(nodeDelayHook)) fail(`Missing Node/Electron Windows delay-load hook: ${nodeDelayHook}`)
if (!existsSync(compiler)) {
  fail(`Compiler not found: ${compiler}. Set OPENFORK_CL to cl.cmd or cl.exe with an initialized VS environment.`)
}

mkdirSync(outDir, { recursive: true })

const args = [
  "/nologo",
  "/LD",
  "/EHsc",
  "/O2",
  "/std:c++17",
  "/MD",
  "/DUNICODE",
  "/D_UNICODE",
  `/I${include}`,
  source,
  nodeDelayHook,
  `/Fo${outDir}/`,
  `/Fe:${output}`,
  "/link",
  "/DELAYLOAD:node.exe",
  "delayimp.lib",
  `/LIBPATH:${libDir}`,
  "node.lib",
  "user32.lib",
  "advapi32.lib",
]

console.log(`[clipboard-native] ${compiler}`)
console.log(`[clipboard-native] headers ${include}`)
// cl.cmd is a batch wrapper, so it needs a command shell. Pass one fully
// quoted command string (no payload is ever placed in argv) to avoid Node's
// args+shell deprecation and keep each path quoted as a single token.
const quoteArg = (value) => `"${String(value).replace(/"/g, '""')}"`
const commandLine = [compiler, ...args].map(quoteArg).join(" ")
const result = spawnSync(commandLine, { cwd: here, stdio: "inherit", shell: true })
if (result.error) fail(result.error.message)
if (result.status !== 0) fail(`Compiler exited with ${result.status}`)
if (!existsSync(output) || statSync(output).size === 0) fail(`Expected addon was not produced: ${output}`)
console.log(`[clipboard-native] built ${output}`)
