# EventV2 internal outbox-writer seam and WAL-safe historyDb

**Date:** 2026-11-22. **Task:** `swt_b_59c8e435e366e63bdcf7ef22256ef2a80d25805a`.
**Scope:** `packages/core/src/event.ts`, `packages/core/src/database/database.ts`,
narrow tests, and one test mock update. **No migration, schema, OXP outbox, live
DB, sidecar, or installed Electron change.**

## 1. Authority and review

- Native running Swarm task lease generation 1; explicit file claims:
  `packages/core/src/event.ts#publishOutbox-writer-seam`,
  `packages/core/src/database/database.ts#historyDb`,
  `packages/core/test/event-outbox-writer* + database/history-db*`, and this doc.
- exact-waiter, runtime-harness, and integration-auditor all reviewed the design.
  They returned conditional no-objection; the conditions are reflected below.
  No reviewer approved an unrestricted public writer option, a global-FIFO
  failure boundary, or a primary-lane fallback. Recorded reviews:
  exact-waiter `swmsg_df6979222ffeo6wHsUDoVXreBR`,
  `swmsg_df6d1a60bffeetEPDt4MWLdIRf`; runtime-harness
  `swmsg_df699c306ffeOXgL1Kl9fMmBaP`; integration-auditor
  `swmsg_df696c562ffe4jRg6FIS6k9X0D`,
  `swmsg_df6d107d0ffeHkpSiD3VIoKtGi`.
- No shared generated migration/schema file was touched. ACP usage is
  concurrently generating a per-message usage-ledger migration; the next outbox
  task must serialize migration generation and preserve all dirty generated
  files.

## 2. EventV2 internal seam

Added `EventV2.publishOutbox(definition, data, { id, writer, admit })`:

- Not a `PublishOptions.writer` escape hatch. It is a dedicated method whose
  only accepted writer is the exact cached `Database.historyDb()` object for
  this EventV2 instance. It fails closed before any write or notify when the
  definition is not durable or when `admit` is missing; a local/non-durable
  definition can never take the no-durable `publishEvent` branch through this
  method. A separate drainer-only service/token remains a future outbox task;
  the current guard is exact cached-object identity plus the module-private
  `WeakSet`/`WeakMap`, not an authorization boundary for arbitrary core code.
- Authentication is object identity plus a module-private `WeakSet`/`WeakMap`
  in `database.ts` (`isHistoryConnection`, `historyConnectionFile`). There is no
  exported forgeable marker. A second same-file connection, the primary
  connection, `readDb`, activity/control/scan lanes, foreign-file writers, and
  in-memory foreign writers are rejected with typed
  `EventV2.OutboxWriterRejected` **before staging or any write**.
- `historyDb` stores the realpath of the opened file; the test asserts the
  stored identity is `realpath(filename)` and `PRAGMA journal_mode=wal`.

`commitDurableEvent` gained an optional writer and uses one local
`txDb = writer ?? primaryDb` for:

- `stageEventPayload` (including jumbo chunk staging);
- the immediate transaction and sequence read/advance;
- `admit(seq, txDb)` (the future outbox CAS point);
- projectors;
- the event row, payload-ref increment, semantic index and commit hook.

Normal `publish` passes no writer, so `txDb === primaryDb`; the existing
byte/sequence path is unchanged. `publishEvent` threads the writer only for the
internal outbox path. `notify` remains after commit.

Projectors now accept an optional writer. `project(definition, projector, {
writerAware: true })` explicitly opts in. `publishOutbox` rejects with
`OutboxWriterRejected` if any projector registered for that event type is not
writer-aware, before any write. A writer-aware projector receives the same
`txDb` and commits atomically with the event and admit mark.

## 3. Database.historyDb

Lazy, lifetime-scoped single connection built directly from the low-level
SQLite layer:

- `create:false`, `readwrite:true`, `disableWAL:true` (do not change
  `journal_mode`), `checkpointOnClose:false`, `asyncWorker:true`,
  `permitLane:"maintenance"`.
- `busy_timeout=25`, `wal_autocheckpoint=0`, `synchronous=NORMAL`,
  `foreign_keys=ON`.
- No `Database.layerFromPath`, migration, `ensureChunkDB`, bootstrap Flock, or
  DDL. It asserts the existing database is WAL and that the `event` schema table
  is readable; otherwise it fails typed `Database.HistoryDbUnavailable`
  (`NOT_WAL` / `SCHEMA_MISSING` / `BUSY` / `OPEN_FAILED`).
- Cached after first creation; repeated calls return the same object. The
  connection is released by the Database lifetime scope. A test-visible
  `historyDbProbe` counts opened/closed connections; no path/SQL/payload is
  retained.
- The primary Database owns PASSIVE checkpointing for the shared WAL. The
  maintenance lane's 350ms BEGIN retry and 25ms busy timeout are bounded; it
  never displaces a peer writer.

## 4. Tests

`packages/core/test/event-outbox-writer.test.ts` (7 pass):

- normal `publish` versus `publishOutbox` produce identical encoded data and
  independent sequence 0/1 on the same aggregate; both use the same event type;
- writer-aware projector receives the exact history connection;
- `admit` and projector writes commit atomically with the event/sequence; an
  admit rejection rolls back event, sequence and probe row;
- jumbo staging + payload refs + event + admit roll back together (referenced
  `event_payload_meta` count unchanged; pre-committed unreachable chunks remain
  the existing EventV2 design). The test explicitly verifies the orphaned
  staging meta has `refs=0`, the committed event has `refs>0`, and the
  existing `reclaimOrphanedEventPayloads` removes only the unreferenced
  payload. Semantic atomicity is claimed for the outbox CAS/event/ref
  transaction, not for pre-committed chunk staging;
- foreign-file, primary, `readDb` and other-file writers are rejected typed with
  zero event writes in either DB;
- a non-writer-aware projector rejects the outbox path before any write;
- local notify observes the event only after the durable commit;
- an already-existing event ID fails closed without a second sequence advance;
- non-durable definitions and missing `admit` are rejected typed before any
  write or notify; the event count remains zero.

`packages/core/test/database/history-db.test.ts` (8 pass):

- cached single WAL connection, realpath identity, `isHistoryConnection`;
- opens while a peer holds `BEGIN IMMEDIATE` in under 2s and does not wedge the
  peer; a write under the held writer is bounded (<2s) and the peer remains
  healthy;
- no long-lived read snapshot: primary `PRAGMA wal_checkpoint(PASSIVE)` returns
  `busy=0` after historyDb writes;
- missing `event` schema returns typed failure instead of running migrations or
  DDL;
- teardown increments the closed count, a new layer reopens the same file, and
  no connection leak is observed;
- `:memory:` aliases the primary connection;
- a child process exits with an uncommitted WAL write; a new historyDb opens,
  `PRAGMA integrity_check=ok`, and the uncommitted row is absent.

Combined EventV2 regression (event, replay, payload, session-runner, outbox,
historyDb): **98 pass, 0 fail**. `git diff --check`: 0.

## 5. Typecheck and files

- `packages/core` typecheck: **0 errors** after the peer's session/projector
  change settled. No errors in the changed seam/historyDb/tests.
- Exact blob hashes:
  - `packages/core/src/event.ts` `52bd6e863478077e769d944ce4ada090ba44b1da`
  - `packages/core/src/database/database.ts` `43655eb4c9cddaa7c918fb9f794377bcf59017a5`
  - `packages/core/test/event-outbox-writer.test.ts` `23b14994ad01cb9ceeb6ce8a12076b94a764ac84`
  - `packages/core/test/database/history-db.test.ts` `a0460d66a9260dedac48a9377b7988c73fc4ac60`
  - `packages/core/test/session-runner-tool-events.test.ts` `eed119252ce4e460ba071cce0a6cb5bf17aca75f`

## 6. Remaining OPEN / not claimed

- Real 6x20k Session load with the drainer active and a full WAL
  bytes/frames/checkpoint/primary-permit proof: runtime-harness matrix; not run
  here. The seam exposes the connection and test counters, but this task does
  not claim bounded WAL under 6x20k.
- Windows taskkill/lease-loss/PID-reuse/junction/8.3/hardlink identity tests and
  two-drainer failover: not run here; object identity + WeakSet + realpath are
  implemented, and a child-exit WAL recovery test passes.
- The OXP outbox table, CAS `admit` implementation, per-activity FIFO,
  quarantine/retention, and migration remain a separate coordinator-approved
  task. This seam intentionally has no OXP schema and no outbox migration.
- No installed Electron/sidecar p95; no live DB/app mutation.
