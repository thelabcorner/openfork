# T10 exact-action no-op: native leaf and durable receipt honesty (2026-11-30)

**Disposition: two source-level RED → GREEN defects repaired in the isolated CSM worktree; LAB L0. Production enforcement remains OFF.**

## Failure mechanism A — native write reports applied with zero file effect

The host's exact-action `applyHostActionGate` can reserve a physical call before the native `WriteTool` determines that the requested bytes already match. Without an authoritative `isNoop` supplier, the native tool returned normal Success with `metadata.applied=0`. The host then transitioned its durable decision to `applied`, although **no permission request, final mutation hook, or filesystem effect occurred**.

A new deliberately missing-`isNoop` integration test in `packages/opencode/test/supervision/host-action-native-write.test.ts` pre-creates the correct bytes in the real disposable filesystem, executes `applyHostActionGate` with a real disposable SQLite one-shot claim, and demands an `unknown` result rather than false `executed/applied`.

- **RED** `proc_626511c1d48c48638cf9aacda66aba6a`, 0 passed / 1 failed, exit 1: expected `unknown`, observed **`executed`**.
- **Source fix** in `packages/opencode/src/tool/write.ts`: an already-identical write now returns Failure when either trusted host final mutation hook is present. No permission prompt/metadata update or tool success is produced. The host retains its one-shot reservation as unconfirmed, never an `applied` assertion. The existing ordinary ungated write no-op continues returning success with `applied=0`.
- **GREEN** `proc_fbe435af9ab645a3a9c6ed604cfe7c25`, 1 passed / 0 failed / 8 assertions, exit 0. Test additionally verifies unchanged bytes, zero permission asks and zero final hook invocations, exactly one durable claim, receipt not applied, and no replay.

A second direct native-write regression in `packages/opencode/test/tool/write.test.ts` checks **both** CSM hook forms (`authorizeBeforeWriteMutation`, `recheckBeforeWriteMutation`) against an unchanged CRLF file. Both refuse without asking permissions, emitting metadata, invoking final hooks or rewriting bytes; the pre-existing ordinary no-op case remains green.

## Failure mechanism B — explicitly identified no-op still leaves an issued pending decision

When the host **does** supply its synthetic laboratory `isNoop: () => true` witness, `applyHostActionGate` previously returned `blocked/noop_no_mutation` after `recordDecision`, without settling the durable decision. The result was a persisted `issued` approval with no active leaf or claim, rather than an honest rejected/no-effect receipt.

A new assertion in `packages/opencode/test/supervision/host-action-final-hook-windows.test.ts` demands a **`rejected`** receipt while preserving no leaf, no permission prompt and **zero** action claims.

- **RED** `proc_f9925ef5a42c4e2eaceea6c4abe09cae`, 0 passed / 1 failed, exit 1: no rejected receipt existed.
- **Source fix** in `packages/opencode/src/supervision/action-admission.ts`: when `isNoop` is true, transition `issued → rejected` with bounded detail `host_noop_no_mutation` before returning `blocked`. Failed or uncertain settlement returns `unknown` instead of inventing completion. The physical claim is never reserved.
- **GREEN** `proc_66e585d07fbb4c92b8a81c9d0892114a`, 1 passed / 0 failed / 7 assertions, exit 0.

The two conditions intentionally have different receipts: **no-op detected by the host before reservation** → `rejected` with no claim; **native leaf discovers unexpected no-op after reservation** → unconfirmed/unknown with one durable claim that must not be replayed. This preserves actual crash/settlement semantics.

## Focused adjacent regression

From `packages/opencode`:

`bun test test/tool/write.test.ts test/supervision/host-action-native-write.test.ts test/supervision/host-action-admission.test.ts test/supervision/host-action-final-hook-windows.test.ts test/supervision/host-action-fixed-composition.test.ts --timeout 60000`

- **44 passed / 0 failed / 154 assertions, exit 0**, process `proc_3fbfffd208bb4851b1f03e2d5a2b56e5`.
- Covers ordinary native writes and no-ops, adversarial formatter/inline subprocess checks, actual disposable SQLite+native WriteTool, veto, permission/Stop final-hook windows, and host no-op settlement.
- No external provider, model-generated authorization, production Session, customer files, installer or deployment was exercised.

## Concurrent dispatcher integration: do not misreport typecheck

During verification, **another owner** was actively editing the same isolated worktree in `packages/opencode/src/session/tools.ts`, `src/session/prompt.ts`, `src/tool/tool.ts`, `src/session/capability-invocation-gateway.ts` and a new `src/supervision/dispatch-fence.ts`. I did **not** edit those peer-owned paths or assume their interim state is accepted.

A direct `packages/opencode bun run typecheck` process `proc_019bcfca8a3f474cb1a73a0a75890dcb` exited 2 with the **seven previously known CLI stats errors PLUS transient dispatch-fence typing errors** (required `dispatchFence` missing from `SessionPrompt.resolve` and test fixtures; `ensureSupervisionDispatch` absent from the previous Tool.Context declaration). While that command ran, owner source changed; later readback found a new real host fence module, prompt call-site wiring, and Tool.Context property. **Do not claim global typecheck or the peer's dispatcher is green from this evidence.**

**Later stable typecheck recheck:** `packages/opencode bun run typecheck` process `proc_f9e8de1f51d644f39a5c9cc9ad2c0e95` exited 2 with **only the seven pre-existing CLI stats errors** in `src/cli/cmd/stats.ts` and `test/cli/stats-stream.test.ts`; no errors in `action-admission.ts`, `write.ts`, new CSM tests, or the newly wired `dispatch-fence.ts`/`SessionTools`/`Tool.Context` paths. This supersedes the transient typing snapshot, but **is not evidence that every real dispatcher/nested route has passed execution-level tests**, and global typecheck remains RED.

An independent read-only review by session `ses_dd5266379ffe6rVP7vN4umkc1v` verified scope availability for the provider path: `Session.Info` supplies `id`, `projectID`, optional `workspaceID`, and `directory`; the Core repository verifies exact Session scope. `SessionTools.executeTracked` is the provider root funnel, but nested `CapabilityInvocationGateway.invokeSemantic` and Code Mode `mcp.invokeTool` do not reenter it. New transitively nested calls require late independent protection and cannot inherit a broad approval. Review message: `msg_22ec9328f001feCKghsNIGllOV` (read-only, independently inspected). The source-based findings are not a dispatch release certification.

## Release boundary

The new no-op corrections are real source behavior for a native tool **only when a trusted CSM hook is supplied**, and for the host action laboratory. Production `enable(enforced)` remains refused; no hosted two-model L1 result or certified direct/Code/MCP/OFXP/OXP parity exists. A callback-based final check remains cooperative and not atomic with the filesystem syscall.

**Preservation:** no stage, commit, merge, push or deployment; existing dirty paths and peer edits were not cleaned or overwritten.

## Addendum — terminalize physically claimed leaf failure (independent review finding)

The independent, read-only review of the two no-op source changes by session
`ses_dd5266379ffe6rVP7vN4umkc1v` (message `msg_22ed2db07001rhAl693kzJyrso`)
confirmed both earlier repairs, but found an important residual: a native
leaf failure after `reserveAction` made the host return `unknown` while
the Core receipt remained `issued`. That reserved-but-issued state was
honestly projected as unknown, yet a separate later *direct*
`transition(issued→admitted)` could still meet the Core exact-call/owner
claim predicate. No normal code replayed the failed call, but the durable
receipt was not terminally poisoned.

**New RED:** Extended the disposable SQLite + actual native WriteTool
`host-action-native-write.test.ts` no-op-after-reservation scenario to require
the persisted receipt itself to be `unknown`, not merely `!= applied`,
and to assert that a subsequent direct `issued→admitted` attempt fails.
`proc_16c94ad2c4b64f2da5b64ec2b12ec1cf`: **0 pass / 1 fail**, exit 1.
Observed `stored.disposition = issued`, expected `unknown`.

**Source correction:** In `packages/opencode/src/supervision/action-admission.ts`,
after the physical call has been reserved, any failed/defective native leaf
return now attempts **one** Core transition `issued→unknown`, with bounded
detail `host_leaf_outcome_unconfirmed`. It does **not** replay the leaf or
retry an uncertain database settlement. If the transition fails, the API
still reports `unknown`, preserving the existing conservative behavior.
On a successful transition, `unknown` is terminal under Core state machine
(no subsequent `issued→admitted` settlement is legal).

**Focused GREEN:** `proc_8debe50c04574dfca2449561b8507635`:
**1 pass / 0 fail / 9 assertions**, exit 0; verified durable terminal
`unknown`, one claim, no permission/final hook/file mutation, no re-execution,
and direct attempted settlement refused.

**Final post-fix adjacent regressions:** the five-suite command above,
`proc_6dc11ddd6f714eb3abf2654b18712c5f`, completed with
**44 pass / 0 fail / 155 assertions**, exit 0. Direct
`packages/opencode bun run typecheck`
(`proc_2e1c109da8704734aa8f398e8b303737`) exits 2 solely for the
**seven pre-existing unrelated CLI stats diagnostics**. Zero new T10
source/test or peer dispatch-fence typing errors at that snapshot.

**Residual:** a process crash or database outage before `issued→unknown`
can still leave a physically reserved, unconfirmed `issued` row. This
cannot safely be retried; the Core status projection must continue
treating such receipts as unknown. An independent, authenticated
recovery owner would be required for any later reconciliation.
No production CSM enforcement was enabled or authorized by this addendum.
