import { expect, test } from "bun:test"
import { createOpencodeClient } from "../src/v2/client"

test("OXP transcript capture controls use the authenticated local transport and JSON PATCH body", async () => {
  const requests: Request[] = []
  const client = createOpencodeClient({
    baseUrl: "http://openfork.test",
    headers: { Authorization: "Basic fixture-token" },
    fetch: async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init)
      requests.push(request.clone())
      const enabled = true
      return Response.json({
        enabled, storedFiles: 2, storedBytes: 128,
        maxFiles: 16_384, maxBytes: 268_435_456, sensitive: true,
      })
    },
  })

  expect((await client.oxpCaptureGet()).data).toMatchObject({ enabled: true, storedFiles: 2 })
  expect((await client.oxpCaptureSet(true)).data).toMatchObject({ enabled: true, maxBytes: 268_435_456 })
  expect(requests).toHaveLength(2)
  expect(requests.map((request) => [request.method, new URL(request.url).pathname])).toEqual([
    ["GET", "/global/oxp/tool-capture"],
    ["PATCH", "/global/oxp/tool-capture"],
  ])
  expect(requests.every((request) => request.headers.get("Authorization") === "Basic fixture-token")).toBe(true)
  expect(requests[1]?.headers.get("Content-Type")).toContain("application/json")
  expect(await requests[1]!.json()).toEqual({ enabled: true })
})
