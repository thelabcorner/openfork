import { expect, test } from "bun:test"
import { createOpencodeClient } from "../src/v2/client"
import type { SessionSupervisionGetResponse } from "../src/v2/gen/types.gen"

test("generated V1 session methods substitute identities before transport", async () => {
  const paths: string[] = []
  const transport = (async (input: RequestInfo | URL) => {
    paths.push(new URL(input instanceof Request ? input.url : String(input)).pathname)
    return new Response("null", { headers: { "content-type": "application/json" } })
  }) as typeof fetch
  const client = createOpencodeClient({ baseUrl: "http://127.0.0.1:4096", fetch: transport })
  await client.global.sessionGet({ sessionID: "ses_path_contract" })
  await client.session.get({ sessionID: "ses_path_contract" })
  await client.session.messages({ sessionID: "ses_path_contract" })
  expect(paths).toEqual([
    "/global/session/ses_path_contract",
    "/session/ses_path_contract",
    "/session/ses_path_contract/message",
  ])
})

test("reviewed task wake sends the exact fence and never resumes a paused session on rejection", async () => {
  const requests: { path: string; method: string; body: unknown }[] = []
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    requests.push({ path: new URL(request.url).pathname, method: request.method, body: await request.json() })
    return new Response(JSON.stringify({ message: "paused" }), { status: 400, headers: { "content-type": "application/json" } })
  }) as typeof fetch
  const client = createOpencodeClient({ baseUrl: "http://127.0.0.1:4096", fetch: transport })
  const fence = { rootMessageID: "msg_review", supervisionID: "csm_review", epoch: 2, expectedRevision: 3 }
  await expect(client.session.wakeReviewedTask({ sessionID: "ses_review", ...fence }, { throwOnError: true })).rejects.toBeDefined()
  expect(requests).toEqual([{ path: "/session/ses_review/wake-reviewed-task", method: "POST", body: fence }])
})

test("supervision status represents absent pair and absent review evidence as null, not false certainty", () => {
  const status: SessionSupervisionGetResponse = {
    workerSessionID: "ses_review", enabled: false, phase: "disabled",
    capabilities: { observe: false, softSteer: false, hardSteer: false, enforce: false, completionReview: false },
    latestDisposition: null, coverage: null, blocked: null, cursor: null, pair: null,
    completion: { state: "not_armed", rootMessageID: null, assistantMessageID: null, decisionID: null,
      correction: "none", allowOneCorrection: false, reason: null, independentTaskProof: false },
  }
  expect(status.pair).toBeNull()
  expect(status.completion?.decisionID).toBeNull()
  expect(status.completion?.independentTaskProof).toBe(false)
})
