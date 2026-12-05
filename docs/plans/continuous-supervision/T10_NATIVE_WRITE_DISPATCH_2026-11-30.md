# T10 native WriteTool pre-effect leaf — isolated test evidence (2026-11-30)

**Evidence level: LAB / P1 native leaf. NO PRODUCT ENFORCEMENT.** No hosted
model calls, production Session, production permission grant, live user files,
deployment, tool registration changes, commit, push or release. Production
`enable(enforced)` remains refused and published `capabilities.enforce=false`.

## New bounded work

- Added only `packages/opencode/test/supervision/native-write-pre-effect-lab.test.ts`.
  It uses the existing real `WriteTool.init().execute()` handler (same
  underlying native leaf as `test/tool/write.test.ts`), a
  `TestInstance`-owned disposable directory, normal OpenFork Effect
  services (`LSP, FSUtil, EventV2Bridge, Format, Truncate, Agent`), and
  actual `fs.stat/readFile` oracles to distinguish **zero physical writes**
  from **one physical file creation**.
- The temporary `Tool.Context`, SessionID, actor, proposed ActionKey,
  auditor decision, clock and in-memory exclusive claim are **synthetic
  test-fixture objects only**, never production authority. That context
  uses `ctx.ask` to model native tool permission failure, not actual
  Session permission service authorization.
- Uses the already verified T10 *lab-only* `runLabPreEffectGate`
  hold/review/one-shot/check-before-effect control model to wrap the
  **actual** WriteTool callback. The old lab API still calls this
  callback `invokeFakeLeaf`, reflecting that no product dispatcher
  was wired. Do **not** misstate this as a certified `executeTracked`
  or `CapabilityInvocationGateway` interception.
- Production native leaf source:
  `packages/opencode/src/tool/write.ts:45–139`, with an edit
  permission prompt around lines 88–98 and an atomic write at line 123.

## Proof run

Initial compile smoke `proc_0de8d529e97142a88f90e9d2f0f81ae1`
exposed a test-harness Effect v4 API mismatch: `Effect.fork` does
not exist (first test failed, four other tests passed). Corrected
to `Effect.forkChild`, following actual repo test patterns.

`cd packages/opencode && bun test
test/supervision/native-write-pre-effect-lab.test.ts --timeout 30000`

**GREEN:** process `proc_b91682f2677f40a3b4489551eff00333`,
**5 pass / 0 fail / 34 assertions, exit 0**:

1. Deferred auditor review remains **held**: no temp file, no leaf call
   or permission prompt; veto leaves the file absent.
2. Two concurrent exact approvals: exactly one reservation/leaf/permission
   call wins, one real test file contains the expected bytes, and replay
   does not duplicate execution.
3. Changing normalized args, owner generation, human Stop, preliminary
   permission evidence or clock while the review is held prevents the
   actual native leaf from being called.
4. Actual WriteTool `ctx.ask` denial occurs before its `atomicWrite`;
   file remains absent. The outcome is **unknown/failed**, not success
   or applied receipt, because there is no production settlement oracle.
5. Operator Stop **after** in-memory reservation still prevents the native
   leaf and yields zero file effects.

`packages/opencode bun run typecheck` was also attempted
(`proc_c7c3b2452d664d5e8a09a80e148078f4`), exit 2 due to
the same seven previously documented CLI stats diagnostics
(`src/cli/cmd/stats.ts`, `test/cli/stats-stream.test.ts`).
**No diagnostics mention the new T10 integration file.**
This is not an entire-repository typecheck pass.

## Independently supervised dispatch audit

The monitored session `ses_dd5266379ffe6rVP7vN4umkc1v` independently
reviewed **without editing source or running tools**:

| Execution route | Actual leaf owner | Can the present lab gate stop it? |
| --- | --- | --- |
| Native provider tool | `session/tools.ts:437–510` → `item.execute` | **Only in test harness**; no production installation |
| MCP-resource wrapper | `session/tools.ts:521–558` → `definition.invoke` | **No** |
| Nested Code, saved, broker, MCP capability | `capability-invocation-gateway.ts:319–435` → `registration.invokeSemantic` | **No**; does not re-enter `executeTracked` |
| Provider-executed/native-side effects | Provider protocol outside host `execute` | **No**; must be explicitly unsupported in enforced mode |
| Direct authorized external OXP/OFXP/API/tool operations | Independently authorized external owners | **No**, no inherited Session gate claim |

The auditor flagged an additional real **permission TOCTOU**:
`write.ts:88–98` awaits permission, then after a lock/re-stat can
`atomicWrite` at line 123 without a second live human-policy check.
Veto at a higher wrapper does not alone prove post-permission revocation
safety at that final effect boundary. A future gate needs authorized
permission narrowing and an actual late check, not an auditor model grant.

**Precision correction:** The existing `Supervision.ActionKey` schema
*already* carries `executionGeneration`, `attemptID`, physical
`callID`, `leaf`, `argsDigest` and `proposalNonce`
(`packages/schema/src/supervision.ts:50–86`). The missing proof is
**durable binding to the authoritative current owner and actual tool
call at invocation**, not absence of those fields.

## Parallel Core claim work — not this patch's ownership

During this checkpoint the same worktree gained Core action-claim
schema/migration, `supervision/action-claim.ts`, `repo.reserveAction`,
and `test/supervision/action-claim.test.ts` from a separate
concurrent owner. I made **no edits** to those Core files.

- At first observation, its `reserveAction` interface existed but
  the runtime method had not yet been returned; isolated tests were RED
  due to missing function (transient while a peer was implementing).
- After the method appeared, independent `bun test
  test/supervision/action-claim.test.ts --timeout 30000` from
  `packages/core` returned **5 pass / 1 fail, exit 1** in
  `proc_984c6564cca84c4eb01f0c26d0017385`. Its
  `admitted → applied` test omits `action` and `execution` while
  Core correctly requires them; it fails with
  `invalid_transition: action_target_not_exact`.
- That current RED is a real checkpoint, not a release proof.
  Resolve with the Core owner, retest and review migration before
  making durable authorization claims. Do not alter generated migration
  or race the peer's edits.

## Remaining release blockers / next work

- **Authoritative product gate**: install at the true host execution
  point for a deliberately declared action set, and separately gate
  any nested capability leaf that bypasses native `executeTracked`.
  Unsupported routes must refuse enforced mode rather than simply
  observe effects after they happen.
- **Durability**: wire the trusted current Session owner/generation,
  scope, ActionKey and stable physical-call claim into one SQLite
  reservation; use exact settlement and crash-safe unknown outcomes.
  The test's in-memory claim is not such a receipt.
- **Permission and revocation**: prove current policy and Stop
  at the latest possible leaf effect boundary, with a deferred
  permission-revocation test that checks real bytes remain unchanged.
  No SQLite transaction may be held while awaiting auditor inference.
- **Paired LLM/live evidence**: user-selected worker/auditor routes,
  data-sharing consent and budget remain owner-dependent.
  No such requests were made during this checkpoint.

This P1 proof is useful toward PLAN T10 and SPEC CSM-11/V12 but
**not** sufficient for production-enforced, Code/MCP/ACP/OFXP/OXP
parity or broad L2 claims.

## Addendum — durable SQLite claim + actual disposable native write

Subsequent **test-only** cross-domain work in this isolated worktree created
`packages/opencode/test/supervision/native-write-durable-claim-lab.test.ts`.
That file executes the genuine V1 `WriteTool.init().execute` against
`TestInstance`'s disposable filesystem while calling the independently
implemented Core `SupervisionRepository.reserveAction` on a **real,
disposable SQLite database**, with synthetic auditor, Session and
execution-owner rows. It runs a host-lab adapter, **not** the production
native `executeTracked` or nested Code capability gateway.

Verified focused command (packages/opencode):
`bun test test/supervision/native-write-durable-claim-lab.test.ts --timeout 60000`.
Receipt `proc_541ce198294f464bbe29a6226cc65c88`: **4 pass, 0 fail,
25 assertions, exit 0**. The cases establish:

- Two concurrent calls with the same physical `callID` share exactly
  one durable unique claim, one native permission ask and one actual
  filesystem write; the persisted decision is `applied` only after
  the real disposable write succeeds.
- A held veto leaves the actual filesystem target absent and inserts
  **zero** Core action claims.
- An operator Stop marker or generation transfer injected **after the
  durable claim** blocks the native write; the durable issued/reserved
  receipt is retained and the public projection reports `unknown`.
- A synthetic enforced pair is inserted only in the test database;
  normal Core `enable(enforced)` remains rejected, and status capability
  reporting remains `enforce=false`.

**Independent Core update:** The concurrent Core owner fixed the
previously observed omitted action/owner fields in the settlement test.
An independent `packages/core` execution of
`bun test test/supervision/action-claim.test.ts --timeout 30000`
(`proc_484e1f57900240e3b168a5a578836c59`) is now
**6 pass, 0 fail, 27 assertions, exit 0**, superseding the earlier
5-pass/1-fail RED cited above. The Core migration, source and tests
are a separate owner's edits; none were overwritten by the test-lab work.

**Full focused adjacent regression:**
`packages/opencode: bun test
test/supervision/native-write-durable-claim-lab.test.ts
test/supervision/native-write-pre-effect-lab.test.ts
test/supervision/lab-pre-effect-gate.test.ts
test/tool/write.test.ts --timeout 60000`
(`proc_8c001c5b53724f1ca9ac7465637d6b63`) produced
**47 pass, 0 fail, 189 assertions, exit 0** across four suites.
This re-runs actual filesystem leaf behavior and previously passing
CSM lab tests, not any production provider or hosted model.

**Critical remaining boundary**: this lab deliberately composes
a trusted-call-shaped snapshot, Core durable claim and WriteTool manually.
Nothing yet guarantees the real provider/tool dispatcher calls that
adapter, and nested Code/MCP/provider-executed paths bypass it. Human
permission revocation after `ctx.ask` but before `atomicWrite`
still has no proven late recheck. No product `enforced` tier, release
or universal provider/transport parity claim is authorized.

## Post-test typecheck, readback and isolation verification

- A source-limited correction in the new cross-layer test changed two
  post-reservation fault-injection callbacks to return `boolean` after
  their SQLite `Receipt` result (`Effect.as(true)`). No peer-owned
  Core/tool code was edited. Re-running just
  `test/supervision/native-write-durable-claim-lab.test.ts`
  (`proc_76db95a70a0f48a0bc5b1614e8f71fa7`) returned
  **4 pass, 0 fail, 25 assertions, exit 0** after that correction.
- Direct `packages/opencode bun run typecheck`
  (`proc_2859941bd0f94145a77e9cb4d6f11771`) exited 2,
  with **zero** diagnostics in the two new test files. At that
  particular snapshot it still reported the seven existing CLI
  stats errors **plus one concurrent peer-owned**
  `src/supervision/action-admission.ts:171` unsupported
  `Cause.failureOption` API. The peer had already fixed two earlier
  redeclared-`leaf` errors; this new error was reported to the
  supervised session for owner follow-up. No whole-package typecheck
  pass is claimed, and the peer source was not modified in this lane.
- Readback and scoped git status of these three new files found them
  **untracked** in the isolated worktree, not staged or committed.
  No production Session/permission owner, hosted-model API, external
  service, durable user data or real user file was touched.

## Independent audit response — admission-to-leaf owner-transfer RED → GREEN

The supervised Session `ses_dd5266379ffe6rVP7vN4umkc1v` independently
reviewed the real SQLite/native WriteTool bridge **read-only** and found
a concrete, later TOCTOU window: an owner Stop or takeover after
`issued → admitted` but before `WriteTool.execute` still wrote the
disposable file. This had not been covered by the pre-reservation and
post-reservation assertions above.

A new deterministic test hook was inserted **only in the disposable
test adapter**, between Core's durable `issued → admitted` commit and
the native leaf. Two tests injected actual SQLite `session_execution_owner`
changes (operator Stop and generation takeover) in that exact window.
**RED `proc_7ca3849d7cce485bafc65c8f99da13ff`: 0 pass, 2 fail,
exit 1**. Both reported expected `calls=0`, actual `calls=1`; the
real WriteTool had been dispatched even though the final Core receipt
would not be admitted/applied under the transferred owner.

**LAB-only correction:** Immediately before `leaf.execute`, the
test adapter now re-reads the durable pair and
`SessionExecutionOwnerTable`, checks exact pair/epoch/objective and
ownerID/generation, disallows operator Stop or recovery, and checks
the grant's expiry. Upon staleness it **does not invoke the leaf**;
it records `admitted → unknown` without retrying the physical claim.
**GREEN `proc_7ce3fcd7bf9944a7a3a1822cb2290b56`: 2 pass,
0 fail, 8 assertions, exit 0**. No production source or gate was edited.

**Final focused regression:**
`bun test test/supervision/native-write-durable-claim-lab.test.ts
test/supervision/native-write-pre-effect-lab.test.ts
test/supervision/lab-pre-effect-gate.test.ts test/tool/write.test.ts
--timeout 60000` (from `packages/opencode`),
`proc_8ee3e9c4321c42a491833a70f62a92a9`:
**49 pass, 0 fail, 197 assertions, exit 0** across four suites.
The real SQLite/native bridge itself now has **6** passing tests.

**Latest TypeScript truth:** After the concurrent source owner fixed
the temporary `src/supervision/action-admission.ts` API misuse, direct
`packages/opencode bun run typecheck`
(`proc_e2d4f95b58eb453e9933c2e35c67c444`) still exits 2 only
for **seven existing CLI stats diagnostics**; there are **zero**
diagnostics in T10 tests or `action-admission.ts` at this snapshot.
All such source edits were made by their distinct owner.

**Boundary not closed for production:** The test adapter's last
SQLite read is *still not atomic* with the final native filesystem
write. A human Stop, permission revocation, or capability transfer
immediately after that check remains a release-blocking race. The
native `executeTracked` and nested capability gateway remain
unwired to authoritative CSM admission. This is not L1/L2 rollout
proof and does not authorize enabling `enforced`.

## Host-action adapter to genuine native WriteTool — isolated cross-layer proof

An independent T10 supervisor added
`packages/opencode/test/supervision/host-action-native-write.test.ts`
without changing production dispatcher, Core claim implementation or
the previously authored host-action adapter. It directly composes
`applyHostActionGate` (host-side opaque target and canonical decision
materialization), the real disposable SQLite physical-call CAS,
`WriteTool.init().execute`, and the dormant
`Tool.Context.authorizeBeforeWriteMutation` final hook.
Session/attempt/permission witnesses and auditor decisions in these
tests are **synthetic fixture authority only**, with a real temporary
filesystem target, real Core SQLite and real native write implementation.

**Six targeted cases (actual leaf and filesystem bytes):** one exact
host-offered synthetic approval leads to exactly one native file write,
one final guard call, one durable claim and applied receipt; repeating
the same physical call refuses a second effect. Holding a synthetic
veto produces zero claims, permission asks and bytes. A Stop placed
after human edit approval and a human permission revocation in the
same gap are independently rejected at the native final guard,
before any file write. Mutating the concrete leaf's content after
host proposal validation is denied despite the otherwise unchanged
canonical host digest. An unsupported route is blocked before the
native tool and before durable claim.

The first test run, `proc_db2ca6b4947d4a6cb7b9b882788cab1f`,
showed 5 pass/1 fail due to a **test-only mistaken path assumption**:
the native leaf's `relativePath` is display metadata relative to
`InstanceState.worktree`, not the `TestInstance.directory` root.
The resolved absolute target and bytes were already correct.
A diagnostic rerun `proc_7c899f9a038f4f6a9a62dd7e2be771d0`
confirmed that exact mismatch; the fixture was repaired to check
the *resolved native target + actual bytes/BOM* rather than treating
display-relative paths as security identity. No production code
changed. A new context typing error in the fixture was resolved by
matching the real `Tool.Context.ask` error-free contract
(`Effect.orDie`), without altering native permission handling.

**Final verification receipts (isolated Windows worktree):**
- `packages/opencode: bun test test/supervision/host-action-native-write.test.ts --timeout 60000`
  — **6 pass, 0 fail, 37 assertions**, exit 0
  (`proc_54ae6e83599441a795f01b299b5e7331`).
- `packages/opencode: bun test test/supervision/host-action-native-write.test.ts test/supervision/host-action-admission.test.ts test/supervision/native-write-durable-claim-lab.test.ts test/tool/write.test.ts --timeout 60000`
  — **41 pass, 0 fail, 145 assertions**, exit 0
  (`proc_778a901e64e641cdaa7af461245e8d88`).
- `packages/core: bun test test/supervision/action-claim.test.ts --timeout 30000`
  — **6 pass, 0 fail, 27 assertions**, exit 0
  (`proc_baf881bb8093444a9a206c6d293bca2e`).
- `packages/opencode: bun run typecheck` still exits 2
  (`proc_cc05b2da7ec149aaa4e576d07692286b`) solely on
  seven unrelated, previously reported `src/cli/cmd/stats.ts` and
  `test/cli/stats-stream.test.ts` errors. **No diagnostics mention
  the new T10 integration test or CSM source.**

**Safety status remains LAB L0 and off in production.**
An injected final guard in a disposable `Tool.Context` does not
constitute proof that `SessionTools.executeTracked`, nested Code
gateway, MCP/provider-executed routes or direct external callers
actually supply or enforce that hook. The synthetic permission state
is not the production Permission service; Stop vs syscall is not
atomically serialized, and formatter/other post-write mutations
are not certified by this test. Do not enable `enforced`,
advertise L1/L2 certification, or run hosted models on this basis.
