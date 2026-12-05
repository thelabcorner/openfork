# P6 — Private OXP HTTP deletion: same-writer generation fence

**Date:** 2026-12-01. **Status:** source-only, NOT installed, NOT an HTTP handler switch, and NOT release authorization.

## Why this is on the permanent-resolution critical path

The installed `GlobalHttpApi` original OXP history list, detail, mutation and deletion handlers still bind the **native** `OxpActivity` and `OxpActivityInspection`. A separately proven source-only private HTTP list/get/invocations/detail reader already exists, but it would be unsafe to switch only its read methods while leaving delete/archive, EventV2 and other consumers on the native graph.

The new slice closes one essential missing mutation: **private original-history DELETE must verify the independently pinned ACTIVE ledger generation inside the exact EventV2-owned BEGIN IMMEDIATE writer transaction which erases the OXP aggregate and all original event/pointer/payload references.** A prior scan reader check is not enough because a pinned generation or physical lease can change before the destructive statement. A disconnected original HTTP reader/old-native fallback must never be used to authorize private erasure.

## Implemented source boundary

- `packages/core/src/oxp-activity/activity.ts` adds optional `OxpActivity.Interface.deleteHistoryGuarded(id, guard)` with the guard executed *before parent deletion and orphan recovery on the very same EventV2.removeWithDomain transaction owner*. Existing `deleteHistory(id)` uses the unchanged deletion logic without a guard. The domain delete and canonical EventV2 staged-payload reference decrements still commit or roll back together. This preserves current native behavior.
- `packages/opencode/src/server/routes/instance/httpapi/handlers/ledger-http-mutation.ts` adds **unmounted** `OxpLedgerHttpMutation.deleteOriginalHistory(domain, activityID)`. It accepts only the exact live, physical, private `OxpLedgerDomain` owner and requires that the activity service exposes the guarded delete seam; it refuses copied or released domains. Its callback checks `OxpLedgerGeneration.requireActive(writer, domain.expected)` on the **same destructive SQL writer**, not a separate reader snapshot. There is no native Session WAL access, no caller-supplied database path and no silent fallback.
- The existing SQL-only retired invocation trigger persists the **minimal retired ID** while deleting the original invocation, immutable execution body digest/claim row, OXP history pointer and original EventV2 events. This is **anti-replay retention**, not physical forensic erasure of WAL pages/backups. The private deletion helper does not open or delete legacy filesystem captures: those are a separate coordinated privacy/rollback authority, not a safe side effect to invent in this unmounted route.
- **No environment flag, HTTP route registration, migration auto-activation, ACP/Desktop consumer switch, installed recorder, or production deletion is added.** End-user authorization is NOT implemented in this standalone internal source helper.

## Real SQLite/native-WAL proof

`packages/opencode/test/server/oxp-ledger-http-inspection-20261130.test.ts` now also contains three destructive P6 safety tests in its existing disposable private domain fixture:

1. Holds the native Session WAL's `BEGIN IMMEDIATE` writer, records original private EventV2 request+settled history, and deletes one private activity while another remains. The first activity and original detail become absent from the private HTTP reader; canonical private EventV2 event/value rows disappear; the private SQL retired invocation ID survives. Re-admitting the **same original prepared invocation** is refused by SQL trigger. Native Session database retains its unrelated decoy OXP row untouched.
2. Mutates only the disposable private generation marker after creating a valid admitted invocation, then attempts DELETE. The *same-writer* generation gate refuses the mutation; the original parent, payload pointer and replay identity remain intact with **zero retired tombstones**. The test restores the generation in its fixture only, then confirms deletion succeeds. This is NOT an installed rollback procedure.
3. A fabricated copied domain, a captured domain after owner scope/fence releases, and deletion of a nonexistent activity all fail closed or report no deletion. Fresh genuine ownership can still inspect the original activity.

Completed validation receipts (all distinct tests; source only):

- `packages/opencode: bun test test/server/oxp-ledger-http-inspection-20261130.test.ts --timeout 75000`: **8 tests, 83 assertions, 0 failures**. Includes five original isolated-private HTTP readers plus three new writer-fenced deletion cases.
- `packages/core: bun test test/oxp-ledger-retired-invocation-20261130.test.ts test/oxp-ledger-private-domain-20261130.test.ts test/oxp-history-delete-atomic-20261124.test.ts test/oxp-history-delete-orphan-ownership-20261127.test.ts test/oxp-history-delete-recovery-20261124.test.ts --timeout 90000`: **22 tests, 201 assertions, 0 failures**. Preserves native atomic deletion/recovery and independent physical private-domain ownership.
- `packages/opencode: bun test test/server/oxp-invocation-history.test.ts test/server/oxp-ledger-history-read-20261130.test.ts test/oxp/oxp-history-outage-dispatch-oracle-20261124.test.ts --timeout 90000`: **43 tests, 346 assertions, 0 failures**. Native mandatory admission remains fail-closed under held WAL, original HTTP history projection and private-reader isolation retain parity.
- **Combined: 73 distinct passing tests, 630 assertions, 0 failures.**
- `packages/opencode: bun run typecheck`: **exit 0**, compiling the modified Core service interface and new private HTTP mutation source/test.
- `packages/core: bun run typecheck`: **exit 2** on `test/migration-checksum.test.ts:17` (`TS2769` with a dynamic string incompatible with the typed migration checksum literal union), outside the P6 touched files. This check is **not claimed green**; no unrelated migration code was changed.
- Scoped `git diff --check -- ...` on affected source/test/doc paths: **exit 0**; untracked files are not included in Git diff validation.

## Follow-on source-only PATCH seam (same date)

The original HTTP activity **PATCH** is now also handled by an **unmounted atomic private-ledger candidate**, with generation pinned inside one writer even for combined regenerate/rename/archive operations. See [P6_PRIVATE_HTTP_ATOMIC_PATCH_20261201.md](P6_PRIVATE_HTTP_ATOMIC_PATCH_20261201.md). This does not activate the installed HTTP route or change the delete proof recorded above.

## Unfinished authorization and rollout

This is a *transaction correctness seam*, not a working production HTTP endpoint. The verified architecture still requires **all** original-history readers/writers (including global HTTP five reads, update/title/archive/delete, ACP, Desktop event stream, OXP recorder, Session/supervision/history, retention/backfill), independent trusted old-binary exclusion, signed manifest/backup integrity, active generation pinning, physical privacy/legacy capture cleanup policy, admin/operator approval, a crash-safe migration and rollback, and installed mixed-load validation. Do not expose `deleteOriginalHistory` to HTTP callers before those controls exist. The production native WAL failure `OXP_HISTORY_UNAVAILABLE` remains unresolved.
