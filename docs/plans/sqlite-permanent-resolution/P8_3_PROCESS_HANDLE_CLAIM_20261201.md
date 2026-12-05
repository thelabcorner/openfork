# P8.3 — Private-ledger OXP process-handle ownership and claimed dispatch

**Date:** 2026-12-01 · **State:** source-only acceptance, **not** an installed/live OXP history cutover. Changes are in the existing shared `opencode` checkout; no production Session database, active process handle, old host, installer or existing session was modified.

## Why this is part of the original OXP repair

OXP's **installed** mandatory admission writer still uses the busy native Session SQLite WAL; evidence of `OXP_HISTORY_UNAVAILABLE` under native workloads remains. The previously verified private-ledger `OxpLedgerCall.executeOnce` can prevent this writer coupling only after **all** original invocation tools and consumers use one owned private generation. P8.2 proved only root-bound `process.start/list`. The remaining actions `status/poll/write/wait/kill/remove` address **opaque handles**, not an original caller root. Blindly adding them to the reviewed set would permit a malicious caller to claim against a forged root while controlling a job owned by another connector/root.

## Implementation

### Process-owner attestation — `packages/opencode/src/oxp/process.ts`

- Added a `ClaimHandleAction`, `ClaimHandleIdentity` and `OxpProcess.Interface.attestHandleClaim(action, handle)` seam. The host proof resolves the supplied handle **only from the actual live `jobs` registry or the verified terminal `OxpProcessArchive`**. It returns its exact `handle`, `rootID`, `connectorID` and `startedAt`. The caller cannot select or overwrite these fields.
- Live owners reuse `owned(handle)` (actual connector generation, root approval and process-control grant). A fresh action-specific permission is separately checked (`process.kill`/`process.remove` for those actions, `process.control` otherwise) and its **returned connector and root identity** are compared to the live job, closing an async config-rotation gap during attestation.
- Archived owners use `recovered(handle, operation)`, which reads validated terminal metadata under the existing archive ownership lock and checks connector/root authority. The returned permission's identity is checked against the archive. **Archived `write` and `kill` are refused before an irreversible claim**; archived `status/poll/wait/remove` are eligible for the exact existing leaf behavior.
- This seam does not spawn, write stdin, kill, remove, or expose the private process registry to external callers. The real `OxpProcess.execute` still revalidates its own authorization and root/handle lifetime at actual dispatch.

### Per-invocation identity fence — `packages/opencode/src/oxp/ledger-claim-authority.ts`, `server.ts`

- Added `makeVerifier(authority, processOwner)`, **one fresh verifier per original OXP invocation** and only consumed by the optional `activity.executeClaimed` source-only private ledger adapter.
- The public `OxpProcess.Parameters` schema must decode. `status/poll/write/wait/kill/remove` must use a present validated `handle` and **only the matching action's fields**; `write` requires `chars`. The optional caller `rootID` must equal the **actual** owner root if supplied.
- First check independently attests and pins exact `action/handle/root/connector/startedAt`; the **second verification after the irreversible `admitted -> claimed` CAS** independently attests and compares the same fields. A changed root, connector generation, startedAt, handle, action, missing/revoked owner, invalid input, or any permission failure returns false. After a consumed claim, no external callback starts.
- `OxpServer` uses its **same** `OxpProcess.Service` used by the capability leaf. Installed/native `OxpActivityRecorder` does not provide `executeClaimed`, so this change does not switch, dual-write or create a second history writer. The previous once-only external callback lease and real leaf's separate authorization remain intact.
- All previously unreviewed brokered, external, worker, Session and request control families remain refused in the private-ledger test adapter. `openfork_info` and diagnostics keep their metadata-only path.

## Disposable acceptance and failure proofs

- Unit policy: unchanged identity allows both verification passes for each of six handle actions. Binding fails on forged caller root, unexpected transport fields, absent handles, grants revoked by the process owner, or identity drift between checks; direct static policy without an owner cannot authorize handles.
- Real live actions with native `BEGIN IMMEDIATE` held: an actual child accepts exactly one stdin message and exits; `status/poll/write/wait/remove` succeed through `OxpServer.execute` with separate private admissions, irreversible claims and original EventV2 settled outcomes. A second disposable long-running child is killed through its exact owned handle. All **eight** test invocations are present only in the private ledger; native OXP invocation rows remain **zero**.
- Misbinding: a handle started under root A cannot be claimed with caller-supplied approved root B; nonexistent handle and OXP grant revocation refuse **before** dispatch claim and settle the original denied EventV2.
- Terminal recovery: a fresh independently constructed OXP host graph reads a real previously archived handle under native writer lock. Its status/poll/wait and deliberate archive removal are claimed and settled privately. Archived stdin/kill and access after removal are refused before claim; prior private history remains reconstructible. The new host cannot resurrect the exited external process.
- Prior complete P8 tests still cover actual OS-process crash at admitted, claimed and executed stages, private-ledger writer contention, cross-root denial, 1/3/6/12 concurrent real writes and one-time callback refusal.

## Final validation and operational boundaries

### Completed Windows Bun 1.4.4 acceptance receipts

| Suite / invocation | Passed | Assertions |
| --- | ---: | ---: |
| `packages/opencode: bun test test/oxp/oxp-isolated-ledger-real-dispatch-20261130.test.ts --timeout 150000` | **18/18**, zero failures | **205** |
| `packages/opencode: bun test test/oxp/oxp-ledger-claim-authority-20261201.test.ts --timeout 30000` | **8/8**, zero failures | **93** |
| `packages/opencode: bun test test/oxp/process.test.ts --timeout 120000` | **38/38**, zero failures | **191** |
| `packages/opencode: bun test test/oxp/server.test.ts --timeout 120000` | **23/23**, zero failures | **490** |
| `packages/opencode: bun test test/server/oxp-ledger-history-read-20261130.test.ts test/server/oxp-ledger-http-inspection-20261130.test.ts test/oxp/oxp-history-outage-dispatch-oracle-20261124.test.ts --timeout 150000` | **15/15**, zero failures | **341** |
| `packages/core: bun test test/oxp-ledger-owner-fence-20261129.test.ts --timeout 60000` | **5/5**, zero failures | **27** |

Distinct completed suites: **107 passing tests, 1,347 assertions, zero failures**. The P8 suite covers all three real OS-process crash/restart cutpoints and the new backpressured stdin timeout, with the original private EventV2 row marked **`ambiguous_external_result`**, `mutation_attempted=1`, `mutation_committed=0` and the dispatch CAS still `claimed`. The old native-WAL outage oracle still fails closed by design while private HTTP decoders remain independent. Full dependent `packages/opencode: bun run typecheck` returned **exit 0**, and scoped `git diff --check` returned **exit 0**. Additional focused replays of the individual new process tests and ambiguity scenario passed but are **not double-counted**.

**Do not equate disposable private-ledger acceptance with installed OXP recovery.** The installed recorder still targets native WAL; every HTTP/ACP/desktop original-history reader/writer and all remaining tool families still need the same externally pinned generation. Old-binary continuous exclusion, independently trusted source/history migration and signing, Windows crash-durable backup/rollback, operator authorization and live sustained acceptance remain OPEN. The previously observed intermittent dead-owner Flock reacquisition problem has not been proved permanently absent.

**No production ledger activation, live SQLite mutation, installer, process restart, Git commit or push.**
