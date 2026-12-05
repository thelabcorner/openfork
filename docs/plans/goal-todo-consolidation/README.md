# Goal-Todo consolidation ADR and execution ledger

Status: **in progress**. Date: 2026-11-30. Primary checkout:
`C:/Users/slooshied/WebstormProjects/opencode` (dirty shared worktree).

Companion evidence: `SUPERVISOR_RETIREMENT_INVENTORY.md` (independent
retirement inventory; evidence, not an implementation claim).

## Decision

There is exactly one native mutable execution plan: the Session-scoped native
Todo list read and written through `todowrite`. Goal Mode keeps its existing
objective/criteria/evidence/lifecycle domain and its intrinsic
worker -> independent auditor -> worker loop. Goal steps are not a second plan
and must not remain a live writable task system.

Authoritative decisions:

1. **One storage owner.** `packages/core/src/session/todo-repository.ts` owns
   ordered whole-list atomic replacement and bounded reads over `TodoTable`.
   V1 `packages/opencode/src/session/todo.ts` and current/Core
   `packages/core/src/session/todo.ts` are thin adapters that retain their own
   read lane and event publication. V1 does not adopt V2 runtime/event scope.
2. **No Goal-owned Todo copy.** Do not add `goalID`, assignment, verification,
   or task status to native Todos without demonstrated need. Goal revision,
   audits, continuation, and evidence are never bumped by Todo edits.
3. **Auditor gets reported plan, not proof.** The independent auditor receives
   one bounded, escaped, provenance-labeled snapshot of the parent/worker
   Session's native Todos. The snapshot is read inside the protected audit
   execution (after exact lease acquisition) so the existing audit timeout and
   `deferAudit` settlement contract still cover read failures/interruption.
   Unavailable is distinct from empty. Todo status never gates
   continue/complete/blocked, and the auditor remains read-only.
4. **Worker plan state belongs to the general Session context owner.** Any
   worker-context Todo rehydration must use the native Session Todo projection,
   not a Goal-specific store, synthetic human turn, or new authorization path.
5. **UI composes, it does not duplicate.** Remove Goal-step rendering. Keep the
   existing Goal shelf and native `SessionTodoDock` as separate, independently
   controllable surfaces; do not invent completion percentages.
6. **Retirement is executable, not cosmetic.** Live step actions, HTTP routes,
   OXP manifests, SDK contracts, and Goal detail fields must be removed at their
   authoritative dispatchers and regenerated. Historical step rows, evidence
   references, audit events, and immutable migrations remain readable. Legacy
   migration is forward-only, idempotent, conservative, and fixture-tested; it
   never inspects or mutates the live user database.
7. **Preserve autonomy invariants.** Exact audit lease/CAS, crash-safe staged
   verdicts, recovery/retry, user causality, no turn/no-progress/token ceilings,
   and no terminal auditor fail verdict remain unchanged.

## Implemented slice 1 (shared storage + auditor snapshot)

### Code

- Added `packages/core/src/session/todo-repository.ts`:
  - `read`: ordered native projection.
  - `replace`: atomic ordered whole-list replacement.
  - `readBounded`: single-statement `count(*) OVER ()` snapshot with bounded
    content/status/priority columns; no separate total query.
- `packages/core/src/session/todo.ts` and
  `packages/opencode/src/session/todo.ts` now delegate persistence semantics to
  the shared repository while preserving their own `EventV2`/`EventV2Bridge`
  publication and V1 `readDb` lane.
- Added `packages/core/src/goal/audit-todo-context.ts`:
  - bounded rows/columns, escaped content and attributes, final rendered size
    proof at `MAX_SNAPSHOT_CHARS` (6000), well-formed-tag-preserving trimming,
    separate omitted-rows vs clipped-field reporting, explicit unavailable
    state, interruption propagation, no raw DB error leakage.
- `packages/core/src/goal/auditor.ts` renders
  `<native-todo-snapshot provenance="host:parent-worker-session" ...>` in the
  real audit request. The read occurs once at the start of the protected
  `execute` effect, after `beginAudit` acquired the exact live lease and before
  provider generation, so timeout/onExit/deferAudit semantics still apply.

### Tests and receipts

- Pre-integration Core baseline (independent):
  `bun test test/session-todo.test.ts test/goal/auditor.test.ts` in
  `packages/core`: **34 pass, 0 fail, 198 assertions, exit 0**.
- Pre-integration V1 baseline (independent): 39 tests / 293 assertions,
  0 failures across `test/oxp/session.test.ts`,
  `test/server/httpapi-goal-dispatch.test.ts`,
  `test/session/goal-audit-context.test.ts`,
  `test/session/goal-auditor-runtime-route.test.ts`, `test/tool/goal.test.ts`
  in `packages/opencode`.
- Shared V1/Core adapter parity (independent test,
  `packages/opencode/test/session/todo-shared-repository-parity.test.ts`):
  **1 pass, 0 fail, 15 assertions, exit 0**. Covers cross-adapter reads,
  ordered replacement, two-session isolation, injected replacement failure with
  old list preserved and no success event, clearing, and exact events.
- Goal/Todo lifecycle isolation (independent test,
  `packages/core/test/goal/todo-lifecycle-isolation.test.ts`): **2 pass,
  0 fail, 25 assertions**. Covers plan preservation across Goal lifecycle,
  focused-session isolation, Goal revision/audit history unaffected by Todos,
  and verdict independence from Todo state.
- Implemented-slice focused run (this work):
  `bun test test/session-todo.test.ts test/goal/audit-todo-context.test.ts test/goal/auditor.test.ts`
  in `packages/core`: **40 pass, 0 fail, 240 expect() calls, exit 0**.
  Includes real provider-request assertions for escaped/bounded snapshot,
  empty-vs-unavailable, and interruption propagation.
- Scoped `tsgo` typecheck of all changed Core source/tests: **0 errors**.
  Scoped V1 file check reported only pre-existing package-wide missing wasm /
  `seek-bzip` declaration issues, none in `packages/opencode/src/session/todo.ts`.

## Implemented slice 2 (worker context)

- Added `packages/core/src/session/todo-text.ts` (shared escaping/clipping) and
  `packages/core/src/session/todo-projection.ts`.
- Todo state is published as a host-owned Synthetic STATE message with new
  `session.todo` provenance (lineage `state`), never as System instructions.
  It uses deterministic replaceable message identity, predecessor/reset
  boundaries, and compaction republishing.
- Empty plans publish `state="none"` after a prior projection or compaction so
  stale compacted tool history is explicitly superseded. Read failure publishes
  `state="unavailable"` when stale current state exists; it never claims empty.
  Recovery publishes the next current state.
- Oversized plans are explicitly partial and forbid `todowrite` replacement
  because `todowrite` is a whole-list operation; unseen rows would be deleted.
- V2 runner reconciles Todo state at the same structural boundary as Goal state.
  V1 prompt reconciles it at every existing Goal-state boundary, so normal,
  continuation, compaction, and recovery provider payloads include it.

Independent V1/V2 provider-context receipts (supervisor):

- V1 actual provider requests see the same escaped plan on first worker and
  continuation turns; auditor requests see the parent plan; no System
  privilege; state is not a worker prompt; compaction + clear publishes explicit
  none and the recovered provider request sees none, not stale text.
- V2 actual autonomous/recovery requests include one escaped nonprivileged
  projection; audit requests include the parent plan; verdicts do not mutate it.
- `bun test test/session/prompt.test.ts -t 'Goal Mode: a completed (worker turn|compaction)'`
  => 2 pass, 86 assertions.
- Core projection focused suite: 4 pass, 0 fail, run in the 47/331 and later
  152/1123 combined runs.

## Implemented slice 3 (contract retirement)

- `Goal.Detail` is criteria-only; live `Step`, `StepStatus`, step create/update/
  amend inputs, `updateStep`/`claimStep`/`releaseStep`, HTTP `goal.step`, OXP
  advertised step fields/actions, and generated SDK step methods/types are
  removed. `GoalStepTable`, `Goal.StepID` on historical evidence, and
  `step_updated` audit records remain archival.
- New evidence is criterion-linked or Goal-level. `auditor_verification` remains
  host-owned. Retired step-linked submissions are rejected via strict excess-
  property parsing, not silently converted.
- Canonical OXP manifest regenerated (15 tools, fingerprint
  `f61b5e94d8837ffcb85de66ae4a2a1708ee5eca12de6554c445c5371cf72f556`).
- Tracked `packages/sdk/openapi.json` regenerated from canonical `bun dev
  generate` stdout captured safely and JSON-validated before atomic replacement;
  no manual JSON edit. Canonical deep comparison of all ten Goal paths and
  GoalDetail/Evidence/AuditEventType found no steps or step input, with
  historical evidence `stepID` retained.

Independent retirement receipts (supervisor/tests):

- Core archival: `test/goal/legacy-step-archive.test.ts` + Todo lifecycle:
  3 pass, 0 fail, 46 assertions; old assigned/unassigned rows, step-linked
  evidence/audit survive draft/active/cancel; no native plan fan-out; removed
  methods absent; objective-level evidence accepted; forged host proof rejected.
- HTTP: `test/server/httpapi-goal-step-retirement.test.ts` +
  `httpapi-goal-dispatch.test.ts`: 2 pass, 24 assertions; retired endpoint
  rejects a real old row without mutation; strict old evidence rejected;
  objective evidence accepted.
- OXP: actual MCP dispatcher + manifest: 3 pass, 32 assertions; all six
  obsolete input shapes fail `OXP_INVALID_ARGUMENT`; native todo_get/set intact.
- Broader V1 post-retirement run: 32 pass, 374 assertions across OXP session/
  manifest/protocol, shared Todo adapter parity, and Goal tool.
- Broader Core run: 152 pass, 0 fail, 1123 assertions across all Goal suites +
  Todo storage/projection; a later seven-suite recovery run: 113 pass,
  817 assertions.
- UI (supervisor): duplicate Steps disclosure and controller input removed;
  browser Goal shelf regression 1/1; Goal+Todos provider integration green;
  standalone Todo dock navigation regression 1 pass after fixture fix;
  combined Chromium Goal shelf + standalone navigation 4 pass, 34s.
- Generated SDK typecheck: pass (`bun run typecheck` in `packages/sdk/js`).
- Canonical tracked OpenAPI regeneration deep-compared; no retired Goal step
  endpoint/status.

### Final generation and recovery receipts

- `bun run build` in `packages/sdk/js`: generated v2 SDK; `bun run typecheck`
  (tsgo --noEmit): pass. No `GoalStep`/`GoalStepStatus`/step method remains in
  generated v2 source; historical `GoalEvidence.stepID` remains response-only.
- Tracked `packages/sdk/openapi.json`: captured canonical `bun dev generate`
  stdout through a Bun spawn (no Windows shell redirection), JSON-parsed before
  atomic rename. Deep comparison of all ten Goal paths plus
  `GoalDetail`/`Evidence`/`AuditEventType` passed; no retired endpoint/step
  input.
- Independent audit interruption finalizer fix: pure scope cancellation uses
  `Cause.hasInterruptsOnly` and defers an `audit_requested` lease without a
  failure/backoff; mixed/genuine failure retains retry policy. V2 autonomous/
  recovery: 2 pass, 77 assertions; V1 focused Goal tests: 3 pass, 100
  assertions, including actual malformed-verdict audit request, active Goal,
  exact reservation, retry deadline, and no worker reclaim.
- Full focused Core Goal + Todo sweep: 152 pass, 0 fail, 1123 assertions.
  Seven-suite recovery-enabled Core sweep: 113 pass, 817 assertions.
- Combined Chromium Goal shelf + standalone native Todo navigation: 4 pass,
  0 fail, approximately 34s.

The pre-existing session-parent-hydration benchmark failed before metrics. The
supervisor subsequently recovered the preserved pre-continuity production
bundle and ran a direct native Todo dock benchmark against it and a fresh
production build. Both passed five trials with two simultaneously working
Sessions; median event-to-render 98.52 -> 78.89 ms, median navigation
99.71 -> 101.63 ms; at most one selected-Session Todo read per trial and zero
unselected-Session reads. See SUPERVISOR_PERFORMANCE_CHECKPOINT.md for raw
measurements, methodology and caveats. Full app `tsgo -b` also passed.
The final app end-to-end TypeScript check (`bun run typecheck:e2e`,
`tsgo -p e2e/tsconfig.json`) passed with exit 0.

Final post-cleanup focused run:
`bun test test/goal/goal.test.ts test/goal/legacy-step-archive.test.ts test/session-todo-projection.test.ts test/session-todo.test.ts`
in `packages/core`: **74 pass, 0 fail, 549 expect() calls, exit 0**.
The tracked OpenAPI regeneration includes other concurrent source-derived route
diffs present in the shared worktree; it was generated, JSON-validated, and
atomically replaced, never hand-merged.

## Remaining follow-up

1. **Archive/migration decision.** `goal_step` remains historical storage with
   no auto-import and no new migration yet. A forward-only archive migration is
   only needed if an explicit product decision requires physically renaming
   rows; current preservation is satisfied by immutable old migrations plus
   readable rows/evidence/audit.
2. **Historical bundled Goal criteria/evidence UI.** No live step plan is
   rendered. Any archival inspection surface remains a separate read-only UI
   decision; do not reintroduce step writes.
3. **Performance scope.** The direct production Todo dock comparison is now
    verified; it shows comparable common-path performance and bounded hydration.
    The original parent-hydration benchmark fixture remains broken; no claim
    of full-application performance certification or isolated causal speedup.
4. **Known non-fork typecheck noise.** Scoped OpenCode checks report pre-existing
   missing wasm/`seek-bzip` declaration errors in unrelated files; changed Goal,
   Todo, HTTP, SDK, and Core files typecheck clean in their scopes.

## Worktree safety

The repository is shared and heavily dirty, including concurrent Goal,
schema/generated, app, and recovery edits. This work preserves all unrelated
changes, does not reset/stash/revert, does not commit/push/deploy, and does not
touch the live database or credentials. Any exact overlapping-file conflict
must be documented and isolated rather than resolved by discarding work.
