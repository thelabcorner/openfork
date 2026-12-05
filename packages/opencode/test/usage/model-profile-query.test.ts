import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { sql } from "drizzle-orm"
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core"
import { UsageClassification } from "@opencode-ai/core/usage/classification"
import { modelProfileRowsQuery } from "../../src/usage/model-profile-query"

type Row = {
  provider_id: string
  model_id: string
  cost_samples: number
  cost_sum: number | null
  cache_samples: number
  input_tokens: number
  cache_read_tokens: number
}

const dialect = new SQLiteSyncDialect()

// The exact pre-Phase-8 SQL is intentionally retained as the independent
// reference, including ROW_NUMBER's tie-break and maintenance semantics.
const originalQuery = () => sql`
  WITH recent AS (
    SELECT
      provider_id, model_id, cost_usd, input_tokens, cache_read_tokens,
      ROW_NUMBER() OVER (
        PARTITION BY provider_id, model_id
        ORDER BY completed_at DESC, message_id DESC
      ) AS sample_rank
    FROM usage_record
    WHERE COALESCE(mode, '') <> ${UsageClassification.MAINTENANCE_MODE}
  )
  SELECT
    provider_id,
    model_id,
    SUM(CASE WHEN cost_usd > 0 THEN 1 ELSE 0 END) AS cost_samples,
    SUM(CASE WHEN cost_usd > 0 THEN cost_usd ELSE 0 END) AS cost_sum,
    SUM(CASE WHEN input_tokens > 0 OR cache_read_tokens > 0 THEN 1 ELSE 0 END) AS cache_samples,
    SUM(input_tokens) AS input_tokens,
    SUM(cache_read_tokens) AS cache_read_tokens
  FROM recent
  WHERE sample_rank <= 200
  GROUP BY provider_id, model_id
`

function fixture() {
  // Mirrors the real durable schema's NOT NULL key, nullable mode/cost,
  // primary-key message_id, and existing compound index. No migration.
  const db = new Database(":memory:")
  db.exec(`
    CREATE TABLE usage_record (
      message_id TEXT PRIMARY KEY, provider_id TEXT NOT NULL,
      model_id TEXT NOT NULL, completed_at INTEGER NOT NULL,
      mode TEXT, cost_usd REAL, input_tokens INTEGER NOT NULL,
      cache_read_tokens INTEGER NOT NULL
    );
    CREATE INDEX usage_record_model_completed_idx ON usage_record(
      provider_id, model_id, completed_at
    );
  `)
  const add = db.prepare(`
    INSERT INTO usage_record
    (message_id,provider_id,model_id,completed_at,mode,cost_usd,input_tokens,cache_read_tokens)
    VALUES (?,?,?,?,?,?,?,?)
  `)
  const insert = db.transaction((rows: Array<readonly [string, string, string, number, string | null, number | null, number, number]>) => {
    for (const row of rows) add.run(...row)
  })
  const query = (statement: ReturnType<typeof modelProfileRowsQuery>): Row[] => {
    const compiled = dialect.sqlToQuery(statement)
    // Both the reference and optimized queries bind only the fixed
    // maintenance-mode string; Bun's .all() intentionally rejects unknown[].
    return db.prepare(compiled.sql).all(...(compiled.params as string[])) as Row[]
  }
  return { db, insert, query }
}

function equivalent(before: Row[], after: Row[]) {
  const key = (row: Row) => JSON.stringify([row.provider_id, row.model_id])
  const expected = new Map(before.map((row) => [key(row), row]))
  const actual = new Map(after.map((row) => [key(row), row]))
  expect(actual.size).toBe(expected.size)
  expect([...actual.keys()].sort()).toEqual([...expected.keys()].sort())
  for (const [model, left] of expected) {
    const right = actual.get(model)!
    expect(right.cost_samples).toBe(left.cost_samples)
    expect(right.cache_samples).toBe(left.cache_samples)
    expect(right.input_tokens).toBe(left.input_tokens)
    expect(right.cache_read_tokens).toBe(left.cache_read_tokens)
    if (left.cost_sum === null) expect(right.cost_sum).toBeNull()
    else expect(right.cost_sum ?? 0).toBeCloseTo(left.cost_sum, 8)
  }
}

describe("bounded model-profile query", () => {
  test("preserves original top-200 semantics under timestamp ties, maintenance and null costs", () => {
    const f = fixture()
    try {
      const rows: Array<readonly [string, string, string, number, string | null, number | null, number, number]> = []
      for (let i = 0; i < 1200; i++) {
        // Tie the last several dozen rows around the top-200 boundary.
        rows.push([
          `msg_model_a_${String(i).padStart(5, "0")}`, "provider-0", "model-A",
          1700000000000 + Math.floor(i / 40),
          i % 19 === 0 ? UsageClassification.MAINTENANCE_MODE : i % 11 === 0 ? "foreground" : null,
          i % 17 === 0 ? null : i % 7 === 0 ? 0 : i % 31 / 100,
          i % 31, i % 13,
        ])
      }
      for (let i = 0; i < 350; i++) {
        rows.push([
          `msg_model_b_${String(i).padStart(5, "0")}`, "provider-0", "model-B",
          1700000000000 + i * 11,
          i > 345 ? UsageClassification.MAINTENANCE_MODE : null,
          i % 2 === 0 ? null : 0,
          i % 29, i % 11,
        ])
      }
      for (let i = 0; i < 310; i++) {
        rows.push([
          `msg_maintenance_only_${String(i).padStart(5, "0")}`, "provider-1", "maintenance-only",
          1700000000000 + i,
          UsageClassification.MAINTENANCE_MODE, 1, 100, 200,
        ])
      }
      rows.push(["msg_empty_cost", "provider-2", "single", 1, null, null, 0, 0])
      // Reverse order from recency to prove the SELECT orders by the exact
      // completed_at / message_id key, not insertion order or rowid.
      f.insert(rows.reverse())
      const before = f.query(originalQuery())
      const after = f.query(modelProfileRowsQuery())
      equivalent(before, after)
      expect(after.some((row) => row.model_id === "maintenance-only")).toBe(false)
      expect(after.find((row) => row.model_id === "model-A")?.cache_samples).toBeLessThanOrEqual(200)
      // SUM(CASE WHEN cost_usd > 0 THEN cost_usd ELSE 0 END)
      // returns zero, not NULL, for an all-unpriced model.
      expect(after.find((row) => row.model_id === "single")?.cost_sum).toBe(0)
    } finally {
      f.db.close()
    }
  })

  test("matches original across many model/provider groups and randomized settled records", () => {
    const f = fixture()
    try {
      const rows: Array<readonly [string, string, string, number, string | null, number | null, number, number]> = []
      let seed = 0x1a4ec789
      const rand = () => ((seed ^= seed << 13, seed ^= seed >>> 17, seed ^= seed << 5) >>> 0)
      for (let i = 0; i < 8_500; i++) {
        const x = rand()
        rows.push([
          `message_${String(i).padStart(7, "0")}`,
          `provider_${x % 8}`, `model_${(x >>> 7) % 27}`,
          1700000000000 + Math.floor(rand() % 2_000),
          i % 13 === 0 ? UsageClassification.MAINTENANCE_MODE : i % 3 === 0 ? "" : null,
          i % 17 === 0 ? null : i % 5 === 0 ? 0 : (i % 79) / 100,
          i % 23 === 0 ? 0 : i % 1000, i % 29 === 0 ? 0 : i % 433,
        ])
      }
      f.insert(rows)
      const before = f.query(originalQuery())
      const after = f.query(modelProfileRowsQuery())
      equivalent(before, after)
      expect(after.length).toBeGreaterThan(100)
    } finally {
      f.db.close()
    }
  })

  test("uses the existing compound model index and never writes schema or history", () => {
    const f = fixture()
    try {
      f.insert(Array.from({ length: 500 }, (_, i) => [
        `msg_${i}`, "one", "two", 1700000000000 + Math.floor(i / 2),
        null, 0.01, 1, 1,
      ] as const))
      const query = dialect.sqlToQuery(modelProfileRowsQuery())
      const plan = f.db.prepare("EXPLAIN QUERY PLAN " + query.sql)
        .all(...(query.params as string[])) as Array<{ detail: string }>
      const descriptions = plan.map((item) => item.detail)
      expect(query.sql).not.toContain("ROW_NUMBER")
      expect(descriptions.some((description) =>
        description.includes("usage_record_model_completed_idx"))).toBe(true)
      const before = f.db.query("SELECT COUNT(*) AS count FROM usage_record").get() as { count: number }
      const after = f.query(modelProfileRowsQuery())
      expect(after).toHaveLength(1)
      expect(after[0]?.cache_samples).toBe(200)
      const count = f.db.query("SELECT COUNT(*) AS count FROM usage_record").get() as { count: number }
      expect(count).toEqual(before)
    } finally {
      f.db.close()
    }
  })
})
