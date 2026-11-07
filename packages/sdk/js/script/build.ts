#!/usr/bin/env bun
import { fileURLToPath } from "url"
import { readFile, rename, unlink, writeFile } from "node:fs/promises"
import * as prettier from "prettier"

const dir = fileURLToPath(new URL("..", import.meta.url))
process.chdir(dir)

import { $ } from "bun"
import path from "path"

// Windows tooling can map generated source files while this process is alive.
// Replace complete files atomically instead of truncating a mapped destination.
async function writeGenerated(file: string, source: string) {
  const temporary = `${file}.${process.pid}.sdk-build.tmp`
  try {
    await writeFile(temporary, source, "utf8")
    await rename(temporary, file)
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    })
  }
}

import { createClient } from "@hey-api/openapi-ts"
import { PRODUCT_DOCS_URL } from "../../../core/src/brand"

const opencode = path.resolve(dir, "../../opencode")

// Do not rely on shell redirection here. Bun's shell redirection semantics are
// not portable across every supported host (notably Windows), which can leave
// the generator command successful but no openapi.json on disk. Capture the
// canonical producer's stdout and materialize the file ourselves.
const openapi = await $`bun dev generate`.cwd(opencode).text()
await writeGenerated(path.join(dir, "openapi.json"), openapi)

const document = (await Bun.file("./openapi.json").json()) as {
  components?: { schemas?: Record<string, unknown> }
  [key: string]: unknown
}
const schemas = document.components?.schemas

function configPropertyDescription(property: string) {
  const config = schemas?.Config
  if (!config || typeof config !== "object") throw new Error("OpenAPI Config schema is missing")
  const properties = (config as { properties?: Record<string, unknown> }).properties
  const candidate = properties?.[property]
  if (!candidate || typeof candidate !== "object") {
    throw new Error(`OpenAPI Config.${property} schema is missing`)
  }
  const description = (candidate as { description?: unknown }).description
  if (typeof description !== "string" || !description.trim()) {
    throw new Error(`OpenAPI Config.${property} description is missing`)
  }
  return description.trim()
}

async function syncFrozenLegacyDescription(property: string, marker: string, description: string) {
  const path = "./src/gen/types.gen.ts"
  let source = await Bun.file(path).text()
  const markerIndex = source.indexOf(marker)
  if (markerIndex === -1) throw new Error(`Legacy SDK marker changed for ${property}: ${marker}`)
  const commentStart = source.lastIndexOf("  /**", markerIndex)
  const commentEnd = source.indexOf("  */", commentStart)
  if (commentStart === -1 || commentEnd === -1 || commentEnd > markerIndex) {
    throw new Error(`Legacy SDK description block changed for ${property}`)
  }
  const replacement = ["  /**", `   * ${description}`, "   */"].join("\n")
  source = source.slice(0, commentStart) + replacement + source.slice(commentEnd + "  */".length)
  await writeGenerated(path, source)
}
if (schemas) {
  const reachable = new Set<string>()
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(visit)
      return
    }
    if (typeof value !== "object" || value === null) return
    for (const [key, child] of Object.entries(value)) {
      if (key === "$ref" && typeof child === "string" && child.startsWith("#/components/schemas/")) {
        const name = child.slice("#/components/schemas/".length)
        if (reachable.has(name)) continue
        reachable.add(name)
        visit(schemas[name])
      } else {
        visit(child)
      }
    }
  }
  visit({ ...document, components: { ...document.components, schemas: undefined } })
  for (const name of Object.keys(schemas)) {
    if (/^SessionNext\w+1$/.test(name) && !reachable.has(name)) delete schemas[name]
  }
  await writeGenerated("./openapi.json", JSON.stringify(document))
}

await createClient({
  input: "./openapi.json",
  output: {
    path: "./src/v2/gen",
    tsConfigPath: path.join(dir, "tsconfig.json"),
    clean: true,
  },
  plugins: [
    {
      name: "@hey-api/typescript",
      exportFromIndex: false,
    },
    {
      name: "@hey-api/sdk",
      instance: "OpencodeClient",
      exportFromIndex: false,
      auth: false,
      paramsStructure: "flat",
    },
    {
      name: "@hey-api/client-fetch",
      exportFromIndex: false,
      baseUrl: "http://localhost:4096",
    },
  ],
})

// src/gen is the intentionally frozen V1 SDK surface. Regenerating it from the
// unified OpenAPI document would silently migrate that public API toward current/V2.
// Keep its documentation synchronized from the canonical schema without changing
// the frozen method/type surface.
await syncFrozenLegacyDescription(
  "command",
  "  command?: {",
  `Command configuration. See OpenFork documentation at ${PRODUCT_DOCS_URL}`,
)
await syncFrozenLegacyDescription(
  "autoupdate",
  '  autoupdate?: boolean | "notify"',
  configPropertyDescription("autoupdate"),
)
await syncFrozenLegacyDescription(
  "agent",
  "  agent?: {",
  `Agent configuration. See OpenFork documentation at ${PRODUCT_DOCS_URL}`,
)

const generatedTypes = await Bun.file("./src/v2/gen/types.gen.ts").text()
if (/export type SessionNext\w+1 =/.test(generatedTypes)) {
  throw new Error("Session history generated duplicate Session event variants")
}
const historyTypesPatched = generatedTypes.replace(
  /(export type V2SessionHistoryData = \{[\s\S]*?query\?: \{\s*limit\?: )string([;,]\s*after\?: )string/,
  "$1number$2number",
)
if (historyTypesPatched === generatedTypes) {
  throw new Error("Session history numeric query patch did not apply")
}
// Effect's Schema.Finite serializes a hypothetical nonfinite numeric union in
// OpenAPI. Context-ledger revisions are monotonically incremented finite
// integers on the actual wire; keep the generated SDK faithful to that domain
// invariant instead of widening them to "NaN"/"Infinity" strings.
const normalizeLedgerRevision = (source: string, type: string) => {
  const begin = source.indexOf(`export type ${type} = {`)
  const end = source.indexOf(`export type ${type.slice(0, -1)} =`, begin)
  if (begin < 0 || end < 0) throw new Error(`Context ledger generated type missing: ${type}`)
  const body = source.slice(begin, end)
  const revision = /revision:\s*number(?:\s*\|\s*[\'"](?:NaN|Infinity|-Infinity)[\'"])+/g
  if (!revision.test(body)) {
    // Accept a future generator that already emits the correct finite-number
    // contract; only fail if the named revision field disappeared altogether.
    if (/\brevision:\s*number\b/.test(body)) return source
    throw new Error(`Context ledger revision schema changed: ${type}`)
  }
  return source.slice(0, begin) + body.replace(revision, "revision: number") + source.slice(end)
}
const normalizedLedgerPage = normalizeLedgerRevision(historyTypesPatched, "SessionContextLedgerPageResponses")
const normalizedLedgerTypes = normalizeLedgerRevision(normalizedLedgerPage, "SessionContextLedgerTotalsResponses")

// The server accepts legacy "auto" only while decoding persisted route preferences;
// runtime session/model responses are normalized to the canonical three-way union.
// OpenAPI merges the input/output schemas, so narrow the generated client type to
// the canonical wire response instead of teaching UI state to propagate "auto".
function normalizeLegacyRouteIntent(source: string) {
  const begin = source.indexOf("export type ProviderRouteIntent =")
  const end = source.indexOf("\nexport type ", begin + 1)
  if (begin < 0 || end < 0) throw new Error("Generated ProviderRouteIntent type missing")
  const block = source.slice(begin, end)
  const legacy = /\s*\|\s*\{\s*kind:\s*[\'"]auto[\'"];?\s*strategy\?:\s*ProviderRouteIntentStrategy;?\s*\}/
  if (!legacy.test(block)) throw new Error("ProviderRouteIntent legacy arm shape changed")
  return source.slice(0, begin) + block.replace(legacy, "") + source.slice(end)
}

// Effect Schema.Finite guarantees that these projection counters are finite;
// OpenAPI's generic finite encoding represents nonfinite JSON strings too.
// The OXP workload projection never serializes those sentinel values.
function normalizeWorkloadFiniteNumbers(source: string) {
  const begin = source.indexOf("export type OxpWorkloadProfile =")
  const end = source.indexOf("\nexport type ", begin + 1)
  if (begin < 0 || end < 0) throw new Error("Generated OxpWorkloadProfile type missing")
  const block = source.slice(begin, end)
  const finiteUnion = /number(?:\s*\|\s*[\'"](?:NaN|Infinity|-Infinity)[\'"])+/g
  if (!finiteUnion.test(block)) {
    if (block.includes("calls: number")) return source
    throw new Error("OXP workload finite-number schema changed")
  }
  return source.slice(0, begin) + block.replace(finiteUnion, "number") + source.slice(end)
}

const canonicalRouteIntent = normalizeLegacyRouteIntent(normalizedLedgerTypes)
const normalizedWorkload = normalizeWorkloadFiniteNumbers(canonicalRouteIntent)
await writeGenerated("./src/v2/gen/types.gen.ts", normalizedWorkload)

const generatedSdk = await Bun.file("./src/v2/gen/sdk.gen.ts").text()
const historySdkPatched = generatedSdk.replace(
  /(Get session history[\s\S]*?parameters: \{\s*sessionID: string[;,]\s*limit\?: )string([;,]\s*after\?: )string/,
  "$1number$2number",
)
if (historySdkPatched === generatedSdk) {
  throw new Error("Session history numeric SDK patch did not apply")
}
await writeGenerated("./src/v2/gen/sdk.gen.ts", historySdkPatched)

// Patch a @hey-api/openapi-ts codegen bug: SseFn incorrectly passes the
// endpoint's TError into the second generic of ServerSentEventsResult, which
// is the AsyncGenerator's TReturn slot. Iterator return values have nothing
// to do with HTTP errors, and any consumer that calls `.return()` or returns
// from a mock generator gets type-checked against the wrong shape. Drop the
// arg so TReturn defaults to void.
const sseTypesPath = "./src/v2/gen/client/types.gen.ts"
const sseTypesFile = Bun.file(sseTypesPath)
const sseTypesSource = await sseTypesFile.text()
const sseTypesPatched = sseTypesSource.replace(
  "=> Promise<ServerSentEventsResult<TData, TError>>",
  "=> Promise<ServerSentEventsResult<TData>>",
)
// Accept an already-correct generated signature; still reject an unknown shape.
if (sseTypesPatched === sseTypesSource && !sseTypesSource.includes("=> Promise<ServerSentEventsResult<TData>>")) {
  throw new Error(`SseFn patch did not apply; @hey-api/openapi-ts output may have changed (${sseTypesPath})`)
}
await writeGenerated(sseTypesPath, sseTypesPatched)

const patchSseParser = async (path: string, importPath: string) => {
  let source = await Bun.file(path).text()
  const importLine = 'import { createSseParser } from "' + importPath + '"\n'
  if (!source.includes(importLine)) {
    const importMarker = source.match(/import type \{ Config \} from ['"]\.\/types\.gen\.js['"];?\r?\n/)
    if (!importMarker) throw new Error("SSE parser import marker changed (" + path + ")")
    source = source.replace(importMarker[0], importLine + importMarker[0])
  }

  if (!source.includes("const parser = createSseParser()")) {
    // hey-api has emitted both a one-line reader and a prettier-wrapped
    // reader. Anchor on the reader itself so either generated shape gets the
    // same bounded parser and cancellation path.
    const start = source.indexOf("        const reader = response.body")
    const end = source.indexOf("        } finally {", start)
    if (start === -1 || end === -1) throw new Error("SSE parser shape changed (" + path + ")")
    const replacement = [
      "        const reader = response.body.getReader()",
      "        const decoder = new TextDecoder()",
      "",
      "        const parser = createSseParser()",
      "",
      "        const abortHandler = () => {",
      "          try {",
      "            reader.cancel()",
      "          } catch {",
      "            // noop",
      "          }",
      "        }",
      "",
      '        signal.addEventListener("abort", abortHandler)',
      "",
      "        try {",
      "          while (true) {",
      "            const { done, value } = await reader.read()",
      '            for (const frame of parser.push(value ?? "", done)) {',
      "              let data: unknown",
      "              let parsedJson = false",
      "              if (frame.hasData) {",
      '                const rawData = frame.data ?? ""',
      "                try {",
      "                  data = JSON.parse(rawData)",
      "                  parsedJson = true",
      "                } catch {",
      "                  data = rawData",
      "                }",
      "              }",
      "",
      "              if (parsedJson) {",
      "                if (responseValidator) {",
      "                  await responseValidator(data)",
      "                }",
      "",
      "                if (responseTransformer) {",
      "                  data = await responseTransformer(data)",
      "                }",
      "              }",
      "",
      "              if (frame.id !== undefined) lastEventId = frame.id",
      "              if (frame.retry !== undefined) retryDelay = frame.retry",
      "              onSseEvent?.({",
      "                data,",
      "                event: frame.event,",
      "                id: lastEventId,",
      "                retry: retryDelay,",
      "              })",
      "",
      "              if (frame.hasData) {",
      "                yield data as any",
      "              }",
      "            }",
      "            if (done) break",
      "          }",
    ].join("\n")
    source = source.slice(0, start) + replacement + "\n" + source.slice(end)
  }
  // Keep transport hardening in the generator so regeneration cannot silently
  // remove heartbeat-based recovery, jitter or reader cancellation.
  if (!source.includes("const decoder = new TextDecoder()")) {
    source = source.replace(
      /const reader = response\.body[\s\S]{0,240}?\.getReader\(\);?/,
      "const reader = response.body.getReader()\n        const decoder = new TextDecoder()",
    )
  }
  if (!source.includes("const decoder = new TextDecoder()"))
    throw new Error("SSE byte reader patch did not apply: " + path)
  source = source.replace(
    'parser.push(value ?? "", done)',
    "parser.push(decoder.decode(value, { stream: !done }), done)",
  )
  if (!source.includes("let connectedAt = 0")) {
    source = source.replace(/let attempt = 0;?/, "let attempt = 0\n    let connectedAt = 0")
  }
  if (!source.includes("connectedAt = Date.now()\n        const reader")) {
    source = source.replace(
      "const reader = response.body",
      "connectedAt = Date.now()\n        const reader = response.body",
    )
  }
  if (!source.includes("Date.now() - connectedAt >= 30_000")) {
    source = source.replace(
      "if (frame.hasData) {\n                yield",
      [
        "// Any complete frame, including a heartbeat, proves socket liveness.",
        "              if (Date.now() - connectedAt >= 30_000) {",
        "                attempt = 1",
        "                connectedAt = Date.now()",
        "              }",
        "              if (frame.hasData) {",
        "                yield",
      ].join("\n"),
    )
  }
  source = source.replace(
    /await sleep\(backoff(?: \/ 2 \+ Math.random\(\) \* \(backoff \/ 2\))?\)/g,
    "await sleep(Math.random() * backoff)",
  )
  source = source.replace(
    /(if \(Date.now\(\) - connectedAt >= 30_000\) \{\s*)attempt = 0\s*retryDelay = sseDefaultRetryDelay \?\? 3000/,
    "$1attempt = 1",
  )
  source = source.replace(/(?<!await |void )reader.cancel\(\);?/g, "void reader.cancel().catch(() => {})")
  source = source.replace(
    /(?<!await reader.cancel\(\).catch\(\(\) => \{\}\)\n          )reader.releaseLock\(\);?/,
    "await reader.cancel().catch(() => {})\n          reader.releaseLock()",
  )
  await writeGenerated(path, source)
}

await patchSseParser("./src/gen/core/serverSentEvents.gen.ts", "../../sse-parser.js")
await patchSseParser("./src/v2/gen/core/serverSentEvents.gen.ts", "../../../sse-parser.js")

if (process.platform === "win32") {
  for (const directory of ["src/gen", "src/v2"]) {
    for await (const file of new Bun.Glob("**/*.ts").scan({ cwd: path.resolve(directory), absolute: true })) {
      const source = await readFile(file, "utf8")
      const formatted = await prettier.format(source, { ...(await prettier.resolveConfig(file)), filepath: file })
      if (formatted !== source) await writeGenerated(file, formatted)
    }
  }
} else {
  await $`bun prettier --write src/gen`
  await $`bun prettier --write src/v2`
}
await $`rm -rf dist`
await $`bun tsc`
await $`rm openapi.json`
