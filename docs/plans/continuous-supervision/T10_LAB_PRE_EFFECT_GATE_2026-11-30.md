# T10 early pre-effect gate — isolated fake-leaf RED/GREEN checkpoint (2026-11-30)

**Disposition: PARTIAL T10 / LAB L0 ONLY.** This checkpoint proves necessary
control-flow behavior in an isolated in-memory fake action. It is **not** the
real host-owned tool dispatcher gate, an authorization source, a durable
one-shot approval, a safe provider-executed-tool adapter, or L1/L2 release
evidence. `enable(enforced)` remains refused; hard-steer/enforce capability
must remain false until the rest of the dependency gate is implemented and
independently tested. No hosted inference, live sessions, external tools,
deployment, installer, commit, push, or merge.

## Source and ownership

- `packages/opencode/src/supervision/lab-pre-effect-gate.ts`: isolated,
  non-production, unreferenced from application/runtime dispatch; exports a
  guarded experiment and deterministic strict bounded plain-JSON SHA-256
  argument digest. The API accepts **caller snapshots** and a **fake**
  in-memory reservation callback; these never prove real host authority.
- `packages/opencode/test/supervision/lab-pre-effect-gate.test.ts`:
  independent fake effect counter, held auditor-decision Deferred, one-shot
  reservation fixture, and adversarial current-state changes. Both files
  are newly created in the existing *isolated* CSM worktree.
- Static bounded repo search found **no production reference** to the new
  gate: occurrences only in these two files. The 13 focused tests exercise
  only an in-memory effect counter, never an actual tool or file write.
- Existing Core `Supervision.Decision` validator is reused. The host must
  materialize an `approve_action` or `veto` from its offered opaque
  `targetID`; model-supplied ActionKey/Session/args are not authority.
  The lab does not test that real host mapping or actual durable storage.

## Behavioral discriminators

**Initial RED:** After a minimal compilable permissive skeleton, `bun test
test/supervision/lab-pre-effect-gate.test.ts --timeout 30000` returned
**0 pass / 10 fail, exit 1** (`proc_5a0429183d3c428e85983b6b11f9bb71`).
Distinct observable failures included: a *veto* returned `executed` and
invoked the fake leaf, parallel callers both reported `executed`,
changed arguments/generation/user Stop/permissions still returned
`executed`, an invalid model target could execute, and unordered
object serialization caused digest mismatch. The earlier first attempt
(`proc_d468e7acc00a491594cb8428ec043cdb`) failed due to the temporary
skeleton's unsupported Effect.catchAll API; it is not counted as a
behavioral RED and was replaced by a valid `Effect.exit` skeleton.

**GREEN:** Strict key-sorted, depth/size/node-bounded canonical JSON digest;
exact ActionKey+anchor, policy tier, live pair/owner generation, normalized
args, user lifecycle and permission checks; post-decision and
post-reservation rechecks; explicit `veto` with zero effect; fake exclusive
reservation before the fake effect; no retry after uncertain reservation
or fake effect acknowledgment. Invalid/expired, changed request/attempt,
foreign leaf/nonce, signed/opaque/non-JSON and unclassifiable arguments
fail closed. The later 13-case suite returned **13 pass / 0 fail / 80
assertions, exit 0** (`proc_3596dcc60ef242569dba4d25a32815b9`).

**Adjacent regression:** T09/T10 focused combination,
`bun test test/supervision/lab-pre-effect-gate.test.ts
test/supervision/hard-interrupt-durable-admission.test.ts
test/supervision/hard-interrupt-admission.test.ts
test/supervision/attempt-interrupt.test.ts --timeout 60000`
from `packages/opencode`: **58 pass / 0 fail / 195 assertions, exit 0**
(`proc_928b7a92a41843f9bc66be2f08503bd7`).
Separately `packages/core` repository test was **22 pass / 0 fail /
107 assertions, exit 0** (`proc_d10ed46e457d4cdb818f6f64961da476`).

**Typecheck truth:** `packages/opencode bun run typecheck` exits 2
(`proc_58523baa407b445eb3866786e719d2f7`) with exactly the seven
previously recorded unrelated CLI stats errors in `src/cli/cmd/stats.ts`
and `test/cli/stats-stream.test.ts`; no diagnostics in the new T10
files. `packages/core bun run typecheck` exits 2
(`proc_43ed880ff52246cb885a0a0aba62bab9`) with the pre-existing
EventV2 test fixture mismatch at `test/session-runner-tool-events.test.ts:17`.
Do not claim complete checkout-wide typecheck green.

## What is still UNSUPPORTED / NOT PROVEN

1. An authoritative **real host leaf** wrapper with permission recheck and
   exact normalized arguments at its last possible pre-effect point.
   The snapshot callback and reservation are caller-controlled in this
   experiment; there is a race between the last read and the fake effect.
   No security assurance, real veto or operational authorization follows.
2. One **durable, transactional single-use** proposal reservation/consumption
   keyed to exact worker pair/epoch/objective, physical attempt, host owner
   generation, leaf callID, normalized args digest and proposal nonce; unknown
   commit/side-effect outcomes must not be replayed.
3. A bounded auditor decision deadline/hold owner, human Stop/permission
   revocation across in-flight holds, disable and cleanup; enforce only
   actual host-owned permission **narrowing**, never a model grant.
4. Inventory and intercept at actual supported dispatcher leaves for
   V1/SDK/native/Claude/MCP/Code/capability/nested calls; reject/disable
   claimed enforcement for provider-executed or bypass/unobservable routes.
   Downstream observation of `tool-call` alone does **not** prevent effects.
5. Real isolated harmless leaf RED/GREEN with exact effect counter plus
   false-veto/recovery, then the owner-approved genuine two-model L1/L2
   experiments with configured privacy, route and budget.
6. T09 exact-stop admitted-vs-unknown proof also remains limited: a
   post-signal owner transfer leaves a reserved-but-unconfirmed receipt,
   not a proven provider teardown or cancellation rollback.

**Next recommended work:** Follow PLAN T10/DESIGN D7/VERIFICATION V12 by
selecting one harmless owner-controlled leaf and binding an exact one-shot
veto to its *actual invocation seam*. Prove `effectCount=0` for veto,
timeout, changed args, user permission denial, Stop and disable, and
`effectCount=1` only after a fresh exact grant. Keep unsupported provider/
nested routes explicitly not enforced. Do not promote this fake-lab gate
into a product guarantee by renaming it or exporting a public tool.

## Independent review, extra falsifiers and final bounded verification

- The supervised session `ses_dd5266379ffe6rVP7vN4umkc1v` independently
  read the lab source, tests and checkpoint **without modifying them**.
  It confirmed the hold-before-effect ordering and identified a material
  missing release property: three identical `readCurrent()` snapshots can
  all be stale while a separate host/owner clock has advanced. This is
  not cured by comparing snapshot fields to each other or by calling
  the same cache three times.
- **New RED:** A deliberately frozen `readCurrent()` while an independently
  advancing host clock passed the pre-effect gate and returned `executed`
  (`proc_fe7a63a50ccf4a1fbedaed5f359403ee`, **1 test failed, exit 1**).
  Another red test proved a missing auditor, workspace-scope drift and
  nonmonotonic snapshot time could be admitted
  (`proc_497638e938734ca78ba740976865f229`).
- **GREEN:** The isolated source model now checks a separate `readHostClock()`
  callback at initial, post-decision and post-reservation stages, bounds
  snapshot age to 1000 ms *in the lab*, rejects backward time and uses
  the separate time for decision expiration. It also rejects auditor
  unbinding, pair scope changes or workspace migration in the held window.
  This is STILL caller-provided fake-lab time, not proof of durable or
  authenticated real host state.
- **Latest focused outcome:** `bun test test/supervision/lab-pre-effect-gate.test.ts
  --timeout 30000`: **15 pass, 0 fail, 93 assertions, exit 0**
  (`proc_7c76cb93c84f40bba171fdf6dd44c5a8`).
- **Latest adjacent T09+T10 regression:** four focused suites,
  **60 pass, 0 fail, 208 assertions, exit 0**
  (`proc_8d5c0425b7744cbd94b78c483d191c52`).
  These supersede the 13/58 counts above, which remain as dated test iterations.
- **Typecheck recheck:** `bun run typecheck` again exits 2
  (`proc_a97054a1b62a46bb88f0db5f59ba4f00`) with the same seven
  already-recorded CLI stats errors; **no diagnostics in new T10 source/tests**.

**Release boundary unchanged:** A different callback for clock freshness
does not authenticate the caller's evidence, atomically fence last-moment
permission/owner changes at the actual leaf, prove provider/nested route
coverage, or supply durable one-shot grant consumption. Real external
leaf enforcement and owner-approved paired-model proof remain open.
