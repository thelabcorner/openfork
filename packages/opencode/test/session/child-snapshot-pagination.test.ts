import { describe, expect, test } from "bun:test"
import { paginateChildRows } from "@/session/child-snapshot-pagination"

const rows = Array.from({ length: 63 }, (_, i) => ({
  session: {
    id: "ses_" + String(i).padStart(3, "0"),
    time: { created: 1000 + i, updated: 2000 + i },
  },
}))

describe("child snapshot pagination", () => {
  test("recovers every member beyond the 50-row UI cap in stable creation order", () => {
    const visited: string[] = []
    let cursor: string | undefined
    for (let page = 0; page < 10; page++) {
      const result = paginateChildRows(rows, {
        parentId: "ses_parent",
        groupId: "cohort_A",
        order: "created",
        limit: 17,
        ...(cursor ? { cursor } : {}),
      })
      expect(result.rows.length).toBeLessThanOrEqual(17)
      visited.push(...result.rows.map((row) => row.session.id))
      if (!result.nextCursor) {
        expect(result.truncated).toBe(false)
        break
      }
      expect(result.truncated).toBe(true)
      cursor = result.nextCursor
    }
    expect(visited).toHaveLength(63)
    expect(new Set(visited).size).toBe(63)
    expect(visited).toEqual(rows.map((row) => row.session.id).reverse())
  })

  test("stable order is not affected by active workers updating between pages", () => {
    const copy = rows.slice(0, 8).map((row) => ({
      session: { id: row.session.id, time: { ...row.session.time } },
    }))
    const first = paginateChildRows(copy, { parentId: "ses_parent", order: "created", limit: 2 })
    // A worker not yet listed publishes an update and jumps to the top of the
    // mutable recent view. Its immutable creation key must still be reachable.
    copy[0]!.session.time.updated = 9999999
    const second = paginateChildRows(copy, {
      parentId: "ses_parent", order: "created", limit: 6, cursor: first.nextCursor,
    })
    const combined = [...first.rows, ...second.rows].map((row) => row.session.id)
    expect(new Set(combined).size).toBe(8)
    expect(combined).toEqual(copy.map((row) => row.session.id).reverse())
  })

  test("retains existing newest-updated-first default and tie-break", () => {
    const data = [
      { session: { id: "ses_b", time: { created: 1, updated: 3 } } },
      { session: { id: "ses_a", time: { created: 2, updated: 3 } } },
      { session: { id: "ses_c", time: { created: 3, updated: 2 } } },
    ]
    const one = paginateChildRows(data, { parentId: "ses_parent", limit: 2 })
    expect(one.order).toBe("recent")
    expect(one.rows.map((row) => row.session.id)).toEqual(["ses_b", "ses_a"])
    expect(one.truncated).toBe(true)
    const two = paginateChildRows(data, { parentId: "ses_parent", limit: 2, cursor: one.nextCursor })
    expect(two.rows.map((row) => row.session.id)).toEqual(["ses_c"])
    expect(two.nextCursor).toBeUndefined()
  })

  test("cursor is bound to parent, cohort, and ordering", () => {
    const first = paginateChildRows(rows, { parentId: "ses_1", groupId: "sup:1", limit: 2, order: "created" })
    expect(first.nextCursor).toBeString()
    for (const changed of [
      { parentId: "ses_2", groupId: "sup:1", order: "created" as const },
      { parentId: "ses_1", groupId: "sup:2", order: "created" as const },
      { parentId: "ses_1", groupId: "sup:1", order: "recent" as const },
    ]) {
      expect(() => paginateChildRows(rows, { ...changed, limit: 2, cursor: first.nextCursor })).toThrow(
        "Invalid or out-of-scope children cursor",
      )
    }
    for (const invalid of ["abc", "children-v1:garbage", "children-v1:" + "x".repeat(3000)]) {
      expect(() => paginateChildRows(rows, { parentId: "ses_1", groupId: "sup:1", order: "created", limit: 2, cursor: invalid }))
        .toThrow("Invalid or out-of-scope children cursor")
    }
  })
})
