# OXP permanent history — P8.1 reviewed real-dispatch claim surface

**Date:** 2026-12-01. **Status:** SOURCE-ONLY. No native Session database migration, independent-ledger production activation, live OXP recorder replacement, installer, workspace reset or Git publication.

## Primary objective and recovery of prior evidence

The installed OpenFork OXP still depends on the shared native Session SQLite WAL for mandatory history admission. Under concurrent native Session activity, this path has repeatedly returned `OXP_HISTORY_UNAVAILABLE` with 30-second SQLite permit waits, occasional `ERR_SQLITE_ERROR`, and denied tool dispatches. CPU tuning or longer timeouts cannot eliminate the underlying writer-lock dependency.

An independent OXP private SQLite WAL, admission coordinator, once-only dispatch CAS, EventV2 original-history writer, generation fence, owner Flock, private HTTP inspection and crash recovery have **already been implemented and tested in isolated graphs**. We must preserve that work, not produce a competing ledger or weaken fail-closed history.

The preexisting P8 real-dispatch acceptance adapter in `packages/opencode/src/oxp/server.ts` supported only `read/find/write` through a pluggable `activity.executeClaimed` recorder. Production `OxpActivityRecorder` does not implement this hook and still uses native Session database services. It would be unsafe to activate the private writer while any other UI/HTTP/ACP reader or old host accesses native OXP history.

## Implemented extension

- Added `packages/opencode/src/oxp/ledger-claim-authority.ts`, an explicit reviewed **pre- and post-CAS** host-authority function for just seven local operations: `read`, `find`, `write`, `edit`, `patch`, `git`, `openfork_batch`.
- The new gate uses the **existing** `OxpAuthority.authorize`, requires an explicit bound `rootID`, and fails closed when the root or grant is missing/revoked. The actual leaf service still independently authorizes its input, paths and commit boundary.
- `openfork_batch` must satisfy its full existing transport schema and `OxpBatch.plan` before any durable dispatch claim. All children must be read/find only, with the same root; each child separately passes root authority. Cross-root or mutation requests cannot reach any leaf.
- Explicitly **unreviewed** tools remain refused in the private-ledger acceptance graph: `process`, `openai_files`, dynamic `capability`, `openfork_worker`, `openfork_session`, `openfork_request`. The two `openfork_info`/diagnostics metadata tools remain existing nonhistory reads. Do not automatically broaden the gate on manifest discovery.
- `OxpServer` now delegates its **optional** `executeClaimed` path's authorization to the reviewed helper; the preexisting immutable-args handoff, once-only external callback, CAS, original EventV2 outcome, HTTP model projection and installed recorder path are unchanged.
- The P8 **test-only** recorder's allowlist uses the exact same reviewed set; its admitted, claimed, settled and replay-refusal checks still occur on the **private** domain's writer under an exclusively locked native Session WAL.

This extension closes a defined piece of the host adapter coverage, not the cross-surface cutover.

## Verified real execution

Disposable Windows Bun 1.4.4 + temporary native and independent SQLite databases, tested through the actual `OxpServer.execute`, original OXP leaves, scoped `OxpLedgerCall.executeOnce` and `OxpLedgerHistoryRead`:

1. Existing `read/find/write` each commit exactly one private original history and claim while `BEGIN IMMEDIATE` is held on the native WAL.
2. Added actual `edit` mutation, a two-leaf read-only `openfork_batch`, real `git.status` on an initialized disposable Git repository, and `patch` dry-run. Exactly four additional private admissions/claims/settlements; native OXP invocation count remains zero.
3. Added cross-root batch rejection **before claim**. The original private admission/denied outcome remains durable; no child executes, target file is unchanged and native OXP history remains empty.
4. Previously present 1/3/6/12 simultaneous-write tests, root escape, grant revocation, withheld ACK, double dispatch and abrupt OS crashes at admitted/claimed/executed boundaries still run.
5. A separate pure policy suite asserts the complete **15-name transport manifest**, exact reviewed 7-name subset, excluded 8-name subset, repeat authorization at pre/post-claim, grant refusal, full read-only batch schema and cross-root/mutation denial.

## Validation receipts

- `packages/opencode`: `bun test test/oxp/oxp-ledger-claim-authority-20261201.test.ts --timeout 30000` — **5 passed, 41 assertions**.
- `packages/opencode`: `bun test test/oxp/oxp-isolated-ledger-real-dispatch-20261130.test.ts --timeout 150000` — **13 passed, 143 assertions** on complete rerun (94.47 seconds). The first complete run was **12 passed, 1 failed**: in the executed-crash successor the private Flock reported `LedgerOwnerUnavailable` even though the former subprocess reported terminated. The *standalone executed-crash recovery* then passed; so did the full rerun. **Treat this as an intermittent owner-reacquisition concern, not a conclusively fixed defect.**
- `packages/opencode`: `bun test test/server/oxp-ledger-http-inspection-20261130.test.ts test/server/oxp-ledger-history-read-20261130.test.ts --timeout 150000` — **10 passed, 88 assertions**; proves the original HTTP history decoder and all list/detail projections on the same pinned private WAL, including staged 1.24 MB original EventV2 payload, exact generation proof, corruption fail-closed and no native fallback.
- `packages/core`: `bun test test/oxp-ledger-owner-fence-20261129.test.ts --timeout 60000` — **5 passed, 27 assertions**; includes 12-successor contention with one owner after crash, incomplete/live/foreign metadata and native/ledger file alias rejection.
- `packages/opencode`: `bun run typecheck` — **exit 0**.
- Scoped `git diff --check` of changed P8 source/test paths — **exit 0**.
- Final distinct suites: **33 passed, 299 assertions**. A prior full P8 run's single interrupted Flock recovery remains a documented qualification; not a claim of 100% stress reliability.

## Gates that remain before permanent repair

1. A **single coordinated host service graph** must supply the exact same private-ledger writer/generation owner to the OXP direct tools, brokered/external/process/session/worker/request authority, and every original EventV2/ACP/HTTP/desktop reader, archive/delete/projector and transcript/history route. All unreviewed tool families require their own verified exactly-once claim/authority/settlement tests.
2. **Migration proof:** no old host binaries or Session WAL writer can produce OXP history during cutover; exact existing OXP rows and original history must be migrated atomically with signed provenance, generation manifest and old-binary exclusion. Private reader/writer activation must remain all-or-none with fail-closed mismatched generation; backups and rollback fences must be verified.
3. **Crash/owner repeatability:** investigate the intermittent executed-crash Flock successor denial without weakening live-owner protection or silently retrying unknown-commit external operations.
4. **Installed verification:** the current OpenFork build has none of the isolated test adapter activation and can still return `OXP_HISTORY_UNAVAILABLE`. Only after (1)-(3) pass should a new installer, quiescent authorized installation and sustained real-session pressure test be used to claim the original failure repaired.
5. **Separate original Secure MCP Tunnel hosted discovery:** the original app showing zero tools is an independent host-registration/manifest problem; reliable backup OXP admission alone cannot certify that original hosted connection.

**Do not** flip any private-ledger activation flag or rewrite the user's active Session/History database on the strength of these source-only tests. No live sessions were interrupted in this change.

## Continuation: P8.2 reviewed process start/list (2026-12-01)

See [P8_2_PROCESS_START_LIST_20261201.md](P8_2_PROCESS_START_LIST_20261201.md) for the next implemented source-only acceptance step. The private-ledger reviewed set now includes `process.start` and `process.list` with explicit root, original host process grant and exact action grammar. **All six unbound handle actions are refused before CLAIM**, not silently assumed to belong to a caller-supplied root. The actual `OxpServer` started a disposable child exactly once, listed it, and admitted/claimed/settled both actions **on the private ledger under a locked native Session WAL**.

Final independent suites after the extension: **14/14 real P8 dispatch, 6/6 claim-authority, 10/10 private HTTP history/inspection and 5/5 cross-process Flock owner-fence** — **35 passing tests, 323 assertions, zero failures**. Dependent `packages/opencode` TypeScript check exited **0**. These receipts supersede the smaller P8.1 suite count, not the outstanding release gates: production recorder and readers are still native, six process-handle actions and all other unreviewed tool families remain unported, migration/old-binary exclusion and signed rollback remain incomplete, and the independent hosted Secure MCP Tunnel still has its own unresolved discovery problem. **Not a live OXP repair or deployment authorization.**
