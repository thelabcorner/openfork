# Independent usage SQL benchmark and go/no-go — 2026-11-26 (Lane D)

**Status:** NO-GO / NO SOURCE CHANGE. Read-only, synthetic, disposable SQLite.
No production DB, sidecar, migration, or source edit was touched.

## Scope and hypothesis

Owned candidate file: `packages/opencode/src/usage/summary-row-query.ts`.
Callers inspected (not edited): `packages/opencode/src/usage/usage.ts:913-965`
(gated to the `!indexedProject` global branch), route
`packages/opencode/src/server/routes/instance/httpapi/handlers/usage.ts:12-20`,
client `packages/app/src/components/usage/use-usage-summary.ts:16,76-77`.

- **H1:** for the global `usageSummaryDimensionsQuery`, scanning the existing
  covering index `usage_record_session_completed_idx(session_id, completed_at)`
  is materially cheaper than the planner's `completed_at` index + temp B-tree,
  and can be selected safely from the SQL builder.
- **H0:** the planner's current plan is already appropriate for the real caller
  set, or no safe SQL-only discriminator exists; keep the source unchanged.
- **Primary metric:** p50/p95 of the actual `usageSummaryDimensionsQuery` as
  called without `usage.ts` edits, plus end-to-end SQL share (dimensions + global
  raw scan) at 1k/10k/100k rows.
- **Falsifier:** any narrow/partial window where the forced covering plan is
  slower, or any request shape where `since === 0` is not all-history.
- **Baseline parity gate:** exact ordered/joined row set (session, project,
  directory, title, project name), including deleted-session tombstones,
  orphans, `__historical__`, and timestamp ties.
- **Confounders:** query-plan choice, warm cache, timestamp ties, row-count
  distribution, wall-clock gating, client/server clock skew.

## Exact current indexes (supported schema)

From `packages/core/src/usage/sql.ts:26,73-82`,
`packages/core/src/database/migration/20260916032430_usage_records.ts:92-98`,
and `packages/core/src/database/schema.gen.ts:2350-2361`:

- `usage_record` PK: `message_id` (`sqlite_autoindex_usage_record_1`).
  - `usage_record_completed_idx(completed_at)`
  - `usage_record_session_completed_idx(session_id, completed_at)` ← covering candidate
  - `usage_record_model_completed_idx(provider_id, model_id, completed_at)`
  - `usage_record_base_model_completed_idx(provider_id, base_model_id, completed_at)`
  - `usage_record_account_model_completed_idx(provider_id, base_model_id, account_id, completed_at)`
- `session` PK: `id`; `session_project_idx(project_id)` plus directory/root indexes.
- `usage_session` PK: `session_id`; `usage_session_project_last_usage_idx(project_id, last_usage_at)`.
- `project` PK: `id`.
- `maintenance_usage`: `maintenance_usage_completed_idx(time_completed)`, project/agent/account variants.

The candidate index already exists in every migrated DB; no migration is needed
for the hint. A *new* `(completed_at, session_id)` index would be a schema change
and is out of scope (and only ~11-19% per coordinator probe).

## Fixture and commands

Disposable in-memory SQLite with the production DDL subset and every real index.
100,000 `usage_record` rows, 2,000 sessions, 10 projects, 100 timestamp buckets
(1,000 tied rows per bucket), ~90% live sessions, 5% deleted-session tombstones
(`usage_session` only), 5% orphans (neither live row nor tombstone).

- `bun run node_modules/.cache/openfork-performance/new-independent-20261126/round2/lane-d/usage-index-bench.ts`
- `bun run node_modules/.cache/openfork-performance/new-independent-20261126/round2/lane-d/usage-size-sweep.ts`

Both use the exact production SQL builders and compare baseline vs
`INDEXED BY usage_record_session_completed_idx`. Warm 5, measure 31; p50/p95 in ms.
All variants produced identical joined row sets (parity `true` in every case).

## Results — actual dimensions query (100k rows / 2,000 sessions)

| Range | Matched | Baseline p50 / p95 | Covering p50 / p95 | Covering vs baseline |
|---|---:|---:|---:|---:|
| narrow 2–3% | 2,000–3,000 | 1.98 / 2.42 | 4.79 / 6.16 | **2.4x slower** |
| medium ~50% | 50,000 | 12.80 / 16.27 | 5.81 / 6.58 | 2.2x faster |
| all | 100,000 | 24.00 / 25.31 | 7.00 / 7.47 | 3.4x faster |

Plans: baseline `SEARCH r USING INDEX usage_record_completed_idx` +
`USE TEMP B-TREE FOR DISTINCT`; covering `SCAN r USING COVERING INDEX
usage_record_session_completed_idx`. The covering plan removes table lookups but
must read the whole index.

## Results — size sweep (normal distribution, latest 100s)

| Rows | All-through-now baseline | All-through-now covering | Narrow (~2%) baseline | Narrow covering |
|---:|---:|---:|---:|---:|
| 1,000 | 0.446 / 0.475 | 0.244 / 0.259 | 0.091 / 0.132 | 0.116 / 0.163 (1.27x slower) |
| 10,000 | 2.638 / 2.971 | 1.300 / 1.466 | 0.278 / 0.319 | 0.496 / 0.650 (1.78x slower) |
| 100,000 | 23.506 / 24.352 | 7.173 / 7.930 | 2.330 / 2.869 | 4.571 / 5.005 (1.96x slower) |

All-time query-level win is real (45-69%), but every narrow window regresses.

## Adversarial `since = 0` cases (the blocker)

`since === 0` is **not** an authoritative all-history marker:

- The summary route accepts caller `since`/`until` with no range validation
  (`handlers/usage.ts:12-20`); only `workload` validates (`:25-26`).
- The first-party "all" window sends `since: 0, until: now`
  (`use-usage-summary.ts:76-77`), but any client may send an early `until`.

| Shape | Matched | Baseline p50 / p95 | Covering p50 / p95 | Regression |
|---|---:|---:|---:|---:|
| `since=0`, until 1% | 1,000 | 0.90 / 1.02 | 4.62 / 5.04 | **5.1x slower** |
| `since=0`, until 5% | 5,000 | 2.59 / 3.19 | 5.59 / 6.13 | **2.2x slower** |
| Burst 99% in last 60s, `since=0`, until 60s ago (1% selected) | 1,000 | 0.36 / 0.43 | 4.25 / 5.40 | **11.7x slower** |
| Same burst, until 5min ago (1% selected) | 960 | 0.35 / 0.59 | 3.93 / 4.43 | **11.3x slower** |

A range-width gate is also unsafe: `since=0` with an early `until` has a huge
numeric range but selects only 1-5%. A wall-clock "through-current" gate is a
heuristic, and a burst tail ending 60s ago already regresses 11.7x; any fixed
tolerance can be defeated by a burst inside that tolerance. A data-aware gate
needs a second statement or a new request field from `usage.ts`, which is outside
this lane.

## End-to-end SQL share (why even a safe gate is marginal)

Global path also runs `usageSummaryRawRowsQuery` over the same range
(`usage.ts:918-957`), then folds in JS. At 100k all rows:

- dimensions 24.0 ms + raw global scan 67.3 ms ≈ 91.3 ms of SQL before JS fold;
- covering would make it 7.0 + 67.3 ≈ 74.3 ms, ≈18% SQL improvement.
- At 10k: 2.64 + ~6.7 ms vs 1.30 + ~6.7 ms, ≈14%.

So the all-time dimensions-only optimization is ~11-19% of the actual summary
SQL path once the raw scan is included, below or at the 20% gate before the JS
fold, and it cannot be gated without a narrow-window regression.

## Decision

**NO-GO. NO SOURCE CHANGE, NO TEST, NO MIGRATION.**

- The existing covering plan is 3.4x faster for all-time but 1.3-2.4x slower for
  narrow/partial windows; a static `INDEXED BY` is unsafe.
- `since === 0` is not authoritative all-history; `since=0` with an early `until`
  regresses up to 11.7x on realistic burst distributions.
- No SQL-only, data-aware discriminator is available in
  `summary-row-query.ts`; wall-clock and range-width gates are unsound.
- A new `(completed_at, session_id)` index is a disallowed migration and only
  ~11-19% by the coordinator's probe.
- End-to-end, the dimensions win is ~11-19% of SQL before the JS fold, so it does
  not clearly clear the >=20% meaningful-workload bar.

The correct future path is the disallowed H1 alternative: derive dimensions from
the already-hydrated raw page rows inside `usage.ts` (owner coordination), which
removes the second full-range scan entirely and preserves one WAL snapshot. That
is a cross-layer change and must not be done here.

## Unverified / limits

- Synthetic 1k/10k/100k in-memory fixtures only; no installed Electron/sidecar
  verification.
- No production SQLite DB was read or written; no live service was restarted.
- Timestamp distributions were bounded (100 buckets, 100s/100min burst); real
  histories may differ, but the narrow-window regression direction is structural
  (full-index scan vs range seek).

**Independent reviewer:** to be assigned. **Files changed:** this doc only.
