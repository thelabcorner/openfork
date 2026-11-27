import { describe, expect, test } from "bun:test"
import { BackgroundList, type Row } from "../../src/background/list"
import { BackgroundJob } from "../../src/background/job"

const query: BackgroundList.Query = {
  scope: "project",
  status: "operational",
  kind: "all",
  sessionID: "ses_test",
  limit: 20,
}

const row = (id: string, status: string, startedAt: number): Row => ({
  id,
  status,
  kind: "shell",
  command: `echo ${id}`,
  startedAt,
  completedAt: status === "running" ? undefined : startedAt,
})

describe("BackgroundList", () => {
  test("prioritizes active jobs without materializing historical output", () => {
    const candidates = Array.from({ length: 10_000 }, (_, index) => row(`job_old_${index}`, "completed", index))
    candidates.push(row("job_active", "running", 1))
    const projected = BackgroundList.projectList({ candidates, total: candidates.length, offset: 0, query, limit: query.limit })

    expect(projected.rows[0]?.id).toBe("job_active")
    expect(projected.rows.length).toBeLessThanOrEqual(query.limit)
    expect(projected.metadata.total).toBe(10_001)
    expect(projected.metadata.omitted).toBe(10_001 - projected.rows.length)
    expect(projected.metadata.hasMore).toBe(true)
    expect(projected.metadata.nextCursor).toBeDefined()
    expect(Buffer.byteLength(projected.output, "utf8")).toBeLessThanOrEqual(BackgroundList.LIST_TEXT_BYTES)
    expect(Buffer.byteLength(JSON.stringify(projected.metadata), "utf8")).toBeLessThanOrEqual(BackgroundList.LIST_METADATA_BYTES)
  })

  test("uses deterministic newest-first and id tie breaks", () => {
    const projected = BackgroundList.projectList({
      candidates: [row("job_b", "completed", 10), row("job_a", "completed", 10), row("job_c", "running", 1)],
      total: 3,
      offset: 0,
      query,
    })
    expect(projected.rows.map((item) => item.id)).toEqual(["job_c", "job_a", "job_b"])
  })

  test("bounds huge Unicode commands and descriptions in text and metadata", () => {
    const projected = BackgroundList.projectList({
      candidates: Array.from({ length: 50 }, (_, index) => ({
        ...row(`job_${index}`, "running", index),
        command: "☃".repeat(20_000),
        description: "漢".repeat(20_000),
        logPath: "x".repeat(20_000),
      })),
      total: 50,
      offset: 0,
      query: { ...query, limit: 50 },
    })
    expect(projected.rows.length).toBeGreaterThan(0)
    expect(Buffer.byteLength(projected.output, "utf8")).toBeLessThanOrEqual(BackgroundList.LIST_TEXT_BYTES)
    expect(Buffer.byteLength(JSON.stringify(projected.metadata), "utf8")).toBeLessThanOrEqual(BackgroundList.LIST_METADATA_BYTES)
    expect(projected.output).not.toContain("\uFFFD")
  })

  test("normalizes execution and delivery session ownership without conflating them", () => {
    const info: BackgroundJob.Info = {
      id: "job_owner",
      type: "shell",
      status: "running",
      started_at: 1,
      metadata: { sessionID: "ses_worker", delivery: { ownerSessionID: "ses_launcher" } },
    }
    expect(BackgroundList.matchesSession(info, "ses_worker")).toBe(true)
    expect(BackgroundList.matchesSession(info, "ses_launcher")).toBe(true)
    expect(BackgroundList.matchesSession(info, "ses_other")).toBe(false)
  })

  test("distinguishes terminal evidence from unattached active artifacts", () => {
    expect(BackgroundList.rowFromArtifact({ id: "job_unknown", state: "active" })?.status).toBe("unknown")
    expect(BackgroundList.rowFromArtifact({ id: "job_done", state: "completed", terminalAt: 5 })?.status).toBe("completed")
    expect(BackgroundList.rowFromArtifact({ id: "job_deleting", state: "deleting" })).toBeUndefined()
  })

  test("rejects malformed and mismatched cursors", () => {
    expect(() => BackgroundList.decodeCursor("not-a-cursor", query)).toThrow("Invalid background list cursor")
    const cursor = BackgroundList.encodeCursor(query, 20)
    expect(() => BackgroundList.decodeCursor(cursor, { ...query, kind: "monitor" })).toThrow("Invalid background list cursor")
    expect(BackgroundList.decodeCursor(cursor, query)).toEqual({ offset: 20 })
  })

  test("global continuation advances by source key without sorting away pagination order", () => {
    const first = BackgroundList.projectList({
      candidates: [row("job_a", "unknown", 1), row("job_b", "unknown", 2)].map((item) => ({ ...item, sourceKey: item.id })),
      total: null,
      offset: 0,
      query: { ...query, scope: "global", status: "unknown", limit: 1 },
      sourceHasMore: true,
      sort: false,
      limit: 1,
    })
    expect(first.rows.map((item) => item.id)).toEqual(["job_a"])
    expect(first.nextSourceKey).toBe("job_a")
    expect(BackgroundList.decodeCursor(first.metadata.nextCursor, { ...query, scope: "global", status: "unknown", limit: 1 })).toEqual({
      offset: 0,
      key: "job_a",
    })
  })
})
