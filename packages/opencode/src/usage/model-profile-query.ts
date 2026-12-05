import { sql } from "drizzle-orm"
import { UsageClassification } from "@opencode-ai/core/usage/classification"

/**
 * Exact 200-most-recent model samples without ranking the entire usage ledger.
 *
 * The former ROW_NUMBER() window scanned and ranked every non-maintenance
 * usage_record row each time a settlement invalidated the model profile cache.
 * Its production SQL fingerprint (1eb9be58) was observed holding an analytics
 * reader for ~1.87s alongside Session/OXP contention on 2026-12-01.
 *
 * Enumerate distinct model keys using the existing covering
 * (provider_id, model_id, completed_at) index. Each key then uses that index
 * to fetch only its 200 newest eligible rowids, preserving the original
 * (completed_at DESC, message_id DESC) tie-breaking. The JSON array contains
 * at most 200 numeric SQLite rowids per model; it is NOT a tool payload or a
 * durable format. All work is one SELECT and one SQLite snapshot, and no index
 * migration / production mutation is needed.
 *
 * Keys with only maintenance rows naturally contribute an empty id array and
 * no result. Model and provider IDs are NOT NULL in the usage_record schema.
 */
export const modelProfileRowsQuery = () => sql`
  WITH model_keys AS MATERIALIZED (
    SELECT DISTINCT provider_id, model_id
    FROM usage_record
  ),
  sampled AS MATERIALIZED (
    SELECT
      m.provider_id,
      m.model_id,
      (
        SELECT json_group_array(rowid)
        FROM (
          SELECT u.rowid
          FROM usage_record u
          WHERE u.provider_id = m.provider_id
            AND u.model_id = m.model_id
            AND COALESCE(u.mode, '') <> ${UsageClassification.MAINTENANCE_MODE}
          ORDER BY u.completed_at DESC, u.message_id DESC
          LIMIT 200
        )
      ) AS row_ids
    FROM model_keys m
  ),
  recent AS (
    SELECT
      u.provider_id,
      u.model_id,
      u.cost_usd,
      u.input_tokens,
      u.cache_read_tokens
    FROM sampled m
    JOIN json_each(m.row_ids) selected
    JOIN usage_record u ON u.rowid = selected.value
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
  GROUP BY provider_id, model_id
`
