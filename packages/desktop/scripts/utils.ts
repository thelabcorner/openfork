import { $ } from "bun"
import { copyFile, readdir } from "node:fs/promises"
import path from "node:path"
import {
  artifactStamp, fingerprintInputs, outputFilesExist, reusableArtifact,
  saveStamp, sha256File, withBuildLock,
} from "../../../script/build-cache"

export type Channel = "dev" | "beta" | "prod"

export function resolveChannel(): Channel {
  const raw = Bun.env.OPENCODE_CHANNEL
  if (raw === "dev" || raw === "beta" || raw === "prod") return raw
  return "dev"
}
export const RUST_TARGET = Bun.env.RUST_TARGET

/** Only rebuild a native CLI when the relevant source bytes actually change. */
export async function buildLocalCliToResources(): Promise<void> {
  const desktop = path.resolve(import.meta.dir, "..")
  const root = path.resolve(desktop, "../..")
  const packages = path.join(root, "packages")
  const target = `openfork-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`
  const source = path.join(packages, "opencode", "dist", target, "bin", windowsify("openfork"))
  const destination = path.join(desktop, "resources", windowsify("openfork-cli"))
  const versionFile = path.join(desktop, "resources", "openfork-cli.version")
  const cacheHome = path.join(root, ".artifacts", "build-cache")
  const stampFile = path.join(cacheHome, "dev-cli.json")

  // Exact content of all CLI-reachable workspace source families. Excluding
  // app/desktop is safe only because the CLI build explicitly disables embedded
  // Web UI. Unknown workspace packages remain in the conservative allow set.
  const excluded = new Set(["app", "desktop", "mobile"])
  const inputs: string[] = [
    path.join(root, "bun.lock"),
    path.join(root, "package.json"),
    path.join(root, "keep-manifest.json"),
    path.join(root, "script", "build-cache.ts"),
    path.join(desktop, "scripts", "utils.ts"),
    path.join(packages, "opencode", "script"),
  ]
  for (const entry of await readdir(packages, { withFileTypes: true })) {
    if (!entry.isDirectory() || excluded.has(entry.name)) continue
    inputs.push(path.join(packages, entry.name, "package.json"))
    inputs.push(path.join(packages, entry.name, "src"))
  }
  const extras = [
    `cli:${target}`, `bun:${Bun.version}`,
    `channel:${resolveChannel()}`,
    `version:${process.env.OPENCODE_VERSION ?? ""}`,
    "single;skip-install;skip-embed-web-ui",
  ].join("|")
  await withBuildLock(path.join(cacheHome, "dev-cli.lock"), async () => {
    const fingerprint = await fingerprintInputs(inputs, extras)
    const usable = process.env.OPENFORK_FORCE_CLI_BUILD !== "1" &&
      await outputFilesExist(source, destination, versionFile) &&
      await reusableArtifact(stampFile, fingerprint, destination) &&
      (await sha256File(source)) === (await sha256File(destination))
    if (usable) {
      console.log("[desktop:prebuild] Verified unchanged Dev CLI; compiler skipped")
      return
    }
    console.log("[desktop:prebuild] CLI source changed; compiling current OpenFork CLI")
    await $`bun run --cwd ../opencode build --single --skip-install --skip-embed-web-ui`
    if (!await outputFilesExist(source)) throw new Error("Native CLI build produced no executable")
    if (await fingerprintInputs(inputs, extras) !== fingerprint) {
      throw new Error("CLI source changed during compilation. Refusing to cache an inconsistent binary.")
    }
    await copyFile(source, destination)
    await Bun.write(versionFile, `local-${Date.now()}`)
    await saveStamp(stampFile, await artifactStamp(fingerprint, destination))
    console.log(`Copied validated Dev CLI from ${source} to ${destination}`)
  })
}

export function windowsify(value: string) {
  if (value.endsWith(".exe")) return value
  return `${value}${process.platform === "win32" ? ".exe" : ""}`
}
