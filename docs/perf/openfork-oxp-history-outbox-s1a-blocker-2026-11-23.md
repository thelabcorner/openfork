# OXP history outbox S1a: explicit OPEN blocker

**Date:** 2026-11-23. **Task:** `swt_df66e29b3ffe3WnE6gdSLU3Jzy`.
**Status:** **OPEN — dormant schema/migration generated, but the exact immutable
payload contract and required old-DB proof are not met.** No activity, recorder,
or drainer code was changed; no outbox was enabled. No live app, sidecar,
production DB, or installed Electron runtime was touched.

## 1. What exists

- `packages/core/src/oxp-activity/sql.ts` contains a dormant
  `oxp_history_outbox` table.
- A DDL-only migration was generated once via `bun script/migration.ts`:
  `packages/core/src/database/migration/20261123180528_oxp_history_outbox.ts`.
- ACP usage's `20261123172353_session_message_usage_ledger.ts` remains present;
  `migration.gen.ts` imports both migrations and `schema.gen.ts` contains
  `session_message_usage` plus the outbox table.
- `bun script/migration.ts --check` reports no schema changes; core typecheck is
  0. The table is not written or read by any activity/recorder/drainer code.

## 2. Why OPEN

The independent reviews require an exact immutable payload representation and
old-DB proof that this provisional table does not satisfy:

1. `payload_inline` is currently TEXT, not a BLOB of exact S0 canonical bytes.
   A text/JSON column can be re-encoded and break byte parity.
2. There is no named immutable content-addressed owner/lifetime pin. The
   content_addressed form has no snapshot table/refcount/GC contract, so a bare
   `payload_ref` cannot be proven loss-free or verified on read.
3. `activity_id` has no FK `ON DELETE RESTRICT`; only `invocation_id` is
   restricted. Pending rows are not proven to block activity retention.
4. The schema lacks the required enum/state CHECKs, inline byte-length equality,
   partial pending/retry indexes, and quarantine/published state consistency.
5. No old-DB fixture was run for 5k/20k/100k rows with malformed/opaque history
   JSON, orphan details, journal variants, or an open reader during migration.
6. No executable tests cover content-addressed GC/ref races, missing/corrupt
   refs, digest mismatch quarantine, inline/ref exclusivity, 64KiB boundaries,
   pending-row deletion fences, or two-process unique-key races.

The provisional table is dormant and behaviorally inert, but it is **not** an
accepted S1a artifact. It must not be treated as a completed outbox or used by
S2 until corrected.

## 3. Next step

A dedicated S1a correction task should either:

- switch the payload to an exact BLOB (or a dedicated content-addressed snapshot
  table/owner with same-transaction refcount, digest/length verification, GC and
  quarantine), add both activity/invocation `ON DELETE RESTRICT` fences, enum/
  state CHECKs and the required partial indexes; or
- revert/regenerate the dormant table through the canonical migration generator
  under the ACP usage serialized window if the provisional shape is rejected.

Then run the 5k/20k/100k old-DB migration/timing/no-mutation suite, unique/FK/
order/retention tests, flag-off dormant zero-row parity, core typecheck/diffcheck,
and exact-waiter/integration-auditor no-objection. Do not enable the outbox or
add activity/recorder/drainer code until that proof exists.

No installed Electron p95, no live DB/app mutation, no feature enablement.
