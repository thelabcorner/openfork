# Independent audit: compaction prune full-history hydration (read-only)

**Date:** 2026-11-26
**Lane:** `obvious-round3-20261126/prune-read` (read-only; no source edits)
**Scope:** `packages/opencode/src/session/compaction.ts` `prune()` and its
`Session.messages()` read. Source is dirty from another owner; this audit did
not mutate `compaction.ts`, `message-v2.ts`, `session.ts`, schema, migrations,
or any live database.
**Verdict:** confirmed redundant read, concrete safe design, **NO-GO on
implementation in this worktree** (owner files dirty/uncoordinated).

## 1. Trigger and real call graph

- `prompt.ts:5017` calls `maybePrune(sessionID)` once at terminal (quiescent)
  turn completion, forked into the session scope.
- `prompt.ts:665-684` throttles `prune` to at most once per 60s per Session
  (`PRUNE_MIN_INTERVAL_MS`). `prune` is **not** invoked per provider step.
- `compaction.ts:685-735` `prune()` calls
  `session.messages({ sessionID })` with **no `limit`** (line 690).
- `session.ts:2077-2100` with no `limit` loops `MessageV2.historyPage` in
  50-message pages until exhausted, hydrating **every** message and **every**
  Part (including full tool `state.output` JSON) and returning one in-memory
  `WithParts[]` for the whole transcript.
- The scan that actually consumes that array walks newest→oldest and
  deterministically stops at the first:
  - admitted compaction checkpoint assistant message (`compaction.ts:710`), or
  - already-pruned tool Part (`part.state.time.compacted`, `compaction.ts:716`).
  It also skips Part scanning entirely until two semantic user turns have been
  seen (`compaction.ts:708-709`).

So the read is O(all messages + all Part bytes) across the whole Session, while
the decision is O(recent suffix bounded by the barrier/compacted stop or, on a
session's first prune only, O(history)). The throttle bounds frequency, not the
per-run read.

Cost dimensions: message count, Part count, Part JSON bytes (tool output),
decode/parse CPU and heap in the sidecar, shared scan-pool occupancy. It does
**not** add first-token latency directly because the call is forked after the
turn completes; the measurable impact is shared sidecar CPU/heap/scan-pool
contention that can delay concurrent prompt work. This is an off-path hot path,
not the synchronous prompt read.

## 2. Ownership

- `MessageV2.historyPage` / `pageOn` (message-v2.ts) is the canonical history
  page reader, including the `withScanDb` scan-pool lease.
- `Session.messages` (session.ts) owns the "accumulate the whole transcript"
  convenience shape; `prune` does not need that shape.
- `SessionCompaction.prune` owns the prune policy (2-turn gate, 40k protect,
  20k minimum, protected tools, compacted/barrier stop).
- Correct narrow owner: a `MessageV2`-owned **backward page iterator** (reusing
  `pageOn`/`historyPage`, scan-pool lease preserved) consumed by the prune
  policy. Do not duplicate the cursor SQL in a new file.
- The authoritative compaction barrier is the same admission rule already used
  by `CompactionAdmission.hasUsableSummary`/`completedCompactions`; a streaming
  scan must detect it inline, not materialize `completedCompactions` first.

## 3. Baseline vs streaming page cursor (synthetic, disposable)

Probe: `node_modules/.cache/openfork-performance/obvious-round3-20261126/prune-read/probe.ts`
(Bun 1.4.4, in-memory SQLite, disposable; never reads live OpenFork data).
It models the exact 50-message backward `pageOn` cursor, Part hydration and
`JSON.parse` cost, the exact prune predicate, `completedCompactions`, and
legacy turn provenance. It is a **mechanism** benchmark, not an installed-app
measurement.

Fixture baseline: 300 turns (600 messages), 6 completed 24 KiB tool outputs in
older turns, small recent outputs, text Parts, one `skill` tool in the scanned
region, one non-completed tool Part, and a compaction/compacted boundary per
scenario (42.5 MiB of hydrated message+Part JSON). Timings are median/p95 of
7 warm runs.

| Scenario | Canonical full hydration | Canonical 50-page backward, early stop | Speedup | Hydrated bytes | Candidate IDs / writes |
|---|---|---|---|---|---|
| Cold first prune (no barrier, no compacted) | 20.91 ms / p95 25.80 | 21.33 ms / p95 31.26 | 0.98x | 42.52 → 42.52 MiB (0%) | 1,710 / write — identical |
| Steady state (recent compacted Part) | 21.35 / 26.25 | **0.62 / 0.78** | **34.5x** | 42.52 → **1.06 MiB (97.5% less)** | 0 / no write — identical |
| Steady state with write window | 22.65 / 24.17 | **1.53 / 2.84** | **14.8x** | 45.23 → **3.77 MiB (91.7% less)** | 35 / write — identical |
| Admitted barrier at turn 280 | 20.76 / 24.94 | **0.65 / 0.87** | **32.2x** | 42.51 → **1.06 MiB (97.5% less)** | 24 / no write — identical |
| Admitted barrier + write window | 20.89 / 21.41 | **0.77 / 1.06** | **27.2x** | 42.75 → **1.29 MiB (97.0% less)** | 63 / write — identical |
| Pending marker must not barrier | 22.33 / 23.58 | 21.57 / 25.96 | 1.04x | 42.51 → 42.51 MiB (0%) | 1,704 / write — identical |
| Same-time tie ordering | 20.56 / 22.93 | **0.68 / 0.78** | **30.0x** | 42.52 → **1.06 MiB (97.5% less)** | 0 / no write — identical |

Scaling of the steady-state case (canonical 50-page; same fixture family,
12 KiB outputs): canonical 17.73 → 46.42 → 92.77 ms and 23.11 → 69.35 →
115.65 MiB at 300/900/1500 turns; streaming reader 1.09 → 1.36 → 1.64 ms and
1.92 → 1.92 → 1.93 MiB. The current read grows with full history; the
backward page reader is constant once a compacted Part/barrier is near.

### Rejected alternative: adaptive small pages first

Starting with 8-message pages and widening to 50 stopped early in steady state
(1.26-2.32 ms, 94.7% fewer bytes) but was **0.88-0.91x** on the cold/no-boundary
path (26.06 vs 22.89 ms median; 22.5 vs 20.61 ms in a second run), because it
paid extra page queries before discovering the scan must reach the beginning.
Verdict: use the canonical 50-message page size; it is parity on the unavoidable
full scan and still stops after one page in steady state. Do not tune page size
down without a separate installed-app measurement.

### Rejected alternative: `context_*` Part facts only

`context_tokens` is `ceil(length/4)` (`context-part-facts.ts:12`), while
`Token.estimate` is `round(length/4)` (`core/util/token.ts:5`); using the fact
column as an exact substitute changes the 40k/20k threshold arithmetic. The
schema also has no compacted-time fact. Using `context_*` would require a new
producer column/schema and is not safe as-is. No schema change attempted.

## 4. Correctness / parity evidence

- Candidate ID arrays were compared **element-by-element and in order** between
  the canonical full-hydration algorithm and the streaming reader for every
  scenario above; all matched, including `wouldWrite` and `pruned` totals.
- Admitted barrier: pending compaction markers and non-usable/failed summaries
  did **not** stop the scan (pending case scanned to history, same 1,704
  candidates as canonical).
- Protected tool: `skill` was present in the scanned region; both paths exclude
  it (parity of the full candidate lists).
- Non-completed tool Part (`running`) was skipped by both paths.
- Already-compacted Part stopped both scans at the same Part; later-only
  candidates were identical (including the 35/63 candidate write cases).
- Ordering: same-`time_created` ties are ordered by `(time_created, id)` in
  both paths; tie fixture parity passed.
- The streaming design removes the separate `completedCompactions(msgs)` scan
  by detecting the admitted checkpoint inline: a usable summary assistant whose
  parent marker is non-pending and whose `checkpoint_message_id` matches (or is
  absent). This is the same admission predicate; the first admitted summary
  encountered newest→oldest is exactly the canonical `break loop` point.
- No truncation: the reader keeps scanning (widening to 50-message pages) until
  the real stop condition or true history end. There is no silent cap.

## 5. Minimal safe producer-owned plan (blocked, not implemented)

1. In `MessageV2` (owner), add a backward page iterator that yields hydrated
   50-message pages newest→oldest, built from `pageOn` and the existing
   `withScanDb` lease. It must expose the same cursor contract
   (`more`/`cursor`) and raise `NotFound` only as `pageOn` does.
2. In `SessionCompaction.prune`, replace `session.messages()` +
   `completedCompactions()` with a loop over that iterator applying the exact
   existing predicate. Stop at the first admitted checkpoint or
   `part.state.time.compacted`. Keep the 2-semantic-turn gate, protected-tool
   set, `PRUNE_PROTECT`, `PRUNE_MINIMUM`, Part mutation and `updatePart` writes
   unchanged.
3. Keep the callback on the same scan pool as `historyPage`; do not fall back
   to the interactive reader for large Part output. Do not touch schema.
4. Regression tests: cold full scan equals the old candidate set; steady
   compacted stop equals the old candidate set with one page; admitted barrier
   stops and pending/errored candidates do not; `skill` and non-completed Parts
   are not candidates; same-time ordering; NotFound shape; writes happen only
   for candidate Parts.
5. Required after implementation: package typecheck, those targeted tests, and
   `git diff --check`; plus an installed-Electron/sidecar re-measure of prune
   CPU and concurrent prompt latency before claiming an end-to-end win.

## 6. NO-GO conditions observed now

- `packages/opencode/src/session/compaction.ts` is modified by another
  workstream (+809/-61 at audit time); no write.
- `message-v2.ts`, `session.ts`, and `prompt.ts` are also dirty; the correct
  cursor owner cannot be changed without coordination.
- A consumer-only helper in a new file would either duplicate the cursor SQL
  (violates single owner) or remain unwired dead code until `compaction.ts` is
  released.
- No installed-app measurement was possible without touching the live
  Electron/sidecar; the numbers above are isolated mechanism measurements.
- No source, test, schema, or migration change was made. Scratch probe is
  disposable and Git-ignored.

## 7. Unverified gates

- End-to-end sidecar CPU/heap and concurrent prompt latency on a real large
  Session (the synthetic fixture is cached SQLite; disk/WAL and sidecar IPC are
  not modeled).
- Behavior on OPCL/externalized (`context_opaque`) historical Parts; the plan
  uses canonical hydration so it should be exact, but this was not exercised.
- Interaction with concurrent compaction promotion during a prune page scan;
  the plan preserves the existing read-then-write semantics but should be
  tested with a concurrent checkpoint commit.

## 8. Independent review

Not yet requested. Per the swarm contract, a risky cross-layer change needs a
named peer review and a live file claim before implementation; this lane
deliberately stopped at read-only evidence.
