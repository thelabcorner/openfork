/**
 * Synchronous paired-host acceptance runner. From packages/core:
 * bun test/database/run-native-http-reader-cancellation.ts <absolute Node 24 executable>
 * Never invoke a Windows GUI electron.exe through a shell whose lifetime
 * may end before Electron starts. This supervisor owns the bundle/profile
 * until BOTH host processes exit, then verifies physical cleanup.
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"

const node = process.argv[2]
assert(node && isAbsolute(node) && statSync(node, { throwIfNoEntry: false })?.isFile(), "Provide an absolute trusted Node 24 executable")
const electron = resolve(import.meta.dir, "../../../desktop/node_modules/electron/dist/electron.exe")
assert(statSync(electron, { throwIfNoEntry: false })?.isFile(), "Repository Electron executable missing")
const root = mkdtempSync(join(tmpdir(), "openfork-native-http-cancel-pair-"))
const sub = (name: string) => { const p = join(root, name); mkdirSync(p); return p }
const allowed = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|OS|LANG|LC_ALL)$/i
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key)))
try {
  const entry = join(root, "fixture.mjs")
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, "native-http-reader-cancellation.ts")],
    target: "node", format: "esm", outdir: root, naming: "fixture.mjs",
  })
  assert(build.success, build.logs.map(log => log.message).join("\n"))
  const hash = () => createHash("sha256").update(readFileSync(entry)).digest("hex")
  const expected = hash()
  console.log(JSON.stringify({ bundleSha256: expected }))
  const nodeProfile = sub("node")
  const profilePath = (name: string) => { const p = join(nodeProfile, name); mkdirSync(p); return p }
  const home = profilePath("home"), temp = profilePath("temp")
  const scenarios = [
    { host: "node", exe: node, argv: [entry], env: { ...baseEnv, HOME: home, USERPROFILE: home, TEMP: temp, TMP: temp,
      APPDATA: profilePath("appdata"), LOCALAPPDATA: profilePath("localappdata"), XDG_DATA_HOME: profilePath("data"),
      XDG_CONFIG_HOME: profilePath("config"), XDG_CACHE_HOME: profilePath("cache"), XDG_STATE_HOME: profilePath("state") } },
    { host: "electron", exe: electron, argv: ["--disable-gpu", join(import.meta.dir, "native-http-reader-cancellation-electron.cjs")],
      env: { ...baseEnv, OPENFORK_NATIVE_CANCEL_ENTRY: entry, OPENFORK_NATIVE_CANCEL_ROOT: sub("electron") } },
  ] as const
  for (const scenario of scenarios) {
    const result = spawnSync(scenario.exe, [...scenario.argv], {
      cwd: root, env: scenario.env, encoding: "utf8", timeout: 45000, maxBuffer: 2 * 1024 * 1024, windowsHide: true,
    })
    if (result.stdout) process.stdout.write(result.stdout)
    if (result.stderr) process.stderr.write(result.stderr)
    assert(!result.error, "Native host could not complete")
    assert.equal(result.status, 0, scenario.host + " did not exit successfully")
    const marker = result.stdout.split(/\r?\n/).find(line => line.startsWith("NATIVE_HTTP_READER_CANCEL_RESULT "))
    assert(marker, "Missing cancellation evidence")
    const evidence = JSON.parse(marker.slice("NATIVE_HTTP_READER_CANCEL_RESULT ".length))
    assert(evidence.passed && evidence.sameSlot && evidence.checkpointReleased && evidence.writerProgress)
    assert.equal(Boolean(evidence.electron), scenario.host === "electron")
    assert.equal(hash(), expected, "Fixture bundle changed during run")
    console.log(JSON.stringify({ host: scenario.host, exitCode: result.status }))
  }
} finally {
  // The Electron main process has exited, so its Chromium profile handles
  // should be closed; never mistake a pre-exit profile removal for a failure
  // of native scanner cancellation.
  rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
}
console.log(JSON.stringify({ cleanup: true, pairedHosts: true }))
