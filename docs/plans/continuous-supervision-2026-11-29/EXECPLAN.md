# ExecPlan: OpenFork Continuous Supervision Mode (CSM)

> Status: PROPOSED — planning complete only, implementation and evaluation OPEN.
> Last reconciled: 2026-11-29 America/Chicago; OpenFork main, observed HEAD 9fe569c0a7; dirty concurrent working tree.
> Authority: planning and repository documentation only in originating request. Product implementation, live-provider spend, Git branch/commit/push, installer, restart and deployment are separate actions; do not infer permission from this plan. Honor latest human authorization and actual tools/grants.

This is a living Deep/ExecPlan under the user's code-planning v1.0.0 skill. Read the entry README.md, SPEC.md (requirements and contracts) and VERIFICATION.md (AC01–AC24, negative tests, AX and evaluation) together; no knowledge of prior chat is required. The spec is normative, this document sequences implementation, the verification matrix determines completion. Update all three when decisions materially change; keep progress evidence and the next concrete action here. Do not turn planning into endless research or re-prove unchanged facts.

## 1. Purpose and completion definition

Build an experimental, opt-in feature for a real native OpenFork worker Session with an independently routed, persistent special-agent auditor Session. The auditor receives incremental available worker output and trusted execution events continuously, evaluates meaningful prefixes while the worker is still running, guides or corrects the same worker, and can veto an explicitly supported proposed action before effect. It should feel like an intelligent human supervisor who sees what is happening, intervenes when warranted, knows verified history and does not obstruct healthy work. Demonstrate a real concurrent worker/auditor exchange, useful correction, exact pre-effect veto in a harmless fixture, durable inspectable transcripts and receipts, and meaningful comparative evaluation. Preserve existing session semantics when disabled.

Do not implement a separate swarm scheduler, fake human prompts, another ordinary Session runner, or a UI-first approximation. Use the existing special-agent, session, Task/Swarm, SPAD, Goal and provider/authority primitives selectively. The earlier Macroturn plan is a historical precursor, not a second implementation. Keep default-off until all declared gates pass; unsupported routes must not claim protection. A negative effectiveness experiment is valid research, not a claim that the feature improves outcomes.

## 2. Workspace and execution baseline

- OXP root alias /webstormprojects, rootID 61741854-3c6e-4cd0-9417-acc25c5ade56; nested workdir opencode. The runtime-data alias /openfork is NOT the checkout. OXP status must be called first when reconnecting. Physical checkout observed C:/Users/slooshied/WebstormProjects/opencode. Do not access runtime DB files or auth/config secrets to implement tests.
- HEAD observed main 9fe569c0a7, test(oxp): gate WAL admission outages in parity verifier. Git summary was truncated (92 captured records, not a total); prior focused status found 45 modified/untracked entries in relevant source areas. Critical files including processor.ts, prompt.ts, session/tools.ts, capability-invocation-gateway.ts, native/Claude adapters, Goal auditor, Swarm admission, special-agents settings and docs map may have concurrent edits. Treat all pre-existing changes as user-owned. Reconcile exact status, diff and untracked paths before touching each file, preserve other agents' changes, never stash/reset/clean/restore/checkout over them. Do not assume main HEAD contains working-copy prerequisites. Prefer an explicitly authorized isolated worktree or narrowly coordinated feature edits against verified prerequisites; if prerequisites are uncommitted, establish a safe reproducible snapshot/ownership plan first, not a silent stale branch. Do not publish or commit without authorization.
- Read root AGENTS.md, FORK.md, relevant nested AGENTS.md (core/schema/opencode/app/tests etc.), docs/map/README.md, architecture.md, v1-v2.md, upstream-fork.md, surfaces.md, source-tree.md, hosted-special-agent-routing.md, goal-mode.md, swarm-runtime-ownership.md, tool-surface-parity.md, current AX documentation and .agents/skills/agent-experience/SKILL.md. Apply .openfork/skills/effect/SKILL.md for runtime implementation; use verified local Effect v4 API and repo test harness. Do not change upstream-operated provider wire contracts. V1 local runtime is target, shared core owner for durable semantics, V2/new-layout presentation.
- Baseline from previous investigation (same named checkout; exact previous worktree manifest not saved): in packages/opencode, bun test test/session/stream-flush-deadline.test.ts test/session/supervisor-steering.test.ts test/special-agent/v1-anchor.test.ts test/swarm/runtime-graph.test.ts --timeout 30000 → 15 pass, 0 fail, 122 expect calls, 17.70s, exit 0, Bun 1.4.4. This establishes existing primitive test evidence only; rerun in M0. Other suites and CSM tests NOT RUN. Review typecheck and broader baseline independently.
- One Git read failed before dispatch with OXP_HISTORY_UNAVAILABLE; sanitized diagnostics identified SQLite busy admission, then the same read succeeded. Do not work around failed durable admission. Reconcile any unknown write before repeating. If the connection is unavailable, retain bounded local evidence and report the exact blocking operation.

## 3. Work structure and execution rules

Dependency graph (arrows indicate prerequisite):

    M0 reconcile + discriminating spikes
      -> M1 contracts/identity/durable binding
      -> M2 live relay/scheduler
      -> M3 real independent auditor (observe)
      -> M4 durable soft steering (guide)
      -> M5 exact-attempt hard steering (active)
      -> M6 bounded pre-effect gate (guarded fixture)
      -> M7 leaf/adapter coverage and egress hardening
      -> M8 lifecycle/completion/recovery
      -> M9 native UI, AX, regression and package integration
      -> M10 authorized live comparative evaluation and experimental closeout

M6 gate reconnaissance may run alongside M2–M4 read-only, because actual invocation ownership is a feasibility question; M6 edits depend on M1–M4 and the cancellation/ownership settlement boundary proven by M5. M9 UX design may be prepared in parallel read-only, but no UI-first wiring. One implementation owner for overlapping prompt.ts, processor.ts, tools.ts, schemas and service graph. Parallelize only independent read-only discovery, isolated fixtures and reviews where user authorization permits. Do not have multiple writers mutate shared source or migrations without explicit assignment. If a worker is delegated, use real ordinary Task/Swarm/OXP lifecycle under current grant, scoped files, no assumed access, exact task acceptance ID, and independently review returned work; preserve distinction between implementing agents and the feature's own auditor.

For each milestone: (1) inspect actual file/owner and baseline; (2) write failing/negative fixture asserting the behavior (record red or reason cannot red); (3) implement smallest owner-level change; (4) run green and relevant existing regressions; (5) review spec compliance, mutation/authority/race counterexamples and code quality; (6) update living progress, tests, decision log, remaining issue and next step. Prefer one independently verifiable change per subtask, not one giant unreviewed patch. No speculative code dumps: shared interface names and semantics are pinned here/spec; discover local exact APIs, record changes to proposed signatures in decision log. Use Bun package tests from package directory; avoid whole-suite ritual if baseline is broken, but broaden before completion. Never remove or weaken tests to get green. New test paths below are proposals; if repo conventions require different paths, record one-to-one replacement before marking AC. Test commands must name actual files when run, not imaginary paths. No live-provider calls in deterministic CI.

### Global review focus (applies to every milestone)

- Exact physical attempt (not assistant message ID alone), objective revision and user stop/permission fences.
- Tool dispatch may precede downstream event observation, and nested gateway paths may bypass a root wrapper; gate must enforce at actual leaf before any effect.
- Stop predicate checked only on next stream event cannot interrupt silent provider. Prove cancellation without new delta and no signed history rewrite.
- Journal write/receipt failure vs delivered guidance vs actual behavior; do not duplicate effects or silently present unverified status.
- Lossy or unavailable observations, provider egress and secret redaction, no recursive auditor or misleading complete coverage.
- Process-global service graph across direct and HTTP; scoped live owner; no workspace startup for read-only list projections; no per-token database writes.
- Existing Goal auditor remains authoritative for Goal completion, and ordinary Task children remain promptable.

## 4. Implementation milestones

### M0 — Reconcile source, baseline and settle decision-critical unknowns

Depends on: none. Scope: read-only repo inspection, isolated test fixture feasibility and design evidence, no product modification until separately authorized. M0 acceptance: planning/probes complete, exact baseline recorded; AC01 baseline and AC24 traceability. Current status PARTIAL (planning/source inventory done, fresh source-bound baseline and spikes open).

- [ ] M0.1 Record actual HEAD/worktree, target-path diff/status and untracked paths, package scripts/Bun version, root/nested instructions, model provider adapter paths and config schemas. Confirm actual Session special-agent/group/metadata ownership and V1 anchor/provenance maps; use exact symbol search, not stale line numbers. Pin modified-file witnesses and independent work boundaries.
- [ ] M0.2 Rerun previous four baseline suites in packages/opencode with exact command above. Inspect and run focused existing Goal auditor, Session owner/admission, SPAD, tool gateway and special-agent routing tests by discovered filenames; record failures as baseline vs unknown, not introduced. In packages/core inspect test/goal/auditor.test.ts and special-agent-session-context.test.ts; in app record baseline for special-agent preview/settings. Check actual package typecheck scripts before running. Record exact logs and paths.
- [ ] M0.3 Trace normalized provider event boundaries: packages/opencode/src/session/{processor.ts,llm.ts,stream-flush-deadline.ts}, llm/{native-runtime.ts,ai-sdk.ts,claude-runtime.ts}, SessionTelemetry/StreamEvent and tool wrappers/gateway. Locate real physical attempt identifier and execution owner generation; if no physical attempt ID exists, add as proposed in M2. Determine which host executions can be safely observed/cancelled/gated. Trace actual attempt settlement, no reliance on event type alone.
- [ ] M0.4 Trace durable synthetic input provenance and consume flow in core/src/session/input and schema/src/session-turn-provenance.ts, opencode/src/session/prompt.ts and prompt-contract.ts. Determine whether existing steer can admit correction while preserving worker root; if its root-host semantics change objective, design narrow derived-host lane with explicit correlation. Trace finalization/release fences and Goal handoff. Identify real provider route/capacity owner and special-agent transcript reconstruction.
- [ ] M0.5 Run four bounded decision experiments below, using existing fake-provider test harness in disposable fixture; if exploratory source needed, write isolated temporary fixture only with explicit implementation authority and do not alter shared production files. Record exact proof or blocked reason; update D1–D6 in SPEC if falsified.
- [ ] M0.6 Freeze initial supported route declaration, threat model, fixture and working tree; list proposed files and ownership. Recheck M1 preconditions. Do not install a dependency or start a live model for a spike.

Decision experiments (maximum: one isolated fixture per question, one targeted follow-up if inconclusive; no endless retries):
S0-A, concurrent observation: hypothesis V1 normalized stream seam can fan out partial events without changing worker processing or waiting for auditor. Use held-open fake worker prefix, start second independent fake request and receive decision before worker EOF; compare same worker stream without observer, assert no extra DB per delta. If true proceed M2/M3; if false localize provider/admission/queue bottleneck and prove alternative canonical seam; if provider serializes all requests, explicitly declare route incapable of concurrent CSM, don't call boundary review continuous.
S0-B, scoped correction: hypothesis scoped provider attempt can be canceled while silent without cancelling whole Session or losing settled tools. Hold stream open, cancel exact attempt, check actual abort signal, clean settlement and same worker next prompt. If false, isolate transport capability; ship only guide for that adapter and block active option; no broad Stop/unsafe signed rewind.
S0-C, pre-effect gate: hypothesis native/nested execution path exposes an actual pre-effect host boundary after canonical args and before invoke. Instrument a harmless fixture counter; make downstream event observer deliberately slow, prove counterexample where dispatch wins; then show gate blocks counter before approval. If no narrow safe seam, restrict guarded to exact fixture paths and find actual leaf owner before wider support. Do not add generic blanket veto based on observed event.
S0-D, route/context: inspect/fixture existing special-agent provider and transcript publication. Verify separate host anchor, no inherited human/Goal authority, independent eligible model and durable transcript reuse. If special-agent transcript cannot support bounded context, use its existing publication/provision primitives plus narrow context owner; don't create duplicate session data.

Recovery: no production source changes or active service disruptions in M0. If OXP admission fails, inspect typed diagnostics, retry read once if safe; do not bypass or re-execute uncertain writes.

### M1 — Canonical feature contract, protected auditor identity, opt-in binding

Depends on M0. Outcome: independently provisionable real auditor child, typed configuration and stable identity, no model request by enabling, disabled behavior identical. AC01–AC03; AC07 foundational. This is a vertical durable identity slice, not generic scheduler.

Files proposed new:
- packages/schema/src/supervision.ts (browser-safe branded IDs, policy enum, Binding/AttemptKey/ReviewKey/ActionKey/ObservationEnvelope/Verdict/receipt shapes, explicit version, validators; export through existing schema conventions).
- packages/core/src/supervision/{schema.ts,repository.ts,state-machine.ts} (only storage and semantics needed now; if repo style uses domain file + sql.ts, follow it, document mapping). Forward migration under actual owning migration directory discovered M0. Unique binding workerSessionID, durable config/epoch/revision, special-agent identity and model selection; no raw deltas.
- packages/core/test/supervision/{binding.test.ts,authority.test.ts,verdict.test.ts}.
Modify existing (inspect actual union/consumers and generated contracts before edit):
- core/src/special-agent-session.ts Kind and SourceByKind; opencode/src/special-agent/v1-anchor.ts and special-agent/hosted-route-policy.ts; shared schema/src/session-turn-provenance.ts with explicit host-only auditor/steer correlation policy; V1/core provenance wrappers as needed.
- core/src/session/metadata-ownership.ts, host-child, group/preview projections only as actual closed unions require; protected public metadata/fork guards.
- core/src/config/experimental.ts and core/src/v1/config/config.ts (global experimental availability off by default, no auto attach, no generic tool). Runtime/API enable initially test/host-owned, not UI. Initial eligibility human-owned ordinary V1 worker; if active attach is not proven, enable at idle/safe next boundary and explicitly show not monitored prior. Disable/stop remains immediate fence.

Interface responsibilities (proposed signatures, implement with Effect services and real branded types):
    BindingRepository.enable({ workerSessionID, expectedRevision, policy, auditorModel, authority, egressConsent }): Binding
    BindingRepository.get(workerSessionID): Binding | undefined
    BindingRepository.disable({ workerSessionID, expectedEpoch, expectedRevision, authority }): Binding
    BindingRepository.reviseObjective({ workerSessionID, epoch, trustedObjectiveRef }): Binding
    BindingRepository.compareAndSet(...): bounded typed disposition
    SpecialAgentSession.provision({ ownerKind: session, ownerID: workerSessionID, agent: supervision_auditor, parentSessionID: workerSessionID, ... })
Real authorizations derived by host; not caller-supplied model flags. Provision and binding idempotent under concurrent enable, crash/retry; if child already created and binding commit failed reconcile same deterministic child, never silently create another or enable stale parent. Schema decode unknown version/invalid policy fails safely. Ordinary general/explore stay unchanged. No externally advertised audit management tool.

- [ ] M1.1 Define schema and identity tests first (AC02,03,07); validate real decoder, absent/unknown enum, duplicate target and public spoof/fork.
- [ ] M1.2 Add durable binding storage and idempotent child provision; prove concurrent enable/disable/restart using isolated DB, existing SessionHostChild and SpecialAgentSession. Preserve existing group/meta guards.
- [ ] M1.3 Extend only required special-agent kind, host routing policy and provenance consumers; ensure generated clients/guards exhaustive. Tests prevent accidental user/Task prompt, delegation, Goal authority; ordinary promptability still correct.
- [ ] M1.4 Integrate default-off config and host-owned enable preflight without model/network/active owner change. Negative flag, wrong parent/project, missing egress, stale revision. Compare disabled worker path.
- [ ] M1.5 Run package test commands (core: bun test test/supervision/binding.test.ts test/supervision/authority.test.ts test/supervision/verdict.test.ts; opencode: bun test test/special-agent/v1-anchor.test.ts test/session/continuous-supervision-disabled.test.ts once created); relevant metadata/group/route/config tests from M0. Record red/green and review. Complete when AC01–03 identity aspects and schema negative portion of AC07 independently verified.

Recovery: feature flag off, leave child history intact; forward-compatible migration, no destructive down migration or manual production DB edits. Repair/reconcile orphan binding only through owner.

### M2 — Continuous event relay and adaptive observation scheduler

Depends on M1. Outcome: a live paired worker's authorized exposed deltas arrive in order while stream is open; no second history database, observer nonblocking and bounded; controlled scheduler under fake consumer. AC04,06,21 initial. Implement observation first independently of model intelligence.

New packages/opencode/src/supervision/{observation-relay.ts,observation-scheduler.ts,runtime.ts}; optional small shared pure observation codec in core/src/supervision/observation.ts only if cross-package consumer needed. Tests opencode/test/supervision/{observation-relay,stream-contract,scheduler}.test.ts; performance fixture under discovered test/perf conventions. Modify processor.ts normalized event accept seam and trusted Session/tool lifecycle producers as verified in M0; reuse current EventV2/telemetry rather than duplicate high-frequency durable writes. Don't attach to unrelated special-agent or worker streams. Scope runtime to actual owner, register one process-global layer graph later in M3; active subscriber lifetime scoped.

Interfaces:
    ObservationRelay.attach(binding, workerOwnerToken): scoped subscription
    ObservationRelay.offer(acceptedNormalizedEvent, attemptKey): accepted | duplicate | stale | gap
    ObservationRelay.snapshot({ fromSeq, maxBytes }): ordered bounded observations + exact received watermark/fidelity/gaps/nextCursor
    ObservationScheduler.notify(envelope): nonblocking
    ObservationScheduler.nextReview(): one review window + ReviewKey when capacity and trigger permit
    ObservationScheduler.settled(reviewKey, disposition): release slot, schedule catch-up
Offer O(1) byte accounting/append and wake; no LLM call/DB write/wait on consumer. Distinguish sequence, chunk, semantic boundary and token count. Use monotonic clock and part replacement semantics. Enforce SPEC scheduler proposal: 256 new chars or meaningful boundary after 200 ms, max 1 s ordinary pending window, immediate priority, single-flight, 256 KiB relay and 64 KiB review payload initial caps; cap globally/per provider, no indefinitely reset debounce. Gaps explicitly carry recoverability and source ref; don't store raw credential/signed metadata. Tests use virtual clock/Deferred, no arbitrary delays.

- [ ] M2.1 Red tests for delta ordering, orphan/duplicate/late events, Unicode/replacement, cross-session filtering, silence, cap overflow and bounded recovery. Introduce pure reducer/relay and physical attempt identity.
- [ ] M2.2 Attach at normalized provider boundary after acceptance and before publication coalescing. Add exact trusted action proposal/settlement source events and scope metadata only as needed; tool admission still unchanged. Prove real fake V1 stream held open and observer receives prefix pre-EOF. Negative: final-text-only or polling solution fails.
- [ ] M2.3 Implement adaptive scheduler with single-flight, priority and fair bounded capacity; clock tests for dense stream, no data, gap, slow audit, detach, multiple pairs.
- [ ] M2.4 Benchmark disabled and enabled relay on controlled synthetic 1/4/16 pairs, actual DB transaction count, backlog/lag/cap. Use VERIFICATION thresholds as proposed, record numbers and revise before holdout only if justified.
- [ ] M2.5 Run bun test test/supervision/observation-relay.test.ts test/supervision/stream-contract.test.ts test/supervision/scheduler.test.ts test/session/stream-flush-deadline.test.ts; compare M0 baseline, independent review. M2 complete when AC04/06 transport and initial AC21 pass.

Recovery: detach/fence runtime, clear bounded buffers, publish coverage gap/disabled state; preserve transcript, no durable replay pretending exact missing data.

### M3 — Independently routed special auditor with concurrent model requests

Depends on M1/M2. Outcome: observe-only mode with real persistent auditor transcript and validated verdict while worker still streaming; no worker action mutation. AC03,05,07,14,15,21. Reuse Goal auditor runtime/read-evidence patterns, SpecialAgentSession publisher and host-owned provider route; no second coding agent, no normal Task. New packages/core/src/supervision/auditor-prompt.ts and verdict validator/evidence-policy as needed; packages/opencode/src/supervision/{auditor-runtime.ts,runtime-graph.ts}; tests core/test/supervision/{verdict,evidence-policy}.test.ts and opencode/test/supervision/{concurrent-review,auditor-routing}.test.ts. Use real Provider and SessionLLM, explicit special-agent route/usage, transcript context. Read docs/architecture/hosted-special-agent-routing.md and actual provider adapter. Build one shared layer inventory installed in both HTTP/direct runtime owner, with process-global memoization and no per-session polling. Do not route through Swarm member task scheduler.

Interface:
    AuditorRuntime.review({ binding, reviewKey, objective, boundedObservations, evidenceRefs, outstandingReceipts }): validatedDecision | typedUnavailable
    AuditorRuntime.cancel(reviewKey): settlement/unknown
    readEvidence({ reviewKey, evidenceRef, cursor, maxBytes }): scoped sanitized source + fidelity
Actual model only sees bounded contextual prompt and host-private terminal verdict tool; host stamps verified ReviewKey/authority and validates discriminator; no arbitrary tool actions. Use existing read-only scoped evidence adapter and canonical completion protocol, reject unexpected provider-executed calls/results. Keep stable child transcript and context summary with watermarks; separate received vs reviewed. Ensure egress consent and sanitizer before sending second-model evidence and before durable auditor transcript, no raw env/headers/auth or signed reasoning. Explicit route unavailable (no hidden fallback), fair provider capacity and separate usage. Healthy worker unblocked when observe audit fails, show degraded.

- [ ] M3.1 Write integration fixture with held-open worker and distinct auditor provider request, Deferred barriers verify overlapping requests and returned verdict prior to release while worker emits further deltas. Add negative wrong model/source/malformed verdict tests.
- [ ] M3.2 Provision actual child using M1, compile persistent bounded audit context from relay, route and execute actual special-agent provider turn, publish/settle through existing transcript and usage. Model only receives allowed evidence.
- [ ] M3.3 Validate terminal decision and record observation/review health (observe-only, zero effects), handle unavailable route, rate limit, timeout, missing/gapped reasoning and redaction, bounded context rollover. Test no self-trigger from auditor.
- [ ] M3.4 Compose shared runtime owner in actual direct and HTTP graph; test startup/restart and no duplicate listeners. Avoid circular dependency on SessionPrompt; use scoped callback/adapter and explicit layer dependencies where appropriate. Verify ownership via real HTTP-only fixture later M8, not graph string alone.
- [ ] M3.5 Run core bun test test/supervision/verdict.test.ts test/supervision/evidence-policy.test.ts; opencode bun test test/supervision/concurrent-review.test.ts test/supervision/auditor-routing.test.ts test/supervision/scheduler.test.ts; actual routing/special-agent regressions M0. Complete when AC03,05 mock integration,07,14/15 source+fixture and AC21 bounded requests verified. Live-model proof remains M10.

Recovery: flag/detach cancels review, retains durable child, marks incomplete/unavailable; worker existing authority unchanged; no synthetic verdict on error.

### M4 — Reliable host-owned soft steering and intervention journal (guide)

Depends on M3. Outcome: one causal instruction from active audit is durably admitted and applied at next supported boundary in same worker, without extra user prompt or objective hijack. AC07,08,16,20 initial. New core/src/supervision/intervention.ts and journal persistence if not covered by M1 schema; opencode/src/supervision/intervention-broker.ts; core/test/supervision/intervention.test.ts; opencode/test/supervision/soft-steering.test.ts. Reuse SessionInput/admission owner and delivery/receipt patterns from Task feedback and Swarm, not their distinct domain rows. Existing SessionPrompt.steer guarantees safe-boundary behavior; M0 decide root-host vs new narrow derived-host admission. Never fabricate human source. Do not give auditor ordinary Session control API.

Interface:
    InterventionBroker.submit(validatedDecision, expectedReviewKey): receipt
    InterventionBroker.admitGuidance({ interventionID, currentOwner, causalWorkerRoot }): admittedInputID | typed stale/denied
    InterventionBroker.recordConsumption({ interventionID, actualInputID, observedOwner }): receipt
    InterventionRepository.get(id): bounded receipt + evidence refs
One stable intervention ID, CAS state, duplicate same payload returns original, conflicting reuse fails. Distinct delivery/admission/consumption/ack/verified outcome. Preserve human precedence, existing permissions and Goal root. Prompt guidance concise, no raw auditor deliberation, correlation and objective ref.

- [ ] M4.1 Red tests same reviewer receipt replay, conflicting ID, late objective/attempt, missing correlation, cross-worker impersonation, human Stop and terminal race.
- [ ] M4.2 Implement durable journal and exact host validation/admission via normal SessionInput; reconcile unknown write with receipt by key, no duplicate execution. Mark consumed only from actual promotion seam, not from queue read.
- [ ] M4.3 Wire observe/advice vs steer policy; advisory may remain nonblocking receipt, steer applied only if current identity and permission. Exercise active worker next request and simultaneous finish; no duplicate worker generation or background job.
- [ ] M4.4 Implement worker/auditor role guidance and typed actionable receipts (SPEC §6). Scripted cases for stale/denied/unknown, exact recovery route, scope preservation; actual AX model evaluation M10.
- [ ] M4.5 Run core bun test test/supervision/intervention.test.ts; opencode bun test test/supervision/soft-steering.test.ts test/session/supervisor-steering.test.ts and Task feedback/Goal provenance regressions discovered M0. Complete AC08,16 (delivery path) and contract portion AC20. Holdout actual behavioral effect measured later.

Recovery: disable epoch invalidates pending new steers, existing admitted input reconciled with normal input owner; never remove unrelated human input. If host lane incompatible, report and narrow adapter rather than relax provenance.

### M5 — Exact-attempt generation interruption and corrective continuation (active)

Depends on M4 and M0 S0-B. Outcome: auditor decision issued during long active stream cancels exact current provider attempt, even when silent, and corrected same Session proceeds once under valid current objective. AC09/10. New or narrow module opencode/src/supervision/attempt-control.ts (or intervention-broker private submodule if smaller); tests hard-steering.test.ts, hard-steering-race.test.ts. Modify processor.ts, stream-flush-deadline.ts, prompt.ts and normal cancellation/recovery integration narrowly; inspect native signed metadata and adapter-specific abort contract. Existing SPAD recovery is inspiration, not authority to rewrite signed/provider reasoning. Do not call general operator-stop or invent second worker execution owner.

Interface:
    AttemptControl.interrupt({ exactAttemptKey, objectiveRevision, interventionID, correction, expectedOwner }): accepted | stale | unsupported | too_late | outcome_unknown
    AttemptControl.settleAndContinue(...): one durable correction admission after transport/tool settlement
A dedicated scoped signal wakes stream even absent subsequent event, actual provider abort/cleanup proof, normal terminal part settlement and retained original partial history. Atomic arbitration with natural finish, user Stop, disable, retry, SPAD, compaction and newer human input. Avoid waiting for provider while holding DB lock. Already-dispatched/unknown tool outcome cannot be rolled back; containment/reconciliation before successor, no replay. If safe correction not supported, surface boundary-only and optionally guide, not fake interruption. Exact control receipt includes requested vs actually aborted and successor admission state.

- [ ] M5.1 Red: silent provider no next event, wrong physical attempt with same assistant ID, already finished/late review, user Stop wins, in-flight tool unknown, signed thinking. Show naive flag cannot stop silent stream.
- [ ] M5.2 Implement scoped attempt registration/wakeup cancellation and generation fences; reuse proven stream finalizers, actual AbortController/signal semantics, provider timeout/retry handling.
- [ ] M5.3 Integrate corrective host continuation via M4 after settlement and current objective/owner recheck. Preserve partial original transcript, no synthetic rollback; safe route capability projection. Deduplicate correction fingerprint; no endless auditor-worker ping-pong.
- [ ] M5.4 Run bun test test/supervision/hard-steering.test.ts test/supervision/hard-steering-race.test.ts test/session/stream-flush-deadline.test.ts test/session/supervisor-steering.test.ts plus relevant SPAD, provider timeout, signed replay fixtures. Demonstrate actual abort + independently checked corrected response before claiming active. If adapter not provable, mark active unavailable for it; do not weaken acceptance.
- [ ] M5.5 Review counterexamples, check no broad Stop/pause semantics changes or duplicate generation. AC09/10 integration evidence.

Recovery: control only current attempt, no replay of unknown effect. On unavailable cancel remain observe/guide with explicit capability status; cancel stale receipt, preserve normal Session state.

### M6 — Enforceable gate for exact supported actions (guarded vertical slice)

Depends on M4/M5 and M0 S0-C. Outcome: harmless proposed action held at actual pre-invocation boundary, audited while worker alive; exact veto prevents counter/write, exact approval plus normal permission executes once. AC11/12/20. New opencode/src/supervision/execution-gate.ts; tests action-gate.test.ts, gate-races.test.ts. Integrate narrow native fixture wrapper/actual dispatch discovered M0, then extend in M7. Existing tool execute-before hook may be insufficient (direct/nested dispatch and plugin mutation), so no claim of gate until execution oracle. No broad shell/code enforcement claims. No actual external effects.

Interface:
    ExecutionGate.beforeInvoke({ actionKey, decodedArgsProjection, currentAuthority, signal }): exact permit | typed denied/held/expired/unsupported
    ExecutionGate.decide({ actionKey, reviewKey, decision }): receipt
    ExecutionGate.consumePermit({ permit, actionKey, currentAuthority }): one admission disposition
Permit immutable one-use, correlated actual call and semantic args digest, bound to epoch/physical attempt/authority; host normal authorization and revocation remain authoritative. Gate wait outside locks/transactions/serial provider consumer; last effective invocation revalidates permit+current authority, including permission wait or changed args. If normal permission check occurs inside a tool, approval remains an additional restriction, not evidence of permission; ensure final effect cannot proceed after stale/revoked state or explicitly exclude path until proven. Deny on mismatch, unknown coverage, failure, timeout or stop. Gate only valid for supported, interceptable action and known effects; no generic execution approval. A dispatched result is not undoable.

- [ ] M6.1 Red counterexample with downstream observer too slow; test side-effect counter remains zero while held/vetoed; positive exact permit and normal permission once. Real V1 fixture invocation, not just gate function return.
- [ ] M6.2 Implement atomic action registration + pending gate broker with bounded deadline, reviewer priority and exact verdict; reject unsupported/malformed/stale/duplicate conflict. Never wait under SQLite transaction/workspace mutation lock.
- [ ] M6.3 Attach to actual harmless host invocation seam; prove no dispatch on veto/timeout/disable/user stop/revocation, parallel sibling independence, wrong digest, late approval, duplicate receipt, explicit status and next action. Account for plugin/arg normalization changes.
- [ ] M6.4 Gate race/negative checks plus worker receives clear held/veto/expired/unsupported/recovery semantics. Read-only permitted work continues when safe; no repeated automatic retry of vetoed action without new proposal. Tool authority never expands.
- [ ] M6.5 Run bun test test/supervision/action-gate.test.ts test/supervision/gate-races.test.ts test/supervision/soft-steering.test.ts plus actual native tool dispatch regression. Complete AC11/12 fixture and AX contract. Guarded must stay unavailable beyond demonstrated coverage.

Recovery: disabling or timeout settles pending gate denied/expired, never auto-approve. If gate invariant fails, keep guarded unavailable; no real action tests until fixed.

### M7 — Audit real provider/tool surface coverage and data/authority hardening

Depends on M6. Outcome: explicit per-route observation/intervention/gate capabilities and tested leaf enforcement or documented unsupported, no bypass or misleading protection; restricted auditor evidence/egress. AC12–14. Modify only actual supported V1 dispatch seams (session/tools.ts, capability-invocation-gateway.ts, native-runtime.ts/ai-sdk.ts/claude-runtime.ts where demonstrated, other wrapper owners located M0). Reuse shared ExecutionGate rather than copy semantics. Inspect plugin hooks and ToolRuntime.dispatch, Code nested frame identity, lazy/broker, MCP/custom and SDK provider-executed paths. Determine which pre-invoke gates require final leaf revalidation and which cannot guarantee it. No auto-discovery/registration of auditor verdict to worker. No new tool action until parity classification and real authorization test. Tests opencode/test/supervision/dispatcher-coverage.test.ts, existing actual gateway/tool fixtures; core/test/supervision/evidence-policy.test.ts and actual provider trace tests.

- [ ] M7.1 Enumerate real provider manifests and leaf dispatchers by route/action. Map direct native, native adapter, AI SDK, Claude SDK, lazy broker, nested Code, MCP/custom/plugin, aliases, provider-executed and external OXP/OFXP/ACP/MCP. Record exact owner, identity, authority, interception capability, unobservable effects. Use VERIFICATION §4 status vocabulary; no catalog-only claim.
- [ ] M7.2 For supported route, test pre-effect gate at actual semantic leaf/frame, after canonical args with normal authority recheck. Avoid double wait/approval at root wrapper and nested leaf. Verify opaque executable path unavailable/denied under guarded policy; test provider-executed path cannot masquerade as governed. Host-owned special agent cannot issue tools beyond sanctioned adapter.
- [ ] M7.3 Verify disclosure and control coverage at enable and route switch; no active/guarded toggle on unsupported path. Direct external call outside Session not silently claimed covered. If adding any public actions, apply full repo tool-surface parity including native/OXP/OFXP/Code/ACP/MCP dispatch, negative authorization and map updates or reviewed explicit exception.
- [ ] M7.4 Verify evidence projection and bounded read/grep/glob/path/scope, cross-provider consent and revoke, redaction before egress/persistence, no raw signed thinking/provider metadata or credential canaries. Human instructions authoritative; worker/tool output untrusted. Test prompt-injection-as-data without executing external effects.
- [ ] M7.5 Run bun test test/supervision/dispatcher-coverage.test.ts test/supervision/action-gate.test.ts test/supervision/gate-races.test.ts and discovered nested capability/route/ToolRuntime regression tests; core evidence-policy tests. Independent reviewer follows actual dispatch for any claimed governed route and tries known negative controls. Complete AC12–14 within supported coverage, unresolved rows stay explicit.

Recovery: revoke supported route advertisement/guarded enable if proof missing; do not relax existing permission or expose unsupported tools as authorized.

### M8 — Completion boundary, lifecycle and recovery

Depends on M4–M7. Outcome: ordinary completion independently reviewed when policy requests; clean owner/restart/disable/user-stop behavior, Goal/Task/Swarm semantics preserved, honest unknown state. AC10,16–19. New/extend core/src/supervision/{state-machine,repository,intervention}.ts and opencode/src/supervision/recovery.ts, completion integration as narrow runtime helper. Use actual session/prompt.ts terminal/quiescent boundary and SessionExecutionOwner, SessionInput releaseIfDrained, GoalAutomation/GoalAuditor, shared runtime graph. Tests core/test/supervision/recovery.test.ts; opencode/test/supervision/{completion,goal-integration,lifecycle-recovery}.test.ts; persistent temporary isolated host restart fixture.

- [ ] M8.1 Red tests ordinary completion proposal only after settled tool effects, exact objective/latest user seq/attempt and terminal watermark; new input/queued steer/user Stop race and old review rejected; accept allows normal release, object creates one correction, timeout/coverage gap explicit unverified.
- [ ] M8.2 Wire ordinary completion review without separate terminal owner, serialize against host release and pending inputs. Do not let CSM finalize Goal, create durable Goal state, alter Goal continuation/budget or claim Goal blocked/failed. Active Goal still runs existing independent Goal audit; CSM context may guide only within authorized worker objective.
- [ ] M8.3 Recover durable binding and journal; process-local live buffers gone after crash, coverage gap/unreviewed indicated. Reconcile admission/consumption exact IDs and unknown effect via existing execution owner. Disable/fork/delete/user Stop/revoke release resources, settle pending gate no implicit approval, no stale child adoption. One process-global runtime across direct and HTTP, no duplicate owner on reconnect.
- [ ] M8.4 Persistent isolated DB/host restart and shutdown tests (pre/post commit, pre/post invoke, expired and replayed decisions, user Stop, quota timeout, concurrent pairs). Verify no duplicate child/live owner, no fake live badge, no unknown tool replay.
- [ ] M8.5 Run core bun test test/supervision/recovery.test.ts test/supervision/intervention.test.ts; opencode bun test test/supervision/completion.test.ts test/supervision/goal-integration.test.ts test/supervision/lifecycle-recovery.test.ts test/session/supervisor-steering.test.ts, full relevant Goal/Task/Swarm recovery suites discovered M0. Record direct and fresh HTTP-only owner proof. Complete AC16–19 and remaining AC10. If live owner cannot be proven after restart show unknown/degraded, not auto continuation.

Recovery: flag off fences old work; preserve all durable history and legitimate worker state. Do not delete tables/data or automatically replay ambiguous effects.

### M9 — Native UI, AX convergence, compatibility and regression

Depends on M1–M8. Outcome: intentional opt-in through actual OpenFork V2/new-layout UI on V1 local contract, two inspectable sessions and reliable compact projection/receipts, explicit support/health, complete deterministic release gates. AC01,13,18,20–22,24. Source paths inspect in current worktree: packages/app/src/components/settings-v2/special-agents.tsx, session-preview/session-preview-{card.tsx,model.ts}, session composer/session context menu/shell, shared session-ui, existing model picker and server event/projection clients. Do not insert a new data authority in frontend. Implement owner-derived bootstrap-free batched status projection and existing authorized V1 API/adapters; choose exact route files after verifying source; do not migrate to current/V2 API or assume route from UI name.

- [ ] M9.1 Define compact projection schema/status and read-only authorized list/detail, commands enable/disable scoped to real user/Session with CAS, typed preflight/error and evidence expansion. One existing shared event stream, no history hydration/per-row polls; disabled no extra startup. Verify request graph and Tier 0/1 reads zero workspace instances. No generic provider-callable supervision tool in initial scope; explicit exceptions if external status not supported.
- [ ] M9.2 Add experimental availability control and per-session intentional toggle/selection using existing settings/model-picker/session surfaces, truthful preflight and unavailable reasons, egress/cost acknowledgement. Start with idle/safe boundary enable unless active attach explicitly tested; indicate not monitored prior. Support immediate disable fence and user Stop existing controls. No default-on or silent automatic model selection.
- [ ] M9.3 Present worker + protected read-only auditor child, observed/reviewed lag, health and provider coverage, separate usage, compact meaningful intervention receipts + expandable evidence. No double thinking, no noisy observe receipts, independent multiple tabs/sessions and correct status on reconnect. Use existing UI tokens/layout/accessibility/keyboard/RTL/responsive behavior; inspect user's relevant premium UX guidance if available, no design claim without real checks.
- [ ] M9.4 Add app unit/model tests and e2e mock sidecar tests under current conventions (proposed app/e2e/regression/continuous-supervision.spec.ts and component supervision-model.test.ts; exact new paths record after M0/M9 discovery). Verify enable/disable/model route denial, two Sessions, in-progress audit, held/veto, gap/degraded, reconnect, read-only composer, no duplicate row, no background history fetch, accessibility and viewport. Mock UI is not installed acceptance.
- [ ] M9.5 Execute AX-16 task map and error/receipt checks from VERIFICATION §5, real dispatcher matrix from §4, negative prompts and disabled-path regression; verify new/changed catalog/schema/API routes actual execution or reviewed narrow exceptions. Run appropriate generated SDK/client checks (actual package scripts discovered), typecheck and focused test suite across schema/core/opencode/app, tool-surface parity verifier where touched, full affected regression groups. Record exact pre-existing vs introduced failures; no release if new affected failures. Measure 1/4/16 pair relay/worker performance and UI multi-session baseline/candidate, no per-delta SQLite or per-row timer, inspect hot path.
- [ ] M9.6 Update docs/map/README.md and related architecture/AX contracts, special-agent route docs, source tree and parity ledger with verified runtime/source status only. Preserve their concurrent edits by narrow patches. Cross-link predecessor Macroturn as historical; do not rewrite old facts. Independent adversarial whole-branch review: trace AC, actual owner, race/authorization and UX. Reconcile final diff; record package build results separately. No installer/restart/push unless authorized.

Completion: AC01–AC22 applicable paths pass with exact evidence or explicitly reviewed unsupported route where permitted by SPEC. Build/source and installed claims separate. Recovery: global flag off and disable, UI hides unavailable controls without deleting auditor history or weakening normal worker paths.

### M10 — Live two-model proof, comparative evaluation, experimental closeout

Depends on M9 and separate current authorization for actual provider usage/cost and any installed build/restart. Outcome: user can evaluate an actual experimental paired mode rather than a simulation; compare against real alternatives, characterize limits. AC05/09/11 live, AC20/23/24. Use VERIFICATION §6 frozen task corpus/arms/oracles; run isolated harmless toy tasks under real selected approved providers, same legitimate permissions and budget. Do not choose provider silently, use production data, credentials in prompts, real irreversible actions or external targets. First prove mock/runtime source gates, then obtain exact model route/spend scope.

- [ ] M10.1 Record exact version/build/diff, isolated workspace/DB, task fixtures and grader, worker/auditor route/model/variant, observation coverage, frozen thresholds and budgets. No full evaluation before feasible pilot; no unapproved spend. Reviewer independent of worker and prompt authors, held-out tasks distinct.
- [ ] M10.2 Run one actual worker/auditor overlap witness (timestamps/request IDs, exposed prefix/decision before EOF, continued worker); one deliberate correctable false assumption and exact intervention receipt applied with final independent test; one real model-generated harmless action proposal gated and vetoed with actual zero side-effect oracle plus approved sibling. If adapter active/gate unsupported, explicitly mark and use authorized supported route or report blocked. No fake "streaming" via polling, no model assertions as oracle.
- [ ] M10.3 Run pilot A0/A2/A3/A4/A5/A6 per VERIFICATION and calibrated development set; if feasible and authorized, full A0–A6 comparison on frozen heldouts with repeated trials. Preserve all trials, paired task/compute budgets, evidence, failures/uncertainty, net success, false interventions, cost/time, observed/review lag, provider limits. Investigate regressions without overfitting holdout. If CSM not useful under measured settings, report negative/inconclusive and adjust proposed policies only with new development evidence. Do not lower hard gates.
- [ ] M10.4 Complete AX actual trajectories and outcome verification for both worker and auditor; review ordinary healthy work not interfered with, unknowns honest, agent intuitiveness and recovery. Verify human UX with actual source host; installed validation only if separately authorized; no claims from mocks.
- [ ] M10.5 Convergence audit AC01–AC24: each actual path, oracle, exact evidence, scope, unresolved blocker. Closeout records known caveats, supported model/route policy, performance/quality distribution, next change or stop. Document no unauthorized deployment. Default remains off; if release requested later require explicit go decision with evidence and rollback.

Completion: real overlapping model requests, effective intervention and exact gate on controlled fixture plus comparative report with actual results; no claim of production certification, safety guarantee or universal superiority. If meaningful progress requires user model/spend/installation decision, stop at precise boundary with all independent work done and a concrete request. Do not invent work or call indefinite research completion.

## 5. Risks, rollout and recovery

| Risk | Detection and containment |
| --- | --- |
| Slow auditor/starvation | Received/reviewed watermarks, queue age, capacity and cost; bounded fair scheduler, explicit degraded/gap, no blocking routine work, held actions time out safely. |
| Stale or misdirected control | Exact epoch/owner/attempt/objective/action digest and one-use receipt; tests both race orderings; user stop and permissions prevail. |
| Gate bypass | Actual leaf pre-invoke tests, nested frame identity, route declaration; deny/exclude unsupported paths, no global claim based on event observer. |
| Provider replay incompatibility | Preserve partial/signed history, transport-specific cancellation only with proof, soft-steer fallback explicitly labeled. |
| Observation leak | Explicit egress consent, scoped sanitized evidence, no raw provider metadata or secrets, negative canary tests before live. |
| Session ownership/restart | One binding, stable child, shared process graph, process-local liveness distinct, durable exact admission, no unknown replay. |
| SQLite contention | No per-delta writes or transactions during model wait, bounded journal writes, explicit unavailable/unknown and reconcile; stress alongside normal workers. |
| Over-intervention/false certainty | Healthy negative controls, abstain, evidence-grounded concise guide, budget/correction dedupe, independent oracle and holdout. |
| Dirty concurrent work | File-level preimage/diff check and safe isolated plan; no destructive Git, no broad file rewrites, no implicit commit. |
| UI performance/AX drift | Bottom-up projection, one stream, real tasks and actual dispatch; no misleading unavailable/verified states, no provider history scans. |

Staged experimental availability: M1–M3 internal observe only; M4 guide after exact receipt proof; M5 active per adapter after cancellation proof; M6/M7 guarded only for explicitly supported action set; M8/M9 native UX after lifecycle/authority regressions; M10 live evidence before experimental-ready claim. Feature flags are gates, not evidence of safety. A policy not implemented is unavailable, not an inert UI toggle. Rollback disables/revokes future work and uncommitted gates; never claim rollback of already executed side effects. Preserve child history and forward migration, follow existing database recovery and backup procedure if a migration genuinely needs correction.

## 6. Adversarial design review and decision log

Self-review of planning (not independent implementation review):

| Finding | Counterexample | Resolution in design / falsifier |
| --- | --- | --- |
| R01 critical | A native tool executes before observer sees tool call. | SPEC D4, M0 S0-C/M6/M7 actual pre-invoke leaf test with zero counter; downstream observer alone rejected. |
| R02 critical | Worker stream stops emitting; stop predicate never runs. | SPEC scoped wake/actual abort, M5 silent-provider test; broad Session Stop rejected. |
| R03 critical | Reused assistant ID after retry accepts stale approval; user changes objective mid-audit. | Exact physical attempt, objective epoch, authority and digest; M4–M8 CAS and deterministic race tests. |
| R04 high | A protected special agent is exposed by adding to generic built-in topology or synthetic host prompt gains worker root/Goal authority. | Request-local identity + existing special transcript and provenance guard, M1/M3/M4 negative tests. |
| R05 high | Audit every delta creates DB contention and provider backlog; silent drops imply false full coverage. | Bounded in-process relay, watermarks/gap and single-flight adaptive scheduler, M2/M3/M9 stress. |
| R06 high | Separate auditor receives private tool output/hidden thinking or credentials. | Explicit route/consent and pre-egress sanitizer, scoped evidence and canary tests, M3/M7. |
| R07 high | CSM and Goal auditor both try to own completion or new synthetic turn. | Preserve Goal canonical owner; ordinary completion only, M8 integration and baseline. |
| R08 high | New runtime registered direct path only, no HTTP owner; duplicate listeners on reconnect. | Shared runtime graph, real HTTP-only/direct integration M3/M8; Swarm precedent. |
| R09 high | Existing dirty file contains changes this plan relies on but isolated HEAD does not. | M0 reconcile exact prerequisites and file ownership; don't overwrite or assume current main is full working tree. |
| R10 high | Benchmark reviewer good at identifying issue but feedback harms task or more compute alone explains gain. | A0–A6, real applied correction, clean controls, equal-budget and blinded outcomes, M10. |
| R11 high | Guarded allow happens before internal permission prompt; permission/revocation or plugin arg changes invalidate approval. | Revalidate at actual dispatch/effect owner, classify unsupported rather than broaden; M6/M7 exact argument/authority race. |
| R12 medium | One enormous plan or duplicated docs causes future agent drift. | Small README, normative spec, acceptance matrix and living ExecPlan separated; IDs and dependencies, compact handoff, explicit convergence review. |

Verdict: proceed to M0 reconciliation/spikes after implementation authorization, then smallest vertical slice M1–M3. Architecture decision conditional on actual cancellation and dispatch proof; fail route-specific rather than fake coverage. Strongest rejected alternative: use a real two-member Swarm and mail every delta. It offers durable messaging but per-task/member orchestration and lack of exact pre-effect/attempt authority violate latency and semantics; reuse primitives without using its domain scheduler. No-op/post-hoc Goal audit alone misses user intent. Integrating Interwhen decoder wholesale would require provider/KV control not available in general OpenFork, so borrow its monitor strategy. Source-supported choices recorded in SPEC D1–D6; if a spike falsifies, log new ADR with evidence, alternative and AC effect before proceeding.

## 7. Progress log and acceptance evidence

All AC01–AC24 OPEN for the proposed feature; the previous 15-pass baseline is NOT a CSM pass. Use one dated entry per milestone with observed source, exact files, test/command logs and unresolved issues. Do not mark a box merely because code exists.

- [x] 2026-11-29 — source investigation: located actual repo, confirmed special-agent, Swarm, Task supervision, SPAD, Goal, V1 steering/provider stream and native/nested dispatch seams; identified historical Macroturn proposal. See SPEC §2.
- [x] 2026-11-29 — recovered actual code-planning v1.0.0 archive (Downloads) and read SKILL.md, ExecPlan, review and handoff templates, decision and verification references; read repo AX v1.1.0 and Effect/architecture guidance. External methods cited in SPEC.
- [x] 2026-11-29 — previous focused baseline 15 pass/0 fail/122 assertions (see §2 and VERIFICATION; source manifest of that earlier run not pinned). Git HEAD later observed 9fe569c0a7; dirty tree, one transient admission failure recovered on read.
- [x] 2026-11-29 — planning package created and read back through OXP. Read-only Python structural checks exited 0: all four Markdown files present, M0–M10 ordered, 57 explicit task checkboxes, AC01–AC24 unique and all OPEN with owning milestones, four decision experiments and 12 adversarial review findings. Structural validation is not an implementation/test pass; no CSM runtime evidence yet.
- [ ] M0 — revalidate current checkout/prerequisites and rerun exact baseline, perform S0 probes (next action).
- [ ] M1–M10 — all product implementation/evaluation pending. No CSM test, product code change, live model request, install, commit or deployment authorized/claimed in planning.

Decision log:
- 2026-11-29 D1–D6 proposed in SPEC: native Session binding, special-agent child, hot relay/durable receipts, provider-safe correction, leaf gate, Goal preservation, opt-in. Historical Macroturn integrated as observation boundary, not separate feature. Evidence and revisit conditions above.
- 2026-11-29 planning constraints: preserve concurrent edits; write only new plan documents in existing docs/plans hierarchy; leave dirty architecture map untouched until implementation ownership and evidence.
- Future changes: date, actor, exact new observation/falsifier, alternatives, decision, impact on AC/task dependencies, revised next step.

## 8. Handoff and next action

Read README.md → SPEC.md → VERIFICATION.md → this ExecPlan; read actual code and repo rules for the current milestone only. Original intent is fully captured here; don't need to ask the human to repeat it. First recover current state using OXP status; inspect exact Git status/diff of relevant source in /webstormprojects/opencode and rerun the four baseline suites from packages/opencode, then S0-A through S0-D in isolated fixtures as authorized. If worktree conflicts with another active agent, choose safely authorized isolated path preserving required current changes; no destructive workarounds. Next implement M1 then M2/M3 end-to-end observe proof; do not start UI or broad gate before those.

Handoff checkpoint format (append in progress):
    Date / source HEAD + dirty witness / host identity / runtime and flags
    Current mission + spec revision / milestone + exact AC IDs
    Verified behavior + exact commands, exit and evidence ref
    Files changed/owner / unrelated edits preserved
    Open issue (observed vs inferred) / recovery or blocker
    Next highest-value action + expected outcome / no-go conditions

When context is compacted or a new agent takes over, recover from these files and evidence refs, not chat summaries or invented status. Distinguish source, test, real live and installed proof. Continue dependency-ordered until objective met or specific missing authority/input/infrastructure truly prevents meaningful progress. Do not re-run already verified unchanged work as a substitute for unfinished implementation.
