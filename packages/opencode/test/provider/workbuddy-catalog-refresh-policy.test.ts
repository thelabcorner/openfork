import { expect, test } from "bun:test"
import {
  WORKBUDDY_CATALOG_TTL_MS,
  WORKBUDDY_CATALOG_RETRY_MS,
  workBuddyRefreshDecision,
} from "@/provider/workbuddy-catalog-refresh-policy"

test("success TTL has a strict five-minute boundary", () => {
  const at = 1_000_000
  const input = { lastSuccessAt: at, lastSuccessfulRevision: "account-A", currentRevision: "account-A" }
  expect(workBuddyRefreshDecision({ ...input, now: at })).toBe("cached")
  expect(workBuddyRefreshDecision({ ...input, now: at + WORKBUDDY_CATALOG_TTL_MS - 1 })).toBe("cached")
  expect(workBuddyRefreshDecision({ ...input, now: at + WORKBUDDY_CATALOG_TTL_MS })).toBe("revalidate")
})

test("backoff is revision-scoped and expires exactly at its deadline", () => {
  const at = 2_000_000
  const input = {
    lastAttemptRevision: "account-A",
    currentRevision: "account-A",
    retryAfter: at + WORKBUDDY_CATALOG_RETRY_MS,
  }
  expect(workBuddyRefreshDecision({ ...input, now: at })).toBe("retry-after")
  expect(workBuddyRefreshDecision({ ...input, now: at + WORKBUDDY_CATALOG_RETRY_MS - 1 })).toBe("retry-after")
  expect(workBuddyRefreshDecision({ ...input, now: at + WORKBUDDY_CATALOG_RETRY_MS })).toBe("revalidate")
})

test("enrollment or credential revision change bypasses cached success and prior failure backoff", () => {
  expect(workBuddyRefreshDecision({
    now: 2_000_001,
    lastSuccessAt: 2_000_000,
    lastSuccessfulRevision: "account-A",
    lastAttemptRevision: "account-A",
    currentRevision: "account-B",
    retryAfter: 2_030_000,
  })).toBe("revalidate")
})

test("no successful discovery and unchanged login revision cannot defeat backoff", () => {
  expect(workBuddyRefreshDecision({
    now: 3_000_000,
    lastAttemptRevision: "account-A",
    currentRevision: "account-A",
    retryAfter: 3_030_000,
  })).toBe("retry-after")
  expect(workBuddyRefreshDecision({ now: 3_000_000 })).toBe("revalidate")
})
