# P8 source-only abrupt-process crash and single-owner recovery — 2026-11-30

> **NOT an installed release or migration approval.** These results use only disposable private/native SQLite, the existing real `OxpServer.execute()` dispatch, a test-injected private recorder, and child processes started by the Bun test runner. No customer/installed database, production release key, installed host graph, or live OXP/HTTP/ACP route was modified.

## Previously missing failure boundary: a dead owner still blocks restart

The first new real-OS-exit test failed RED: the crash child exited with code 73 after successfully committing its original EventV2 admission, but the successor process was refused with `OXP_LEDGER_OWNER_UNAVAILABLE`. The original `OxpLedger.acquireExclusiveOwner()` used a 60,000 ms `Flock` heartbeat age and tested live PID only **after** the heartbeat was stale. An abrupt exit never ran the lease release finalizer. The freshly written lock therefore looked live for up to 60 seconds after its process was already gone, hiding availability even though the physical SQLite WAL was recoverable.

### Scoped correction

`packages/core/src/util/flock.ts` introduces the opt-in `recoverDeadOwnerImmediately` policy. It **requires** `protectLiveProcess:true` or throws. Existing Flock users remain on their original age-based policy; only the private OXP ledger owner opts in (in `oxp-activity/ledger.ts`).

The new policy will consider reclaiming a fresh lock only with a **fully published same-host** metadata record, valid positive integer PID, parseable creation time and a non-destructive PID-0 probe that **definitively** returns `ESRCH`. Permission errors, unknown PID status, a currently live process, a foreign host, incomplete metadata, partial lock creation and clock-anomalous metadata fail closed. Once the existing `staleMs` age is exceeded, the prior live-process and PID-reuse safeguards remain in force. All attempts still pass through the exclusive breaker directory before removing and reacquiring the on-disk lock, with token-checked release for normal owners. Neither the native Session database nor a legacy process ignoring these locks is made safe by this feature alone.

No claim is made that every operating system can always identify a dead PID or that a crashed owner with incomplete metadata recovers immediately. Those intentionally retain the conservative stale timeout; this is an availability fix only where death is proven without weakening the one-owner invariant.

## Actual source-only real OXP crash points

`packages/opencode/test/oxp/oxp-isolated-ledger-real-dispatch-20261130.test.ts` serves as both its existing Bun test and, only under a test-specific environment variable, a **separately started Bun child-process driver**. The injected recorder uses the same actual `OxpServer`, OXP root/config/authority, bounded `OxpLedgerAdmissionCoordinator`, `OxpLedgerCall` and original private EventV2/HTTP history decoder as earlier P8 acceptance tests. The child commits an invocation, writes an fsynced **test-only witness file** in a temporary directory, then calls `process.exit(73)` without running scope/finalizer cleanup. The witness is merely a cutpoint marker; actual state is independently verified in physical SQLite after the OS process exits.

Each scenario starts on a fresh disposable ledger and has a separate recovery child process:

| Crash point | Original private ledger after exit | Actual external file | New-process obligation |
| --- | --- | --- | --- |
| **After admitted COMMIT, before receiving acknowledged handle** | One original EventV2 admitted row and one `admitted` dispatch reservation; no settlement | Not created | Read-only original admission is inspectable; same-ID admission and serialized/forged ACK execution refused |
| **After durable claimed CAS, before external effect** | One original EventV2 admitted row and irreversible `claimed` reservation; no settlement | Not created | `claimed` never becomes a second dispatch permit, despite the missing effect |
| **After real external filesystem write, before terminal settlement** | One original EventV2 admitted row, irreversible `claimed` reservation, **running** terminal projection | File exists and has exact expected bytes | Lost terminal outcome remains ambiguous; never replay the committed real write |

Every restart proves `OxpLedgerCall.reconcile` and `reconcileSettlement` report **no replay authority**, a reissued identical prepared invocation ID cannot be committed again, and a deserialized former `Admitted` object fails its exact process-local WeakMap receipt check before an executor callback could run. The real private HTTP history decoder reconstructs the original admitted request without manufacturing a terminal result. While a separate handle holds the native Session WAL writer, the restarted process reacquires the **private** ledger and performs these read-only checks. Once the native lock is released, a genuinely NEW real OXP write can be admitted, claimed and terminally settled from a fresh process without resurrecting the crashed request. The native database retains **zero OXP invocation rows**.

## Evidence and regression gates

- RED: original abrupt-exit admission case was refused by a fresh-heartbeat dead-owner lock.
- GREEN: three **actual child-process** crash/restart scenarios, **3/3 tests, 51 assertions**; no replay, independent Flock reacquisition and real fresh OXP mutation.
- GREEN: Core cross-process owner fence now **5/5 tests, 27 assertions**: a child exiting abruptly with a fresh heartbeat, 12 simultaneous successor attempts yielding exactly one owner, live owner denial, incomplete/foreign metadata denial, expired heartbeat with a live PID refusal, and no immediate-recovery option without live-process protection.
- GREEN: consolidated prior P1–P7/P9 Core plus the new owner cases **196/196 tests, 1,491 assertions, 34 files, zero failures**, followed by Core `bun x tsgo --noEmit` **exit 0**.
- **After the backup connector restart, the COMPLETE P8 real-host suite passed 11/11 tests, 129 assertions, zero failures** on 2026-11-30. It includes all eight original real read/find/write/authorization/failure tests AND all three genuine subprocess crash/restart cutpoints together, with the real native Session WAL and independent private owner. The temporary dependency-graph startup failure observed during parallel Docker-tool edits was no longer present once the shared registry import was complete.
- The preexisting old/native OXP WAL outage oracle **5/5** continued to fail closed by design in the prior source gate; it is NOT the installed production migration.

**Verification interference (not fixed under this scope):** After backup-connector restart, the earlier concurrent Docker-tool parser error was gone, but the first combined P8 run was 9/11 because two child processes saw an incompletely initialized node graph (`node.dependencies`), followed by a separate test-loader run with a temporarily unresolved `DockerProcess` identifier in the concurrently edited tool registry. The P8 child now reports the full bounded startup stack and preflights its actual dependency tree for a missing node, without modifying the production graph or Docker implementation. After the registry gained its complete import, the ENTIRE P8 suite passed 11/11, 129 assertions. The original/native outage oracle and HTTP/diagnostic suites independently passed **14/14, 355 assertions**. Whole `packages/opencode` TypeScript still exits 2 on two **unrelated** issues: concurrent `src/docker/typed.ts:166` (`unknown` parameter overload mismatch) and the pre-existing Goal fixture at `test/scheduled-task/executor.test.ts:316`; no P8 TypeScript diagnostics were reported. The installed backup connector still has intermittent `OXP_HISTORY_UNAVAILABLE` while accessing repository tools after restart. These concurrent changes and the installed host were not modified.

## Still OPEN — do not claim completion

1. **P5/P6:** Continuous legacy-host exclusion, authentic release/generation pins, exact backup/restore/rollback and simultaneous full OXP/HTTP/ACP/Desktop/Session activity routing.
2. **P8:** All 15 tool-specific authority and dispatch mappings, real worker/Session results, cross-process old-binary interference, full process-crash test in an authorized packaged executable, and live installation acceptance.
3. **P9:** Trusted signer, independently durable crash-safe backup publication on Windows, power-failure acceptance, privacy/retention review and documented rollback that never loses retired invocation IDs.
4. **Installed reliability:** Original `OXP_ACTIVITY_TIMEOUT` / `OXP_HISTORY_UNAVAILABLE` persists; successful disposable tests never prove the current installed application is fixed.

**No commit/push, installer, migration, server restart, production data access or connected app refresh performed.**
