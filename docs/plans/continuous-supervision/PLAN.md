# Continuous Supervision implementation plan

**Goal:** implement an opt-in, persistent worker–auditor pair in OpenFork with genuine concurrent partial-stream supervision, causal guidance, exact-attempt correction and enforceable veto for declared host-interceptable actions, plus usable session UI and reproducible evaluation.

**Authority:** SPEC.md; DESIGN.md; VERIFICATION.md. Root AGENTS.md, package guides, AX and Effect skills bind every task. **Status:** all tasks pending; this plan is not authorization to modify runtime or consume live model quota. Read LEDGER.md before starting. T00–T08 produce L1; T09–T12 extend L2; T13–T15 close independent evaluation/release. Review gate after each meaningful slice; integrate only with explicitly authorized workspace and preserve all existing work.

## Global execution constraints

V1 production execution + V1/fork local API + V2 presentation. Default off. No Goal/Swarm/Task/SPAD semantic replacement, fabricated user/Session authority, hosted Public special-agent route, per-token SQL writes or ordinary-worker tool catalog expansion. One actual worker owner; one auditor transcript; one process-global service graph. Preserve signed reasoning, user cancellation, route and tool rights, and uncertain-effect containment. Never modify user active sessions or test in production storage. Use existing typed Git, OXP read/batch, test tools; when direct Bun run is necessary use correct package workdir and isolated preload. Record baselines, actual command output, expected vs observed, path/revision and blocker. No raw credential/tool payload in artifacts.

**Workflow for every Txx:** (1) read scoped spec IDs + design sections + listed source/test seams; record BASE and path ownership/diff; (2) write named failing behavior tests; run and read failure reason (expected fail from missing behavior, not import or fixture error); (3) implement minimal slice; (4) rerun exact test and related existing suites, check diff and typecheck relevant touched packages using verified package scripts; (5) independent reviewer verifies spec compliance, concurrency/security/code quality, no unrelated changes; repair findings and re-test; (6) record receipt, evidence refs and any decisions in ledger; mark done only on all acceptance gates. If code already implements a step, prove existing behavior and record no-change decision. Tasks are owner-level increments, not one change per file or giant patches. Do not pass entire dossier to each worker; hand off IDs and section ranges. No automatic commit/push/merge; commits only when explicitly authorized, include exact own files, never shared unrelated changes.

**Commands:** future tests listed below are proposed filenames. Run from `packages/opencode` for V1 tests and `packages/core` for Core tests; e.g. `bun test test/supervision/relay.test.ts --timeout 30000`. Root Bun test discovery is not valid. Verify actual package commands in package.json, fixture/test AGENTS and current source before execution. New focused suites should use fake provider/TestLLMServer and isolated database, not actual active accounts. Existing baseline command was verified in prior investigation; re-run if source changed. All expected GREEN runs: exit 0, zero failures, actual behavior asserted; no skip counts passed off as success.

## Task dependency map

```text
T00 -> T01 -> T02 -> T03 -> T04 -> T05 -> T06
             |                          |
             +----------------> T07 <----+
                                         |
                            T08 (L1 checkpoint)
                                         |
                        T09 -> T10 -> T11 -> T12 (L2 checkpoint)
                                         |
                            T13 -> T14 -> T15 (closeout)
```

T03 relay and T02 identity may be developed independently after shared contract stabilized, but do not parallel-write session hot paths. T07 UI may design against frozen projection after T01, implement after T06. T13 benchmark design/fixture corpus may proceed read-only in parallel, actual run requires supported feature and consent. T14 independent reviewer is read-only. T00 owns reconciliation if underlying code changed.

## T00 — Revalidate authority, source, workspace and integration seams

**Requires:** explicit execution authorization. **Spec:** CSM-01,16,17,18. **Deliverable:** fresh source anchor and safe isolated workspace plan, not source changes.

- [ ] Read root/package/test guides, docs/map/{README,architecture,v1-v2,upstream-fork}.md, docs/architecture/{tool-surface-parity,goal-mode,hosted-special-agent-routing,swarm-runtime-ownership}.md; AX skill and Effect skill. Inspect exact existing dirty paths and HEAD with typed Git; establish isolation without dropping dependent local modifications. If cannot establish isolation without trampling others, record blocker and continue independent documentation/fixtures only.
- [ ] Trace current provider paths from SessionPrompt -> SessionProcessor -> SessionLLM -> native/SDK/Claude adapter and actual tool invocation (including nested capability, Code/MCP), attempt cancellation, synthetic admission, execution owner/recovery, SessionInput projection, SpecialAgentSession kind/source/metadata/route consumers, event graph and both host compositions, config schemas, database migrations and UI/SDK generator. Record exact call sites and test harness. In particular resolve whether shared route guard recognizes a request-local new special-agent kind; no bypass.
- [ ] Locate baseline test scripts, test config, app settings/preview and V1 session route, package build/typecheck commands. Inventory existing public action surfaces and initial unsupported combinations. Select stable harmless fixture action and single supported provider adapter for L1/L2 first. Explicitly identify route/share consent test.
- [ ] Re-run baseline from packages/opencode: `bun test test/session/stream-flush-deadline.test.ts test/session/supervisor-steering.test.ts test/special-agent/v1-anchor.test.ts test/swarm/runtime-graph.test.ts --timeout 30000`. Prior 15 pass/122 assertions; current output authoritative. Related suites: goal-auditor-runtime-route, hosted-route-policy, subagent-supervision and goal Core auditor. Record unrelated failures separately, do not patch them just to make baseline green.
- [ ] Freeze architecture interface decisions, migration strategy and exact files/tests in ledger. Check no cross-owner overlaps with other work. T00 acceptance: base revision/diff, execution ownership map, supported adapter capability table, baseline evidence, test isolation and no open architecture choice preventing next task.

## T01 — Shared contract + durable pair/receipt owner

**Depends:** T00. **Spec:** CSM-01,02,03,06,08,16,17. **Design:** D2–D4. **Files:** new packages/schema/src/supervision.ts; core/src/supervision/{schema,sql,repository,state-machine,decision}.ts and required migration/export/projector; existing metadata ownership schema only where necessary.
**Interfaces:** PairKey, Frontier, Coverage, ActionKey, Decision, Disposition, PairRepository.enable/disable/current/recordDecision/transition and status projection (DESIGN D3). Freeze discriminants/limits and actual branded IDs before consumers.

- [ ] RED: Core `test/supervision/repository.test.ts` and `decision.test.ts`: disabled default; concurrent duplicate enable produces one stable pair; compare-and-swap epoch/revision rejects stale; duplicate decision transition idempotent; unknown outcome stays unknown; mismatched action digest invalid; excessive/invalid discriminant/foreign target rejected; older-schema migration retains existing sessions; no cross-workspace lookup.
- [ ] Implement domain persistence using actual migration/transaction owner, strict schema decoder, one unique worker relation, revision/epoch transitions, bounded inspectable status/receipts. No provider invocation or stream persistence.
- [ ] GREEN: `bun test test/supervision/repository.test.ts test/supervision/decision.test.ts --timeout 30000` from core. Verify migration against fresh isolated DB and existing-schema fixture, generated schema/exports and applicable Core typecheck. Acceptance V01,V02,V03,V09,V14; no liveness claim from durable row.

## T02 — Dedicated special-agent identity + authorized routing

**Depends:** T01. **Spec:** CSM-02,03,07,14,16. **Design:** D1,D3,D6. **Files:** core/src/special-agent-session.ts; shared provenance/metadata/guards; opencode/src/special-agent/v1-anchor.ts; new opencode/src/supervision/auditor-runtime.ts; existing special-agent route policy/LLM defense; settings/preview discriminants as needed for compiler exhaustiveness, not full UI.
**Interfaces:** provisionAuditor(pair, parent) -> durable special-agent Session; resolveAuditorModel(explicit ref, parent route, sharing policy) -> authorized route or typed unavailable; run private review provider through existing publisher/settleTurn/UsageRecord.

- [ ] RED: `test/special-agent/supervision-identity.test.ts`, `test/supervision/auditor-route.test.ts`: same owner pair returns one child; nonpromptable/delegation/Goal creation denial, provenance never human; ordinary general/explore remain promptable; explicit route unavailable no dispatch or fallback, hosted Public parent cannot leak to special agent; account route attributed and parent generation unchanged; different provider sharing denied absent explicit permission; private verdict unexpected provider-executed tool rejected.
- [ ] Extend closed kind/source mappings, metadata guard, V1 anchor, route enforcement and transcript/usage projection. Reuse Goal/SPAD request-local pattern; don't globally mark ordinary agents special or permit direct tool access. Reuse actual provider resolver and model bridge, no bypass. Runtime adapter may accept injected fake reviewer until T04.
- [ ] GREEN: new identity/route suites + `test/special-agent/v1-anchor.test.ts test/session/goal-auditor-runtime-route.test.ts test/session/hosted-route-policy.test.ts`, Core special-agent-session context tests. Acceptance V02,V08,V15,V20. Verify actual route request or absence, not just catalog.

## T03 — Nonblocking normalized observation relay

**Depends:** T01,T00 (T02 for actual pairing integration). **Spec:** CSM-04,06,07,16. **Design:** D3,D5. **Files:** new core/src/supervision/observation.ts; opencode/src/supervision/observation-relay.ts; session/processor.ts minimal normalized event tap and attempt lifecycle; supporting tests.
**Interfaces:** attach(frontierBase)->AttemptHandle; offer(handle,event)->offered|gap|closed; snapshot(pair,afterSeq,budget)->Window; detach(handle); coverage watermarks. No model calls.

- [ ] RED `test/supervision/relay.test.ts`: exact ordering of interleaved text/reasoning/part boundaries, multiple chunks per provider delta, orphan/old attempt ignored, no special-agent self-feed, disabled relay unused, UTF-8 byte cap 64 KiB/512 records, 16 KiB event/32 control lane; overflow explicit gap and critical event disposition; no per-delta DB writes or awaited scheduler. Redaction and no opaque metadata egress.
- [ ] Add minimal attempt-scoped observation tap before UI coalescing, normalized text/reasoning only, relevant tool/lifecycle events. Correlate tool events from actual owner to avoid duplicate proposals. Bounded relay with monotonic sequence, control lane, snapshot/resync references; observer failure isolated except declared enforcement ticket. No polling or raw global event listener hydration. Prove scoped teardown.
- [ ] RED/GREEN integration `test/supervision/processor-observation.test.ts` with TestLLMServer barrier: send prefix, hold natural finish, observe exact prefix from relay before release; no sleeping/polling for proof. Missing reasoning remains unavailable. Compare disabled stream history/usage/tool behavior. Run relay/processor tests + stream-flush-deadline and relevant provider processor tests. Acceptance V04,V06,V07,V08,V19.

## T04 — Adaptive auditor scheduling + private decision protocol

**Depends:** T02,T03. **Spec:** CSM-05,06,07,08,14. **Design:** D5,D6. **Files:** core/src/supervision/{decision,auditor-prompt}.ts; opencode/src/supervision/{scheduler,auditor-runtime}.ts; test/supervision/{scheduler,auditor-protocol}.test.ts.
**Interfaces:** notify(pair,eventClass), runReview(window,cancellation) -> decoded Decision|typed failure; single in-flight review, one dirty wake, cancellation scope. Structured targets host-provided; model never chooses arbitrary ID.

- [ ] RED deterministic virtual clock tests for 250ms cadence, >=48 chars + semantic boundary, 1500ms max age idle-reviewer and immediate priority wake, no review on empty/own events, one active review while 1000 deltas arrive, bounded memory/cursor, no-op cooldown, error backoff once, cancellation on revision/disable and next dirty window. Verify observedThrough vs reviewedThrough distinct.
- [ ] Implement bounded prompt and context: objective revision + prior outcome + incremental ordered evidence; labels/trust separation; model route and usage; terminal verdict decoder with valid target/evidence/limits; default observe when uncertain. Test malformed/unknown tool verdict, prompt injection from observation, no authority expansion, quota/timeout/degradation and redacted refs. Initially verdict tool only, no read tools; if evidence recovery required implement scoped canonical read-only adapter as T08 extension and test.
- [ ] GREEN focused scheduler/protocol and route suites. Prove auditor request starts with incomplete prefix while worker still active using two independent fake streams at barriers (not yet proof of applied feedback). Acceptance V05,V06,V08,V09,V15.

## T05 — Pair runtime graph, lifecycle and actual simultaneous session execution

**Depends:** T02–T04. **Spec:** CSM-01–07,16. **Design:** D3–D5. **Files:** opencode/src/supervision/{runtime,runtime-graph}.ts; direct AppRuntime and HTTP server graph; activation service, pair status projection. Keep V1 worker execution owner untouched; attach auditor scoped at provider attempt.
- [ ] RED `test/supervision/runtime-graph.test.ts`, `pair-lifecycle.test.ts`, `concurrent-review.test.ts`: HTTP-only startup can admit, both graph compositions share exactly one listener, concurrent enable/re-enable one child/epoch, same-session identity, disabled no work, idle/active attachment truth, Stop/Pause/revoke/disable tears down reviews and invalidates receipts, no self-audit or cross-session data, crash unknown not active; two independent provider requests overlap on barrier and auditor returns before worker finish.
- [ ] Compose actual host service and lifecycle; fence durable status vs transient health; startup reconciliation and safe cancellation without bootstrapping unrelated workspace. Require actual runtime/route on activation; attach at safe boundary when current attempt already started and mark gap.
- [ ] GREEN focused integration tests + Swarm runtime-graph, subagent-supervision. Acceptance V01–V08,V14,V15,V19,V20. Record independent provider request IDs and timestamps from harness, distinct worker/auditor transcript and usage. No actual external provider request yet.

## T06 — Durable soft steer and causal delivery (first vertical slice)

**Depends:** T05,T01. **Spec:** CSM-03,08,09,13,14. **Design:** D3,D6,D7. **Files:** new opencode/src/supervision/intervention-broker.ts; shared session-turn-provenance; SessionInput admission and session/prompt.ts/prompt-contract.ts/context compiler narrowly; relevant tests.
**Interfaces:** apply(pair,verdict,liveState)->receipt, unique stable decision/admission ID, current frontier validation, explicit host causal source. Do not widen generic steer human/root authority.

- [ ] RED `test/supervision/soft-steering.test.ts`: auditor decision during worker stream admitted before natural finish, next same-session provider request contains bounded guidance exactly once; human input/revision wins, no duplicate generation, no auto wake after stop; duplicate/stale result superseded; settlement race consumes pending receipt or safe wake; lost admission response reconcile ID; invalid decision cannot act.
- [ ] Implement reuse/extraction of trusted SessionInput safe-boundary lane with exact producer/correlation and parent causal scope; distinguish queued/applied vs worker acknowledgment. Durable admission CAS/receipt or reservation reconciliation. Inject concise guidance into next canonical provider request; no worker tool required or user provenance. Handle post-finish safe wake only if current user lifecycle/owner permits.
- [ ] GREEN suite + `test/session/supervisor-steering.test.ts`, provenance/Goal ownership regressions. V03,V09,V10,V13,V14. Independent inspect actual request and child transcript. This is first real mock-provider CSM vertical slice; not yet live model, hard interrupt or veto.

## T07 — Feature config, V1 control/status API and session UI

**Depends:** T05,T06. **Spec:** CSM-01,02,03,13,15,16,17. **Design:** D8. **Files:** core/src/{v1/config/config,config/experimental}.ts and shared config types; current V1 session routes, SDK generation; app/src/components/settings-v2/special-agents.tsx; session-preview/{session-preview-model,session-preview-card}.tsx/.ts; existing composer/session-ui status components and localization. Exact path owner from T00; avoid new parallel settings store.
- [ ] RED server/API and UI tests `test/supervision/api.test.ts` + colocated app/session-ui tests: feature available without project config, explicit false disables, pairing remains off per Session until opted in; enable/disable idempotent, explicit model route/sharing and unsupported target error; read status zero instance bootstraps, no UI creates runtime; two tabs same pair/one receipt; auditor child locked but inspectable; user Stop/disable and status transitions; unavailable/gap/lag distinct, capability claims accurate, no double thinking or per-delta UI.
- [ ] Implement typed host-only authenticated controls, durable per-session opt-in and backend projection. Existing special-agent settings and preview UI, compact session toggle/detail, independent usage and intervention receipts; no optimistic false active. Generate SDK via actual repo workflow and typecheck UI/i18n/RTL accessibility.
- [ ] GREEN targeted server/route and UI tests + relevant existing special-agent preview/config tests. V01,V02,V03,V15,V16,V19,V20. No external mutation API unless explicit supported authority. User sees experimental L1 status (observe/soft steer only).

## T08 — L1 integrated verification, fault injection and AX baseline

**Depends:** T06,T07. **Spec:** CSM-01–09,13–18 at L1; hard/veto/completion unsupported. **Files:** test/supervision/l1-integration.test.ts, failure-injection and AX fixtures, docs and ledger.
- [ ] RED/GREEN integration matrix from VERIFICATION V01–V10,V14–V20: partial-prefix simultaneous requests + correction, history/cost, disabled regression, late/replayed callbacks, rate limit, failed durable admission/SQLite contention, buffer gap, restart, provider isolation, model route, user input race. Verify no new per-delta storage and no bootstrap on status.
- [ ] Provide a working bounded canonical evidence-window expansion/resync path in L1 (host-supplied context or narrow private auditor evidence operation). Reuse the canonical read-only adapter; test sensitive files/other-session denial, exact cursor/refs, explicit unavailable history and untrusted content. No unbounded file tool registry. Run AX-16 scenario review and prove failed/partial paths recover; no public tool growth.
- [ ] Run approved isolated real two-model L1 smoke only after specific model/route/data-sharing/budget authorization; fake test remains necessary but not sufficient. If unavailable, mark live gate blocked and proceed with unblocked L2 code/tests, no false L1 product release. Capture overlap, correction, actual model usage, not just streams in test server. No paid request by assumption.
- [ ] Independent review, source/test receipts, capability matrix; L1 checkpoint requires live proof and user-visible opt-in/status. If only mock proof, label Lab L0, not live L1.

## T09 — Exact physical-attempt hard interruption and corrective continuation

**Depends:** T06,T08 code gates (live blocker need not halt isolated development). **Spec:** CSM-03,08,10,16,17. **Design:** D7. **Files:** session/processor.ts, stream-flush-deadline.ts or extracted shared cancellation seam, prompt.ts/prompt-contract.ts, new supervision/intervention-broker.ts extension; adapter tests.
- [ ] RED `test/supervision/hard-steering.test.ts`: active provider emits bad prefix and waits indefinitely; fresh auditor interrupt arrives, independent stop wakes even without new provider delta, transport AbortController/disposal observed before normal finish; final flush/settled state, no transient retry, same Session next request contains correction exactly once, no worker Stop; concurrent user Stop/compaction/SPAD/retry only one terminal disposition; stale attempt cannot stop replacement; signed/opaque history preserved; active uncertain tool rejects/downgrades with reason.
- [ ] Implement narrow attempt-local cancel request scoped to actual generation/attempt, validated by host; shared recovery continuation with distinct reason/provenance and cleanup; preserve current soft steer invariants and native protocol history. Do not use broad session abort or rewrite signed reasoning. Unsupported transport reports capability false.
- [ ] GREEN suite + stream-flush-deadline, supervisor-steering, selected SPAD policy/gym and provider recovery/cancellation suites. V03,V11,V14,V17. Real provider proof later T13. No automatic retry of uncertain side effect.

## T10 — Exact-action gate and declared enforcement capability

**Depends:** T06,T09. **Spec:** CSM-03,07,08,11,14,16,17. **Design:** D3,D7. **Files:** new supervision/execution-gate.ts; existing tool wrapper/gateway and actual selected leaf owner; adapter guards; Core decision receipt extensions; test/supervision/{execution-gate,tool-dispatch-parity}.test.ts.
- [ ] RED barrier test fake leaf: proposal arrives before side effect; hold pending, veto leaves effect count zero; allow on current authorized exact proposal runs once; changed normalized args/digest, duplicate/expired/late approval, new attempt/epoch, user deny/revoke/Stop/disable, unavailable auditor and DB fail closed; no deadlock holding locks, cancellation releases; unknown outcome remains unknown. No approval from untrusted tool text.
- [ ] Implement host-only gate with canonical args digest/action nonce, exact fence, bounded timeout and typed errors; permission enforcement/revalidation before leaf invocation, atomic one-shot consume, canonical durable receipt. Inventory actual SDK/native/Claude, nested capability/Code/MCP and provider-executed paths; instrument shared correct leaf for supported scope only. For unsupported routes explicitly refuse enforced mode or exclude capability with actual admission fence; no tool-name-only blanket claim. Gate fake then harmless real host leaf in isolated temp workspace (e.g. write test fixture under authorized temp root) after tests prove no effects on deny.
- [ ] GREEN gate suite and dispatcher tests through every declared supported route (including nested if admitted); native-tool/permission/Code/MCP regressions relevant to touched leaf. Run applicable tool-surface parity gates and document unsupported exceptions, no added public tool unless full matrix. V12,V14,V15,V17,V19. No external target side effects.

## T11 — Finalization objection and coexistence with Goal/SPAD/Task/Swarm

**Depends:** T06,T09,T10. **Spec:** CSM-03,08,12,16. **Design:** D4,D7. **Files:** session/prompt.ts finalization/owner release, supervision runtime/broker, tests; no Goal state machine policy changes.
- [ ] RED `test/supervision/completion.test.ts`: explicitly opted-in task root with unmet criterion -> current objective-specific objection, same Session correction; user amendment/Stop during final review rejects stale result, no duplicate generation, no auto-continue casual response or absent explicit completion-review opt-in; unavailable review status not independently complete; repeated identical objection without new evidence escalates/settles without spin; focused Goal initially rejects activation/suspends pairing before Goal runs, canonical Goal auditor remains unchanged; Task/Swarm/SPAD unaffected.
- [ ] Implement exact candidate-finalization handshake with worker ownership, bounded review and explicit user override. Avoid deadlock/goal policy changes; durable receipts not new Goal state. Status distinguishes worker output complete vs auditor reviewed/objected/unavailable.
- [ ] GREEN completion plus relevant goal/auditor, session ownership, Task/Swarm/SPAD existing tests. V03,V13,V14,V18,V20. No fabricated Goal blocker or arbitrary Goal ceiling.

## T12 — L2 integrated lifecycle, supported adapter matrix and UI controls

**Depends:** T07,T09–T11. **Spec:** CSM-01–18 at L2 scope. **Files:** l2-integration/fault-injection tests, typed API/status/UI extensions, supported capability matrix.
- [ ] RED/GREEN integration: concurrent semantic audit -> exact hard stop -> corrected continuation; independently proposed harmless action veto -> zero leaf effects; allowed distinct action -> one effect; final objection -> correction; Stop/disable/restart while hold/review/settlement pending. Tests through actual serving HTTP and direct host, not only functions. Ensure strict adapter opt-in and no unsupported provider-executed bypass.
- [ ] UI exposes capabilities individually, pending hold/denial reason, interruption and recovery receipt, user override without authority escalation, final review status, independent usage/lag. No duplicate timeline or read-side execution. Review error codes and AX recovery routes; docs/API/SDK parity.
- [ ] Run V01–V20, typechecks, applicable existing regressions, independent review. L2 source checkpoint only until T13 live proof and T14 final review. If route coverage partial, state exact unsupported combinations; do not claim universal protection.

## T13 — Controlled real-model experiment and AX effectiveness

**Depends:** T08,T12 for L2; corpus/design can begin earlier. **Spec:** CSM-05,09–12,13–18. **Deliverable:** versioned experiment manifest, raw sanitized traces and independent scoring described in VERIFICATION.
- [ ] Freeze tasks/holdouts, independent oracle, matched worker model/settings/permissions, budgets and randomization, exact providers/accounts and explicit user-approved quota/data sharing. No real external effects, only isolated benign fixture workspace. Record model route actual identity not catalog label.
- [ ] Run L1/L2 smoke to prove simultaneous real model requests and observed partial prefix, guidance/correction causal request content, exact veto leaf counter (harmless action), worker outcome checked. Preserve actual latency distribution and failure cases.
- [ ] Compare A unsupervised, B post-turn, C boundary-only, D streaming soft, E streaming hard/gate, F stronger/single-model matched-compute baseline; multiple models and repeat seeds/trials where supported. Distinguish matched cost/token and wall-clock comparisons, report uncertainty and non-comparable budgets. Never count simulated tests as empirical model gain.
- [ ] Record AX-16 metrics, false veto, missed corrections, unnecessary intervention, privacy/authority, cost/latency, completion and recovery. Calibrate scheduler/prompt using training/dev only, then independent holdout; record every adjustment. If cost/benefit inconclusive, keep experimental and report. V21–V24.

## T14 — Independent adversarial architecture/specification review

**Depends:** T12,T13 (review source can precede blocked live gate). Fresh read-only reviewer with SPEC, current diff BASE..HEAD/working patch and actual evidence, no implementation transcript bias. **Review focus:** stale decision after human amendment; tool dispatch bypass/nested effects; silent provider hard stop and signed reasoning replay; dual host owners/restart; bounded egress/context/SQLite; goal/subagent promptability; capability/status truthful.
- [ ] Reviewer independently maps CSM-01..18 to tasks, test proof, actual runtime paths and UI/SDK receipts, inspects negative tests and code ownership. Two verdicts: spec compliance + code/runtime quality, with severity/evidence. A unit test, UI receipt, or source catalog is not live integration proof.
- [ ] Fix material findings at owner, RED/GREEN and scoped re-review; record rulings on nonmaterial tradeoffs. Do not invent new requirements or review loop forever. Independent holdout reviewer verifies benchmark scoring. Recheck current dirty diff, no unrelated mutations. Hard safety/authority/data leaks block release even if average benchmark improves.

## T15 — Closeout, map, support and rollback

**Depends:** T14 and applicable live gates. **Spec:** all. **Deliverable:** independently verified experimental feature, documented supported boundaries, rollback, evidence and next steps.
- [ ] Update authoritative docs/architecture/continuous-supervision.md and docs/map/README.md + source map, relevant AGENTS guidance if public tool/control contract changes; per-surface parity matrix/ledger as required, user guide (enable, route/share, inspect, disable, limitations, errors). Keep draft specs/history separate from shipped behavior.
- [ ] Fresh scoped/full test commands and typecheck/build in isolated worktree as authorized; review exact results, known unrelated failures, deployment identity. No automatic build/install/restart/push/release. Provide artifact/build only if separately requested and safe.
- [ ] Mark requirements and tasks with actual evidence refs; unresolved gate is blocker/unsupported, not pass. Full L2 completion criteria in SPEC; each supervisor pairing off until enabled, global availability on unless explicitly disabled; rollback via disable/feature flag, preserve data/history, no automatic schema downgrade/delete. Stop when complete or next meaningful step needs user input, do not invent new work.

## Traceability and consistency check

| Requirement | Owner tasks | Verification IDs |
| --- | --- | --- |
| CSM-01 | T01,T05,T07,T08 | V01,V15,V19 |
| CSM-02 | T01,T02,T05,T07 | V02,V15 |
| CSM-03 | T01,T05,T06,T09–12 | V03,V10,V11,V12,V13,V14 |
| CSM-04 | T03,T05 | V04,V07 |
| CSM-05 | T04,T05,T08,T13 | V05,V21 |
| CSM-06 | T03,T04,T08 | V06,V07,V14,V19 |
| CSM-07 | T02,T03,T04,T08,T10 | V08,V15,V20 |
| CSM-08 | T01,T04,T06,T09–11 | V09,V10,V11,V12,V13 |
| CSM-09 | T06,T08,T13 | V10,V21 |
| CSM-10 | T09,T12,T13 | V11,V17,V22 |
| CSM-11 | T10,T12,T13 | V12,V17,V22 |
| CSM-12 | T11,T12 | V13,V18 |
| CSM-13 | T06,T07,T08,T13 | V10,V16,V23 |
| CSM-14 | T04,T06,T08,T10,T13 | V08,V09,V16,V23 |
| CSM-15 | T07,T12 | V15,V16 |
| CSM-16 | T01,T05,T08,T12,T14 | V03,V14,V19,V20 |
| CSM-17 | T00,T07,T10,T12,T15 | V15,V17,V20 |
| CSM-18 | T08,T13–15 | V19,V21–V24 |

Every implementation task must end in real test evidence and an independent review. The table is a planning cross-check, not completed coverage. Do not inflate task completion based on documentation; first executable task is T00 once authorized.
