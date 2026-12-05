/**
 * Isolated synthetic V2 transport benchmark. Bundle for the supported Node
 * sidecar runtime with `bun build script/bench-session-message-response.ts
 * --target=node --format=esm --outfile=<temporary .mjs>` and execute with
 * Node 24 --expose-gc. No database, providers, listening server or live profile.
 */
import { Schema } from "effect"
import { HttpServerResponse } from "effect/unstable/http"
import { SessionMessagesResponse } from "@opencode-ai/protocol/groups/message"
import { sessionMessageResponse } from "../src/session-message-response"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { setImmediate as yieldTask } from "node:timers/promises"

type Page = Parameters<typeof sessionMessageResponse>[0]
const decode = Schema.decodeUnknownSync(SessionMessagesResponse)
const encode = Schema.encodeSync(SessionMessagesResponse)
const gc = (globalThis as typeof globalThis & { gc?: () => void }).gc
assert(gc, "Run with --expose-gc")

const median = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!
function reference(page: Page) {
  // Former core projection + HTTP success encoding + buffered UTF-8 body.
  const bytes = Buffer.byteLength(JSON.stringify(page.data))
  return HttpServerResponse.text(JSON.stringify(encode({ ...page, bytes })), { contentType: "application/json" })
}

function makePage(count: number, items: number, textLength: number): Page {
  const text = 'é😀"\\\n' + 'x'.repeat(textLength)
  return decode({ data: Array.from({ length: count }, (_, i) => ({
    id: `msg_${i}`, type: "assistant", agent: "build", model: { id: "model", providerID: "test" },
    time: { created: 1796010000000 + i, completed: 1796010000010 + i },
    content: Array.from({ length: items }, (_, j) => ({ type: "text", id: `prt_${i}_${j}`, text })),
  })), windowed: [], bytes: 0, cursor: { previous: "before", next: "after" } })
}

async function sample(page: Page, fn: (page: Page) => HttpServerResponse.HttpServerResponse) {
  gc!()
  await yieldTask()
  const before = process.memoryUsage()
  const started = performance.now()
  const response = fn(page)
  const elapsedMs = performance.now() - started
  const after = process.memoryUsage()
  assert(response.body._tag === "Uint8Array")
  // Compare canonical content excluding the intentionally corrected metric,
  // outside the timed region, and retain only scalar evidence.
  const parsed = JSON.parse(Buffer.from(response.body.body).toString("utf8"))
  const dataBytes = Buffer.byteLength(JSON.stringify(parsed.data))
  const reportedBytes = parsed.bytes
  delete parsed.bytes
  const digest = createHash("sha256").update(JSON.stringify(parsed)).digest("hex")
  return { elapsedMs, heapDelta: after.heapUsed - before.heapUsed, rssDelta: after.rss - before.rss,
    arrayBufferDelta: after.arrayBuffers - before.arrayBuffers, reportedBytes, dataBytes, digest }
}

for (const [name, count, items, textLength] of [
  ["small", 20, 10, 256], ["wide", 50, 48, 4096], ["many-parts", 1, 10_000, 1024], ["large-string", 1, 1, 16 * 1024 * 1024],
] as const) {
  const page = makePage(count, items, textLength)
  const old: Awaited<ReturnType<typeof sample>>[] = []
  const next: typeof old = []
  // Warm both codec paths before measuring alternating order.
  await sample(page, reference)
  await sample(page, sessionMessageResponse)
  for (let i = 0; i < 5; i++) {
    if (i % 2 === 0) { old.push(await sample(page, reference)); next.push(await sample(page, sessionMessageResponse)) }
    else { next.push(await sample(page, sessionMessageResponse)); old.push(await sample(page, reference)) }
  }
  assert([...old, ...next].every((s) => s.digest === old[0]!.digest), "wire content changed")
  assert(next.every((s) => s.reportedBytes === s.dataBytes), "incorrect wire byte metric")
  const summarize = (samples: typeof old) => ({ medianMs: median(samples.map((s) => s.elapsedMs)),
    medianHeapDelta: median(samples.map((s) => s.heapDelta)), medianRssDelta: median(samples.map((s) => s.rssDelta)),
    medianArrayBufferDelta: median(samples.map((s) => s.arrayBufferDelta)), reportedBytes: samples[0]!.reportedBytes })
  console.log(JSON.stringify({ node: process.version, name, count, items, textLength, contentParity: true,
    dataBytes: next[0]!.dataBytes, old: summarize(old), next: summarize(next) }))
}