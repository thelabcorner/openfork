import { createHash, randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, open, readdir, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { sha256File } from "../../../script/build-cache"

/**
 * Bach 0.7.5 is intentionally NOT a drop-in updater for the NSIS installation.
 * This local-only experimental toolchain is pinned to the exact executable
 * previously compiled from usebach/bach@0037105f44afa184daa790ea80a2894b12c22d3c.
 * No fetching or unverified PATH executable fallback is allowed.
 */
export const BACH_VERSION = "0.7.5"
export const BACH_SHA256 = "A8ACB7B7483F586096B20E31BC386F14CA9A6E8B6B026D8C855C66E49A435DFC"
export const BACH_SOURCE_COMMIT = "0037105f44afa184daa790ea80a2894b12c22d3c"

const defaultBach = path.join(
  "W:\\Dev\\OpenForkBuilds\\experiments\\installer-engines-20261117",
  "bach-target",
  "release",
  "bach.exe",
)
const permittedWarning = /^files\.source holds \d+ file\(s\) that rarely belong in an installer\b/

export type FastStage = { label: string; action: "built" | "reused"; ms: number }
export type FastInstallerResult = {
  archive: string
  sha256: string
  bytes: number
  assembledFiles: number
  assembledBytes: number
  packagingSeconds: number
  installerSeconds: number
  verificationSeconds: number
  toolSha256: string
  stage?: string
}

function say(message: string) {
  console.log("[OpenFork Fast Preview] " + message)
}

function parseJSON(output: string): Record<string, any> {
  const lines = output.trim().split(/\r?\n/)
  const line = lines.reverse().find((line) => line.trim().startsWith("{"))
  if (!line) throw new Error("No valid JSON result from Bach")
  return JSON.parse(line)
}

async function run(
  label: string,
  command: string[],
  cwd: string,
  env: Record<string, string>,
): Promise<{ seconds: number; stdout: string; stderr: string }> {
  const started = performance.now()
  const subprocess = Bun.spawn(command, {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  })
  const [out, err, exitCode] = await Promise.all([
    new Response(subprocess.stdout).text(),
    new Response(subprocess.stderr).text(),
    subprocess.exited,
  ])
  if (exitCode !== 0) throw new Error(label + " failed (exit " + exitCode + "): " + (err || out).slice(-2500))
  say(label + " completed in " + ((performance.now() - started) / 1000).toFixed(2) + "s")
  return { seconds: (performance.now() - started) / 1000, stdout: out, stderr: err }
}

export async function validateBachTool(): Promise<{ executable: string; digest: string }> {
  const executable = path.resolve(process.env.OPENFORK_BACH_EXE ?? defaultBach)
  if (!existsSync(executable)) {
    throw new Error(
      "Pinned Bach not found: " +
        executable +
        ". Build Bach 0.7.5 from pinned source, then set OPENFORK_BACH_EXE and OPENFORK_BACH_SHA256.",
    )
  }
  const expected = (process.env.OPENFORK_BACH_SHA256 ?? BACH_SHA256).toUpperCase()
  if (!/^[A-F0-9]{64}$/.test(expected)) throw new Error("OPENFORK_BACH_SHA256 must be a SHA-256 hex digest")
  const digest = (await sha256File(executable)).toUpperCase()
  if (digest !== expected)
    throw new Error(
      "Bach executable checksum mismatch (actual " + digest + "). Refusing to execute an unpinned installer engine.",
    )
  const version = Bun.spawnSync([executable, "--version"], {
    stdout: "pipe",
    stderr: "pipe",
    cwd: path.dirname(executable),
  })
  const output = new TextDecoder().decode(version.stdout).trim()
  if (version.exitCode !== 0 || output !== "bach " + BACH_VERSION) {
    throw new Error("Expected pinned bach " + BACH_VERSION + ", got " + output)
  }
  return { executable, digest }
}

export async function manifest(root: string): Promise<{ files: number; bytes: number; sha256: string }> {
  const files: string[] = []
  async function walk(dir: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) throw new Error("Packaged payload contains a symlink/junction: " + file)
      if (entry.isDirectory()) await walk(file)
      else if (entry.isFile()) files.push(file)
      else throw new Error("Nonregular payload entry: " + file)
    }
  }
  await walk(root)
  files.sort()
  const h = createHash("sha256")
  let bytes = 0
  for (const file of files) {
    const relative = path.relative(root, file).replaceAll("\\", "/").toLowerCase()
    const size = (await stat(file)).size
    bytes += size
    h.update(relative + "\0" + size + "\0" + (await sha256File(file)) + "\0")
  }
  return { files: files.length, bytes, sha256: h.digest("hex") }
}

async function validPE(executable: string) {
  const info = await stat(executable)
  if (!info.isFile() || info.size < 50_000_000) throw new Error("Bach setup is missing or undersized")
  const handle = await open(executable, "r")
  try {
    const magic = Buffer.alloc(2)
    await handle.read(magic, 0, 2, 0)
    if (magic.toString("ascii") !== "MZ") throw new Error("Bach setup does not start with a PE header")
  } finally {
    await handle.close()
  }
  return info.size
}

function toml(value: string): string {
  return JSON.stringify(value)
}

export async function buildBachPreview(input: {
  desktop: string
  root: string
  home: string
  sourceFingerprint: string
  stages: FastStage[]
  env: Record<string, string>
}): Promise<FastInstallerResult> {
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error("Bach fast installer is supported for Windows x64 only")
  }
  if (input.env.OPENCODE_CHANNEL !== "dev" || input.env.GITHUB_ACTIONS === "true") {
    throw new Error("Bach preview is local Dev-only; do not use for releases or CI")
  }

  // Validate executable identity before doing any expensive work. No auto-downloads.
  const bach = await validateBachTool()
  const stage = path.join(input.home, "staging", "bach-preview-" + randomUUID().slice(0, 12))
  const assembled = path.join(stage, "win-unpacked")
  const dest = path.join(stage, "installer")
  await mkdir(dest, { recursive: true })
  const assembly = await run(
    "Electron application assembly",
    [
      "bun",
      "run",
      "--cwd",
      input.desktop,
      "package:win",
      "--dir",
      "--x64",
      "--publish",
      "never",
      "-c.directories.output=" + stage,
    ],
    input.root,
    input.env,
  )
  const required = [
    path.join(assembled, "OpenFork Dev.exe"),
    path.join(assembled, "resources", "app.asar"),
    path.join(assembled, "resources", "openfork-cli.exe"),
    path.join(assembled, "resources", "tunnel", "tunnel-client.exe"),
    path.join(assembled, "resources", "cloudflared", "cloudflared.exe"),
  ]
  for (const file of required) {
    if (!existsSync(file) || (await stat(file)).size === 0) throw new Error("Missing required bundled payload: " + file)
  }
  for (const payload of [
    "openfork-cli.exe",
    path.join("tunnel", "tunnel-client.exe"),
    path.join("cloudflared", "cloudflared.exe"),
  ]) {
    if (
      (await sha256File(path.join(assembled, "resources", payload))) !==
      (await sha256File(path.join(input.desktop, "resources", payload)))
    ) {
      throw new Error("Packaged executable differs from pinned source: " + payload)
    }
  }
  await run(
    "OXP payload and pin verification",
    ["bun", path.join(input.desktop, "scripts", "verify-oxp-package.ts"), stage],
    input.desktop,
    input.env,
  )
  const before = await manifest(assembled)
  say("Assembled " + before.files + " files (" + before.bytes + " bytes); verified SHA-256 tree " + before.sha256)

  // Name and ID are deliberately NOT the existing NSIS application's
  // registry/uninstall identity. No automatic migration, no registry edits.
  // The Electron payload still has the regular Dev user-data identity, so
  // preview installers must be evaluated in an isolated Windows guest.
  const appId = "ai.openfork.desktop.dev.bach.preview"
  const appName = "OpenFork Dev Bach Preview"
  const desktopManifest = (await Bun.file(path.join(input.desktop, "package.json")).json()) as { version: string }
  const timestamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14)
  const version = desktopManifest.version + "-preview." + timestamp
  const config = path.join(stage, "bach.toml")
  const executable = path.join(dest, "OpenFork-Dev-Fast-PREVIEW.exe")
  await writeFile(
    config,
    [
      "config_version = 1",
      "[app]",
      "name = " + toml(appName),
      "id = " + toml(appId),
      "version = " + toml(version),
      'publisher = "OpenFork"',
      'description = "Bach preview. Test only inside an isolated Windows VM. Not an NSIS upgrade."',
      'executable = "OpenFork Dev.exe"',
      "[files]",
      "source = " + toml(assembled.replaceAll("\\", "/")),
      "[installer]",
      'scope = "user"',
      "change_folder = false",
      "open_button = false",
      'compression = "normal"',
      "compression_threads = 4",
      "compression_memory = 1024",
      "output = " + toml(executable.replaceAll("\\", "/")),
    ].join("\n") + "\n",
  )

  const check = parseJSON(
    (await run("Bach input validation", [bach.executable, "check", "--json", config], input.desktop, input.env)).stdout,
  )
  if (!check.ok || check.files !== before.files || check.size !== before.bytes) {
    throw new Error("Bach check does not match the full assembled source")
  }
  const warnings = check.warnings as unknown
  if (!Array.isArray(warnings) || !warnings.every((v) => typeof v === "string" && permittedWarning.test(v))) {
    throw new Error("Unexpected Bach validation warnings; refusing to package: " + JSON.stringify(warnings))
  }
  const packaged = await run("Bach setup generation", [bach.executable, "build", config], input.desktop, input.env)
  const verificationStart = performance.now()
  const verified = parseJSON(
    (
      await run(
        "Bach archive/file SHA-256 verification",
        [bach.executable, "verify", "--json", executable],
        input.desktop,
        input.env,
      )
    ).stdout,
  )
  if (!verified.ok) throw new Error("Bach setup archive integrity verification failed")
  const inspected = parseJSON(
    (
      await run(
        "Bach installer manifest inspection",
        [bach.executable, "inspect", "--json", executable],
        input.desktop,
        input.env,
      )
    ).stdout,
  )
  if (
    !inspected.ok ||
    inspected.app_id !== appId ||
    inspected.files !== before.files ||
    inspected.size !== before.bytes ||
    inspected.executable !== "OpenFork Dev.exe"
  ) {
    throw new Error("Generated Bach manifest does not match OpenFork assembled payload")
  }
  const after = await manifest(assembled)
  if (before.sha256 !== after.sha256 || before.files !== after.files || before.bytes !== after.bytes) {
    throw new Error("Bach packaging modified the assembled source tree")
  }
  const bytes = await validPE(executable)
  const digest = await sha256File(executable)
  const verificationSeconds = (performance.now() - verificationStart) / 1000
  const archiveDir = path.join(
    input.home,
    "installers",
    "bach-preview",
    timestamp + "-" + input.sourceFingerprint.slice(0, 12) + "-" + randomUUID().slice(0, 6),
  )
  await mkdir(archiveDir, { recursive: true })
  const archive = path.join(archiveDir, "OpenFork-Dev-Fast-PREVIEW-win-x64.exe")
  await Bun.write(archive, Bun.file(executable))
  if ((await sha256File(archive)) !== digest) throw new Error("Bach archive copy differs from verified installer")

  const receipt = {
    schemaVersion: 1,
    engine: "bach",
    engineVersion: BACH_VERSION,
    engineCommit: BACH_SOURCE_COMMIT,
    engineSha256: bach.digest,
    status: "build-and-archive-verified; installation/upgrade compatibility NOT certified",
    createdAt: new Date().toISOString(),
    version,
    appId,
    appName,
    gitCommit: Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: input.root, stdout: "pipe" })
      .stdout.toString()
      .trim(),
    sourceFingerprint: input.sourceFingerprint,
    payload: before,
    sha256: digest,
    bytes,
    filename: path.basename(archive),
    assemblySeconds: assembly.seconds,
    packagingSeconds: packaged.seconds,
    verificationSeconds,
    stages: input.stages,
  }
  await writeFile(path.join(archiveDir, "BUILD_PROVENANCE.json"), JSON.stringify(receipt, null, 2) + "\n")
  await writeFile(path.join(archiveDir, "SHA256SUMS.txt"), digest + "  " + path.basename(archive) + "\n")
  await rm(stage, { recursive: true, force: true }).catch((error) => {
    say("Windows file lock prevented staging cleanup; retained " + stage + ": " + String(error))
  })
  return {
    archive,
    sha256: digest,
    bytes,
    assembledFiles: before.files,
    assembledBytes: before.bytes,
    packagingSeconds: packaged.seconds,
    installerSeconds: assembly.seconds,
    verificationSeconds,
    toolSha256: bach.digest,
  }
}
