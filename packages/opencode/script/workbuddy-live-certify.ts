#!/usr/bin/env bun
/**
 * Read-only live WorkBuddy catalog certifier for the locally enrolled accounts.
 *
 * Usage:
 *   bun script/workbuddy-live-certify.ts
 *   bun script/workbuddy-live-certify.ts --all-accounts
 *   bun script/workbuddy-live-certify.ts --all-accounts --generate-free
 *   bun script/workbuddy-live-certify.ts --all-accounts --generate-hy3
 *   bun script/workbuddy-live-certify.ts --all-accounts --generate-million-context
 *
 * No real generation is performed without one explicit generation option.
 * Each option makes one bounded request using a *verified free* model and
 * OpenFork's actual loopback WorkBuddy proxy. Do not log raw upstream responses
 * or any credential, UID, nickname, account path or session ID.
 *
 * This is a manual release gate and MUST NOT run in offline/CI test suites.
 */
import { createHash, randomUUID } from "node:crypto"
import { AccountVault } from "../src/plugin/workbuddy-accounts"
import { discoverWorkBuddyCatalog, WorkBuddyPlugin } from "../src/plugin/workbuddy"

const args = new Set(process.argv.slice(2))
const known = new Set(["--all-accounts", "--generate-free", "--generate-hy3", "--generate-million-context"])
for (const arg of args) {
  if (!known.has(arg)) throw new Error("Unknown option; supported: --all-accounts, --generate-free, --generate-hy3, --generate-million-context")
}
const generationModes = ["--generate-free", "--generate-hy3", "--generate-million-context"].filter((flag) => args.has(flag))
if (generationModes.length > 1) {
  throw new Error("Choose one free generation model per certification invocation")
}
if (generationModes.length > 0 && !args.has("--all-accounts")) {
  throw new Error("Free generation requires --all-accounts to check that every auto-routable account advertises a free rate")
}
const generationModel = args.has("--generate-hy3") ? "hy3" : "hy4free"
const transportModel = args.has("--generate-million-context") ? "hy4free#ctx-1000000" : generationModel

const trustedDomains = new Set(["www.workbuddy.ai", "www.codebuddy.ai", "www.codebuddy.cn", "www.workbuddy.cn"])
const now = Date.now()
const eligible = new AccountVault().list().filter((account) =>
  account.accessToken &&
  trustedDomains.has(account.domain) &&
  (!account.expiresAt || account.expiresAt > now + 60_000),
)
const accounts = args.has("--all-accounts") ? eligible : eligible.slice(0, 1)
if (!accounts.length) {
  console.log(JSON.stringify({
    pass: false, reason: "no-enrolled-unexpired-account", sampled: 0,
  }))
  process.exitCode = 2
} else {
  type Catalog = Awaited<ReturnType<typeof discoverWorkBuddyCatalog>>
  const catalogs: Catalog[] = new Array(accounts.length)
  const latencies = new Array<number>(accounts.length)
  let cursor = 0
  const worker = async () => {
    for (;;) {
      const index = cursor++
      if (index >= accounts.length) return
      const started = Date.now()
      catalogs[index] = await discoverWorkBuddyCatalog(accounts[index]!)
      latencies[index] = Date.now() - started
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, accounts.length) }, worker))
  const fingerprints = new Map<string, number>()
  const counts = new Map<number, number>()
  for (const catalog of catalogs) {
    const ids = [...catalog.keys()].sort()
    const fingerprint = createHash("sha256").update(ids.join("\n")).digest("hex").slice(0, 12)
    fingerprints.set(fingerprint, (fingerprints.get(fingerprint) ?? 0) + 1)
    counts.set(catalog.size, (counts.get(catalog.size) ?? 0) + 1)
  }
  const allFree = catalogs.every((catalog) => catalog.get(generationModel)?.creditsFree === true)
  const successful = catalogs.every((catalog) => catalog.size > 0)
  console.log(JSON.stringify({
    stage: "catalog",
    pass: successful,
    discoveredAccounts: accounts.length,
    enrolledEligibleAccounts: eligible.length,
    countHistogram: Object.fromEntries(counts),
    rosterFingerprintHistogram: Object.fromEntries(fingerprints),
    verifiedFreeModel: generationModel,
    freeModelAvailableForAll: allFree,
    latencyMs: { min: Math.min(...latencies), max: Math.max(...latencies) },
  }))
  if (!successful) process.exitCode = 1

  if (generationModes.length > 0) {
    if (!successful || !allFree) {
      console.log(JSON.stringify({ stage: "generation", pass: false, reason: "free-model-not-verified-for-all-accounts" }))
      process.exitCode = 2
    } else {
      const hooks = await WorkBuddyPlugin({} as never)
      try {
        const info = { id: "workbuddy", name: "WorkBuddy", models: {}, options: {}, env: [] } as never
        const models = await hooks.provider!.discoverModels!(info, {})
        const model = models[transportModel]
        if (!model) throw new Error("live-model-not-materialized")
        const endpoint = new URL(model.api.url)
        if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1") {
          throw new Error("non-loopback-model-transport")
        }
        const bareExpected = new Set(catalogs.flatMap((catalog) => [...catalog.keys()]))
        const modelsEndpoint = `${endpoint.href.replace(/\/$/, "")}/models`
        const listing = await fetch(modelsEndpoint, { signal: AbortSignal.timeout(15_000) })
        const listingData = await listing.json().catch(() => undefined) as
          | { data?: Array<{ id?: unknown }> } | undefined
        const listed = new Set((listingData?.data ?? []).map((row) => row.id).filter((id): id is string => typeof id === "string"))
        const loopbackPass = listing.ok && [...bareExpected].every((id) => listed.has(id))
        const negative = await fetch(`${modelsEndpoint}?account=never-enrolled-account`, {
          signal: AbortSignal.timeout(15_000),
        })
        const pinNegative = negative.status === 404
        console.log(JSON.stringify({
          stage: "loopback-models",
          pass: loopbackPass && pinNegative,
          bareExpected: bareExpected.size,
          modelRows: listed.size,
          invalidAccountFailsClosed: pinNegative,
        }))
        if (!loopbackPass || !pinNegative) throw new Error("live-loopback-models-diverged")
        const response = await fetch(`${endpoint.href.replace(/\/$/, "")}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...model.headers,
            "x-opencode-session": `smoke-${randomUUID()}`,
            "x-opencode-request": `main:smoke-${randomUUID()}`,
          },
          body: JSON.stringify({
            model: transportModel,
            stream: true,
            max_tokens: 256,
            messages: [
              { role: "system", content: "Respond with a single short word." },
              { role: "user", content: "Reply with exactly OK." },
            ],
          }),
          signal: AbortSignal.timeout(45_000),
        })
        // The raw SSE is processed only in memory. It is NEVER printed or
        // persisted, and it cannot be accidentally mistaken for credentials.
        const raw = await response.text()
        let done = false
        let frameCount = 0
        let output = ""
        let finished = false
        let reasoningLength = 0
        const finishReasons = new Set<string>()
        const deltaKeys = new Set<string>()
        for (const line of raw.split(/\r?\n/)) {
          if (!line.startsWith("data:")) continue
          const data = line.slice(5).trim()
          if (data === "[DONE]") { done = true; continue }
          try {
            const parsed = JSON.parse(data)
            frameCount++
            const choice = parsed?.choices?.[0]
            const delta = choice?.delta?.content ?? choice?.message?.content
            if (typeof delta === "string") output += delta
            if (choice?.delta && typeof choice.delta === "object") {
              for (const key of Object.keys(choice.delta)) deltaKeys.add(key)
              if (typeof choice.delta.reasoning_content === "string")
                reasoningLength += choice.delta.reasoning_content.length
            }
            if (typeof choice?.finish_reason === "string") {
              finished = true
              finishReasons.add(choice.finish_reason)
            }
          } catch {
            // A malformed event is not an actual successful model turn.
          }
        }
        const pass = response.ok && done && !!output.trim()
        console.log(JSON.stringify({
          stage: "generation",
          modelID: transportModel,
          pass,
          httpStatus: response.status,
          streaming: response.headers.get("content-type")?.includes("text/event-stream") === true,
          frameCount,
          done,
          finished,
          textLength: output.trim().length,
          exactExpectedAnswer: output.trim() === "OK",
          reasoningLength,
          finishReasons: [...finishReasons],
          deltaKeys: [...deltaKeys].filter((key) => ["content", "reasoning_content", "role", "tool_calls"].includes(key)),
          tokenOrAccountDataPrinted: false,
        }))
        if (!pass) process.exitCode = 1
      } catch (error) {
        const knownError = error instanceof Error && [
          "live-model-not-materialized", "non-loopback-model-transport",
        ].includes(error.message)
          ? error.message : "unexpected-generation-failure"
        console.log(JSON.stringify({ stage: "generation", pass: false, reason: knownError }))
        process.exitCode = 1
      } finally {
        await hooks.dispose?.()
      }
    }
  }
}
