import { expect, test } from "bun:test"
import { DateTime, Effect, Layer, Schema } from "effect"
import { HttpRouter, HttpServer } from "effect/unstable/http"
import { HttpApi, HttpApiBuilder, OpenApi } from "effect/unstable/httpapi"
import { MessageGroup, SessionMessagesResponse } from "@opencode-ai/protocol/groups/message"
import { sessionMessageResponse } from "./session-message-response"

type Page = Parameters<typeof sessionMessageResponse>[0]
const decode = Schema.decodeUnknownSync(SessionMessagesResponse)
const encode = Schema.encodeSync(SessionMessagesResponse)

function fixture(): Page {
  const time = { created: 1796010000000 }
  return decode({ data: [
    { id: "msg_1", type: "system", time, text: "quote: \" slash: \\ newline: \n unicode: é 😀 \ud800" },
    { id: "msg_2", type: "assistant", time: { ...time, completed: time.created + 9 }, agent: "build", model: { id: "test", providerID: "test" }, content: [
      { id: "prt_text", type: "text", text: "long\u0000text" },
      { id: "prt_reasoning", type: "reasoning", text: "reason", time },
      { id: "prt_tool", type: "tool", name: "read", time, state: { status: "completed", input: { path: "a" }, structured: { nested: [null, 0, false, "😀"] }, content: [], result: { text: "complete" } } },
    ], metadata: { nested: { a: [1, null, "é"], b: true } } },
  ], windowed: [], bytes: 0, cursor: { previous: "before", next: "after" } })
}

function verify(page: Page) {
  const reference = encode({ ...page, bytes: 0 })
  const expectedBytes = Buffer.byteLength(JSON.stringify(reference.data))
  const expected = JSON.stringify({ ...reference, bytes: expectedBytes })
  const response = sessionMessageResponse(page)
  expect(response.status).toBe(200)
  expect(response.body._tag).toBe("Uint8Array")
  if (response.body._tag !== "Uint8Array") throw new Error("expected buffered JSON body")
  const body = Buffer.from(response.body.body).toString("utf8")
  expect(response.body.contentType).toBe("application/json")
  expect(response.body.contentLength).toBe(Buffer.byteLength(expected))
  expect(body).toBe(expected)
  expect(decode(JSON.parse(body))).toEqual({ ...page, bytes: expectedBytes })
  return JSON.parse(body)
}

test("wire response matches the authoritative codec including nested tool content and UTF-8", () => {
  const page = fixture()
  const result = verify(page)
  expect(result.data[0].time.created).toBe(1796010000000)
  expect(result.bytes).not.toBe(Buffer.byteLength(JSON.stringify(page.data)))
})

test("empty page and missing cursor remain valid and report exactly two data bytes", () => {
  expect(verify({ data: [], windowed: [], cursor: {} })).toEqual({ data: [], windowed: [], bytes: 2, cursor: {} })
})

test("legacy window markers and optional cursor fields are encoded by the same schema", () => {
  const page = fixture()
  verify({ ...page, windowed: [{ messageID: page.data[0]!.id, omittedContentItems: 1, truncatedStrings: 0 }], cursor: { next: "next" } })
})

test("large messages are complete and serialized without accessing the legacy metric", () => {
  const page = fixture()
  const first = page.data[0]!
  if (first.type !== "system") throw new Error("invalid fixture")
  const large = { ...first, text: 'é😀"\\\n'.repeat(500_000) }
  const input = { ...page, data: [large], get bytes(): number { throw new Error("legacy metric accessed") } }
  const result = sessionMessageResponse(input)
  if (result.body._tag !== "Uint8Array") throw new Error("expected body")
  const parsed = JSON.parse(Buffer.from(result.body.body).toString("utf8"))
  expect(parsed.data[0].text).toBe(large.text)
  expect(parsed.bytes).toBe(Buffer.byteLength(JSON.stringify(parsed.data)))
})

test("invalid schema values and unserializable metadata fail before any response is returned", () => {
  const page = fixture()
  expect(() => sessionMessageResponse({ ...page, cursor: { next: 123 } } as unknown as Page)).toThrow()
  expect(() => sessionMessageResponse({ ...page, data: [{ ...page.data[0], time: { created: "not a date" } }] } as unknown as Page)).toThrow()
  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  expect(() => sessionMessageResponse({ ...page, data: [{ ...page.data[0]!, metadata: cyclic }] })).toThrow()
  expect(DateTime.toEpochMillis(page.data[0]!.time.created)).toBe(1796010000000)
})

test("declared HttpApi success route delivers the pre-encoded body without a second schema walk", async () => {
  const api = HttpApi.make("message-response-test").add(MessageGroup)
  const page = fixture()
  const handlers = HttpApiBuilder.group(api, "server.message", (group) => group.handle(
    "session.messages", () => Effect.sync(() => sessionMessageResponse(page)),
  ))
  const web = HttpRouter.toWebHandler(HttpApiBuilder.layer(api).pipe(
    Layer.provide(handlers), Layer.provide(HttpServer.layerServices),
  ), { disableLogger: true })
  try {
    const response = await web.handler(new Request("http://localhost/api/session/ses_fixture/message"))
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("application/json")
    const text = await response.text()
    const json = JSON.parse(text)
    expect(Number(response.headers.get("content-length"))).toBe(Buffer.byteLength(text))
    expect(json.bytes).toBe(Buffer.byteLength(JSON.stringify(json.data)))
    expect(decode(json)).toEqual({ ...page, bytes: json.bytes })
    // Query decoding remains on the declared endpoint, not a bypass route.
    const invalid = await web.handler(new Request("http://localhost/api/session/ses_fixture/message?limit=201"))
    expect(invalid.status).toBe(400)
    const operation = OpenApi.fromApi(api).paths["/api/session/{sessionID}/message"]?.get
    expect(operation?.description).toContain("UTF-8 byte length of the encoded JSON data array")
  } finally {
    await web.dispose()
  }
})