/**
 * Epoch-3 worker-thread decompressor. Runs the DECOMPRESS half of
 * `decodeValueBytesObject` (frame decode + CRC verify) off the main thread so
 * the read path stays free for other queries while a jumbo payload (or a wide
 * batch of references) decompresses in parallel. The worker imports the SAME
 * `decodeValueBytesRaw` as the sync path, so framing/CRC/codec behavior is
 * identical and byte-exact rehydration holds.
 *
 * The worker sends ONLY the raw bytes (transferred, zero-copy) — the parsed
 * object is built on the main thread via JSON.parse. Structured-cloning a large
 * parsed object across the worker boundary is the dominant cost of a pooled
 * decode (the main thread deserializes it serially), so it is deliberately
 * avoided.
 *
 * Data errors (OCDB frame/CRC/JSON failures) are reported as a structured error
 * response instead of an uncaught throw. An uncaught throw would emit `error`,
 * terminate the worker and make the parent treat one corrupt payload as broken
 * worker infrastructure. Keeping the worker alive preserves the pool for
 * healthy rows while still failing the corrupt row closed.
 *
 * Message in:  { id, bytes }                       — an event_value.bytes frame
 * Message out: { id, raw }                         — raw UTF-8 bytes (transferred)
 *              { id, error: { name, message } }     — fail-closed data error
 */
import { parentPort } from "node:worker_threads"
import { decodeValueBytesRaw } from "./json-codec"

const port = parentPort
if (!port) throw new Error("decompress-worker must run inside a Worker")

type WorkerError = { name: string; message: string }

port.on("message", (msg: { id: number; bytes: Uint8Array }) => {
  try {
    const raw = decodeValueBytesRaw(msg.bytes)
    port.postMessage({ id: msg.id, raw }, [raw.buffer as ArrayBuffer])
  } catch (error) {
    port.postMessage({
      id: msg.id,
      error: {
        name: error instanceof Error ? error.name : "Error",
        message: error instanceof Error ? error.message : String(error),
      } satisfies WorkerError,
    })
  }
})
