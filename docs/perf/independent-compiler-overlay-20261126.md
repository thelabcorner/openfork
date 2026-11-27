# Independent compiler overlay read: dense Session strategy (2026-11-26)

Scope: `packages/opencode/src/session/context/compiler.ts` only.
Test: `packages/opencode/test/session/context-compiler-overlay-performance-20261126.test.ts`.
Evidence class: **synthetic, isolated WAL fixture measured in this worktree** (not
installed Electron/sidecar verified). No live DB, migration, or runtime restart
was touched.

## Trigger and real call graph

`prompt.ts:4098` fetches `historyProjection.history()` once per provider-cycle
`step`; `prompt.ts:4124-4129` calls `EffectiveContextCompiler.compileForSession`
with that history and the explicit `Database.Service`. `prompt.ts:4133` then uses
`compiled.hadOverlays` to decide whether to run `validateEffectiveHistory`.

`compileForSession` reads `session_context_state` on the dedicated WAL reader
(`readDb`) and only consults overlay rows by `msg.info.id` inside `compile()`.

## Hypothesis

For a Session with more than `MAX_CACHED_ROWS` (64) overlay rows the complete-row
overlay cache cannot hold the result, so every provider cycle re-SELECTed and
Drizzle-JSON-decoded **every** historical `override_data` row, although only rows
whose message id appears in `input.messages` can affect compilation. Historical
compaction with 150 visible messages and 5k/20k overlays therefore scaled with
total overlay rows per cycle (CPU, GC, WAL reader time).

## Source change (narrow, one strategy decision)

- A Session whose *fresh full read* observes more than
  `MAX_DENSE_OVERLAY_ROWS = 4096` rows records a bounded, process-local
  `denseSessions` strategy hint on the existing `readDb`-keyed cache.
- Every Session at or below 4096 rows runs the **exact legacy single indexed
  SELECT** (no probe, no extra statement, no cache change): sparse/medium/common
  cases cannot regress.
- A known-dense Session uses one deferred read transaction that:
  1. establishes current truth with an indexed `SELECT message_id ... LIMIT 1`
     (`hadAnyOverlays`) in the **same** snapshot — this is why a stale hint after
     a writer deletes every row still returns `hadOverlays:false`;
  2. proves every overlay JSON value valid with native
     `json_valid(override_data) = 0` (no JS decode); any malformed row falls back
     to the legacy all-overlay SELECT and reproduces its fail-closed defect;
  3. re-reads the composite PK for the visible message ids only.
- The message-scoped subset is **never** stored under the Session-only cache key.
  Known-dense Sessions are removed from `directSessions`; `adoptComplete` keeps
  its original complete-set semantics for every non-scoped read.
- `hadOverlays` for a dense read is `true` iff the snapshot has any overlay row
  (off-tail included), matching the legacy read; the zero-visible-row fast path
  now returns `hadOverlays: hasAny`, not a constant.
- Churn bypass is preserved: while `now < cache.bypassUntil` the code keeps the
  single canonical SELECT and never adds scoped queries.

Threshold rationale: measured dense cost is roughly flat at ~2 ms (one deferred
snapshot + json_valid + scoped read), while the legacy full decode scales about
linearly. 4096 is safely above the observed break-even (~2k rows) and above all
common medium Sessions, so the boundary changes from "regression" to "win"
without moving a decode cliff (the source exposes no probe window at all).

## Raw measurement (isolated fixture, settled reader)

Fresh disposable WAL DB per cardinality, 150 visible hostile messages, 25
alternating samples, `p50`/`p95` in ms. Baseline = legacy full-overlay SELECT +
the same pure `compile()`; adaptive = actual production `compileForSession`.

| overlay rows | baseline p50 | baseline p95 | adaptive p50 | adaptive p95 | p50 ratio |
|---:|---:|---:|---:|---:|---:|
| 0 | 0.3084 | 0.9959 | 0.3265 | 0.6275 | 0.94 |
| 40 | 0.3360 | 0.5762 | 0.2290 | 0.3250 | 1.47 (cache hit) |
| 100 | 0.4095 | 3.0271 | 0.5986 | 0.7898 | 0.68 |
| 257 | 0.4637 | 0.7332 | 0.6454 | 1.0114 | 0.72 |
| 1024 | 1.1449 | 1.4553 | 1.3356 | 3.6926 | 0.86 |
| 4096 | 3.6119 | 5.5735 | 3.8033 | 7.4799 | 0.95 |
| 4097 | 4.0948 | 6.9151 | 1.9876 | 3.1415 | **2.06** |
| 5000 | 4.8740 | 10.4380 | 2.0009 | 2.9662 | **2.44** |
| 20000 | 20.0296 | 26.2402 | 4.2829 | 7.2150 | **4.68** |

Decision: 5k p50 -59%, 20k p50 -79%, 4097 -52%. No probe at or below 4096; 4096
itself is within run noise of baseline. >=20% gate met on every dense arm.

Independent coordinator rerun on the same final source (settled disposable
Session, 10 PASS / 1 opt-in skip / 0 FAIL, 146 assertions): 4096
`4.6825 -> 4.8827 ms` (unchanged legacy path), 4097 `5.1733 -> 1.8678 ms`
(2.77x), 5000 `4.7114 -> 1.8866 ms` (2.50x), 20000 `19.7296 -> 3.8947 ms`
(5.07x).

### Confounds and honest caveats

- The baseline arm excludes production's per-call `PRAGMA data_version` + cache
  bookkeeping. Those pre-existing costs are why 100/257/1024 look slower than the
  bare legacy pipeline (~+0.18 ms). The source change adds **no** statement or
  decode in that range, so it is not a regression introduced here; a same-harness
  pre-patch production run measured 100 rows at ~0.52 ms versus ~0.58 ms here
  under load.
- Earlier runs of this harness were contaminated by the compiler's intentional
  `CACHE_CHURN_WINDOW_MS`/`CACHE_CHURN_BYPASS_MS` write-storm bypass: seeding all
  cardinalities into one reader made later arms correctly fall back to the legacy
  SELECT. The reported table uses one fresh reader per cardinality after seeding,
  so each arm measures settled steady state. The write-storm bypass itself was
  **not** disabled or weakened.
- The 4097 boundary is a win, not a decode cliff: there is no probe window, and
  the strategy switch happens after a fresh full read.
- Machine load is visible (p95 spreads). Timing is logged as evidence only; CI
  asserts semantics, not wall-clock.

## Semantics verification

New test file (7 differential/semantic tests + 1 timing-evidence test) plus the
existing concurrency suite, all passing (`9 pass / 0 fail`):

- byte-equivalent differential oracle vs the complete-row `compile()` pipeline for
  0/40/300/300(600 visible)/5000 overlays, hostile pinned/excluded/edited/
  collapsed/signed-reasoning/host-STATE rows, and 1/3/6 concurrent Sessions;
- dense second-call oracle (5000 rows) exercises the deferred scoped path;
- malformed `override_data` still fails closed (legacy pipeline and production
  both fail); an unrelated malformed Session does not poison another;
- writer commits between cycles (including off-tail) are observed, no stale
  message-scoped subset;
- message-scoped reads are never cached under the Session-only key; off-tail-only
  dense overlays still report `hadOverlays:true`;
- deleting every overlay through a different connection after the dense hint is
  established returns `hadOverlays:false` and the canonical shallow copy;
- in-memory alias (`readDb === db`) stays authoritative across writes;
- `context-compiler-concurrency.test.ts`: 32 concurrent compiles do not queue
  behind a held foreground writer; file-backed cached overlays invalidate after
  real commits.

Validation run in `packages/opencode`:

```
bun test test/session/context-compiler-overlay-performance-20261126.test.ts \
         test/session/context-compiler-concurrency.test.ts   # 9 pass / 0 fail
bun run typecheck                                            # exit 0
git diff --check -- packages/opencode/src/session/context/compiler.ts  # exit 0
```

Not verified: installed Electron/OXP sidecar end-to-end latency, cross-process
multi-Session production trace, and GC/heap attribution. Those remain open
installed-runtime gates; no claims are made beyond the isolated measurements.
