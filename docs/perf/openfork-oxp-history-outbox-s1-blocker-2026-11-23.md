# OXP history outbox S1: explicit OPEN blocker

**Date:** 2026-11-23. **Task:** `swt_b_6da9df1e48cae28372ba9fd5958cf4ab5a2753b8`.
**Status:** **OPEN — no S1 schema, migration, or atomic producer landed.** Partial
schema/interface experiments were reverted. The EventV2 writer seam and
WAL-safe `historyDb` from the predecessor task remain verified. No live app,
sidecar, production database, or installed Electron runtime was touched.

## 1. Verified baseline

- Predecessor seam: 98 EventV2 tests pass, core typecheck 0, diffcheck 0.
- ACP usage granted a serialized migration window; its
  `20261123172353_session_message_usage_ledger.ts` is final and must be
  preserved.
- Current core typecheck after reverting the S1 experiments: 0 errors.

## 2. Required S1 design (reviewed, not implemented)

- New `oxp_history_outbox` table with a versioned canonical domain-envelope
  digest bound to the exact future EventV2 payload encoder, event
  type/version/kind, activity/invocation identity, observed epoch,
  provenance/flags and payload bytes; no large payload duplication; unique
  `(invocation_id, kind)` and unique `event_id`.
- Outbox row inserted in the **same immediate activity transaction** as
  invocation/detail/status for begin, beginUnattributed and settle; pending
  row/byte caps counted in that transaction; overflow or digest conflict rolls
  back everything and begin fails before dispatch.
- Content-verified conflict handling: an identical identity/digest is
  idempotent; a different event ID/digest/content fails typed and rolls back.
- Pending rows fence activity/detail retention; the detail reference is
  nullable for events without detail; no cascade may delete a pending row.
- Per-activity durable ordering (admission before settlement); status+seq and
  activity+seq indexes; no global-FIFO claim and no drainer in S1.
- Feature flag `OPENFORK_OXP_HISTORY_OUTBOX` off by default; flag-off preserves
  the synchronous legacy publication byte/sequence behavior and inserts zero
  outbox rows. Flag-on is test-only in S1 and must not strand unbounded pending
  rows in normal operation.
- Migration generated once via `bun script/migration.ts` atop ACP usage's
  ledger migration; DDL-only, old-DB/malformed/opaque legacy tests.

## 3. Why OPEN

The required S1 proof is not complete:

1. No schema or generated migration was landed. Generating it without the
   atomic producer and tests would leave an unused table and an unproven
   dispatch contract; the partial schema/interface edits were reverted.
2. No same-transaction begin/settle outbox insert, bounded row/byte admission,
   overflow rollback, digest/identity conflict handling, or retention fence was
   implemented.
3. No RED/green tests exist for atomic rollback, row/byte caps, two OS
   processes, duplicate/conflict, old-DB migration, malformed/opaque legacy, or
   flag-off synchronous parity.
4. Peer no-objection is conditional and explicitly not a P0 closure. The
   independent audit verdict remains OPEN until S2/S3 and Windows/performance
   gates exist.

## 4. Next step

A dedicated S1 implementation task with the same migration window/claims:
add the table to `packages/core/src/oxp-activity/sql.ts`, implement the atomic
producer and caps in `activity.ts`, wire the recorder behind the default-off
flag, generate the migration once while preserving ACP usage's ledger
migration, and land the RED/green, two-process, old-DB, malformed/opaque and
flag-parity tests. Do not enable the outbox in production until S2's drainer and
Windows/performance gates pass.

No installed Electron p95, no live DB/app mutation, and no claim that the
history-admission tail is closed.
