#!/usr/bin/env bun
/**
 * Canonical local Windows Dev installer: bun run installer:dev
 * Every cache entry is content-addressed and output-verified. Release/CI
 * channels retain their independent publication/signing admission paths.
 */
import { createHash, randomUUID } from "node:crypto"
import { buildBachPreview, validateBachTool } from "./build-bach-preview"
import { existsSync } from "node:fs"
import { copyFile, mkdir, open, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import {
  fingerprintInputs,
  outputFilesExist,
  readStamp,
  saveStamp,
  sha256File,
  withBuildLock,
} from "../../../script/build-cache"
import {
  canReuseTarget,
  conservativeBuildGuard,
  electronTargets,
  markBuiltTarget,
  sourceFingerprint,
} from "./electron-incremental"

const desktop = path.resolve(import.meta.dir, "..")
const root = path.resolve(desktop, "../..")
const packages = path.join(root, "packages")
const cacheDir = path.join(root, ".artifacts", "build-cache")
const force = process.argv.includes("--force")
const plan = process.argv.includes("--plan")
const noDownloads = process.argv.includes("--no-downloads")
const exportPreview = process.argv.includes("--export-preview")
const rapid = process.argv.includes("--rapid")
const requestedEngine = process.argv.indexOf("--engine")
const engine = requestedEngine === -1 ? "nsis" : process.argv[requestedEngine + 1]
if (engine !== "nsis" && engine !== "bach") throw new Error("--engine must be nsis or bach")
if (rapid && engine !== "nsis") throw new Error("--rapid supports only the NSIS engine")
if (exportPreview && engine !== "bach") throw new Error("--export-preview is allowed only with --engine bach")
if (exportPreview && noDownloads) throw new Error("Cannot combine --export-preview with --no-downloads")
const home = path.resolve(
  process.env.OPENFORK_INSTALLER_HOME ??
    (existsSync("W:\\Dev")
      ? "W:\\Dev\\OpenForkBuilds"
      : path.join(process.env.LOCALAPPDATA ?? homedir(), "OpenForkBuilds")),
)
const unpacked = path.join(desktop, "out")
const nodeDist = path.join(packages, "opencode", "dist", "node")
const assets = path.join(desktop, "resources")
const archiveRoot = path.join(home, "installers")
const commandEnv: Record<string, string> = {
  ...(process.env as Record<string, string>),
  OPENCODE_CHANNEL: "dev",
  CSC_IDENTITY_AUTO_DISCOVERY: "false",
  ...(force ? { OPENFORK_FORCE_CLI_BUILD: "1", OPENCODE_FORCE_NODE_BUILD: "1" } : {}),
}

type StageResult = { label: string; action: "built" | "reused"; ms: number }
const stages: StageResult[] = []
function say(value: string) {
  console.log("[OpenFork Installer] " + value)
}
async function run(label: string, command: string, args: string[], cwd = root) {
  say(label + ": " + command + " " + args.join(" "))
  const child = Bun.spawn([command, ...args], {
    cwd,
    env: commandEnv,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    windowsHide: true,
  })
  const exit = await child.exited
  if (exit !== 0) throw new Error(label + " failed, exit code " + exit)
}
function git(...args: string[]): string {
  const run = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" })
  return run.exitCode === 0 ? new TextDecoder().decode(run.stdout).trim() : "<unavailable>"
}
async function packagingInputs() {
  return [
    unpacked,
    assets,
    path.join(desktop, "native"),
    // The external Node backend stages a physical native PTY package next to
    // its compiled chunks. Verify its actual installed bytes, not only bun.lock.
    path.join(desktop, "node_modules", "@lydell", "node-pty-win32-x64"),
    path.join(desktop, "package.json"),
    path.join(desktop, "scripts", "build-installer.ts"),
    path.join(desktop, "scripts", "verify-node-sidecar-package.ts"),
    path.join(desktop, "electron-builder.config.ts"),
    path.join(root, "bun.lock"),
    path.join(root, "package.json"),
    path.join(packages, "browser-visual", "THIRD_PARTY_NOTICES.txt"),
  ]
}
async function validInstaller(file: string): Promise<boolean> {
  const info = await stat(file).catch(() => undefined)
  if (!info?.isFile() || info.size < 50 * 1024 * 1024) return false
  const handle = await open(file, "r")
  try {
    const bytes = Buffer.alloc(2)
    await handle.read(bytes, 0, 2, 0)
    return bytes.toString("ascii") === "MZ"
  } finally {
    await handle.close()
  }
}
async function copyVerified(from: string, to: string) {
  await mkdir(path.dirname(to), { recursive: true })
  if (existsSync(to) && (await sha256File(from)) === (await sha256File(to))) return
  const temp = to + "." + randomUUID().slice(0, 8) + ".tmp"
  await copyFile(from, temp)
  if ((await sha256File(from)) !== (await sha256File(temp))) throw new Error("Copied artifact checksum mismatch")
  await rename(temp, to)
}
async function syncDownloads(installer: string, filename: string) {
  if (noDownloads) return
  const downloads = path.join(homedir(), "Downloads")
  if (!existsSync(downloads)) {
    say("Downloads directory unavailable; archive is retained in " + path.dirname(installer))
    return
  }
  const target = path.join(downloads, filename)
  await copyVerified(installer, target)
  say("Downloads: " + target)
}
async function build() {
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error("This workflow builds a local Windows x64 Dev NSIS installer only")
  }
  const required = (await Bun.file(path.join(root, "package.json")).json()) as { packageManager?: string }
  if (required.packageManager && required.packageManager !== "bun@" + Bun.version) {
    throw new Error("Expected pinned " + required.packageManager + ", found Bun " + Bun.version)
  }
  process.env.OPENCODE_CHANNEL = "dev"
  say("Build home: " + home)
  say("Bun " + Bun.version + " / Dev / Windows x64 / engine=" + engine + " / publish disabled")
  if (plan) {
    say("Plan: preflight and stage pinned resources; compile changed CLI and Node sidecar")
    say("Plan: reuse verified Electron bundles when sources are byte-identical")
    say(
      engine === "bach"
        ? "Plan: use pinned Bach 0.7.5; assemble fresh app and independently verify complete archive (isolated preview only)"
        : "Plan: reuse verified NSIS installer or package in unique external staging",
    )
    say(
      engine === "bach" && !exportPreview
        ? "Plan: verify OXP and archive Bach preview outside Downloads; no installation or automatic export"
        : "Plan: verify OXP package, SHA-256, PE header and provenance; archive and copy to Downloads",
    )
    return
  }
  // Reject a missing or altered preview toolchain before costly prebuild.
  // The Bach stage rechecks the exact binary just before using it.
  if (engine === "bach") await validateBachTool()
  const started = performance.now()
  const prebuildStart = performance.now()
  await run("Prebuild", "bun", ["run", "--cwd", desktop, "prebuild"])
  stages.push({
    label: "prebuild and native payload verification",
    action: "built",
    ms: performance.now() - prebuildStart,
  })

  const rendererStart = performance.now()
  // Independent source/dependency fingerprints: editing a backend module does
  // not automatically recompile the renderer, and vice versa.
  const unchanged = new Map<string, boolean>()
  for (const target of electronTargets) unchanged.set(target, !force && (await canReuseTarget(target)))
  const rebuild = electronTargets.filter((target) => !unchanged.get(target))
  if (rebuild.length) {
    const guardBefore = await conservativeBuildGuard(electronTargets)
    commandEnv.OPENFORK_BUILD_TARGETS = rebuild.join(",")
    try {
      // Run electron-vite directly. Bun's "build" lifecycle would run the
      // already-completed native prebuild a second time.
      await run("Electron incremental compilation (" + rebuild.join(", ") + ")", "bun", [
        "run",
        "--cwd",
        desktop,
        "electron-vite",
        "build",
        "--config",
        "electron.vite.incremental.config.ts",
        "--logLevel",
        "warn",
      ])
    } finally {
      delete commandEnv.OPENFORK_BUILD_TARGETS
    }
    if (guardBefore !== (await conservativeBuildGuard(electronTargets))) {
      throw new Error("Electron sources changed during compilation. Refusing a mixed-state installer.")
    }
    for (const target of rebuild) await markBuiltTarget(target)
  }
  for (const target of electronTargets) {
    if (!(await canReuseTarget(target))) {
      throw new Error("Electron " + target + " bundle is stale or corrupt after incremental compilation")
    }
    say("Electron " + target + ": " + (unchanged.get(target) ? "reused verified output" : "rebuilt"))
  }
  const fingerprint = await fingerprintInputs([unpacked], "electron-compiled-output|win32-x64-dev")
  const sourceVersions = await Promise.all(electronTargets.map(sourceFingerprint))
  stages.push({
    label: "Electron incremental compilation",
    action: rebuild.length ? "built" : "reused",
    ms: performance.now() - rendererStart,
  })

  if (engine === "bach") {
    const fast = await buildBachPreview({
      desktop,
      root,
      home,
      sourceFingerprint: fingerprint,
      stages,
      env: commandEnv,
    })
    if (
      fingerprint !== (await fingerprintInputs([unpacked], "electron-compiled-output|win32-x64-dev")) ||
      JSON.stringify(sourceVersions) !== JSON.stringify(await Promise.all(electronTargets.map(sourceFingerprint)))
    ) {
      throw new Error("Workspace sources or compiled output changed during Bach packaging. Refusing a stale installer.")
    }
    if (exportPreview) await syncDownloads(fast.archive, path.basename(fast.archive))
    else say("Bach preview archived outside Downloads. Use --export-preview for an explicit copy.")
    say("BACH PREVIEW BUILT (NOT AN NSIS UPGRADE): " + fast.archive)
    say("SHA-256: " + fast.sha256)
    say("Full payload: " + fast.assembledFiles + " files / " + fast.assembledBytes + " bytes")
    say(
      "Assembly: " +
        fast.installerSeconds.toFixed(2) +
        "s; Bach: " +
        fast.packagingSeconds.toFixed(2) +
        "s; validation: " +
        fast.verificationSeconds.toFixed(2) +
        "s",
    )
    say("Total: " + ((performance.now() - started) / 1000).toFixed(1) + "s")
    say(
      "CAUTION: install the preview only inside an isolated Windows guest. The default NSIS installation is unchanged.",
    )
    return
  }

  const packageStart = performance.now()
  const packageFlags = ["-c.compression=store", ...(rapid ? ["-c.nsis.differentialPackage=false"] : [])]
  const packageCacheMode = rapid ? "store|no-differential|rapid" : "store|differential|compact"
  const packageFingerprintExtra = "NSIS|dev|win32-x64|" + packageCacheMode + "|bun=" + Bun.version
  const packageFingerprint = await fingerprintInputs(await packagingInputs(), packageFingerprintExtra)
  const key = packageFingerprint.slice(0, 20)
  const filename = "OpenFork-Dev-" + (rapid ? "Rapid-" : "") + "win-x64-" + key + ".exe"
  const archive = path.join(archiveRoot, key, filename)
  const archiveStamp = path.join(archiveRoot, key, "installer-cache.json")
  const recordFile = path.join(archiveRoot, key, "BUILD_PROVENANCE.json")
  const archiveInfo = await readStamp(archiveStamp)
  const record = existsSync(recordFile)
    ? await Bun.file(recordFile)
        .json()
        .catch(() => undefined)
    : undefined
  let reused =
    !force &&
    archiveInfo?.fingerprint === packageFingerprint &&
    !!archiveInfo.artifactHash &&
    record?.packagedVerification === "passed" &&
    (await validInstaller(archive)) &&
    (await sha256File(archive)) === archiveInfo.artifactHash
  if (!reused) {
    const stage = path.join(home, "staging", key + "-" + randomUUID().slice(0, 8))
    await mkdir(stage, { recursive: true })
    say("Isolated NSIS staging: " + stage)
    await run("Windows NSIS", "bun", [
      "run",
      "--cwd",
      desktop,
      "package:win",
      "--x64",
      "--publish",
      "never",
      ...packageFlags,
      "-c.directories.output=" + stage,
    ])
    const candidate = path.join(stage, "openfork-desktop-win-x64.exe")
    if (!(await validInstaller(candidate))) throw new Error("NSIS output missing, undersized, or invalid PE executable")
    await run(
      "Packaged OXP verification",
      "bun",
      [path.join(desktop, "scripts", "verify-oxp-package.ts"), stage],
      desktop,
    )
    await run(
      "Packaged external-Node sidecar verification",
      "bun",
      [path.join(desktop, "scripts", "verify-node-sidecar-package.ts"), stage],
      desktop,
    )
    const stagedCli = path.join(stage, "win-unpacked", "resources", "openfork-cli.exe")
    const liveCli = path.join(assets, "openfork-cli.exe")
    if (
      !(await outputFilesExist(stagedCli, liveCli)) ||
      (await sha256File(stagedCli)) !== (await sha256File(liveCli))
    ) {
      throw new Error("Packaged Dev CLI does not match the verified current CLI")
    }
    if (packageFingerprint !== (await fingerprintInputs(await packagingInputs(), packageFingerprintExtra))) {
      throw new Error("Packaging inputs changed during the NSIS build. Refusing an inconsistent installer.")
    }
    await copyVerified(candidate, archive)
    await saveStamp(archiveStamp, {
      revision: 1,
      fingerprint: packageFingerprint,
      artifactHash: await sha256File(archive),
    })
    const provenance = {
      schemaVersion: 1,
      builtAt: new Date().toISOString(),
      channel: "dev",
      platform: "windows-x64",
      format: "nsis",
      compression: "store",
      differentialPackage: !rapid,
      installerStrategy: rapid ? "rapid-uncompressed" : "compact-differential",
      gitCommit: git("rev-parse", "HEAD"),
      workingTreeModified: git("status", "--porcelain").length > 0,
      sourceFingerprint: fingerprint,
      packagingFingerprint: packageFingerprint,
      sha256: await sha256File(archive),
      bytes: (await stat(archive)).size,
      packagedVerification: "passed",
      stages: [
        ...stages,
        { label: "NSIS packaging and OXP verification", action: "built", ms: performance.now() - packageStart },
      ],
    }
    await writeFile(recordFile, JSON.stringify(provenance, null, 2) + "\n")
    await writeFile(path.join(path.dirname(archive), "SHA256SUMS.txt"), provenance.sha256 + "  " + filename + "\n")
    // Stage is no longer required for the installable artifact. Never delete
    // previous build directories or clean the repository's active outputs.
    await rm(stage, { recursive: true, force: true }).catch((error) => {
      say("Staging retained due to Windows file lock: " + String(error))
    })
  } else say("NSIS installer: exact source/output cache hit, packaging skipped")
  stages.push({
    label: "NSIS packaging and OXP verification",
    action: reused ? "reused" : "built",
    ms: performance.now() - packageStart,
  })
  if (
    fingerprint !== (await fingerprintInputs([unpacked], "electron-compiled-output|win32-x64-dev")) ||
    JSON.stringify(sourceVersions) !== JSON.stringify(await Promise.all(electronTargets.map(sourceFingerprint)))
  ) {
    throw new Error("Workspace sources or compiled output changed during packaging. Refusing a stale installer.")
  }
  await syncDownloads(archive, filename)
  say("VERIFIED " + (rapid ? "RAPID NSIS" : "COMPACT NSIS") + " INSTALLER: " + archive)
  if (rapid)
    say(
      "Rapid NSIS stores the payload uncompressed; the EXE is substantially larger. The Dev updater is currently disabled.",
    )
  say("SHA-256: " + (await sha256File(archive)))
  say(
    "Stages: " +
      stages.map((stage) => stage.label + "=" + stage.action + " (" + (stage.ms / 1000).toFixed(1) + "s)").join("; "),
  )
  say("Total: " + ((performance.now() - started) / 1000).toFixed(1) + "s")
}

await withBuildLock(path.join(cacheDir, "installer-dev.lock"), build)
