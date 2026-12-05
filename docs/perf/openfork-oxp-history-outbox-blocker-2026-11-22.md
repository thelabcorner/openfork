# P0 durable OXP history-projection outbox: explicit OPEN blocker

**Date:** 2026-11-22. **Task:** `swt_b_77405ddc5960d9e62918f7965c984eae8fefe588`.
**Status:** **OPEN — not implemented.** No production database, installed Electron
app, OXP sidecar, Session, or approved root was read, written, restarted, or
migrated. The prior A+B activity-admission repair remains in place. Partial
outbox schema/refactor experiments were reverted so the shared tree is not left
half-migrated.

## 1. Objective and measured baseline

The prior task closed the isolated activity-lane queue but left the durable
EventV2 history projection on the caller-visible `activityBegin` path:

- 6 sessions x 4 rounds against a 250ms/5ms second-process WAL writer:
  `beginTotal` p95 8,681ms, `historyAdmission` p95 12,501ms / max 11,247ms,
  primary `permitWait` p95 10,000ms bucket, activity transaction p95 676ms.
- 15/24 calls succeeded; 9 failed closed; no duplicate invocation IDs.
- A synthetic 2s EventV2 publish reproduced the exact live 2019.033ms
  `activityBegin` p99 bucket.
- 800ms JS loop block moved a 650ms deadline to 846-864ms.

The remaining tail is the primary EventV2 durable commit, not activity SQL.
It is outside the 650ms optional deadline and cannot be bounded from the
recorder/activity files alone.

## 2. Reviewed design (not implemented)

A durable outbox inserted in the same immediate activity transaction as the
invocation/detail (begin) or status update (settle):

- Minimal event envelope: activity/invocation IDs, kind, stable EventV2 ID,
  event type/version, payload digest, bounded payload size, provenance/state
  flags, created_at, status, attempts, next_attempt_at, event_seq, published_at,
  quarantined_at, failure code.
- Payload is referenced from `oxp_invocation_detail` (no large duplication).
- Pending count and bytes caps enforced inside the activity transaction;
  overflow fails closed and no tool dispatch occurs.
- A cross-process Flock-elected drainer publishes in per-activity FIFO order
  with independent progress across activities; admission precedes settlement.
- `admit(seq, writer)` CAS-marks exactly one pending row in the same EventV2
  transaction as the event insert; 0 rows rolls back. Crash-before-commit leaves
  the row pending; crash-after-commit leaves it published with no duplicate.
- Existing event-ID recovery verifies type/aggregate/digest and marks published
  with the existing sequence; mismatch quarantines.
- Bounded retry/backoff, then explicit `quarantined` state; later rows for that
  activity halt, other activities continue. No silent drop.
- Retention fence: pending rows block activity deletion; published rows prune
  only after an idempotency window; quarantined rows are retained.
- Dedicated lazy `Database.historyDb()` maintenance lane (no migration/DDL,
  `permitLane: "maintenance"`, 25ms busy timeout, 350ms BEGIN retry) and an
  internal `EventV2.publishOutbox` writer seam that threads the writer through
  staging, admit, event/sequence, and projectors. Normal `publish` unchanged.

## 3. Peer review: no-objection is conditional, not satisfied

All three required reviewers replied. None approved an implementation as
written; each added gates that require cross-owner changes and a generated
migration:

- **exact-waiter:** exact EventV2 identity + payload digest; idempotent
  existing-event handling; CAS exactly one row; cross-process wake/poll;
  retention/idempotency window; same resolved DB filename; Windows taskkill /
  stale Flock / PID reuse / two-drainer tests; per-activity FIFO + quarantine;
  pending caps in the activity transaction.
- **runtime-harness:** dedicated low-priority `historyDb`; writer threaded
  through the entire publish transaction including projectors/staging; foreign
  writer rejected; WAL checkpoint proof; primary permit-wait impact measurement;
  bounded batch/rate; `outboxStats()` window/reset; poison-row quarantine.
- **integration-auditor:** no global FIFO failure boundary; per-activity FIFO
  with quarantine; separate outbox table; no large payload duplication;
  retention fence; generated migration via `bun script/migration.ts` with
  old-DB test and preserved dirty generated files; projector/staging atomicity;
  exact-once/restart/overflow/retention tests. Explicitly: if the writer /
  `historyDb` changes are rejected, publish an OPEN blocker instead of forcing
  them through a shared API.

## 4. Precise blockers

1. **EventV2 writer seam is a cross-owner change.** `commitDurableEvent` uses the
   primary `db` closure for staging, the immediate transaction, admit,
   projectors, sequence advance and event insert. A safe `publishOutbox` path
   must thread the dedicated writer through all of those, prove no DB-bound
   projector is registered for `oxpActivity.history.*`, and keep the normal
   `publish` path byte/sequence identical. This is not safely implementable
   inside this task's recorder/activity scope without explicit ownership of
   `packages/core/src/event.ts`.
2. **`Database.historyDb` is a cross-owner connection/lifetime change.** It must
   be lazy, lifetime-scoped, migration-free, `create:false`, WAL-asserted,
   checkpoint-safe, and tested for close/connection count/in-memory. The
   current `Database` interface does not expose it; adding it requires the
   database owner and a WAL/checkpoint proof under 6x20k Session load.
3. **Generated migration.** The outbox table requires a timestamped migration
   plus `schema.gen.ts` / `migration.gen.ts` / `schema.json` generated by
   `bun script/migration.ts`, preserving the already-dirty generated files.
   Hand-editing generated files is prohibited. The shared tree currently has
   unrelated generated-file changes; migration generation needs a coordinated
   claim.
4. **Cross-process proof.** The required Windows tests (taskkill /F while the
   drainer holds the Flock and while a publish transaction is in flight, stale
   takeover, PID reuse, two forced drainers, restart replay, poison quarantine,
   retention fence) require a real multi-process fixture. A single-process
   unit test cannot prove the no-loss/no-duplicate claim.
5. **No after measurement.** Because the outbox is not implemented, there is no
   1/3/6 before/after history-admission matrix. Only the prior 6x4 baseline and
   deterministic mechanism probes exist.

## 5. What is verified now

- Prior A+B activity repair remains: interruptible activity gate, no generic
  whole-transaction retry, exact-once negatives, 44 OXP tests passing.
- The outbox table and history-recorder refactor experiments were reverted;
  no migration was generated; no dispatch semantics changed.
- No live DB/app/sidecar changes; no timeout increase; no admission bypass; no
  retry of ambiguous writes; no installed Electron p95 claim.

## 6. Next step

Create a separate coordinator-approved task with explicit file claims for
`packages/core/src/event.ts`, `packages/core/src/database/database.ts`, the
generated migration files, and a new multi-process outbox fixture. Implement
the dedicated `historyDb` + internal `publishOutbox` seam first, then the
outbox/activity transaction, then the drainer/quarantine/retention tests. Until
then the history-projection tail is **OPEN**, not closed.
