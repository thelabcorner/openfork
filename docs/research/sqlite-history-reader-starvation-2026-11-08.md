# OpenFork V1 history-reader starvation — November 8, 2026

**State:** Targeted source remediation and disposable file-backed WAL regression verified. **Not installed or declared production-qualified.** Do not treat read-only observations of the live database as permission to mutate it.

## Incident and bounded evidence

The WebSeal Goal session `ses_e4710cb01ffeXQYwEqovuFi6Jx` surfaced a failed single-`part` lookup at approximately 22:51 UTC. Its exact session/message/part row was still present in the active `openfork.db`, and the screenshot query completed successfully via a separate read-only Bun SQLite connection. That database exposes all 18 requested columns. Other older databases in the same storage folder have legacy schemas but do not contain the affected session; there is no evidence that a missing-column migration caused this incident.

The production desktop log's lower-level cause was `SQLite connection permit unavailable after 30000ms; possible transaction dependency cycle`. Numerous unrelated SQL calls were stalled, while the single shared **interactive** SQLite reader repeatedly reported `sqlOrigin=Session.messages`, `processStage=executing`, `sqlHash=c21e056e`, and `sqlLen=552`.

The hash is not a guess: reproducing the exact 50-message `MessageV2.hydrate` SQL template and running `sqliteFingerprint` produced **`c21e056e`**. Its 50-message part query was repeatedly occupying the single interactive-reader permit. The logs establish severe head-of-line blocking; they do **not** independently prove a circular dependency or a SQLite engine defect.

Read-only production query-plan inspection confirmed `part_message_id_id_idx (message_id=?)` is used. A representative recent 50-message sample yielded 162 parts, 819,004 JSON-data bytes, maximum individual part 136,992 bytes; five single-query read timings were ~0.97–1.93ms and five 12-message-chunk read timings ~0.86–1.94ms in a separate process. These measurements support *admission/connection starvation*, not an intrinsically slow missing-index query. They are warm sample observations, not end-to-end in-process p99 benchmarks. Large physical WAL files do not establish logical uncheckpointed frames, database corruption, or a need to force a checkpoint.

## Source repair (no database migration)

1. `packages/opencode/src/session/message-v2.ts`: Introduced `historyPage`, moving complete `Part.data` history hydration to the already-existing, worker-backed leased scan pool instead of the interactive read connection. Its fallback keeps the caller's injected `Database.Service.db` semantics for in-memory/legacy fixtures.
2. `packages/opencode/src/session/session.ts`: Routed `Session.messages` (including limited pages) and `Session.findMessage` via `historyPage`, retaining original ordering and NotFound handling.
3. `packages/opencode/src/session/message-v2.ts`: Routed `stream` and `streamCompacted` through the same isolated reader path. `streamCompacted` retains an entire **DEFERRED WAL transaction** inside one lease to preserve snapshot consistency.
4. The V1 `makeDrainHistory` full prompt snapshot now takes an isolated leased reader **when the live Database service supplies one**. Standalone test fixtures without the service retain the explicitly supplied handle. The durable event-sequence frontier and message/part reads remain in one snapshot; no authority or event replay policy changed.
5. Paged `hydrate()` splits message-ID part lookups into 12-ID slices (with the existing `part_message_id_id_idx`), reducing per-query native-worker response size while preserving every part and its per-message order. The separate `hydrateSession()` **retains** its deliberately bounded `WHERE session_id=?` predicate rather than unconditionally expanding thousands of message IDs; its existing long-transcript test caught and prevented a regression here.
6. `packages/core/src/database/scan-read-pool.ts` and `database.ts`: Added an **optional per-call admission timeout** to `withScanDb`. Default analytics still fail admission after 3s; execution-critical history uses a bounded 30s lease admission. This does not add connections or change SQLite native busy timeouts, SQL permit ownership, transactions, cancellation, or COMMIT replay.
7. `packages/opencode/src/session/prompt.ts`: Goal-audit cycle history was independently found to call `MessageV2.page` on the **foreground writer**. A single exact-line substitution now uses `MessageV2.historyPage` so Goal auditing participates in the same isolation. This file already contained unrelated, concurrent uncommitted changes before this investigation; those changes were preserved, not replaced.
8. No schema changes, migrations, new indexes, user-session recreation, SQL data writes, forced checkpoints, vacuum, WAL deletion, reinstall or process restart.

## Executable verification

- `packages/core/test/database/scan-reader-admission-timeout-20261011.test.ts`: new extended-admission test shows default fast-fail, longer lease admission, cancellation-safe release, and no extra connection creation.
- `packages/core/test/database-scan-pool.test.ts` + the above: **5 passed, 0 failed**.
- `packages/opencode/test/session/messages-pagination.test.ts`: added an explicit scan-lease routing assertion, retaining all prior V1 history/part/pagination ordering tests.
- `packages/opencode/test/session/history-reader-isolation.test.ts`: new disposable file-backed WAL fixture pins the interactive reader in a DEFERRED transaction while `historyPage`, `streamCompacted`, and `makeDrainHistory` successfully reconstruct 55 messages on independent scan readers. Test **passed**, no live DB changes.
- Full focused `messages-pagination.test.ts`, `message-v2-drain-history.test.ts`, `history-reader-isolation.test.ts`: **62 passed, 0 failed** after the final preservation of the `hydrateSession` contract (earlier 61/61 before file-backed addition).
- Goal-audit semantic regressions `goal-audit-context.test.ts` and `goal-auditor-runtime-route.test.ts` after routing Goal's paged history: **14 passed, 0 failed**.
- `packages/core` `bun run typecheck`: **passed**.
- `packages/opencode` `bun run typecheck`: **blocked by a separate, already-dirty `src/session/prompt.ts:3307` TS2719 type incompatibility**, outside the one Goal-history call site changed here. The unrelated concurrent changes in that file were not overwritten. A broader test invocation returned **78 pass / 2 fail** in `conversation-control.test.ts`'s Context-history expectations. That code path was not directly changed here; absent a clean-baseline comparison the failures must remain **unresolved**, not asserted pre-existing.

## Deployment and performance closure gate

1. Preserve other agents' dirty changes and the live database. Do not use `git reset --hard`, `git clean`, forced WAL removal/checkpoint, or live schema rebuild.
2. Resolve/reconcile the separately owned `prompt.ts` typecheck and Context-history test failures, then rerun the full relevant Core and V1 Session suites.
3. In a **disposable file-backed database**, run mixed 1/3/6+ session workloads exercising full history hydration, UI/OXP single-part lookups, Goal/swarm recovery, active part writes, background analytics, and cancellations. Collect p50/p95/p99 admission waits, SQL execution latency, native worker acknowledgement, journal logical progress, memory, event-loop lag and WAL checkpoint backlog. Verify no lost/cross-session parts, no phantom Goal settlement, and exactly-once reattachment after crash.
4. Build and certify the packaged Windows desktop/sidecar/ACP artifact from a reconciled known-good source revision. Check that the installed runtime actually uses the new scan-reader dispatch, not merely source tests.
5. Only then perform a deliberate low-disruption installed-runtime upgrade, preserving active Session ownership and database files. Production qualification requires a repeat of the original failing WebSeal query under concurrent sessions and *absence* of new `OXP_HISTORY_UNAVAILABLE` cascades.

**Current conclusion:** The exact failure mechanism and targeted source fix are supported; source tests pass. The running packaged OpenFork desktop is **not** yet repaired by these uninstalled source changes.
