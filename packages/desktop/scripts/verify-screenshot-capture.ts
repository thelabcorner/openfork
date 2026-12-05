import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const electronExe = resolve(import.meta.dir, "../node_modules/electron/dist/electron.exe")
await readFile(electronExe)

const output = await mkdtemp(join(tmpdir(), "openfork-screenshot-harness-"))
const resultPath = join(output, "result.json")
const profile = join(output, "profile")
await mkdir(profile, { recursive: true })

try {
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "./screenshot-capture-harness-main.ts")],
    target: "node",
    format: "cjs",
    minify: false,
    sourcemap: "none",
    external: ["electron"],
  })
  if (!build.success || build.outputs.length !== 1) {
    throw new Error(`Failed to build Electron screenshot harness: ${build.logs.map(String).join("\n")}`)
  }

  const entry = join(output, "screenshot-capture-harness.cjs")
  await writeFile(entry, await build.outputs[0]!.arrayBuffer())
  await writeFile(
    join(output, "package.json"),
    JSON.stringify({ name: "openfork-screenshot-harness", private: true, main: "screenshot-capture-harness.cjs" }),
    "utf8",
  )

  const env = {
    ...process.env,
    OPENCODE_SCREENSHOT_RESULT_PATH: resultPath,
    OPENCODE_SCREENSHOT_PROFILE: profile,
    ELECTRON_DISABLE_SECURITY_WARNINGS: "true",
  }
  delete env.ELECTRON_RUN_AS_NODE

  const child = Bun.spawn([electronExe, output], {
    cwd: output,
    env,
    stdout: "pipe",
    stderr: "pipe",
  })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    void Bun.spawn(["taskkill.exe", "/PID", String(child.pid), "/T", "/F"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    }).exited
  }, 90_000)
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]).finally(() => clearTimeout(timer))

  if (stdout.trim()) process.stdout.write(stdout)
  if (stderr.trim()) process.stderr.write(stderr)

  const progress = await readFile(`${resultPath}.progress`, "utf8").catch(() => "<no-progress>")
  let result: { ok?: unknown; [key: string]: unknown }
  try {
    result = JSON.parse(await readFile(resultPath, "utf8")) as typeof result
  } catch (error) {
    const loaded = await readFile(`${resultPath}.loaded`, "utf8").catch(() => "<entry-not-loaded>")
    throw new Error(
      `Electron screenshot harness produced no result file (exit=${code}, timedOut=${timedOut}, loaded=${loaded}): ` +
        `${String(error)}\nprogress:\n${progress}`,
    )
  }
  if (code !== 0) {
    throw new Error(`Electron screenshot harness exited ${code}: ${JSON.stringify(result)}\nprogress:\n${progress}`)
  }
  if (result.ok !== true) {
    throw new Error(`Electron screenshot harness did not report success: ${JSON.stringify(result)}\nprogress:\n${progress}`)
  }
  const projection = await projectThroughExchange(resultPath)
  if (!stdout.trim()) {
    const printable = { ...result, data: `<${String(result.data).length} base64 chars>`, exchangeProjection: projection }
    process.stdout.write(`${JSON.stringify(printable, null, 2)}\n`)
  }
} catch (error) {
  const progress = await readFile(`${resultPath}.progress`, "utf8").catch(() => "<no-progress>")
  const loaded = await readFile(`${resultPath}.loaded`, "utf8").catch(() => "<entry-not-loaded>")
  throw new Error(`${error instanceof Error ? error.message : String(error)}\nloaded: ${loaded}\nprogress:\n${progress}`)
} finally {
  await rm(output, { recursive: true, force: true }).catch(() => undefined)
}

async function projectThroughExchange(resultPath: string) {
  const opencodeRoot = resolve(import.meta.dir, "../../opencode")
  const code = `
const { Effect } = await import("effect")
const { ExchangeBrowser } = await import("./src/exchange/browser.ts")
const input = JSON.parse(await Bun.file(process.env.OPENFORK_SCREENSHOT_RESULT).text())
const broker = {
  dispatch: () => Effect.succeed({
    ok: true,
    requestId: "live-screenshot",
    elapsedMs: 1,
    result: {
      screenshot: {
        tabId: input.tabId,
        url: "data:text/html;charset=utf-8,screenshot-fixture",
        title: "screenshot fixture",
        mime: input.mime,
        data: input.data,
        width: input.width,
        height: input.height,
        viewport: input.viewport,
        capturedAt: 1,
      },
    },
  }),
}
const result = await Effect.runPromise(ExchangeBrowser.execute(
  { operation: "screenshot", args: { format: "png" } },
  { principalId: "screenshot-harness", broker, revalidate: () => Effect.void },
))
const parsed = JSON.parse(result.output)
const media = result.media?.[0]
const marker = input.data.slice(0, 64)
const checks = {
  mediaCount: result.media?.length === 1,
  mediaMime: media?.mimeType === input.mime,
  mediaData: media?.data === input.data,
  outputWidth: parsed.screenshot?.width === input.width,
  outputHeight: parsed.screenshot?.height === input.height,
  outputNoData: parsed.screenshot !== undefined && !Object.hasOwn(parsed.screenshot, "data"),
  outputNoBase64: !result.output.includes(marker),
  metadataNoBase64: !JSON.stringify(result.metadata).includes(marker),
}
const ok = Object.values(checks).every((value) => value === true)
console.log(JSON.stringify({ ok, ...checks, mediaDataLength: media?.data?.length ?? 0, outputChars: result.output.length }))
if (!ok) process.exit(1)
`
  const child = Bun.spawn([process.execPath, "-e", code], {
    cwd: opencodeRoot,
    env: { ...process.env, OPENFORK_SCREENSHOT_RESULT: resultPath },
    stdout: "pipe",
    stderr: "pipe",
  })
  const timer = setTimeout(() => child.kill(), 30_000)
  const [stdout, stderr, codeExit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]).finally(() => clearTimeout(timer))
  if (stderr.trim()) process.stderr.write(stderr)
  if (codeExit !== 0) throw new Error(`ExchangeBrowser projection failed (exit=${codeExit}): ${stdout}\n${stderr}`)
  const parsed = JSON.parse(stdout.trim()) as { ok?: boolean; [key: string]: unknown }
  if (parsed.ok !== true) throw new Error(`ExchangeBrowser projection checks failed: ${stdout}`)
  return parsed
}
