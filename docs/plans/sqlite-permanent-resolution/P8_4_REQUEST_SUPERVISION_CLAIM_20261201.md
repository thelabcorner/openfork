# P8.4 — Private-ledger OXP request-supervision Session ownership and real dispatch

**Date:** 2026-12-01 · **Status:** source-only acceptance. NOT a live, installed, or production-ledger cutover.

## Position in the original permanent OXP repair

P8.3 proved the real `OxpServer` can dispatch process-handle operations under a locked native Session WAL once the private ledger owns an admitted original EventV2 invocation and an irreversible one-time CLAIM. The next unsupported direct tool family, `openfork_request`, operates on native Session permissions/questions. Unlike file tools, a caller-selected approved `rootID` is NOT proof that a `sessionID` or its pending `requestID` belongs to that root.

This checkpoint adds a narrow **Session-owner proof** for all four existing request actions: `list`, `reply_permission`, `answer_question`, `reject_question`. The real Session/permission leaf retains its existing native supervision authority and commit guard. No new request-control capability is exposed, no native Session owner is fabricated, and no production recorder is replaced.

## Source changes

- `packages/opencode/src/oxp/ledger-claim-authority.ts` adds `openfork_request` only to the isolated private-ledger **reviewed** tool set. The static `verify()` policy still rejects this tool; the only accepting path is `makeVerifier(authority, processOwner, supervision)` with the actual `OxpSupervision.Interface` owner.
- It first decodes the real `OxpRequest.Parameters` with no excess properties, then runs `OxpRequest.validateInput` to enforce each action's required fields and reject mixed action envelopes. It requires a Session ID. The authoritative `OxpSupervision.resolve(sessionID, "request." + action, rootID)` resolves the **actual durable native Session row** and its grant-bound directory; `OxpAuthority.revalidate(..., "supervise")` independently checks the granted connector/approved root.
- Each **original invocation** pins exact action, Session ID, request ID, durable Session creation time, project, workspace, directory, connector ID, and resolved root/canonical path (if root-bound). The second check after `admitted -> claimed` independently resolves and compares those fields. Missing Sessions, forged roots, invalid envelopes, revoked grant, changed connector or changed durable Session identity fail closed without the external request-control callback. A valid `all-native` Session supervisor may operate without a supplied root, but still needs actual Session resolution and active grant.
- `packages/opencode/src/oxp/server.ts` supplies its **existing real `OxpSupervision.Service`** to the optional private-ledger verifier and adds the matching node dependency. The production `OxpActivityRecorder` intentionally has no `executeClaimed`, so the **installed/native admission/settlement route remains unchanged**.
- No `openfork_session`, `openfork_worker`, brokered, dynamic, network, or foreign-resource tool was added to the reviewed claim map.

## Disposable real-dispatch acceptance

The source-only `test/oxp/oxp-isolated-ledger-real-dispatch-20261130.test.ts` injects the existing, test-only private-ledger recorder with its generation-fenced, live scoped owner, immutable executable args and `OxpLedgerCall.executeOnce`. It creates a disposable native Session row, registers two distinct approved roots, and uses an injected request-control leaf that enforces the real Session commit guard.

While `BEGIN IMMEDIATE` holds the **native** Session WAL write lock:

1. The actual `OxpServer.execute("openfork_request", ...)` successfully lists pending requests, replies to a permission, answers a question and rejects a question. Exactly three external mutating control callbacks occur. Private ledger: 4 original invocations, 4 acknowledged irreversible claims, 4 original EventV2 settlements; native DB: **0 OXP invocation rows**.
2. A permission reply for the same Session but a **different approved root** is rejected before its CLAIM and before invoking any request-control mutation. Private ledger becomes 5 admitted / 4 claimed / 5 settled; the three external mutation callbacks remain exactly three.
3. With an explicitly granted `all-native` Session-supervision scope, a rootless request list succeeds with the same native WAL still locked. Private ledger becomes 6 admitted / 5 claimed / 6 settled, native OXP invocation rows still zero.
4. In the disposable injected request-control leaf, a mutating permission reply **really applies an external side effect** and then raises a lost-acknowledgment error. The test-only private adapter marks the post-CLAIM mutating request dispatch as potentially attempted. Its original durable EventV2 and activity row settle as **`ambiguous_external_result`, `mutation_attempted=1`, `mutation_committed=0`**, and the dispatch CAS stays **`claimed`**. No repeat permission action is licensed and no native OXP invocation row is written. Private ledger becomes 7 admitted / 6 claimed / 7 settled, with 0 native invocation rows.

Unit authorization tests cover each of the four actions twice, rootless refusal without the real Session owner, mixed action envelopes, required action arguments, unknown Session, root forgery, grant revocation, and changes to Session creation/root/directory/project/workspace/connector and request identity between checks.

## Exact completed validation receipts

- `packages/opencode: bun test test/oxp/oxp-ledger-claim-authority-20261201.test.ts --timeout 30000`: **11 tests, 134 assertions, 0 failures**.
- `packages/opencode: bun test test/oxp/oxp-isolated-ledger-real-dispatch-20261130.test.ts --test-name-pattern "P8.4 SOURCE-ONLY" --timeout 150000`: **1 focused test, 20 assertions, 0 failures**; this test is included in the combined suite below and is NOT double-counted.
- `packages/opencode: bun test test/oxp/oxp-isolated-ledger-real-dispatch-20261130.test.ts test/oxp/oxp-ledger-claim-authority-20261201.test.ts test/oxp/request.test.ts test/oxp/server.test.ts --timeout 150000`: **60 tests, 872 assertions, 0 failures**, including existing process claim, child-process crash/recovery, concurrency, request supervision, and MCP server regressions.
- `packages/opencode: bun test test/server/oxp-ledger-history-read-20261130.test.ts test/server/oxp-ledger-http-inspection-20261130.test.ts test/oxp/oxp-history-outage-dispatch-oracle-20261124.test.ts --timeout 150000`: **15 tests, 341 assertions, 0 failures**. The original native-WAL outage continues to fail closed, and private history/HTTP readers do not fall back to native rows.
- `packages/opencode: bun test test/oxp/process.test.ts --timeout 120000`: **38 tests, 191 assertions, 0 failures**.
- `packages/core: bun test test/oxp-ledger-owner-fence-20261129.test.ts --timeout 60000`: **5 tests, 27 assertions, 0 failures**, including separate-process exclusivity and abrupt-child recovery.
- **Distinct cross-suite total: 118 passing tests, 1,431 assertions, 0 failures.** The individual one-test and policy-only focused replays are included in those larger suites and NOT double-counted.
- `packages/opencode: bun run typecheck` (Bun 1.4.4, `tsgo --noEmit`): **exit 0**, including the final lost-acknowledgment test code.
- Scoped `git diff --check -- ...` against the touched source/test/doc paths: **exit 0** (untracked files are not covered by Git's diff).

## Boundaries and next dependency

**This is not the permanent installed OXP repair.** The live recorder still admits original activity/history through the native Session WAL, which continues to exhibit `SQLITE_BUSY` and `OXP_HISTORY_UNAVAILABLE`. The private recorder is a test-only injection; no production OXP/HTTP/ACP/Desktop/Session-history reader or writer was switched. The old native WAL-outage oracle remains valid.

The disposable adapter now proves that a request-control mutation which began after an irreversible claim **and then loses its acknowledgment** remains `ambiguous_external_result` with `mutation_attempted=true`, `mutation_committed=false` and a permanently spent claim. This is a conservative **test-only dispatch-boundary marker**, not an installed production recorder or a certified native leaf commit receipt. A complete private-ledger production adapter must own this same uncertain-result accounting for all request-control failures; do not automatically retry under a new invocation identity, treat a thrown error as proof of no external side effect, or claim installed OXP has this fix.

Remaining release-critical work includes original Session/worker controls and other unreviewed tool families, one pinned generation for every original OXP producer/consumer (including HTTP/ACP/Desktop/deletion/event transport), independently trusted migration/signatures and old-binary exclusion, crash-durable backup/divergence-safe rollback, operator authorization, sustained installed OXP acceptance and independent P7 native permit-holder repair. Never activate only one surface or silently fall back to the native original history writer.

**No production database touched; no live Session or installed OXP process restarted; no installer built; no Git commit/push.** Shared worktree preserved.
