# OXP history outbox S1a corrective proof: explicit OPEN blocker

**Date:** 2026-11-23. **Task:** `swt_df65076d2ffeCb1RRaulA2gipV`.
**Status:** **OPEN — the failed S1a dormant schema/migration was not corrected.**
No producer/drainer feature was enabled. No live app, sidecar, production DB, or
installed Electron runtime was touched.

## 1. Current artifact (not accepted)

- `packages/core/src/oxp-activity/sql.ts:155` still contains the failed S1a
  `oxp_history_outbox` shape: `payload_inline` is TEXT, there is no
  content-addressed snapshot owner/refcount/GC, `activity_id` has no
  `ON DELETE RESTRICT`, and the required enum/state CHECKs, inline byte-count
  equality, partial pending/retry indexes and quarantine/published consistency
  are absent.
- The generated `20261123180528_oxp_history_outbox.ts` is the corresponding
  old-shape DDL. ACP usage's `20261123172353_session_message_usage_ledger.ts`
  and generated snapshots/checksums remain preserved.
- The table is dormant: no activity/recorder/drainer code writes or reads it.
  The normal history path uses the corrected S0 split (`admittedData`/
  `settledData` + EventV2.publish), so the >1MiB jumbo regression is resolved
  independently of this table.

## 2. Why the corrective proof is OPEN

The required acceptance proof is not complete:

1. Exact immutable payload: `payload_inline` must be BLOB with verified
   `payload_bytes = length(CAST(payload_inline AS BLOB))`; the current table is
   TEXT and only checks a 64KiB upper bound.
2. `>64KiB` content-addressed payloads need a named same-transaction durable
   snapshot owner/refcount (or pins/GC), corruption/missing-ref quarantine, and
   release invariants. The current table has a bare `payload_ref` with no owner.
3. Both `activity_id` and `invocation_id` must be `ON DELETE RESTRICT`; only
   `invocation_id` is currently restricted.
4. Enum/state CHECKs, partial pending/retry indexes, and pending/published/
   quarantined timestamp consistency are not present.
5. The required disposable old-DB proof was not run: 5k/20k/100k rows with
   opaque/malformed/orphan history, reader-held migration, journal variants,
   `PRAGMA integrity_check`, no row mutation, and bounded timing.
6. No executable tests cover the 64KiB boundary, content-ref corruption,
   refcount/GC, deletion fences, unique/two-OS-process races, or flag-off
   zero-outbox parity.
7. Exact-waiter and integration-auditor have not issued final no-objection on a
   corrected artifact.

Generating a second migration over the old-shape table would either leave the
wrong columns in place or require an untested table rewrite. The migration
generator is therefore frozen at the failed artifact; no further run was made.

## 3. Next step

A dedicated corrective task with the same ACP usage serialized migration window
and explicit claims must:

1. replace the dormant table with exact BLOB bytes or an owned content-addressed
   snapshot table (same-transaction refcount/GC, corruption quarantine);
2. add both FK RESTRICT fences, enum/state CHECKs, inline byte-length equality,
   partial pending/retry indexes and state consistency;
3. regenerate the DDL-only migration canonically, preserving ACP usage's ledger
   migration and generated checksums;
4. run the 5k/20k/100k old-DB/malformed/opaque/orphan/reader-held/journal suite,
   64KiB/content-ref/refcount/GC/deletion/two-process/flag-off parity tests;
5. obtain exact-waiter and integration-auditor no-objection, core typecheck,
   migration `--check` and diffcheck.

No installed Electron p95, no live DB/app mutation, no feature enablement.
