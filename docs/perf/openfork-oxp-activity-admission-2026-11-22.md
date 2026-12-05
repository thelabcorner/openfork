# OXP activity admission and cross-process SQLite writer latency

**Date:** 2026-11-22. **Owner:** oxp-admission (native Swarm peer).
**Scope:** `packages/opencode/src/oxp/activity-recorder.ts`,
`packages/core/src/oxp-activity/activity.ts`, OXP admission diagnostics, and
disposable fixture tests. No production database, installed Electron app, OXP
sidecar, Session, or approved root was read, written, restarted, compacted, or
migrated.

## 1. Trigger and caller-visible path

The OXP server performs mandatory identity admission before every non-info tool
dispatch (`packages/opencode/src/oxp/server.ts:728-755`). `activity.begin`
returns only after:

1. bounded request shaping and correlation pseudonymization;
2. the isolated activity SQLite transaction (`Database.activityDb`, one
   connection, `BEGIN IMMEDIATE`, 350ms BEGIN retry budget);
3. optional separate lineage pages;
4. a durable `OxpHistoryRecorder.admit` EventV2 publish on the **primary**
   SQLite writer (15s BEGIN retry budget).

The server's `activityBegin` histogram therefore spans both the optional
activity transaction and the durable history projection. A failure in either
path is converted to `OXP_HISTORY_UNAVAILABLE` and the tool is not dispatched.

Live historical evidence from `openfork_info(diagnostics)` (cumulative, 5,749
calls): `activityBegin` p50 4.922ms, p95 upper 563.475ms, p99 upper
2,019.033ms, max 14,579.52ms; `toolCall` p95 upper 15,001.587ms. This is not a
controlled benchmark and does not by itself identify the cause.

## 2. Disposable fixture method

`packages/opencode/test/oxp/oxp-activity-admission-latency-20261122.test.ts`
builds the real `OxpActivityRecorder -> Core OxpActivity -> Database.activityDb
-> EventV2` graph against a temp file-backed WAL database. A real second Bun
process (`oxp-activity-admission-writer.ts`, `bun:sqlite` only) holds or cycles
`BEGIN IMMEDIATE` on a probe table; the parent waits for an explicit `READY` or
`LOCKED` line, never a sleep. The fixture records:

- caller-visible `beginTotal` p50/p95/p99/max and per-tool strata;
- `prepare`, `activityTransaction`, `links`, `historyAdmission`, `settleTotal`
  phase histograms;
- SQLite worker lane `workerQueue`, `nativePrepare`, `nativeExecute`,
  `delivery`, `permitWait`, `roundTrip` with
  `OPENFORK_SQLITE_WORKER_TIMING=1`;
- `monitorEventLoopDelay` and GC observer scalars;
- a deterministic 800ms `Atomics.wait` event-loop block;
- exact durable row counts and duplicate-ID checks.

Commands:

```text
# packages/opencode
$env:OPENFORK_SQLITE_WORKER_TIMING="1"
bun test test/oxp/oxp-activity-admission-latency-20261122.test.ts --timeout 120000
bun test test/oxp/activity-recorder.test.ts test/oxp/activity-link-sqlite-recovery-20261011.test.ts test/oxp/diagnostics-ax.test.ts test/oxp/activity-identity.test.ts --timeout 120000

# packages/core
bun test test/oxp-activity.test.ts test/oxp-permanent-history-smoke.test.ts --timeout 120000
bun run typecheck
```

## 3. Measured attribution

### 3.1 Isolated, no competing writer (after the repair)

| Sessions | Calls | p50 ms | p95 ms | p99 ms | max ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 19 | 3.190 | 4.144 | 4.848 | 5.024 |
| 3 | 27 | 46.737 | 48.692 | 49.618 | 49.942 |
| 6 | 36 | 92.293 | 94.274 | 97.469 | 98.956 |

All calls succeeded. Six concurrent sessions intentionally queue on the single
activity writer; this is internal admission serialization, not a WAL lock.
Event-loop p99 3.973ms, max 6.279ms; Bun reported no GC entries (runtime-harness
independently found GC entries unsupported by this Bun build). Activity lane
native-execute p95 25ms bucket, delivery p95 1ms, permit-wait p95 1ms.

### 3.2 One 500ms competing writer hold (pre-repair probe)

`beginTotal` 535ms, `activityTransaction` 526ms, `historyAdmission` 6ms. The
563.475ms histogram bucket is exactly the live `activityBegin` p95 upper bound.
The activity transaction was waiting on the WAL writer, not executing SQL.

### 3.3 Six concurrent calls against a 900ms writer hold

| Variant | Result |
| --- | --- |
| Pre-repair | 3/3-6/6 fail; elapsed 808-913ms despite the 650ms deadline; 2 `OXP_ACTIVITY_TIMEOUT`, 1 `SQLITE_BUSY`; 0 rows |
| Post-repair | mean 636ms; p50 676ms; p95 974ms; 4/6 deadline; 0 rows |

The 650ms Effect timer still cannot preempt a single uninterruptible native
BEGIN/COMMIT, so the observed wall time can exceed 650ms. The interruptible gate
removes the invisible multi-caller queue; it does not claim a hard wall-clock
bound.

### 3.4 Six concurrent calls against a 450ms/5ms writer loop (pre-repair)

6/6 failed; p50 1,402ms; max 2,237ms; 5 deadline outcomes. SQLite activity lane
`permitWait` p95 bucket 5,000ms while native-execute p95 25ms and delivery p95
1ms. This is the exact shape of the live `activityBegin` p99 ~2s.

### 3.5 Six sessions x 4 rounds against a 250ms/5ms writer loop

Pre-repair representative run:

- `beginTotal` p95 7,234.6ms, p99 8,681.5ms;
- `historyAdmission` p95 6,028.8ms, p99 8,681.5ms, max 7,846.4ms;
- `activityTransaction` p95 271.7ms;
- primary SQL worker p95 1ms.

Post-repair representative run:

- activity lane `permitWait` p95 1ms (was 5,000ms bucket);
- `activityTransaction` p95 676ms, max 652ms;
- `historyAdmission` p95 12,501ms, max 11,247ms;
- `beginTotal` p95 8,681ms, p99 12,501ms, max 11,415ms;
- primary lane `permitWait` p95 10,000ms bucket; primary native SQL p95 25ms;
- 15/24 succeeded, 9 fail-closed, no duplicate invocation IDs.

Run-to-run variance is real: a shorter writer window can produce
`historyAdmission` max 9.2ms because the history commit wins the writer race.
The deterministic 2s publish probe below isolates the mechanism.

### 3.6 Deterministic history-projection probe

A mocked durable EventV2 publish that sleeps 2s makes `recorder.begin` return in
2,002.3ms; `historyAdmission` p50 upper is **2,019.033ms**, exactly the live
`activityBegin` p99 upper bucket, while `activityTransaction` max is 0.96ms.
This proves the durable history projection is inside the caller-visible begin
path and can dominate it without any activity SQL cost.

### 3.7 JS scheduling vs DB lane

A fake Core activity `begin` that sleeps 10s (interruptible, no DB) produces a
650ms deadline at 652.1ms. Blocking the JS event loop for 800ms moves the same
deadline to 846.0ms (another run: 858.6ms). The Effect timeout is timer-based
and cannot fire while the loop is blocked. This is scheduling delay, not native
SQL or delivery.

## 4. Root cause

1. **Invisible activity connection queue.**
   `packages/effect-drizzle-sqlite/src/effect-sqlite/session.ts:118-184`
   acquires the transaction connection inside `Effect.uninterruptibleMask`; the
   body alone is restored. The single `Database.activityDb` connection
   (`packages/core/src/database/database.ts:346-384`) therefore queues callers
   in an uninterruptible region. The recorder's `timeoutOption(650)` cannot
   preempt that wait. Measured activity-lane permit wait p95 5,000ms bucket,
   native-execute p95 25ms.
2. **Unsafe whole-transaction replay.**
   The old `recordWrite` wrapped the entire Core activity transaction in
   `retrySqliteBusyCause(450ms)`. A post-BEGIN or lost-COMMIT busy could already
   have committed invocation/counter rows; replaying the transaction could
   duplicate attribution. Core `AGENTS.md` allows only a rejected native BEGIN
   to be retried.
3. **Durable history projection on the primary writer.**
   `OxpHistoryRecorder.admit` calls `EventV2.publish` for a durable event whose
   commit is `Effect.uninterruptible` on `database.db`
   (`packages/core/src/event.ts:1225-1233`). The primary BEGIN retry budget is
   15s (`sqliteBeginRetryElapsedMs`). This work is awaited by `begin` but is
   outside the 650ms activity deadline. Measured history admission p95
   6.0-12.5s while primary native SQL p95 is 1-25ms; the synthetic 2s publish
   reproduces the exact 2,019.033ms live bucket. This is the dominant long tail
   and the source of repeated `OXP_HISTORY_UNAVAILABLE` fail-closed denials.

## 5. Implemented source repair

### `packages/core/src/oxp-activity/activity.ts`

- Added one FIFO, interruptible `Semaphore` around all activity writer
  operations (`begin`, `beginUnattributed`, `settle`, `link`, `linkMany`,
  `interruptHostRun`, `rename`, `regenerateTitle`, `registerSession`, `archive`,
  `deleteHistory`). The underlying connection still serializes; the difference
  is that queue wait is now interruptible, so the optional deadline and caller
  cancellation can preempt it. Measured activity permit-wait p95 dropped from
  the 5,000ms bucket to the 1ms bucket.
- `link`/`linkMany` retry only the single `INSERT ... ON CONFLICT DO NOTHING`
  statement (450ms bounded, SQLITE_BUSY only). This statement is independently
  idempotent; no transaction body or COMMIT is replayed.
- The activity-row write remains mandatory and fail-closed before dispatch.

### `packages/opencode/src/oxp/activity-recorder.ts`

- Removed the generic whole-transaction retry. `recordWrite` now performs one
  attempt inside `timeoutOption(650)`; post-BEGIN/ambiguous outcomes propagate
  as typed `HistoryUnavailable` and are never replayed.
- Added phase timing for prepare, activity transaction, links, history
  admission, begin total and settle total, plus bounded counters for deadline,
  late-success, admission/link/history/settle failures. The diagnostics module
  is internal/test-visible; it is deliberately **not** exposed through
  `server.ts`, per integration-auditor review.
- Preserved fail-closed behavior: activity-row failure still prevents dispatch.
  History-projection failure still fails closed today; decoupling it is the
  blocked item below.

### Diagnostics

`packages/opencode/src/oxp/admission-diagnostics.ts` is a fixed-phase,
fixed-counter, scalar-only module. It retains no tool names, arguments, paths,
prompts, Session/message IDs, SQL text or payloads. Histograms use the existing
bounded `latency-histogram` implementation.

## 6. Exact-once and negative tests

- `a possibly committed activity side effect is never replayed after a late
  ambiguous outcome`: a fake Core transaction records one side effect, then
  outlives the 650ms deadline. Assertions: exactly one attempt, exactly one
  side effect, typed failure, `deadlineExceeded=1`, no replay.
- `a writer outliving the activity lane budget fails closed with zero durable
  rows`: a real second-process 1,200ms writer hold makes `recorder.begin` fail
  in ~286ms with `OXP_HISTORY_UNAVAILABLE`; `oxp_invocation` count is 0 and the
  tool is not dispatched.
- Updated the recorder retry test to assert one attempt for post-BEGIN busy and
  constraint outcomes, not three/two speculative retries.
- Six-session writer fixture asserts no duplicate invocation IDs and no more
  than one durable invocation row per successful begin.
- The existing link recovery tests still prove transient contention inside the
  safe idempotent-statement budget recovers silently, while sustained
  contention records a fixed-operation incident and preserves tool flow.

## 7. Verification

- `packages/core`: scoped typecheck of
  `src/oxp-activity/activity.ts` -> 0 errors. The full package typecheck
  currently has **1 unrelated error** in
  `test/bench-decompress-clone-parse.ts(1017) TS18048` from the decompression
  peer's benchmark file; no error is in this change.
- `packages/opencode`: `bun run typecheck` -> only the documented pre-existing
  `src/session/prompt.ts:3326 TS2719`; no errors in this change.
- OXP admission/recorder/link/diagnostics/identity tests: **44 pass, 0 fail**.
- Core OXP activity/history tests: **22 pass, 0 fail** in the owner run; the
  independent integration-auditor run observed 36 pass / 251 expect.
- `git diff --check` on changed tracked files: clean.
- All numbers are disposable-fixture/source-level. No installed Electron,
  renderer, IPC, live sidecar or production database p50/p95 is claimed.

### Independent review status

Integration-auditor verdict at 2026-11-23 05:19: **OPEN (A+B PASS; C1 OPEN)**.
A+B is accepted as a correct and safe scoped repair. The history-projection
tail is **not closed** and no latency-closure claim is made. C1 is acceptable
only as a separate coordinator-approved task with bounded count and bytes,
identity/activity-row fail-closed preservation, admission-before-settlement
ordering, bounded drop diagnostics, backfill reconstruction, restart/
cross-process/drop tests, and matched 1/3/6 before/after with the same writer
window. The 2s deterministic probe and exact-once negatives remain gates.

## 8. Blocked safety gate: durable history projection tail

The remaining 11s tail is the durable EventV2 history projection, not the
activity writer. It cannot be bounded from the owned files because the EventV2
commit is uninterruptible and its primary-lane BEGIN retry is 15s.

Two options were identified:

- **C1 (preferred):** bounded FIFO history-projection queue owned by the
  recorder. `begin` waits briefly for admission ordering, then returns; the
  queue serializes admission before settlement, is bounded, drops with a
  diagnostic, and the existing `OxpHistoryBackfill` reconstructs the read model
  from `oxp_invocation` / `oxp_invocation_detail`. The mandatory activity row,
  identity, authorization and fail-closed tool gate remain unchanged. This
  changes the current fail-closed history-projection guarantee asserted by
  `activity-recorder.test.ts:1151`.
- **C2:** move history admission onto a short-retry activity lane. This requires
  EventV2/Database ownership outside this task's files and only converts 11s
  hangs into fast fail-closed denials; it does not preserve successful history
  admission under contention.

C1 was sent to the coordinator and integration-auditor for an explicit decision.
It was **not applied** without approval. The deterministic history-path test
(2s synthetic publish, exact 2,019.033ms bucket) and the exact-once tests are
the negative gate for any future implementation. Do not bypass identity
admission, discard the mandatory activity row, increase the 650ms deadline, or
replay a possibly committed mutation to make this tail disappear.

## 9. Remaining unverified

- Installed Electron/OXP sidecar p50/p95 after this source change: not measured.
- Cross-process cumulative safety of the full production workload: not claimed;
  the fixture is one disposable WAL writer plus one recorder process.
- C1/C2 effectiveness under a continuously busy foreground Session writer:
  modeled from the deterministic history-path probe, not installed.
- Bun's GC observer produced no entries in this fixture; event-loop delay and
  SQLite worker timings are the measured scheduling evidence.
