import { expect, test } from "bun:test"
import type { Session, SessionGroupMember, SessionStatus } from "@opencode-ai/sdk/v2/client"
import type { SessionGroupEntry } from "@/context/session-groups"
import { buildGroupAggregate, previewScopeOf, sameGroupAggregate } from "./group-aggregate"

const member = (id: string, archived = false): SessionGroupMember =>
  ({
    id,
    title: id,
    locked: false,
    origin: "user",
    position: 0,
    timeAdded: 1,
    ...(archived ? { time: { created: 1, updated: 2, archived: 3 } } : {}),
  }) as SessionGroupMember

const group = (id: string, sessions: SessionGroupMember[]): SessionGroupEntry => ({
  id,
  name: `Group ${id}`,
  position: 0,
  kind: "user",
  sessionIds: sessions.map((item) => item.id),
  sessions,
  time: { created: 1, updated: 1 },
})

const session = (id: string, model?: { id: string; providerID: string; modelID: string; variant?: string }, cost = 0): Session =>
  ({
    id,
    title: id,
    cost,
    ...(model ? { model } : {}),
    tokens: { input: 10, output: 2, reasoning: 1, cache: { read: 3, write: 0 } },
  }) as Session

const input = (entry: SessionGroupEntry, rows: Record<string, Session | undefined> = {}) => ({
  group: entry,
  peek: (id: string) => rows[id],
  statuses: {} as Record<string, SessionStatus | undefined>,
  paused: {} as Record<string, boolean | undefined>,
  permissions: {} as Record<string, readonly unknown[] | undefined>,
  questions: {} as Record<string, readonly unknown[] | undefined>,
})

test("group scope is explicit and never inferred from a selected session", () => {
  expect(previewScopeOf({ groupID: "g1", sessionID: "lead" })).toEqual({ kind: "group", id: "g1" })
  expect(previewScopeOf({ sessionID: "s1" })).toEqual({ kind: "session", id: "s1" })
  expect(previewScopeOf({})).toBeUndefined()
  expect(previewScopeOf({ groupID: "", sessionID: "s1" })).toEqual({ kind: "session", id: "s1" })
})

test("membership is deduplicated and archived members remain in the aggregate", () => {
  const source = group("g1", [member("a"), member("a"), member("b", true), member("c")])
  const aggregate = buildGroupAggregate(input(source))
  expect(aggregate.groupID).toBe("g1")
  expect(aggregate.memberCount).toBe(3)
  expect(aggregate.archivedCount).toBe(1)
  expect(aggregate.navigableCount).toBe(2)
  expect(aggregate.coverage).toEqual({ known: 0, total: 3, complete: false })
})

test("lifetime cost and tokens come only from materialized rows and coverage is explicit", () => {
  const source = group("g1", [member("a"), member("b"), member("c")])
  const empty = buildGroupAggregate(input(source))
  expect(empty.cost).toBeUndefined()
  expect(empty.tokens).toBeUndefined()

  const partial = buildGroupAggregate(input(source, { a: session("a", undefined, 1.25) }))
  expect(partial.cost).toBe(1.25)
  expect(partial.tokens?.input).toBe(10)
  expect(partial.coverage).toEqual({ known: 1, total: 3, complete: false })

  const complete = buildGroupAggregate(
    input(source, { a: session("a", undefined, 1), b: session("b", undefined, 2), c: session("c", undefined, 3) }),
  )
  expect(complete.cost).toBe(6)
  expect(complete.coverage).toEqual({ known: 3, total: 3, complete: true })
})

test("allocation distribution is current and distinct from historical spend", () => {
  const source = group("g1", [member("a"), member("b"), member("c")])
  const rows = {
    a: session("a", { id: "anthropic/claude", providerID: "anthropic", modelID: "claude" }, 5),
    b: session("b", { id: "openai/gpt", providerID: "openai", modelID: "gpt", variant: "high" }, 4),
    // This session changed model mid-life; its lifetime cost must stay in the
    // group total and must not be presented as spend on the newest model.
    c: session("c", { id: "openai/gpt", providerID: "openai", modelID: "gpt", variant: "high" }, 3),
  }
  const aggregate = buildGroupAggregate(input(source, rows), )
  expect(aggregate.cost).toBe(12)
  expect(aggregate.allocations.map((item) => [item.key, item.count])).toEqual([
    ["openai:gpt:high", 2],
    ["anthropic:claude:", 1],
  ])
  expect(aggregate.hiddenAllocations).toBe(0)
})

test("peak context is observed telemetry only and never a lifetime usage claim", () => {
  let telemetryCalls = 0
  const source = group("g1", [member("a"), member("b")])
  const aggregate = buildGroupAggregate({
    ...input(source, { a: session("a"), b: session("b") }),
    telemetry: () => {
      telemetryCalls += 1
      return {
        context: {
          model: { providerID: "x", modelID: "y", contextLimit: 100 },
          tokens: { input: 60, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      } as never
    },
  })
  expect(aggregate.peakContextPercent).toBe(60)
  expect(telemetryCalls).toBe(2)
})

test("a large roster stays one bounded pass over sparse maps", () => {
  const sessions = Array.from({ length: 16_000 }, (_, index) => member(`s${index}`))
  const source = group("big", sessions)
  const aggregate = buildGroupAggregate({
    ...input(source, { s0: session("s0") }),
    statuses: { s1: { type: "busy" }, s2: { type: "retry" } } as never,
    paused: { s2: true },
  })
  expect(aggregate.memberCount).toBe(16_000)
  expect(aggregate.summary.running).toBe(1)
  expect(aggregate.coverage.known).toBe(1)
  expect(aggregate.coverage.total).toBe(16_000)
  expect(
    sameGroupAggregate(
      aggregate,
      buildGroupAggregate({ ...input(source, { s0: session("s0") }), statuses: { s1: { type: "busy" }, s3: { type: "busy" } } as never }),
    ),
  ).toBe(false)
})

test("a new authoritative roster snapshot replaces the previous aggregate", () => {
  const before = buildGroupAggregate(input(group("g", [member("a")])))
  const after = buildGroupAggregate(input(group("g", [member("a"), member("b")])))
  expect(after.memberCount).toBe(2)
  expect(sameGroupAggregate(before, after)).toBe(false)
  expect(sameGroupAggregate(before, buildGroupAggregate(input(group("g", [member("a")]))))).toBe(true)
})
