# P8.5 — Private-ledger OXP delegated-worker read retrieval / durable owner binding

**Date:** 2026-12-01 · **State:** SOURCE-ONLY. This does NOT switch the installed recorder, host history readers or any production SQLite generation.

## Why this lane follows P8.4

The user's actual failure includes delegated worker-result retrieval returning `OXP_HISTORY_UNAVAILABLE` while mandatory history admission waits on the native Session WAL. P8.4 extended the real `OxpServer` private-ledger test adapter to opaque Session request controls. This continuation proves a distinct resource owner: an OXP **delegated worker is a protected durable native Session**, not a caller-supplied root/workerID or a fabricated native `Tool.Context`.

The new positive claim map is deliberately **only** `openfork_worker.get`, `openfork_worker.result` and `openfork_worker.wait`. It does not admit creation/continuation/cancellation, model/agent changes, worker list, batch operations, catalog or broker actions. As before, `openfork_info` and diagnostics remain outside mandatory claim.

## Host authority and source changes

- `packages/opencode/src/oxp/worker.ts` adds `OxpWorker.Interface.attestReadClaim(action, workerID, rootID?)`. This calls the SAME source `getWorker` / `workerAdmission` owner used by the real leaf: `SessionDelegationInspection.getWorker` over the native durable Session, first-party `workerDelegation` origin/producer, exact OXP connector principal, approved-root/path permission and `origin.rootRef` equality. It independently revalidates the host authorization and confirms the connector and actual worker ID. This seam has **no result read, worker wait, worker mutation or fake Session creation**.
- The attestation returns only a private in-memory proof of actual worker ID, Session creation time, directory/workspace, OXP connector, principal, original delegation invocation/root identity, agent, parent-worker identity and nested-delegation flag, plus the resolved canonical approved root. It derives these from the trusted Session inspection/host authority, **not** from the caller's `rootID` or transport metadata.
- `packages/opencode/src/oxp/ledger-claim-authority.ts`: `openfork_worker` is listed among reviewed **top-level** tools only so the injected private adapter can attempt a claim. The static `verify()` still refuses it. A fresh per-invocation `makeVerifier(..., workerOwner)` accepts only the three read actions, validates the real transport schema with excess properties forbidden, enforces action-exact field grammar and worker ID, then attests the actual owner. The same proof is recomputed **before and after irreversible CAS**, including connector/root/location/original delegation identity. Any drift/revocation/foreign worker or unreviewed action returns false **without calling the worker leaf**.
- `packages/opencode/src/oxp/server.ts` passes its already-owned `OxpWorker.Service` into that verifier. Existing installed `OxpActivityRecorder` still does not implement `executeClaimed`; no production private-ledger route or alternative history writer is enabled.
- In the actual read leaf, `worker.get`, `worker.result` and `worker.wait` now explicitly call `OxpAuthority.revalidate(..., "egress")` **before returning worker data**. A long `wait` or result-control read cannot export its completed snapshot after its original grant/connector was revoked. This read-only egress rule does not reclassify previously committed worker mutations or turn `cancel` into a read action.

## Disposable integration proof and negative cases

In the existing P8 test graph, a disposable native Session row is stamped with an actual `SessionMetadataOwnership.delegatedWorker` protected origin, rooted in an approved workspace and the active test connector. A second native worker with a **foreign connector origin** and a second separately approved root exercise rejection. The source-only P8 recorder commits immutable invocation+original EventV2 into a generation-pinned private ledger, then CLAIMS via the actual `OxpServer.execute` and real `OxpWorker` Session ownership. **Only** the terminal `OxpWorkerControl.result/wait` control is injected as a read-only fixture; this does not claim a real provider model ran.

With `BEGIN IMMEDIATE` holding the native Session WAL:
1. Genuine host ownership and private claims permit `get`, `result`, and zero-timeout `wait`, including legitimate omitted `rootID` for an existing worker. Exactly three private invocations are admitted, claimed and settled; native OXP invocation rows stay zero.
2. A worker result under a **different approved root**, a worker stamped as another connector's principal, and a `cancel` mutation all refuse **before** any worker-result/cancellation control. Private ledger records their denied original EventV2 outcomes without spending their claims. The real owned result/wait callbacks remain exactly once each.
3. Unit policy rejects unknown worker IDs, forbidden mixed fields, invalid timeouts, every unreviewed mutating/catalog/batch action and missing real owner. It pins and refuses changes to root, connector, worker/Session identity, original invocation, parent, directory, workspace, creation time, agent and nested-delegation authority between the two checks.
4. An independent native leaf regression arranges for `result` and `wait` to complete their injected control read **after** the real OXP configuration has been disabled. Both are denied by the new egress check; the same result succeeds again after authorization is restored.

## Validation receipts

All commands completed on Windows Bun 1.4.4 using disposable fixtures. Distinct, non-overlapping suites:

- `packages/opencode: bun test test/oxp/oxp-isolated-ledger-real-dispatch-20261130.test.ts test/oxp/oxp-ledger-claim-authority-20261201.test.ts test/oxp/worker.test.ts test/oxp/server.test.ts --timeout 150000`: **82 tests, 1,044 assertions, 0 failures**. Covers the new native Session owner attestation, exact action grammar, root/foreign-principal rejection, original EventV2 redaction, immutable CAS, zero native OXP rows, grant-revocation egress, and prior P8.3 crash/restart/process/real MCP server paths.
- `packages/opencode: bun test test/server/oxp-ledger-history-read-20261130.test.ts test/server/oxp-ledger-http-inspection-20261130.test.ts test/oxp/oxp-history-outage-dispatch-oracle-20261124.test.ts --timeout 150000`: **15 tests, 341 assertions, 0 failures**. Native route still fails closed when its WAL writer is held; private HTTP/history readers do not use the native history graph.
- `packages/opencode: bun test test/oxp/process.test.ts --timeout 120000`: **38 tests, 191 assertions, 0 failures**.
- `packages/core: bun test test/oxp-ledger-owner-fence-20261129.test.ts --timeout 60000`: **5 tests, 27 assertions, 0 failures**. Independent cross-process physical owner exclusion and abrupt-child recovery still pass.

**Distinct total: 140 passing tests, 1,603 assertions, zero failures.** Separate focused replays were 14/14 and 185 assertions for the claim policy, 1/1 and 23 assertions for the real P8.5 read-claim/retained original history, and 1/1 and 5 assertions for native worker egress revocation; these are SUBSETS of the combined gate and are not double-counted. `packages/opencode: bun run typecheck` (`tsgo --noEmit`) completed **exit 0**. Scoped `git diff --check` completed **exit 0** against the touched paths (untracked files are not represented by Git diff).

## Still open — do not conflate source proof with installed repair

**Installed native OXP still writes both mandatory activity admission and EventV2 history through the native Session WAL and can emit `SQLITE_BUSY` / `OXP_HISTORY_UNAVAILABLE`.** This checkpoint tests real native **ownership**, real server claim order and injected terminal worker result controls; it is **not** evidence that the complete production `OxpWorkerControl` / provider-result reader can always execute under native writer and connection-permit contention. Do not replay an ambiguous worker mutation, treat a missing result as proof of failure, or claim an installed migration.

The larger remaining dependency is one trusted, fenced generation across all 15 original tools/actions, HTTP/ACP/Desktop/Session/Supervision/event-history producers and consumers, exact history migration/rollback with signed trust anchors and old-binary exclusion, actual independent native permit-owner incident repair, operator authorization, complete installed verification and sustained mixed-load acceptance. A private test adapter is not a substitute for release gates. No production database, Session or installed process is modified; no installer, Git commit, or push.
