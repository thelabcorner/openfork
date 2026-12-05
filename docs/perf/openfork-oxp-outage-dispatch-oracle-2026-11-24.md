# P0 OXP history-admission outage: independent file-backed dispatch oracle

**Date:** 2026-11-24. **Task:** `swt_b_9d209fe72e2b89405a8ff5d7fb7cc8d6f1795e04`.
**Mode:** test-only / read-only production audit. **No production source edit was made.**
No installed Electron app, OXP sidecar, live/production database, Session, approved
root, migration, or deployment was read, written, restarted, or modified.

**Source revision:** `e24d916bf60f8212736aa1c6eae5999def47c99d`
(`git rev-parse HEAD` in `/webstormprojects/opencode`).

**Audited source hashes (SHA-256, first 16):**

| File | Hash |
|---|---|
| `packages/opencode/src/oxp/server.ts` | `ce37ba5194dde773` |
| `packages/opencode/src/oxp/activity-recorder.ts` | `bda97209654a2405` |
| `packages/opencode/src/oxp/admission-diagnostics.ts` | `d21ecb0f42155f02` |
| `packages/core/src/oxp-activity/activity.ts` | `463ed1f293f39818` |
| `packages/core/src/oxp-activity/history-recorder.ts` | `0b0360396c774fa4` |

**New fixture hashes (untracked, test-only):**

| File | Hash |
|---|---|
| `packages/opencode/test/oxp/oxp-history-outage-dispatch-oracle-20261124.test.ts` | `69A9A73E3AE0F195` |
| `packages/opencode/test/oxp/oxp-outage-oracle-writer.ts` | `43ED340087A7A2CB` |

## 1. Reproduction command and environment

```powershell
cd packages/opencode
bun test test/oxp/oxp-history-outage-dispatch-oracle-20261124.test.ts --timeout 120000
```

Result: **3 pass / 0 fail / 83 expect**, 15.98 s. Bun 1.4.4, win32 x64.
Raw JSON report: `node_modules/.cache/openfork-performance/oxp-outage-oracle/report.json`
(repository-local, Git-ignored; disposable). The test's database and approved root
are deleted after the run. The only persistent process is a disposable second Bun
process that imports `bun:sqlite` and holds/cycles `BEGIN IMMEDIATE` on a
parent-created probe table inside that same disposable database.

The fixture runs the **actual production dispatcher**,
`OxpServer.Service.execute(name, args, meta, signal)` (`server.ts:705-839`), with
the production `OxpServer`, `OxpRoot`, `OxpConfig`, `OxpActivityRecorder`,
`OxpActivity`, Database, and capability graph. It does not call the recorder in
isolation.

## 2. Executable RED: held WAL writer (before dispatch)

One real writer held `BEGIN IMMEDIATE` for 1.8 s after a `LOCKED` line. Eleven
requests started concurrently through the production dispatcher.

| Probe | Result | Error code | Elapsed |
|---|---|---|---|
| `read` (direct) | fail | `OXP_HISTORY_UNAVAILABLE` | 330.8 ms |
| `find` (direct) | fail | `OXP_HISTORY_UNAVAILABLE` | 645.5 ms |
| `capability` list | fail | `OXP_HISTORY_UNAVAILABLE` | 938.7 ms |
| `capability` describe(`read`) | fail | `OXP_HISTORY_UNAVAILABLE` | 652.8 ms |
| `capability.call(read)` | fail | `OXP_HISTORY_UNAVAILABLE` | 653.1 ms |
| `read` path escape (`../outside.txt`) | fail | `OXP_HISTORY_UNAVAILABLE` | 653.5 ms |
| `read` missing `path` | fail | `OXP_HISTORY_UNAVAILABLE` | 653.8 ms |
| unknown tool `oxp_definitely_unknown` | fail | `OXP_HISTORY_UNAVAILABLE` | 654.0 ms |
| `write` new file (mutation) | fail | `OXP_HISTORY_UNAVAILABLE` | 654.3 ms |
| `openfork_info` `status` | **success** | — | 4.3 ms |
| `openfork_info` `diagnostics` | **success** | — | 1.3 ms |

Assertions: every admitted operation failed closed; the `write` target
`blocked.txt` did not exist; the path-escape error did not contain the outside
file's secret; `status` contained the production `schemaFingerprint`; the phase
snapshot had only fixed keys. This reproduces the live asymmetry: **status works
while read/find/capability discovery fails**, because `openfork_info` (status and
diagnostics) is the only non-admitted `isInfoRead` path (`server.ts:729-755`).

The raw failure text is the exact SQLite error surface:
`OXP_HISTORY_UNAVAILABLE: Failed to execute statement class=TRANSACTION sqlite=SQLITE_BUSY`
for the first callers, then `OXP_HISTORY_UNAVAILABLE: Optional OXP activity recording
deadline exceeded; durable outcome may be unknown` for the queued callers.

## 3. Same requests without contention (authorization/argument/unknown contract)

After the writer was stopped, the same dispatcher returned the real owner errors:

| Probe | Result | Code | Elapsed |
|---|---|---|---|
| `read` approved file | success | — | 55.8 ms |
| `capability.call(read)` (described contract) | success | — | 16.0 ms |
| `write` new file | success | — | 20.8 ms |
| `read` path escape | fail | `OXP_PATH_ESCAPE` | 11.7 ms |
| `read` missing `path` | fail | `OXP_INVALID_ARGUMENT` | 7.5 ms |
| unknown tool | fail | `OXP_NOT_FOUND` | 7.9 ms |

The successful write carried `mutation: { attempted: true, committed: true }` and
the exact committed file content. Both tool entrypoints (direct `read` and the
brokered `capability.call(read)`) were exercised with the real `read`/`write`
grants.

This distinguishes the phases: under contention a malformed/unauthorized/unknown
request may **incur the mandatory admission WAL attempt and be reported as
history-unavailable before its argument/authority/unknown classification**. It is
still never dispatched and never mutates. Without contention it reaches its real
owner and is denied/invalid/not-found. Classification deferral is not permission
to bypass; the semantic contract below preserves fail-closed dispatch.

## 4. 1/3/6 concurrent clients under a cycling writer

A second process cycled `BEGIN IMMEDIATE` at 220 ms hold / 8 ms release while each
client issued one unique `write`. Raw outcomes from the final run:

| Clients | Outcomes | Phase evidence |
|---|---|---|
| 1 | 1 failed `OXP_HISTORY_UNAVAILABLE` (310.8 ms); no file | `activityTransaction` max 309.9 ms; `historyAdmission` not reached |
| 3 | 3 succeeded (505.5, 520.3, 535.0 ms); all files committed with `mutation.committed=true` | `activityTransaction` 244.7 ms mean / 257.5 ms max; `historyAdmission` 2.0 ms mean (2.2 ms max); `settleTotal` 264.4 ms mean |
| 6 | 6 failed `OXP_HISTORY_UNAVAILABLE` (311.1-694.7 ms); no files | `activityTransaction` 596.3 ms mean / 694.1 ms max; `deadlineExceeded=4`; `historyAdmission` not reached |

These are timing-dependent writer-cycle samples, not a service-level p95 claim.
They show the two distinct costs that can produce caller-visible failure:
`activityTransaction`/writer admission (dominant here) and, when an activity
transaction wins a release gap, the separate `historyAdmission` publication
(2 ms in this run; the predecessor measured multi-second history waits under a
slower writer loop). **The 650 ms deadline is per `recordWrite` activity attempt,
not a whole-begin bound, and it does not wrap history publication.** A late
native commit remains an unknown outcome and is never replayed.

Every failed mutation had no file effect; every successful mutation had its exact
committed file. No duplicate or unadmitted mutation was observed.

## 5. Late settlement failure is not operation failure

A second graph replaced only `OxpActivityRecorder` with a test stub whose
`begin` succeeds and whose `success`/`failure` defect after recording the call;
the real dispatcher, capability, authority, and database remained production
code. Result:

- direct `read` succeeded (content intact) although successful settlement died;
- `write` succeeded, the file was committed, and the result carried
  `mutation { attempted: true, committed: true }` although settlement died;
- an invalid `read` kept its original `OXP_NOT_FOUND` while failure settlement
  died.

The current production `MutationResult` has only `attempted`/`committed`; it has
no `receipt` field. The dispatcher returns `afterResponse` separately when the
capability supplies it, and both are captured by the fixture. A late/defective
settlement must never be reported as a rolled-back or unknown user mutation; the
source boundary is `server.ts:775-835` (settlement `Effect.catchCause` returns the
original operation result).

## 6. Diagnostics exposure (implemented) and bounded phase contract

`admission-diagnostics.ts` owns fixed-cardinality, privacy-safe phase
histograms: `prepare`, `activityTransaction`, `links`, `historyAdmission`,
`beginTotal`, `settleTotal`, plus ten fixed counters and the 650 ms deadline
state. The coordinator approved a separate source patch in
`OxpServer.diagnosticsReport` (`server.ts:140-154`) that now exposes
`admissionPhases: OxpAdmissionDiagnostics.snapshot()` on both explicit
authorized diagnostics surfaces: `openfork_info action=diagnostics` and the
direct `openfork_diagnostics` tool. `status` remains the compact
transport-compatible fallback and does not carry `admissionPhases`.

This oracle was refreshed for that additive exposure. Under the held writer it
asserts that both diagnostics surfaces succeed and that their payloads:

- contain exactly `admissionPhases`, `incidents`, `capacity`, `retained`,
  `latency`, `parentToolObservation`, `note`;
- expose exactly the six fixed phases, ten fixed counters and three deadline
  scalars; histogram member keys are limited to `count`, `meanMs`,
  `p50UpperMs`, `p95UpperMs`, `p99UpperMs`, `maxMs`;
- expose only finite non-negative numeric values and safe-integer counters;
- retain no args, SQL, paths, tool names, prompts, Session/message IDs, or
  payload data (the serialized snapshot is checked against those patterns and
  against the fixture's root/prompt text);
- do not add a new endpoint or permission, do not perform SQL, and do not
  become a non-admitted dispatch path.

`status` explicitly does **not** contain `admissionPhases`, and the direct
`openfork_diagnostics` surface is the only additional exposure. The
agent-catalog privacy/fixed-cardinality test
(`test/oxp/oxp-admission-diagnostics-exposure.test.ts`, 3 pass / 56 expect) and
this dispatcher oracle both guard that shape. A future widening fails both.


## 7. Authoritative semantic contract (as observed)

1. **Admission precedes dispatch** for every tool except `openfork_info`
   (`status`/`diagnostics`/`capabilities`) — `server.ts:705-755`. A begin failure
   returns `OXP_HISTORY_UNAVAILABLE` or `OXP_ACTIVITY_TIMEOUT` and the tool does
   not run.
2. **No mutation without mandatory durable admission.** Denied/failed admission
   leaves no file effect. A write that returns success has been admitted and its
   mutation envelope says `attempted`/`committed`.
3. **Authorization/invalid/unknown are real owner decisions after admission.**
   Under contention they are masked by the earlier history failure (measured);
   without contention they return `OXP_PATH_ESCAPE`, `OXP_INVALID_ARGUMENT`, or
   `OXP_NOT_FOUND`. This deferral is not a bypass.
4. **Late settlement failure is not operation failure.** Settlement diagnostics
   are observable, but they must not rewrite a committed result, roll back a
   mutation, duplicate it, or report unknown success/failure. Settlement is
   awaited on the success path, so a slow settlement can add caller latency.
5. **The deadline is per activity attempt.** 650 ms wraps `recordWrite`, not the
   whole begin and not history admission. A timeout means the durable outcome
   may be unknown; it is never permission to replay a possibly committed
   activity/user mutation.
6. **`status` availability is not evidence that dispatch admission is healthy.**
   It bypasses `activity.begin`. Read/find/capability discovery do not.
7. **No silent history drop.** Current behavior is fail-closed before dispatch.
   If read-only degraded discovery is ever allowed, it must be an explicit,
   canonical, reported policy with completeness/absence markers — not a silent
   partial response — and it must not weaken mutation admission.

## 8. Why the live outage is consistent with this oracle

The user-visible pattern (recurring `OXP_HISTORY_UNAVAILABLE` /
`OXP_ACTIVITY_TIMEOUT` / `SQLITE_BUSY` on read/find/capability discovery while
`status` works, on both connectors) is exactly the dispatcher ordering reproduced
here: status/diagnostics skip mandatory admission; every other tool runs
`activity.begin` first. Both connectors share the same local writer/database, so
both can fail while status remains responsive. The screenshots' literal text was
not available as bytes in this audit context and is not quoted or inferred.

This fixture does **not** claim a live installed p95, a production DB diagnosis,
or that the history outbox exists. It is deterministic/source-supported evidence
of the request ordering and failure phases. The remaining live attribution
requires the now-implemented admission-phase exposure (or equivalent authorized
diagnostics readout) plus installed-runtime capture.

## 9. Limitations and unverified gates

- No installed Electron/OXP sidecar p95, no live/production DB read or write, no
  restart, no deployment.
- No claim about the two live connector endpoints' exact error text; screenshots
  were not accessible as file bytes.
- Concurrency outcomes vary with the writer cycle; raw samples are retained in
  the JSON report. The 3-client all-success / 6-client all-fail sample is not a
  latency SLO.
- No source fix to admission was attempted. The separately approved additive
  diagnostics exposure is implemented by agent-catalog in
  `OxpServer.diagnosticsReport`; this test-only lane refreshed its guard and did
  not edit `server.ts`. The correct next step for the outage is a separate owned
  change: decouple/bound history admission with complete semantics; do not
  merely raise the deadline, retry ambiguous writes, or disable audit.
- Existing activity/attribute repositories and file claims were not modified.

## 10. Files and commands

- Fixture: `packages/opencode/test/oxp/oxp-history-outage-dispatch-oracle-20261124.test.ts`
- Disposable writer: `packages/opencode/test/oxp/oxp-outage-oracle-writer.ts`
- Raw report: `node_modules/.cache/openfork-performance/oxp-outage-oracle/report.json`
- Command: `cd packages/opencode && bun test test/oxp/oxp-history-outage-dispatch-oracle-20261124.test.ts --timeout 120000`
- Typecheck: `cd packages/opencode && bun run typecheck` → 0 diagnostics (current tree).
