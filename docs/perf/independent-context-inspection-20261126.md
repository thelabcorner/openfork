# Independent Lane C: ContextInspection compacted-tail overlay selection

**Date:** 2026-11-26 (round 2).
**Status:** implemented and locally verified; **not deployed** and not verified against
the installed Electron/sidecar. Independent reviewer verdict: **conditional PASS,
no data-correctness blocker**; conditions were comment/semantics clarity in the
owned source and are addressed here.

## Trigger and real call graph

`ContextInspection.read` (`packages/opencode/src/session/context/inspection.ts`)
is the domain read used by:

- `packages/opencode/src/session/context/page.ts:124` (paged chronological ledger);
- `packages/opencode/src/server/routes/instance/httpapi/handlers/session-context.ts:102,143`
  (ledger/preview HTTP responses).

`read` runs one deferred WAL transaction:

1. `MessageV2.readCompactedFrom(sessionID, tx, { maxPages: 3 })` materializes the
   canonical effective tail (at most 150 messages on the interactive path).
2. It selected **every** `session_context_state` row for the Session.
3. `ContextInspection.ledger` / `preview` feed those rows to
   `SessionLedger.buildWithRows` and `EffectiveContextCompiler.compile`, which only
   look up overlays by **returned message id**.

Before this change, cost dimensions 0/100/5k/20k overlays were all paid regardless
of a 150-message compacted tail, including Drizzle JSON decoding of every historical
`override_data` value.

## Change (owned paths only)

`packages/opencode/src/session/context/inspection.ts`:

- Un-compacted history, no compaction-tail marker, or a visible tail over 512 ids:
  unchanged legacy single indexed SELECT (exact old snapshot shape).
- Marker present and visible ids <= 512: run a bounded `LIMIT 257` probe in the
  **same deferred transaction**.
  - `<= 256` rows: the probe is the complete overlay set (legacy-equivalent).
  - `> 256` rows: verify every row's `override_data` with native
    `json_valid()` (same tx). Any malformed row re-runs the legacy SELECT so the
    original JSON-decode failure is preserved; otherwise select only the returned
    tail ids through the composite primary key.
- The marker predicate (`hasCompactionTailMarker`) is a durable **shape** check,
  not an admission proof. Exactness does not depend on it because scoped rows can
  only be omitted for messages the ledger/compiler never consult.

`Snapshot.overlays` raw shape: for dense compacted Sessions it is intentionally a
tail-scoped subset, not the full Session overlay set. Only the derived ledger and
preview are authoritative, and they are unchanged. No public route returns
`snapshot.overlays`; the audited callers use ledger/preview only. The scan retry is
not forced to legacy: a compacted scan tail whose ids still fit the 512 cap is also
scoped.

New test:
`packages/opencode/test/session/context-inspection-overlay-performance-20261126.test.ts`.

## Fixture and methods

Disposable SQLite files only, under repo-local ignored scratch:

`packages/opencode/node_modules/.cache/openfork-performance/new-independent-20261126/round2/lane-c/`

Scratch scripts:
`bench-overlay.ts` (strategy matrix, query-only, plans, equivalence),
`probe-adaptive.ts`, `probe-jsonvalid.ts`, `probe-json-semantics.ts`,
`bench-patched-read.ts` (end-to-end baseline vs patched), `probe-rss.ts`.

Shape: 800 older physical messages + 147 retained-tail messages + compaction
marker + summary + latest = 150 returned messages. Overlay cardinalities
0/100/5k/20k with 40/150 tail coverage; hostile rows include excluded, pinned,
pinned+excluded, text override, tool collapse, signed reasoning, and host-STATE
provenance. Comparisons use one committed snapshot and exact ledger+preview.

Primary metric: full `ContextInspection.read` p50/p95, alternating order,
5 warmups, 31 measured samples. Query-only used 61 samples.

## Results (measured, synthetic fixture)

End-to-end read, baseline (legacy all-overlay) vs patched (probe + json_valid +
scoped), same DB:

| Session overlays | baseline p50 | patched p50 | p50 change | baseline p95 | patched p95 |
|---:|---:|---:|---:|---:|---:|
| 40 | 6.172 ms | 6.336 ms | -2.7% | 9.213 ms | 10.467 ms |
| 100 | 5.553 ms | 5.473 ms | +1.5% | 9.665 ms | 9.723 ms |
| 5,000 | 9.315 ms | 6.748 ms | **27.6% lower** | 13.271 ms | 11.026 ms |
| 20,000 | 20.656 ms | 8.135 ms | **60.6% lower** | 25.797 ms | 12.844 ms |

A second run reproduced 5k at 28.1% lower p50; sparse 40/100 stayed within about
±5% p50. 20k p95 is about 50% lower. p50 gains at 5k and 20k exceed the 20%
acceptance gate; sparse cases do not regress materially because they keep the
legacy-complete probe path.

Query-only decomposition (same fixture; indicative, run-to-run variance):

| Overlays | full SELECT p50 | LIMIT-257 probe p50 | json_valid scan p50 | scoped IN p50 | plan |
|---:|---:|---:|---:|---:|---|
| 0–150 | ~0.43 ms | ~0.42 ms | n/a (probe completes) | — | session index |
| 5,000 | ~4.09 ms | ~0.90 ms | ~0.69 ms | ~0.51 ms | scoped: composite PK |
| 20,000 | ~17.07 ms | ~0.94 ms | ~2.00 ms | ~0.53 ms | scoped: composite PK |

`EXPLAIN QUERY PLAN`: legacy full SELECT uses
`session_context_state_session_idx (session_id=?)`; scoped uses
`sqlite_autoindex_session_context_state_1 (session_id=? AND message_id=?)`;
`json_valid` uses the Session index.

RSS (20k overlays, 40 reads, fresh process per mode; `Bun.gc(true)` before/after):

| Mode | RSS before | RSS after | delta | peak RSS |
|---|---:|---:|---:|---:|
| legacy | 197.2 MB | 226.1 MB | 28.9 MB | 363.2 MB |
| patched | 176.5 MB | 187.2 MB | 10.7 MB | 244.6 MB |

RSS is indicative only: separate processes have different baselines, and GC is
best-effort. It is not a certified memory bound.

## Adversarial / negative cases

New test covers 8 differential Sessions plus a malformed-JSON negative:

- un-compacted history (legacy snapshot shape preserved);
- compacted 0/100/5k/20k overlays at 40/150 tail coverage;
- pending marker (legacy shape);
- legacy marker without tail anchor/checkpoint (legacy shape);
- dense scoped Sessions: raw `overlays` shrink to <=150 while ledger/preview match
  the legacy all-overlay pipeline exactly;
- **malformed off-tail `override_data` inserted via raw SQL:** read still fails
  closed exactly like the legacy JSON decode; deleting only that row restores
  scoped success.

`json_valid` vs `JSON.parse` agreement was checked on SQLite 3.53.4 with
adversarial values (`{not-json`, trailing comma, single quotes, `undefined`,
`NaN`, comments, empty string, `01`, lone-surrogate escape, primitives, etc.):
no disagreement in either direction.

## Test results (run, not assumed)

- New test: **1 pass, 55 expect() calls** (also independently rerun by the
  coordinator).
- Coordinator-reported broader ledger suite: **7 pass, 10,125 assertions**.
- `bun test test/session/conversation-control.test.ts`: **18 pass, 2 fail**.
  Both failures are in `MessageV2.readCompactedFrom` / `streamCompacted` tail
  selection (returns 171 messages instead of `[compaction, summary, latest]`).
  `packages/opencode/src/session/message-v2.ts` is dirty from another active
  owner (about +521 lines) and `packages/core/src/session/compaction-admission.ts`
  is a new untracked file; this change does not touch message selection. The
  scan-fallback assertions in that file (`full.overlays` equality, scanCalls)
  passed, confirming legacy overlay shape preservation.

## Gates

- Narrow `git diff --check` on the owned source and new test: **clean**.
- Scoped typecheck of the two owned files surfaced only pre-existing unrelated
  package diagnostics (missing wasm module declarations, `seek-bzip` types);
  no diagnostic was reported in either owned file.
- Not verified: installed Electron/sidecar end-to-end latency, deployed heap
  behavior, or production database shape. No deployment claim is made.

## Reviewer verdict and follow-ups

Independent reviewer: conditional PASS, no data-correctness blocker. Addressed:
shape-only marker naming/comment, raw `Snapshot.overlays` subset semantics, and
the scan-retry nuance. Recommended but not added in this pass (bounded follow-up):
explicit 256/257, 512/513, unadmitted modern marker, and scan-retry >150 fixture
cases. Current tests already cover the >256 scoped path, malformed off-tail
fail-closed, and legacy fallback shapes.

## Rejected alternatives

- **Always scope compacted tails:** regressed sparse compacted sessions (150 PK
  probes vs one cheap indexed range scan) with no correctness benefit.
- **COUNT(*) gate then scope/full:** added a measurable sparse-path query; the
  bounded 257-row probe is strictly better because a completed probe is already
  the exact answer.
- **Skip off-tail JSON validation:** would turn a fail-closed malformed-row error
  into silent success; rejected.
- **Count/limit-based truncation, TTL cache, or history truncation:** not used;
  overlay strategy only changes which rows are fetched, never which messages are
  in the effective context.
