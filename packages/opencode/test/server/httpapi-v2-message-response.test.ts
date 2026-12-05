import { afterEach, expect } from "bun:test"
import { Effect, Schema } from "effect"
import { SessionMessagesResponse } from "@opencode-ai/protocol/groups/message"
import { TestInstance, disposeAllInstances } from "../fixture/fixture"
import { resetDatabase } from "../fixture/db"
import { testEffectShared } from "../lib/effect"
import { httpApiLayer, requestInDirectory } from "./httpapi-layer"

const it = testEffectShared(httpApiLayer)
const decode = Schema.decodeUnknownSync(SessionMessagesResponse)

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

it.instance("V2 message HTTP response is lossless with exact encoded bytes and stable cursors", () =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const created = yield* requestInDirectory("/api/session", directory, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ location: { directory } }),
    })
    expect(created.status).toBe(200)
    const { data: { id } } = (yield* created.json) as { data: { id: string } }
    const route = `/api/session/${id}/message`
    const read = (query = "") => Effect.gen(function* () {
      const response = yield* requestInDirectory(route + query, directory)
      expect(response.status).toBe(200)
      expect(response.headers["content-type"]).toContain("application/json")
      const text = yield* response.text
      const json = JSON.parse(text)
      expect(json.bytes).toBe(Buffer.byteLength(JSON.stringify(json.data)))
      expect(Number(response.headers["content-length"])).toBe(Buffer.byteLength(text))
      expect(json.windowed).toEqual([])
      decode(json)
      return json as typeof SessionMessagesResponse.Encoded
    })
    const empty = yield* read()
    expect(empty).toEqual({ data: [], windowed: [], bytes: 2, cursor: {} })
    for (const agent of ["plan", "build"]) {
      const changed = yield* requestInDirectory(`/api/session/${id}/agent`, directory, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent }),
      })
      expect(changed.status).toBe(204)
    }
    const all = yield* read()
    expect(all.data.map((message) => message.type === "agent-switched" && message.agent)).toEqual(["build", "plan"])
    expect(all.data.every((message) => typeof message.time.created === "number")).toBe(true)
    const newest = yield* read("?limit=1")
    expect(newest.data).toEqual(all.data.slice(0, 1))
    expect(newest.cursor.next).toBeTruthy()
    const older = yield* read(`?limit=1&cursor=${encodeURIComponent(newest.cursor.next!)}`)
    expect(older.data).toEqual(all.data.slice(1))
    expect(older.cursor.previous).toBeTruthy()
    const previous = yield* read(`?limit=1&cursor=${encodeURIComponent(older.cursor.previous!)}`)
    expect(previous.data).toEqual(newest.data)
    const invalid = yield* requestInDirectory(`${route}?cursor=invalid`, directory)
    expect(invalid.status).toBe(400)
    const conflicting = yield* requestInDirectory(`${route}?order=asc&cursor=${encodeURIComponent(newest.cursor.next!)}`, directory)
    expect(conflicting.status).toBe(400)
    const missing = yield* requestInDirectory("/api/session/ses_missing_message_response/message", directory)
    expect(missing.status).toBe(404)
  }),
  { git: true, config: { formatter: false, lsp: false, share: "disabled" } },
  { timeout: 30_000 },
)