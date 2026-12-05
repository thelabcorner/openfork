# V1 summary snapshot envelope — 2026-11-30

Continuation of openfork-v2-message-serialization-2026-11-30.md. V1-first product performance remains the incident scope.

## Findings and implementation

The earlier summary-turn change eliminated whole-session hydration but still transferred and decoded every Part of the selected turn, including large tool results. It also performed that background work on the interactive reader. SessionSummary only needs the exact user Info, first nonempty step-start snapshot, and last nonempty step-finish snapshot.

- MessageV2.turnSnapshotEnvelope reads the target Info and marker candidates in one deferred read transaction, using a leased scan reader classified as analytics. The lease is released before snapshot.diffFull and the summary mutation. It reuses the original turn ownership predicate (persisted parentID, session guard) and canonical message time/id and part id ordering.
- Reuses producer-versioned legacyPartKind and legacyPartOpaque expressions, not another set of independently maintained flags. Historical and unknown-version cells use JSON type extraction; opaque-marked cells remain conservative candidates for normal Part decoding. The actual OPCL compressed-reference case was not separately tested. This retains the prior turn relation's limitations for opaque Message rows; it is not a new claim of full OPCL support.
- Existing full turnMessages remains available, and revert's materialized computeDiff shares the same pure snapshotBounds helper as summary. No transcript truncation, schema migration, or snapshot diff semantic change. The scan can still do SQL work proportional to historical messages and legacy candidate payload sizes. It does not guarantee constant time or memory for pathological opaque rows.

## Evidence

Red: new focused test failed before the snapshot-envelope implementation. Final summary-turn suite: 9 passed, 0 failed, 48 expectations; includes multiple assistants, host-owned targets, missing/non-user targets, revert, disabled snapshots, equal timestamp ordering, 13-assistant hydration boundary, unrelated malformed history, compaction, mixed current/legacy tool parts, unknown fact version, opaque-marked inline fixture, exact summary envelope and analytics reader admission.

Benchmark: packages/opencode/test/session/bench-summary-envelope.ts. Bun 1.4.4, actual file-backed database layer, 5,000 unrelated messages, 12 target assistants, 48 tool parts (half producer-certified, half legacy), 24 markers. Seven alternating measurements per path after warmup, exact envelope parity on every measurement.

| Total raw tool output | Former median ms | Envelope median ms |
|---|---:|---:|
| 192 KiB | 6.4816 | 6.0642 |
| 12 MiB | 41.3480 | 6.9087 |
| 48 MiB | 227.5963 | 25.1340 |

Resulting target/boundaries envelope is 146 UTF-8 bytes. These are isolated summary read timings, not end-to-end Git diff or installed navigation timings; legacy JSON still costs native work, and opaque rows may require full content.

Investigated an alternative V1 timeline recovery candidate query (bounded per-owner ID prefix via json_each + global sort before payload length calculation) on native Node 24 SQLite, 100k parts, 2k owners. Existing indexed query vs candidate median ms: 1 owner .066/.099, 20 owners 1.320/1.334, 200 owners 2.082/7.398. Exact selection parity but the proposed approach was worse at wide fanout; rejected it. No recovery SQL patch or new index. This fixture does not rule out a better recovery algorithm under giant-owner workloads.

Previous V2 production-route HTTP test rerun after concurrent Goal work became coherent: 1 passed, 39 expectations, full app HTTP fixture (exact bytes, empty page, agent-switch message order, next/previous cursor, invalid/conflicting cursor, missing owner). Previous startup blocker cleared for this run. Full unified SDK regeneration remains outstanding.

Scoped tracked diff check passed (CRLF notice only). Whole-package typecheck started; OXP history-admission failures interrupted observation of its result. No claim of a completed full typecheck in this record. No commit, installer, restart, or live DB mutation.

## Remaining incident gates

Actual HTTP disconnect-to-reader cancellation, allocation-owner attribution and long-running sidecar memory/GC/event-loop correlation, matched runtime-host navigation p95/p99, and installer/deployment acceptance. The live connection continues to fail history admission intermittently. The optimization is independently verified, not a claim that the installed incident is fixed.
