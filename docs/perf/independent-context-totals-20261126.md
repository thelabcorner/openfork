# Independent Context totals aggregate optimization (2026-11-26, Lane A)

Status: implemented in `packages/opencode/src/session/context/totals.ts`, with an
exact differential regression test. Installed Electron/OXP behavior was not
measured; all numbers below are disposable synthetic SQLite fixtures.

## Ownership and scope

- Modified: `packages/opencode/src/session/context/totals.ts` only.
- Added: `packages/opencode/test/session/context-totals-query-performance-20261126.test.ts`.
- Scratch: `packages/opencode/node_modules/.cache/openfork-performance/new-independent-20261126/lane-a/`.
- Not changed: `totals-cache.ts`, schemas, migrations, generated files, shared
  suites, live databases, or the installed sidecar.
- No active other-worker edit was present on the target file at edit time.

## Change

`readChronologicalTotals` now:

1. materializes one provenance decision per message in
   `session_message AS MATERIALIZED`, so `message.data` provenance JSON is parsed
   once per message instead of once per joined part;
2. joins `session_context_state` before `part`, resolving the per-message overlay
   once per message instead of nesting the state primary-key probe under every
   part. The two LEFT JOINs are independent, so the order is semantically free;
3. keeps the original NULL-sensitive override predicate verbatim.

An earlier `COALESCE(p.id = json_extract(...), 1)` form was rejected during
independent review: a legacy row with `part.id IS NULL`, non-null
`context_kind`, and a non-null override `partID` would have changed from 0 to 1.
The predicate is restored exactly. The pre-checks, opaque/v0/compaction opt-outs,
cache, and public `readTotals` contract are unchanged.

## Predeclared measurement

- Primary: complete `readChronologicalTotals` latency and the aggregate statement
  latency on a disposable 5k/20k file-backed WAL fixture.
- Hypotheses: repeated per-part JSON parsing; nested state lookup; unsupported
  pre-scan dominance.
- Falsifier: no stable improvement, or any six-scalar divergence.
- Confounders: OS cache, WAL state, SQLite plan choice, GC; mitigated with
  alternating A/B order, medians, and paired per-repeat ratios on one fixture.

## Fixture

Real file-backed SQLite created by `Database.layerFromPath` under the lane
scratch directory. The 20k/3-part case has 20,000 messages, 59,900 parts
(assistant: text + reasoning + 3 completed tool parts; user: text), and 982
sparse `session_context_state` rows (~5%) mixing excluded, pinned, edited,
collapsed, signed, and host state-owned messages.

## Controlled exact-predicate results (post-review)

All timings are milliseconds from alternating A/B runs against the same fixture.
`paired` is the median of per-repeat legacy/optimized ratios (min-max).

| Fixture | Legacy median / p95 | Optimized median / p95 | Ratio of medians | Paired median (range) |
|---|---:|---:|---:|---:|
| 5k, 9,985 parts (2/msg) | 18.806 / 24.137 | 17.223 / 17.550 | 1.092 | 1.088 (1.05-1.40) |
| 20k, 39,940 parts (2/msg) | 78.167 / 81.728 | 71.169 / 73.937 | 1.098 | 1.099 (1.056-1.144) |
| 20k, 59,900 parts (3/msg) | 101.050 / 107.530 | 85.531 / 87.750 | 1.181 | 1.190 (1.150-1.247) |
| 5k, 24,955 parts (4.5/msg) | 34.571 / 39.020 | 26.584 / 27.564 | 1.300 | not collected |
| 5k dense state, 4,995 rows | 26.914 / 86.228 | 24.532 / 40.109 | 1.097 | p95 noisy |

The complete function on 20k/3 parts includes ~7.27 ms of fail-closed pre-checks.
Measured source median after the change was 91.18 ms; the pre-change equivalent
is ~108.3 ms, so the end-to-end median gain is ~15.8% (aggregate-only ~18.1%).
Every paired sample in the controlled 20k/3-part run was faster (minimum 1.15).

Honest threshold status: the exact-predicate variant does **not** clear the
predeclared 20% median gate at 2-3 parts/message (9-19%). It clears it for
tool-dense histories (~4.5 parts/message, ~30%). The previously observed 24.3%
belonged to the rejected coalesce predicate and is not claimed.

## Semantic parity evidence

`context-totals-query-performance-20261126.test.ts` is an exact differential
against the legacy SQL and covers: six scalar keys, messages with no parts,
signed parts suppressing exclusion/editing, pinned/excluded, edited-by-partID,
edited-with-null-partID, non-matching partID, JSON-null override text, collapsed
tool targets, host state-owned messages, part-level OPCL with intact v1 facts,
v0/null-kind/negative-token/opaque-message fail-closed cases, compaction
public-read opt-out, out-of-band update invalidation via `PRAGMA data_version`,
and (when the physical schema permits it) a NULL `part.id` row with a non-null
override partID. Result: 1 pass, 15 assertions.

Focused commands:

```powershell
# from packages/opencode
bun test test/session/context-totals-query-performance-20261126.test.ts
bun test src/session/context/totals-wal.test.ts test/session/context-totals-query-performance-20261126.test.ts
```

`totals-wal.test.ts` also passes. In `test/session/conversation-control.test.ts`,
the totals-focused test passes; two paging/compaction tests fail in the shared
dirty tree because another worker has modified
`packages/opencode/src/session/context/page.ts` (unrelated to totals).

## Compatibility, memory, and read-lane impact

- `AS MATERIALIZED` requires SQLite 3.35+. Both Node 24.21.0 and Bun 1.4.4 in
  this checkout report SQLite 3.53.4, and the repository already uses
  `MATERIALIZED` in `packages/opencode/src/usage/summary-row-query.ts`.
- The aggregate runs through `Database.scanDb()` on the analytics scan lane, not
  the interactive read lane.
- Memory adds one materialized per-message row set (`id`, `session_id`,
  `state_owned`) plus the existing GROUP BY temp b-tree. It is O(messages),
  bounded to the statement lifetime, and not persisted. No cache, index, table,
  or migration is added. The aggregate remains O(messages + parts), not the
  eventual O(1) totals projection.

## Rejected alternatives

- Full part-aggregate CTE (`part_agg`): 0.74-0.85x, slower.
- Materialized state CTE: unindexed `SCAN s` per part produced
  O(parts x state rows), 0.01-0.12x.
- `COALESCE` override predicate: semantic divergence on NULL part ids.
- Join reorder or message CTE alone: ~1.05-1.11x, below the gate.

## Open gaps

- No installed Electron/OXP sidecar or multi-process 32 GiB sidecar measurement.
- The 20% gate is met only for tool-dense histories; exact-predicate 20k/3-part is
  ~18-19% aggregate-only and ~15.8% end-to-end.
- Independent review corrected the NULL-PK predicate; final human/coordinator
  sign-off remains a separate step.
