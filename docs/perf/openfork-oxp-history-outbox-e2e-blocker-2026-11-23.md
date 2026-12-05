# P0 durable OXP history outbox E2E: explicit OPEN blocker

**Date:** 2026-11-23. **Task:** `swt_b_4473c5b07f8ee4f2c4803280fc590ede055c26f2`.
**Status:** **OPEN — no schema, migration, or outbox code was landed.** The
EventV2 writer seam and WAL-safe `historyDb` from the predecessor task remain
verified. No live app, sidecar, production database, or installed Electron
runtime was touched.

## 1. What is verified

- Predecessor seam deliverable `swdlv_df681eaa3ffe2raSpbv8f24o2s`:
  `publishOutbox` dedicated writer path, exact cached `historyDb` identity,
  writer-aware projectors, normal `publish` byte/sequence parity, WAL-safe lazy
  history connection. 98 EventV2 tests pass, core typecheck 0, diffcheck 0.
- ACP usage granted a serialized migration window: its
  `20261123172353_session_message_usage_ledger.ts` is final, `bun
  script/migration.ts --check` passes, and it asked us to preserve that file,
  `usage-ledger.sql.ts`, `migration.gen.ts`, `schema.gen.ts` and `schema.json`.
- No migration generator was run. No generated file, schema, activity
  transaction, recorder, or OXP history behavior was changed by this task.

## 2. Agreed outbox design (not implemented)

- New `oxp_history_outbox` table: stable event ID, event type/version, activity
  and invocation IDs, kind, payload digest, bounded payload bytes, provenance/
  state flags, pending/published/quarantined status, attempts, next-attempt time,
  created/published/quarantined timestamps, event sequence, failure code.
- The outbox row is inserted in the **same immediate activity transaction** as
  the invocation/detail on begin and the status update on settle. Mandatory
  durable identity and the history envelope commit before dispatch. Pending
  count and bytes are checked in that same transaction; overflow fails closed
  and no tool is dispatched.
- Per-activity FIFO with independent progress across activities; admission
  precedes settlement. Bounded retries/backoff, then an explicit
  `quarantined` state with a bounded diagnostic and row retained. A poison row
  halts only its own activity, never global history.
- A cross-process Flock-elected drainer publishes one row per EventV2
  transaction through the predecessor seam. `admit(seq, writer)` CAS-marks
  exactly one pending row in that same transaction. A zero-row CAS rolls back.
  Crash-before-commit leaves the row pending; crash-after-commit leaves it
  published with no duplicate. Existing event IDs are verified by
  type/aggregate/digest and marked with the existing sequence, or quarantined.
- Pending rows fence activity deletion; published rows are pruned only after an
  idempotency window; quarantined rows are retained for repair/backfill.
- Stable event identity/type/version/digest and the existing
  `OxpHistoryBackfill` cover restart and legacy rows.

## 3. Why this task is OPEN

The task's acceptance criteria require all of the following; none can be
honestly claimed here:

1. **Schema/migration gate:** the migration window is available but the outbox
   schema is not landed. Generating it without the atomic activity/outbox and
   drainer implementation would leave an unused table and an unproven dispatch
   contract. The task requires the schema, atomic transaction, bounds and
   no-drop proof together.
2. **Windows E2E gate:** two real OS processes, `taskkill /F` during Flock and
   during commit, crash-before/after-commit replay, two forced drainers, stale
   lease/PID reuse, poison isolation, overflow and retention tests are not
   implemented. The predecessor seam has a child-exit WAL recovery test, but not
   the outbox two-drainer/unknown-commit matrix.
3. **Performance gate:** 1/3/6 sessions x 5k/20k history with outbox active,
   p50/p95/p99/max, oldest-pending age, primary permit-wait impact and WAL
   checkpoint/backlog metrics are not measured. Runtime-harness's matrix does
   not yet exercise the outbox.
4. **Peer review gate:** exact-waiter, runtime-harness and integration-auditor
   approved only conditional designs. Their conditions include per-activity
   FIFO quarantine, no large payload duplication, generated migration with an
   old-DB test, retention fence, Flock/taskkill/restart proofs, and matched
   before/after windows. Those conditions are not all satisfiable within this
   task's remaining implementation/proof budget.

Publishing a partial outbox (schema only, or an unproven drainer) would violate
the instruction to fail closed rather than leave unreviewed work in the shared
tree. The migration generator was therefore not run, and no generated/schema
file was overwritten.

## 4. Next step

Create a dedicated implementation task with the same migration window and
claims, then:

1. add `oxp_history_outbox` to `packages/core/src/oxp-activity/sql.ts`;
2. implement atomic activity+outbox inserts and the bounded/overflow path;
3. implement the Flock-elected per-activity FIFO drainer with CAS, quarantine,
   existing-event verification, retention fence and backfill skip;
4. generate the migration once with `bun script/migration.ts`, preserve ACP
   usage's ledger migration, and run the old-DB upgrade test;
5. run the Windows two-process kill/restart/two-drainer/poison/overflow/retention
   fixture and the 1/3/6 x 5k/20k matched benchmark;
6. obtain exact-waiter/runtime-harness/integration-auditor no-objection on the
   final diff.

No installed Electron p95, no live DB/app mutation, and no claim that the
history-admission tail is closed.
