# Renderer session-cache touch: O(1) weighted LRU accounting

**Date:** 2026-11-23. **Task:** `swt_b_d04c9d43f4e59a5cf2670a5733d5f09e53d080fe`
(renderer-cache). **Scope:** `packages/app/src/context/server-session.ts`,
`packages/app/src/context/server-session.test.ts`,
`packages/app/src/context/global-sync/session-cache.ts`,
`packages/app/src/context/global-sync/session-cache.test.ts`.

This is a source-level mechanism closeout plus an isolated Bun microbenchmark.
It is **not** an installed-Electron FPS, heap, or end-to-end p95 claim. No live
database, sidecar, or Electron process was touched or restarted.

## Trigger and real call graph

SSE/event reduction in the renderer calls
`server-session.apply(event)` (`server-session.ts`). For every event with an
owning `sessionID`, `apply` called `touch(sessionID)`, which:

1. moved the session to the MRU end of the retained `seen` LRU, then
2. summed `cacheBytes` over **all** retained sessions (`O(seen)`), and
3. if over the 40-session count or 128-MiB byte budget, materialized the full
   protection set (`pinned`, `requests`, `inflight`, `inflightTodo`,
   `messageLoads`, `optimistic`, non-empty permission/question, non-idle
   status), then ran `pickSessionCacheEvictions`, which summed all weights a
   second time.

`seen` can exceed 40 because protected sessions are never evicted. A desktop
with 200/1,000 pinned, busy, permission-waiting, or in-flight cached sessions
therefore paid an `O(seen)` sum plus a full protection/eviction scan for every
streamed token, even though no eviction was possible. Content events for
sessions with no retained content (or suspended sessions whose deltas are
tombstoned as stale) also entered `seen`, so discarded payload could churn the
LRU and evict a real cache entry.

Permanent-fix direction: keep the byte aggregate and the pressure decision
incremental at the existing cache owner. This is renderer-only; no backend,
transport, persistence, or Session identity semantics change.

## Rejected alternatives

- **Per-token full re-estimation.** Correct but moves an `O(history)` walk and
  JSON-shaped traversal onto the token path; worse than the baseline.
- **Removing the byte budget or raising limits.** Would hide unbounded retained
  renderer heap instead of removing redundant work.
- **A timer/debounce/queue around eviction.** Preserves an unnecessary
  per-event scan and cannot make the aggregate exact at mutations.
- **Exact per-delta object-size accounting for every message/part mutation.**
  Large surface, easy to drift from the estimator, and unnecessary while
  protected sessions are not the eviction victims. Boundary re-estimation
  already establishes the authoritative weight.
- **Skipping every stream-event touch.** Would change first-message seeding and
  retained metadata recency. Only payload proven to be discarded is skipped.

## Change summary

Ownership stays where it was: `server-session.ts` owns lifetime/LRU policy;
`session-cache.ts` owns the pure estimator and eviction selector.

1. **Exact incremental aggregate.** `retainedCacheBytes` is maintained by the
   single `setCacheBytes`/`deleteCacheBytes` pair and always equals
   `Σ cacheBytes`. `touch` is now a Set move plus two integer comparisons in the
   common case. `pickSessionCacheEvictions` accepts a precomputed
   `retainedBytes` so the over-budget path does not sum weights twice.
2. **Pressure invalidation is explicit.** A `pressureVersion` is bumped by:
   weight set/delete (refresh, evict, status size correction), every protected
   map lifecycle (`TrackedMap` over `pinned`, `requests`, `inflight`,
   `inflightTodo`, `messageLoads`, `optimistic`), permission/question/status
   mutations (including external `store.set("session_status"|"permission"|
   "question", ...)`), eviction, and new `seen` membership. Reordering an
   existing entry does not invalidate it: order cannot make a protected session
   evictable.
3. **Saturation latch.** If a full budget pass ends over budget with only
   protected/keep entries, no later touch can free anything until one of those
   real mutations occurs. The latch skips repeated scans; it is cleared by every
   invalidation above and by each eviction's weight/composition changes.
   `cache.pressurePasses()` exposes the counter for tests.
4. **Accurate weight boundaries.**
   - `refresh` / `release` / background `prefetch` still take a full estimate.
   - A replacement history page takes one full estimate after commit.
   - A prepend page adds only the new page's estimate, so cached messages are
     not re-read (this preserves the existing "no cached-message role scan
     during prepend" invariant).
   - Status transitions patch a known weight by the exact status-record size
     delta; a status-only cache with no hydrated history is estimated once.
   - `evict` deletes the weight through the same helper (no direct map writes).
     `deleteCacheBytes` clamps the aggregate at 0 so an accounting bug cannot
     disable eviction.
   - `estimateSessionCacheBytes` tolerates Solid `reconcile` sparse/undefined
     tail slots it can observe after a shrinking replacement page.
5. **Safe discarded-content LRU.** `message.part.delta` and
   `message.part.updated` skip only the LRU touch when the payload is provably
   discarded: an uncached session with no page load, or a suspended session
   whose delta is already represented by the stale latch. `markStale` still
   runs. `message.updated` remains the intentional first-message seed and all
   lifecycle/metadata events keep their touch.

## Preserved policy

- `SESSION_CACHE_LIMIT = 40`, `SESSION_CACHE_BYTE_LIMIT = 128 MiB` unchanged.
- Pinned, request/inflight, active page-load, optimistic, pending
  permission/question, and non-idle status sessions remain protected.
- First-message seeding for an unloaded session is unchanged.
- No server, API, persistence, or tool-surface behavior changed.

## Measurements

Disposable A/B harness (gitignored, repo-local):
`packages/app/node_modules/.cache/openfork-performance/renderer-cache/bench-ab.ts`.
It imports the current module and a scratch copy of the HEAD `server-session.ts`
+ `session-cache.ts` (same relative imports, `@/` resolved by the app
`tsconfig`). Fresh store per sample, three samples per cell, median, 1,000
events, 1/10/40/200/1,000 retained sessions and 1/3/6 active token streams.
Weights are established at `release` before timing; token events then target
resumed sessions. Bun 1.4.4, Windows x64. Isolated renderer-module microbenchmark,
**not** installed Electron.

| sessions | active | before µs/event | after µs/event | speedup |
|---:|---:|---:|---:|---:|
| 1 | 1 | 2.445 | 2.337 | 1.0x |
| 1 | 3 | 1.889 | 0.709 | 2.7x |
| 1 | 6 | 0.415 | 0.429 | 1.0x |
| 10 | 1 | 1.211 | 1.265 | 1.0x |
| 10 | 3 | 1.460 | 1.071 | 1.4x |
| 10 | 6 | 1.024 | 0.850 | 1.2x |
| 40 | 1 | 1.458 | 1.205 | 1.2x |
| 40 | 3 | 1.426 | 0.890 | 1.6x |
| 40 | 6 | 1.257 | 0.993 | 1.3x |
| 200 | 1 | 31.309 | 1.487 | 21.0x |
| 200 | 3 | 25.166 | 1.381 | 18.2x |
| 200 | 6 | 32.846 | 1.315 | 25.0x |
| 1000 | 1 | 111.295 | 1.596 | 69.8x |
| 1000 | 3 | 111.421 | 1.048 | 106.4x |
| 1000 | 6 | 114.387 | 0.982 | 116.5x |

Discarded unknown-session content events (same harness):

| sessions | before µs/event | after µs/event | speedup |
|---:|---:|---:|---:|
| 1 | 0.343 | 0.223 | 1.5x |
| 10 | 0.288 | 0.160 | 1.8x |
| 40 | 5.715 | 0.202 | 28.2x |
| 200 | 23.467 | 0.237 | 99.1x |
| 1000 | 107.831 | 0.283 | 380.4x |

Raw output: `packages/app/node_modules/.cache/openfork-performance/renderer-cache/bench-ab-final.txt`
(gitignored).

Interpretation: below the 40-session cap the change is neutral (difference is
sub-microsecond noise). Above the cap the hot path is flat in `seen`, because the
scan no longer exists on the token path. This is a mechanism measurement, not a
frame-time or installed-app latency claim.

## Tests and commands

```
cd packages/app
bun test --conditions=solid --preload ../ui/test/solid-jsx.ts --preload ./happydom.ts \
  ./src/context/server-session.test.ts ./src/context/global-sync/session-cache.test.ts
# 128 pass, 0 fail, 1,207 expect() calls, 342 ms

bun typecheck
# tsgo -b, exit 0

git diff --check -- <owned files>
# exit 0
```

New/updated focused invariants:

- Aggregate equals an independent full estimate after hydration, status
  busy→retry→idle correction, forced replacement hydration, history prepend,
  and eviction. Prepend uses `estimateSessionPageBytes`, which counts only the
  new array slots/records so cached messages are never rescanned.
- Status-only cache (no hydrated content) establishes and corrects its weight.
- Randomized 250-step set/status/pin/unpin/release/evict stream: aggregate is
  always non-negative and exactly equals the sum over per-session weights;
  randomized tests also cover sparse `reconcile` output.
- 1/10/1,000-session retention: exactly `min(total, 40)` retained, byte
  aggregate exact, oldest entries evicted above the count cap.
- 1,000 protected sessions × 2,000 token events: `pressurePasses()` is
  unchanged, retained sessions stay 1,000, and aggregate equality holds.
- Removing protection from 200 sessions converges to the 40-session cap,
  evicts the oldest 160 content rows, leaves no weight behind for them, and
  keeps the remaining 40 content rows.
- Discarded unknown part events do not grow `seen` or evict a cached session;
  a `message.updated` seed still inserts/touches and evicts the oldest entry.
- Suspended content events mark stale without moving LRU order; a lifecycle
  event still refreshes recency.
- In-flight hydration is protected under 50 new cache investors.
- Pinned/optimistic content survives server-wide cache pressure (existing
  test, still green).
- `pickSessionCacheEvictions` decisions are identical with a precomputed
  retained total; status-byte and 6-MiB media estimates covered.

### Broad app suite caveat

`bun run test:unit` reports **2,792 pass / 31 fail**. The failures are
pre-existing/concurrent dirty-tree failures unrelated to these files: e.g.
model-tooltip source string expectations, OFXP seed reconciliation,
`humanInterjection` normalization, prompt-input `language.locale`, text-layout,
and chat-sidebar reactivity. No failing test imports
`context/server-session` or `global-sync/session-cache`; the only app importers
of `server-session` are `server-sync.tsx`, `session-activity-repair.ts`, and
their tests, which are not in the failing set. Their source modules are already
modified by other in-flight work in this shared checkout. The owned focused
suite and app typecheck are green.

## Cross-surface consequences

Renderer-only. No backend route, SQLite/EventV2, ACP, OXP/OFXP, MCP, Code Mode,
or tool-surface execution path changed, so tool-surface parity is unaffected.
Session identity, stream interest, stale/repair semantics, request scheduling,
and first-message seeding are unchanged. Eviction still drops renderer caches
only; authoritative repair stays the recovery path.

## Review and open gates

- `startup-hydration` replied no-objection: startup does not depend on
  suspended-event recency; `layout.tsx`/`server-sync.tsx` do not call
  session-sync content hydration or the estimator; agreed on the
  discarded-event fences plus seed/recovery tests.
- `integration-auditor` reviewed the direction and required: every
  eviction/drop path through the aggregate helper; status-only no-weight test;
  non-negative/exact randomized aggregate; saturation invalidation by all
  protection/weight changes; 40/200/1,000 protected token-rate no-rescan test;
  discarded-only touch skip; no FPS/installed-p95 claim; preserve the dirty
  history-cursor work. All are implemented/tested; the dirty history-cursor
  diff remains untouched.
- **Unverified:** installed Electron renderer frame timing, real heap/GC under
  six live provider streams, and end-to-end p95. The benchmark proves the
  per-event mechanism and scaling, not installed-app frame rate. A separate
  renderer/Electron measurement is required before any FPS claim.
