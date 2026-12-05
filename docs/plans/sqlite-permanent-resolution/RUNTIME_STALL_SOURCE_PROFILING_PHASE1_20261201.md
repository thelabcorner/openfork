# OpenFork common-runtime stalls — phase 1 instrumentation and amplification fixes
**Date:** 2026-12-01  
**Scope:** `packages/core`, `packages/opencode`; source-only, not installed/restarted.  
**Safety boundary:** Preserve all unrelated dirty worktree edits, all historical OXP/Session records, and the independent-ledger authorization gate. No production DB writes, migration, automatic sidecar recycle, or cutover is made by this change.

## Why this phase

A DeepSeek V4.1 Flash eight-worker read-only investigation covered event-loop stalls, SQLite locks/permits, V1 history retention, OXP admission, Swarm/supervision, sidecar lifecycle, usage readers, and media/tool-output amplification. Its findings were cross-checked against current source, not simply older performance notes.

Live external Node 24.21.0 sidecar samples independently showed event-loop delays exceeding observed GC pauses: before this investigative swarm, one window recorded ~1,105 ms maximum loop delay and ~83 ms maximum GC pause. During the additional load, a window recorded ~1,952 ms maximum loop delay and ~40 ms maximum GC pause. The native SQLite driver on Node uses a worker/subprocess; SQLite writer contention causes fiber/permit blocking but does not itself explain those JS event-loop delay maxima. Code-level synchronous work and retained workload require their own attribution.

The main unfinished strategic issue remains **mandatory OXP history admission on the primary Session EventV2 writer**. OXP `history-recorder.ts:70-81` calls `EventV2.publish`; the default writer is `db` in `event.ts:1299`, and foreground `BEGIN` retries allow up to 15,000 ms (`sqlite-busy.ts:79-83`). The independent ledger is still a source candidate, not a production-approved cutover. This phase does NOT bypass mandatory history or alter its authorization or durable semantics.

## Changes implemented

1. **Capture an OXP history request once.** In `packages/opencode/src/oxp/activity-recorder.ts`, `resilientRequestCapture` calls `OxpToolTranscript.requestTranscript` once and reuses the identical sanitized request, truncated flag and redacted flag. Previously `resilientRequestRecord` plus two separate `requestCaptureFlags` calls traversed the request three times. The existing JSON clone is retained for its current safety/shape contract; the durable history object stays compatible. New opt-in phase timings: `oxp.history.request.sanitize`, `oxp.history.request.clone` and aggregate `oxp.history.request.serializedChars`.
2. **Instrument synchronous durable-event work before the writer permit.** `packages/core/src/event.ts` now records separately `durable.payload.schemaEncode` and `durable.payload.stringify`, plus total encoded characters and fixed cardinality size histogram `durable.payload.size`. This distinguishes the synchronous JS work from the existing `durable.begin.wait` and `durable.transaction` timings. All extra clocks and histogram updates are behind `EventTrace.active()`.
3. **Instrument complete V1 history reload and processing.** `packages/opencode/src/session/message-v2.ts` adds `v1.history.snapshotScan` (async scan admission + transfer + hydration wall time), `v1.history.residencyIndex` (synchronous JS indexing), and `v1.history.filterCompacted`, together with aggregate `v1.history.reloadedMessages`, `v1.history.reloadedParts`, and bounded `v1.history.reload.parts` bucket counts. The metrics contain no Session IDs, message content or paths.
4. **Remove large text allocation amplification from retained tool output.** `packages/core/src/session/tool-output.ts` counts code points without `Array.from(value)` and newlines without allocating `value.match(/\\n/g)` arrays. Nonstreaming persistence gets its final total from `splitText` offsets and only recounts the final bounded chunk. Crucially, streaming `append` now computes character and newline metadata **before** entering the `BEGIN IMMEDIATE` transaction, rather than allocating/scanning under the shared writer permit. Unicode/code-point and retention semantics are preserved.

## Validation

The following suites ran against this checkout in package-local working directories (the repository root intentionally refuses direct `bun test`):

- `packages/opencode`: `bun test test/oxp/activity-recorder.test.ts test/oxp/tool-transcript-recorder.test.ts test/oxp/tool-transcript.test.ts test/session/message-v2-drain-history.test.ts test/session/message-v2-six-session-residency.test.ts --timeout 30000` — **46 passed, zero failed, 510 assertions**.
- `packages/core`: `bun test test/session-tool-output.test.ts test/event-trace.test.ts --timeout 30000` — **14 passed, zero failed, 46 assertions**.
- New regressions assert that one OXP begin produces exactly one request-sanitize and one request-clone timing; that durable event encode timings and size buckets are present only with tracing; that diagnostic state contains no secret literal; and that a multiline Unicode streamed tool output preserves code-point offsets, newline totals and complete pagination.
- `packages/opencode` `bun run typecheck` — **passed**.
- `packages/core` `bun run typecheck` — **blocked by an unrelated** `test/migration-checksum.test.ts(17,46)` error (a dynamic `string` is not assignable to a generated checksum literal union). This is outside the edited areas; no migration/checksum code was changed.
- Targeted `git diff --check` across all six modified source/test files — **passed**.

## How to get discriminating runtime evidence

The changes are **source-only** until a new build is installed/launched. Do not assume the currently running sidecar has these probes.

On an explicitly configured diagnostic launch, set `OPENCODE_EVENT_TRACE=1` (optional `OPENCODE_EVENT_TRACE_DIR` to direct the JSONL path). `EventTrace` is opt-in, aggregates counters/durations, writes bounded JSONL at 15-second summary intervals, caps labels and buffering, and does not retain request/response bodies. For detailed sidecar GC/ELD/owner samples, set `OPENFORK_SIDECAR_MEMORY_DIAGNOSTICS=1`; unset/default is pressure-sampled (5-second sampling, emits pressure windows or a 60-second heartbeat). The diagnostic environment must be applied **at sidecar launch**; no live process was restarted in this work.

Interpret timings in conjunction with:
- `eventLoopDelayMaxMs`, `eventLoopDelayP95Ms` and `gcPauseMaxMs` from `[openfork:sidecar-memory]` records;
- `durable.payload.schemaEncode` / `durable.payload.stringify` vs `durable.begin.wait` to separate JS CPU from lock admission;
- `v1.history.snapshotScan` vs `v1.history.residencyIndex` / `v1.history.filterCompacted`, and `v1ResidentParts`, `v1ActiveDrains`;
- `oxp.history.request.sanitize` / `clone` and OXP `historyAdmission` phase histograms;
- `sqlitePermitOwners` and `OXP_HISTORY_UNAVAILABLE` incidents, plus physical WAL/checkpoint progress if available.

A 15-second aggregate timing window alone is **correlation, not definitive per-stall attribution**. To identify an exact synchronous stack, capture a bounded CPU profile of the Node sidecar in an authorized disposable/repro launch and align its timestamps with the above scalar signals. Do not write heap snapshots containing user content into general diagnostics.

## Still open — do not paper over

1. **P0: mandatory OXP admission depends on Session writer.** Complete independent-ledger cutover only after existing proof/migration/old-binary gates pass; never substitute a lossy optional history write or change fail-closed behavior.
2. **P0: long `BEGIN` retries hold a one-connection permit.** A correct remedy needs a separate admission/ownership design; simply releasing a permit inside an open transaction violates isolation.
3. **P0/P1: full V1 transcript reload on synthetic/prompt events and active drain residency.** Current tests prove proper cleanup when drains close; do not call all active resident parts a leak. Investigate incremental projection with version/sequence fencing.
4. **P1: retained `InstanceStore` project/service graphs have no approved idle eviction.** Eviction must respect generation/leases and active owners.
5. **P1: supervision observation relay retains `latest` tombstones; Swarm task-closure retries blocked eligible sessions.** Naively clearing either may violate stale-epoch fencing or unfinished-execution proof. Require isolated lifetime regression and explicit ownership policy.
6. **P1: unbounded retained tool output and repeat OXP retry fibers.** This phase reduces duplicate CPU and writer-held text scanning, **not** the durable history or output-storage volume.
7. **P2: external Node orphan reaper/liveness recovery.** Source reaper validates Electron utility entrypoints, not external Node children. A current live process inventory found one matching Node sidecar; orphan duplication is not proven for this run. Recovery needs exact process-incarnation proof, not kill-by-name.

**Result:** A measured CPU/work-amplification improvement and opt-in attribution hooks; no claim of complete runtime reliability or production deployment. Preserve the existing worktree and continue with bounded, falsifiable profiling and private-ledger cutover review.
