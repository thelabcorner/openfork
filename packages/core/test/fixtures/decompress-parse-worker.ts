/**
 * Benchmark-only worker for the decompression clone-vs-parse experiment.
 *
 * This is NOT the production decompression worker. It mirrors the production
 * `decompress-worker.ts` raw-transfer protocol and adds two explicit bench
 * modes:
 *
 * - "raw":    decompress only, transfer raw bytes back (production shape).
 * - "parsed": decompress + JSON.parse in the worker, transfer raw bytes AND
 *             structured-clone the parsed value. This is the design candidate
 *             the production worker comment rejects.
 * - "hold" / "echo-held": hold one parsed value in the worker and return it on
 *             demand, so a clone-only measurement pays one main-thread
 *             structured-clone deserialize, not two.
 *
 * It intentionally imports the same `decodeValueBytesRaw` as the production
 * worker so framing, CRC verification, v4 segmentation and raw ownership stay
 * byte-identical to the real codec.
 */
import { parentPort } from "node:worker_threads"
import { performance } from "node:perf_hooks"
import { decodeValueBytesRaw } from "../../src/database/json-codec"

const port = parentPort
if (!port) throw new Error("decompress-parse-worker must run inside a Worker")

const decoder = new TextDecoder()
let held: unknown

type Request =
  | { id: number; mode: "raw" | "parsed"; bytes: Uint8Array }
  | { id: number; mode: "hold"; value: unknown }
  | { id: number; mode: "echo-held" }

type Response = {
  id: number
  raw?: Uint8Array
  value?: unknown
  decompressMs?: number
  parseMs?: number
  ok?: boolean
}

port.on("message", (msg: Request) => {
  if (msg.mode === "hold") {
    held = msg.value
    port.postMessage({ id: msg.id, ok: true } satisfies Response)
    return
  }
  if (msg.mode === "echo-held") {
    port.postMessage({ id: msg.id, value: held } satisfies Response)
    return
  }
  const decompressStarted = performance.now()
  const raw = decodeValueBytesRaw(msg.bytes)
  const decompressMs = performance.now() - decompressStarted
  if (msg.mode === "raw") {
    port.postMessage({ id: msg.id, raw, decompressMs } satisfies Response, [raw.buffer as ArrayBuffer])
    return
  }
  const parseStarted = performance.now()
  const value = JSON.parse(decoder.decode(raw))
  const parseMs = performance.now() - parseStarted
  port.postMessage({ id: msg.id, raw, value, decompressMs, parseMs } satisfies Response, [
    raw.buffer as ArrayBuffer,
  ])
})
