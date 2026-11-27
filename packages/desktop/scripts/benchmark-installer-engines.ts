#!/usr/bin/env bun
/**
 * Compare *installer-generation engines* against exactly one already-assembled
 * Windows OpenFork payload. This NEVER installs, launches or publishes a setup.
 *
 * Example:
 * bun run packages/desktop/scripts/benchmark-installer-engines.ts \
 *   --input "W:\...\win-unpacked" --out "W:\...\experiments" \
 *   --bach "W:\...\bach.exe" --vpk "W:\...\vpk.exe" \
 *   --engines bach,velopack,nsis
 */
import { createHash, randomUUID } from "node:crypto"
import { createReadStream, existsSync } from "node:fs"
import { mkdir, open, readFile, readdir, stat, writeFile } from "node:fs/promises"
import path from "node:path"

type Engine = "bach" | "velopack" | "nsis"
type Sample = {
  engine: Engine
  seconds: number
  installer: string
  bytes: number
  sha256: string
  validated: string[]
  logs: string[]
}
const desktop = path.resolve(import.meta.dir, "..")
const root = path.resolve(desktop, "../..")
const argv = process.argv.slice(2)
function option(name: string): string | undefined {
  const index = argv.indexOf(name)
  if (index === -1) return
  if (!argv[index + 1] || argv[index + 1]!.startsWith("--")) throw new Error("Missing value for " + name)
  return argv[index + 1]
}
function required(name: string): string {
  const value = option(name)
  if (!value) throw new Error("Pass " + name + " explicitly. Nothing is built without an input.")
  return path.resolve(value)
}
const source = required("--input")
const outputBase = required("--out")
const bach = option("--bach") ? path.resolve(option("--bach")!) : undefined
const vpk = option("--vpk") ? path.resolve(option("--vpk")!) : undefined
const requested = (option("--engines") ?? "bach,velopack,nsis").split(",")
const valid = new Set(["bach", "velopack", "nsis"])
if (requested.some((engine) => !valid.has(engine)) || new Set(requested).size !== requested.length) {
  throw new Error("Use --engines bach,velopack,nsis (any subset; no duplicates)")
}
const engines = requested as Engine[]
const mode = option("--bach-compression") ?? "normal"
if (!["fast", "normal", "best"].includes(mode)) throw new Error("Bach compression must be fast, normal, or best")
const runRoot = path.join(
  outputBase,
  "openfork-installer-bench-" +
    new Date().toISOString().replace(/\D/g, "").slice(0, 14) +
    "-" +
    randomUUID().slice(0, 8),
)

function inside(dir: string, parent: string) {
  const rel = path.relative(parent, dir)
  return rel === "" || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel))
}
if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Windows x64 benchmark only")
if (inside(outputBase, source) || inside(source, outputBase))
  throw new Error("Output and payload directories may not overlap")
if (inside(outputBase, root)) throw new Error("Benchmark outputs must be outside the live OpenFork repository")
if (path.basename(source).toLowerCase() !== "win-unpacked") {
  throw new Error("Input must be an existing Electron Builder win-unpacked directory")
}
const expected = [
  "OpenFork Dev.exe",
  path.join("resources", "app.asar"),
  path.join("resources", "tunnel", "tunnel-client.exe"),
]
for (const file of expected) {
  const location = path.join(source, file)
  if (!existsSync(location)) throw new Error("Incomplete packaged app: " + location)
}
if (engines.includes("bach") && (!bach || !existsSync(bach)))
  throw new Error("--bach must name an existing standalone Bach executable")
if (engines.includes("velopack") && (!vpk || !existsSync(vpk)))
  throw new Error("--vpk must name an existing standalone Velopack executable")

if (argv.includes("--plan")) {
  console.log(
    JSON.stringify(
      {
        dryRun: true,
        source,
        output: runRoot,
        engines,
        compression: mode,
        note: "Only packaging and inspection; no installer execution, registry writes or publishing.",
      },
      null,
      2,
    ),
  )
  process.exit(0)
}

async function hashFile(file: string): Promise<string> {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest("hex")
}
/** Intentionally DO NOT exclude node_modules: packaged .node and JS files matter. */
async function assembledTree(dir: string) {
  const files: string[] = []
  async function visit(current: string): Promise<void> {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const file = path.join(current, entry.name)
      if (entry.isSymbolicLink()) throw new Error("Symlink inside packaged payload; verify explicitly: " + file)
      if (entry.isDirectory()) await visit(file)
      else if (entry.isFile()) files.push(file)
      else throw new Error("Nonregular packaged file: " + file)
    }
  }
  await visit(dir)
  files.sort()
  const digest = createHash("sha256")
  let bytes = 0
  for (const file of files) {
    const info = await stat(file)
    bytes += info.size
    digest.update(path.relative(dir, file).replaceAll("\\", "/").toLowerCase())
    digest.update("\0")
    digest.update(String(info.size))
    digest.update("\0")
    digest.update(await hashFile(file))
    digest.update("\0")
  }
  return { files: files.length, bytes, sha256: digest.digest("hex") }
}
async function execute(
  name: string,
  command: string[],
  cwd: string,
): Promise<{ seconds: number; stdout: string; stderr: string }> {
  const started = performance.now()
  const child = Bun.spawn(command, {
    cwd,
    env: { ...process.env, OPENCODE_CHANNEL: "dev", CSC_IDENTITY_AUTO_DISCOVERY: "false" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const seconds = (performance.now() - started) / 1000
  const logs = path.join(runRoot, "logs")
  await mkdir(logs, { recursive: true })
  await writeFile(path.join(logs, name + ".stdout.log"), stdout)
  await writeFile(path.join(logs, name + ".stderr.log"), stderr)
  console.log(name + ": " + seconds.toFixed(3) + " sec, exit " + exitCode)
  if (exitCode !== 0) throw new Error(name + " failed: " + (stderr || stdout).slice(-2500))
  return { seconds, stdout, stderr }
}
function parsedJSON(value: string) {
  const last = value.trim().split(/\r?\n/).at(-1)
  if (!last) throw new Error("Missing tool result")
  return JSON.parse(last) as Record<string, any>
}
async function sample(engine: Engine, installer: string, seconds: number, validated: string[]): Promise<Sample> {
  const info = await stat(installer)
  if (!info.isFile() || info.size < 30 * 1024 * 1024)
    throw new Error(engine + " created an invalid or undersized installer")
  const file = await open(installer, "r")
  try {
    const buffer = Buffer.alloc(2)
    await file.read(buffer, 0, 2, 0)
    if (buffer.toString("ascii") !== "MZ") throw new Error(engine + " output is not a Windows PE executable")
  } finally {
    await file.close()
  }
  return {
    engine,
    seconds,
    installer,
    bytes: info.size,
    sha256: await hashFile(installer),
    validated,
    logs: ["logs/" + engine + ".stdout.log", "logs/" + engine + ".stderr.log"],
  }
}

await mkdir(runRoot, { recursive: true })
const original = await assembledTree(source)
console.log("Input: " + original.files + " files / " + original.bytes + " bytes / SHA-256 tree " + original.sha256)
const results: Sample[] = []
const id = "OpenFork.Benchmark." + randomUUID().replaceAll("-", "").slice(0, 16)
const note = "DO NOT INSTALL: isolated OpenFork installer engine benchmark only"

for (const engine of engines) {
  const before = await assembledTree(source)
  if (before.sha256 !== original.sha256) throw new Error("Packaged input changed before " + engine + " benchmark")
  if (engine === "bach") {
    const dest = path.join(runRoot, "bach")
    await mkdir(dest, { recursive: true })
    const config = path.join(dest, "bach-benchmark.toml")
    const installer = path.join(dest, "OpenFork-Benchmark-DO-NOT-INSTALL.exe")
    await writeFile(
      config,
      [
        "config_version = 1",
        "[app]",
        'name = "OpenFork Isolated Benchmark"',
        'id = "' + id + '.Bach"',
        'version = "0.0.1"',
        'publisher = "OpenFork benchmark (not for installation)"',
        'description = "' + note + '"',
        'executable = "OpenFork Dev.exe"',
        "[files]",
        'source = "' + source.replaceAll("\\", "/") + '"',
        "[installer]",
        'compression = "' + mode + '"',
        "compression_threads = 4",
        "compression_memory = 1024",
        'output = "' + installer.replaceAll("\\", "/") + '"',
      ].join("\n") + "\n",
    )
    const check = await execute("bach-check", [bach!, "check", "--json", config], desktop)
    const manifest = parsedJSON(check.stdout)
    if (!manifest.ok || manifest.files !== original.files || manifest.size !== original.bytes) {
      throw new Error("Bach source manifest does not match the complete assembled payload")
    }
    const warnings = (manifest.warnings ?? []) as string[]
    if (
      warnings.some(
        (item) =>
          typeof item !== "string" ||
          !item.startsWith("files.source holds ") ||
          !item.includes("rarely belong in an installer"),
      )
    ) {
      throw new Error("Unexpected Bach validation warning: " + JSON.stringify(warnings))
    }
    // Electron's bundled node_modules are intentional: never exclude them to
    // silence a generic installer heuristic.
    const built = await execute("bach", [bach!, "build", config], desktop)
    const verified = await execute("bach-verify", [bach!, "verify", "--json", installer], desktop)
    const verdict = parsedJSON(verified.stdout)
    if (!verdict.ok) throw new Error("Bach archive verifier rejected installer")
    const inspected = await execute("bach-inspect", [bach!, "inspect", "--json", installer], desktop)
    const details = parsedJSON(inspected.stdout)
    if (
      !details.ok ||
      details.files !== original.files ||
      details.size !== original.bytes ||
      details.app_id !== id + ".Bach"
    )
      throw new Error("Bach installer manifest differs from source")
    const record = await sample(engine, installer, built.seconds, [
      "full-file-count",
      "full-byte-count",
      "archive-and-file-sha256",
      "distinct-test-identity",
    ])
    record.logs.push("logs/bach-check.stderr.log", "logs/bach-verify.stdout.log")
    results.push(record)
  } else if (engine === "velopack") {
    const dest = path.join(runRoot, "velopack")
    await mkdir(dest, { recursive: true })
    const built = await execute(
      "velopack",
      [
        vpk!,
        "pack",
        "--packId",
        id + ".Velopack",
        "--packVersion",
        "0.0.1",
        "--packDir",
        source,
        "--mainExe",
        "OpenFork Dev.exe",
        "--packTitle",
        "OpenFork Benchmark DO NOT INSTALL",
        "--outputDir",
        dest,
        "--runtime",
        "win-x64",
        "--noPortable",
        "--skipVeloAppCheck",
        "--delta",
        "None",
      ],
      desktop,
    )
    const installer = path.join(dest, id + ".Velopack-win-Setup.exe")
    const nupkg = path.join(dest, id + ".Velopack-0.0.1-full.nupkg")
    const verified = await execute(
      "velopack-payload-verify",
      [
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-File",
        path.join(desktop, "scripts", "verify-velopack-benchmark.ps1"),
        "-SourceDirectory",
        source,
        "-Package",
        nupkg,
      ],
      desktop,
    )
    const validation = parsedJSON(verified.stdout)
    if (!validation.success || validation.matchedFiles !== original.files || validation.matchedBytes !== original.bytes)
      throw new Error("Velopack package payload is incomplete")
    results.push(
      await sample(engine, installer, built.seconds, [
        "independent-source-sha256-comparisons:" + original.files,
        "distinct-test-identity",
        "velopack-startup-check-intentionally-skipped",
      ]),
    )
  } else {
    const dest = path.join(runRoot, "nsis")
    await mkdir(dest, { recursive: true })
    const built = await execute(
      "nsis",
      [
        "bun",
        "run",
        "--cwd",
        desktop,
        "package:win",
        "--x64",
        "--publish",
        "never",
        "--prepackaged",
        source,
        "-c.compression=store",
        "-c.directories.output=" + dest,
      ],
      root,
    )
    results.push(
      await sample(engine, path.join(dest, "openfork-desktop-win-x64.exe"), built.seconds, [
        "NSIS-compatible-existing-install-format",
        "unchanged-source-payload",
      ]),
    )
  }
  if ((await assembledTree(source)).sha256 !== original.sha256) {
    throw new Error(engine + " modified its supposed read-only input directory")
  }
}
const report = {
  schemaVersion: 1,
  at: new Date().toISOString(),
  platform: "windows-x64",
  input: source,
  inputManifest: original,
  sourceCommit: Bun.spawnSync(["git", "rev-parse", "HEAD"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  })
    .stdout.toString()
    .trim(),
  results,
  warning:
    "Experimental installer packages: NEVER RUN/INSTALL. Benchmarks do not establish installer lifecycle parity.",
}
await writeFile(path.join(runRoot, "BENCHMARK_RESULTS.json"), JSON.stringify(report, null, 2) + "\n")
await writeFile(
  path.join(runRoot, "SHA256SUMS.txt"),
  results.map((item) => item.sha256 + "  " + path.relative(runRoot, item.installer).replaceAll("\\", "/")).join("\n") +
    "\n",
)
console.log("Evidence: " + path.join(runRoot, "BENCHMARK_RESULTS.json"))
console.log(
  results
    .map(
      (item) =>
        item.engine + ": " + item.seconds.toFixed(3) + " sec, " + (item.bytes / 1024 / 1024).toFixed(2) + " MiB",
    )
    .join("\n"),
)
