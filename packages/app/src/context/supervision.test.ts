import { describe, expect, test } from "bun:test"
import type { SessionSupervisionGetResponse } from "@opencode-ai/sdk/v2/client"
import { acceptSupervisionProjection } from "./supervision"

const status = (revision: number, updatedAt = 100, enabled = true) =>
  ({
    workerSessionID: "ses_test",
    enabled,
    phase: enabled ? "observing" : "disabled",
    capabilities: { observe: true, softSteer: true, hardSteer: false, enforce: false, completionReview: false },
    latestDisposition: null,
    blocked: null,
    cursor: null,
    pair: {
      supervisionID: "csm_test",
      workerSessionID: "ses_test",
      epoch: 1,
      enabled,
      revision,
      objectiveRevision: 1,
      auditorSessionID: null,
      createdAt: 50,
      updatedAt,
    },
  }) as unknown as SessionSupervisionGetResponse

describe("supervision projection", () => {
  test("stale revisions and reordered updates cannot regress the shelf", () => {
    expect(acceptSupervisionProjection(undefined, status(1))).toBe(true)
    expect(acceptSupervisionProjection(status(2), status(1))).toBe(false)
    // Identical replay is idempotent, not a regression.
    expect(acceptSupervisionProjection(status(2), status(2))).toBe(true)
    expect(acceptSupervisionProjection(status(2), status(3))).toBe(true)
    expect(acceptSupervisionProjection(null, status(1))).toBe(true)
  })

  test("same-revision replays only advance on newer durable update", () => {
    expect(acceptSupervisionProjection(status(2, 100), status(2, 90))).toBe(false)
    expect(acceptSupervisionProjection(status(2, 100), status(2, 100))).toBe(true)
    expect(acceptSupervisionProjection(status(2, 100), status(2, 150))).toBe(true)
  })

  test("disable then re-enable at a newer revision always advances", () => {
    expect(acceptSupervisionProjection(status(2, 300, false), status(3, 100, true))).toBe(true)
    expect(acceptSupervisionProjection(status(3, 100, true), status(2, 300, false))).toBe(false)
  })
})
