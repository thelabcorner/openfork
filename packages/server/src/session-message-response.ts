import { Schema } from "effect"
import { HttpServerResponse } from "effect/unstable/http"
import { SessionMessagesResponse } from "@opencode-ai/protocol/groups/message"

type Page = Omit<typeof SessionMessagesResponse.Type, "bytes">
const encode = Schema.encodeSync(SessionMessagesResponse)

/** Encode the authoritative protocol schema once, then serialize its data
 * array once. The byte count is of exactly the data JSON placed on the wire,
 * not of the pre-encoding runtime objects (which can contain DateTime, etc.).
 * Build the envelope directly in its final UTF-8 buffer to avoid a second
 * page-sized string or byte-buffer concatenation. Nothing is sent until all
 * schema encoding and JSON serialization have succeeded. */
export function sessionMessageResponse(page: Page): HttpServerResponse.HttpServerResponse {
  const encoded = encode({ data: page.data, windowed: page.windowed, cursor: page.cursor, bytes: 0 })
  const data = JSON.stringify(encoded.data)
  const bytes = Buffer.byteLength(data)
  const metadata = JSON.stringify({ windowed: encoded.windowed, bytes, cursor: encoded.cursor })
  const prefix = '{"data":'
  const suffix = ',' + metadata.slice(1)
  const body = Buffer.alloc(Buffer.byteLength(prefix) + bytes + Buffer.byteLength(suffix))
  let offset = body.write(prefix)
  offset += body.write(data, offset, bytes)
  offset += body.write(suffix, offset)
  if (offset !== body.length) throw new Error("Session message response byte count mismatch")
  return HttpServerResponse.uint8Array(body, { contentType: "application/json" })
}