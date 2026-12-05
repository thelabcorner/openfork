# ExecPlan: Background compaction with OpenFork special-agent parity

> Status: PROPOSED — planning only, no product code changed or merge attempted
> Last reconciled: 2026-10-26; C:/Users/slooshied/WebstormProjects/opencode, main @ ac882ecda129980fe5b618d7b8ae6077b97b2168
> Authority: investigation and non-destructive plan publication only; no merge, checkout, commit, push, production restart or deployment authorized

## Purpose and outcomes

Make OpenFork's V1 production Session runner prepare compaction summaries opportunistically before the active context overflows, and promote a valid prepared result through its **existing special-agent compaction path** when compaction is due. The agent should spend less time waiting for a summary, but gain no new ability to change the selected compaction model, provider account, prompt, Goal/synthetic ownership, checkpoint, or restart behavior.

A held summary is speculative: a separate, isolated, tool-free, charged inference attempt; it is not a Session checkpoint and must never truncate the effective model-visible history until normal validated promotion. On config disable, incompatible state, unsupported provider/route, failure, or restart, run the current synchronous compaction as before.

Non-goals: migrating V1 to upstream current/V2, replacing the compaction special agent, importing upstream Protocol/local client APIs, merging all upstream source, migrating local persisted history, automatically enabling an experimental feature for everyone, or changing OpenFork's hosted provider contracts.

## Current state and evidence

### Environment / workspace

- Canonical repo: C:/Users/slooshied/WebstormProjects/opencode, remote origin=https://github.com/thelabcorner/openfork.git, upstream=https://github.com/anomalyco/opencode.git; branch main @ ac882ecda1 (2026-10-24).
- HEAD is **heavily dirty**, including session, provider, OXP, Core, app and desktop changes, with numerous untracked files. Preserve all user/worker edits. Other linked Git worktrees exist. NEVER run git reset, git clean, destructive checkout, mass cherry-pick into dirty main or automatic full upstream merge.
- Local upstream/dev reference observed at 907b3bc518 (2026-10-02), **stale relative to Oct 25 feature**. Research below uses live GitHub source and upstream PR evidence instead; before integration pin the exact donor SHA/tag without overwriting local tracking state.
- Read: root AGENTS.md, packages/opencode/AGENTS.md, FORK.md, docs/map/{README,v1-v2,upstream-fork}.md. OpenFork owns production V1 runtime and local APIs, and consumes current/V2 only as a semantic source donor. Hosted OpenCode services are strict external wire compatibility.
- The uploaded code-planning-skill-v1.0.0(1).zip was inspected and its ExecPlan template used. This is a plan; none of the proposed implementation/test gates below are marked completed.

### Upstream donor audit

- Source feature PR: https://github.com/anomalyco/opencode/pull/57444 (background precompute, retention/fallback/in-flight behavior and tests); rename/documentation PR https://github.com/anomalyco/opencode/pull/58294 (public flag is experimental.background_compaction, not earlier precompute_compaction).
- Relevant prerequisite concept: #57091 and upstream keepID checkpoint semantics; upstream UI folding #58162 is an optional presentation donor, **not** a prerequisite for correct V1 backport.
- Live upstream dev files inspected through GitHub: packages/core/src/session/compaction.ts (blob sha 91a4e0a19b7ad4bcbc2b6c8b6a85c1372e4f025d), packages/core/src/session/runner/llm.ts, packages/core/src/config/plugin/compaction.ts, packages/core/src/config/normalize.ts, packages/schema/src/config/experimental.ts. Recheck upstream PRs and pin a commit SHA when implementation begins.
- Upstream policy: default OFF, starts once estimated context >= 85% of the *compaction ceiling* and latest measured prompt >= 64k tokens; normally holds one summary per Session; recent-tail admission capped by min(max(2*keep,30k),25% of budget). Discard on mismatched history prefix, instructions/model/variant, excessive tail, overflow or failed summary. At auto threshold it joins an in-flight summary; restart loses the held summary. Silent speculative generation publishes no user-visible checkpoint.
- Upstream explicitly acknowledges that discarded summaries are billed, speculative compaction plugin hooks may run without later use, and no real-session performance study was provided in the initial PR body. These are costs/risks, NOT guaranteed wins.
- Critical transfer limitation: upstream generates from the primary provider's cached prompt prefix. OpenFork compaction may use a separate special-agent model, provider/account, and custom prompt, so **cache savings are not transferable by assumption**. Benchmark separately.

### OpenFork observed paths and behavior

| Claim | Evidence | Classification | Consequence |
| --- | --- | --- | --- |
| V1 execution/compaction path | packages/opencode/src/session/prompt.ts:4219-4287,4579-4590; compaction.ts:589-1025 | OBSERVED | Keep V1 create/process/auto continuation protocol. |
| Existing special-agent tier selection | packages/opencode/src/session/compaction.ts:334-~570, :691-~785; packages/opencode/src/agent/agent.ts:334-340 | OBSERVED | Resolve compaction agent and configured small/medium/large models identically for prepared and foreground paths. |
| Route-sensitive settlement | compaction.ts:357-475, :618-~677, :718-790; test/session/compaction.test.ts:1033-~1470 | OBSERVED | Parent route inheritance and transient maintenance override must remain authoritative; special agents may not fall back to hosted Public/ambient auth. |
| Plugin and prompt semantics | compaction.ts:681-731; plugin hook experimental.session.compacting, transformChatMessages, cfg.compaction.prompt, buildPrompt | OBSERVED | A speculative prompt must use the same effective transformation/template, without unguarded double side-effects or stale hook output. |
| Checkpoint promotion requirements | compaction.ts:805-884; compaction-checkpoint.ts; message-v2.ts; docs/plans/lace-v14.9-checkpoint-promotion-closeout-2026-10-10.md | OBSERVED | Only a durable complete, promoted summary may reset history. Marker CAS is a known uncompleted gate. |
| Existing overflow threshold | packages/opencode/src/session/overflow.ts:1-34; test/session/compaction.test.ts:545-625 | OBSERVED | input-limit asymmetry is documented by tests; reconcile ceiling arithmetic before enabling precompute. |
| V1 LLM transport | packages/opencode/src/session/llm.ts, StreamInput, :~110-140; packages/opencode/src/session/processor.ts, Input/Handle | OBSERVED | Tool-free isolated inference should reuse transport/route and usage semantics but MUST avoid speculative durable assistant/part creation. |
| Goal/state/provenance | prompt.ts:4219-4269, 4697-4729; compaction.ts:~94-145; LACE plan | OBSERVED | Preserve worker-root authority, audit reservation, live Goal STATE reprojection and idempotent continuation. |
| Feature not yet locally implemented | targeted rg background_compaction in local session, config, core, app | OBSERVED | Backport needed; no current local implementation under this flag. |
| Tier model differs from foreground, so cache economics differ | Above routing + upstream cache design | INFERENCE | Measure, don't promise upstream cache discount. |

### Baseline

- Current code/spec inspected, no feature-specific benchmark executed, and no tests run in this planning pass. Existing plans note incomplete broad V1 compaction certification and non-atomic marker supersession handling.
- Before implementation run focused baseline **in an isolated worktree**: bun test test/session/compaction.test.ts from packages/opencode (capture fixture failures and timeouts separately); overflow threshold tests; message-v2/checkpoint and Goal tests. Record known failing BUG-prefixed overflow tests and whether they actually fail; do not conflate their documentation with a fresh test result.
- Measure pre-feature Session compaction wall time, summary generation duration, provider cache-read/write, primary step latency, account route and actual billing over matched transcripts/models; log CPU, RSS, read queries and concurrent sessions.

## Requirements and invariants

- AC-01: experimental.background_compaction=true enables speculative preparation; missing/false behaves exactly as before, including zero speculative calls and zero extra history reads.
- AC-02: default compaction special agent plus small/medium/large tiers and explicit configured agent/model/account settings are honored by both paths; no route rebinding; no hosted Public special-agent traffic or ambient credential downgrade.
- AC-03: every summarization uses existing prompt template/custom prompt, allowed plugin transforms and exact semantic history; no tools/side effects, no user-visible messages during speculative work.
- AC-04: background result is never a durable checkpoint until current V1 completion/validation + atomic generation/revision-fenced marker promotion succeeds; original history survives any failure.
- AC-05: full recent-tail user/assistant/tool causality, files/media representation, native state, synthetic provenance, Goal STATE and Goal continuation survive promotion; no orphan tool result or changed worker-root authority.
- AC-06: auto compaction uses a matching valid background result exactly once or deterministically falls back. Manual /compact retains its semantics; provider-overflow replay/recovery must never consume an unsafe speculative result.
- AC-07: lifecycle single-flight per Session; user Stop, generation rollover, model/account/config/plugin changes, new historical boundary, fork/revert, instance shutdown, and fatal provider errors cancel/invalidate safely. Restart forgets speculative state with no required DB migration.
- AC-08: billing/usage attribution settles each real provider request exactly once, including failures and discarded speculative work. No speculative call appears as a committed assistant checkpoint or ordinary user turn.
- AC-09: bounded memory, bounded concurrency, no synchronous full-history/session-bootstrap tax on the default hot path; no harmful contention with foreground, Goal auditors or other maintenance special agents.
- AC-10: feature release requires measured end-to-end latency/efficiency evidence and negative tests against all above invariants; pure unit/mock wins do not establish production benefit.

## Design and decision

### Relevant system boundary

Foreground owner:
User/Goal/worker prompt -> V1 SessionPrompt.runLoopBody -> loaded effective V1 messages and current model + authorized route -> existing overflow.isOverflow -> compaction.create (durable pending marker) -> compaction.process -> special-agent + tier resolver + plugin prompt -> SessionProcessor (isolated summary stream) -> persisted assistant summary -> hasUsableCompactionCheckpoint -> promote pending marker -> MessageV2.filterCompacted -> Goal STATE resync and continuation.

Proposed preparation owner:
Same run generation's already-loaded effective context / terminal reply token measurement -> cheap eligibility gate -> scoped per-Session BackgroundCompaction service -> immutable history-prefix snapshot plus routing/prompt/config fingerprint -> same special-agent resolution and side-effect-free summary inference -> in-memory candidate (summary text, anchor, provenance, model/route, actual usage and completion) -> normal compaction.process validates candidate against current state and promotes using the **existing V1 checkpoint path**, or discards it.

**No speculative compaction marker or SessionV1 assistant message.** Do not fake Sessions, route leases, accounts, worker authority or persistent special-agent traffic. Speculative provider inference must be in isolated continuity, tool-free and properly accounted for. Reuse the same scope that owns the legitimate instance/Session generation and abort signal; a global detached promise is not acceptable.

### Chosen route vs alternatives

| Candidate | Strength | Limitation / risk | Decision |
| --- | --- | --- | --- |
| Full upstream tag/PR merge | Exact upstream code fast to copy | V2 runner/context/API conflicts; special-agent routing and V1 checkpoint semantics not preserved; dirty main | Reject for this feature |
| Duplicate a stand-alone summarizer and account picker | Short initial patch | Drifts from tier, custom prompt, provider route and billing behavior; unsafe long term | Reject |
| Reuse SessionProcessor for uncommitted summaries by making ghost messages | Familiar stream handling | Its main purpose is durable message/part mutation; can create false checkpoints/events | Reject |
| **Extract shared V1 preparation + side-effect-free isolated model inference + scoped held candidate; admit through normal V1 process** | Central ownership, V1 preservation, testable and reversible | Requires concurrency/route/usage proof and checkpoint CAS gate | **Choose** |
| First do threshold fix and no background feature | Low risk, useful diagnosis | Does not remove summary wait | Keep as independent prerequisite/baseline milestone |

Keep V1 existing tier resolver, prompt, plugins and checkpoint process authoritative; upstream algorithms for 85%, 64k, candidate invalidation and bounded tails are **proposed defaults to verify**, not a mandate to copy blindly.

### Concrete proposed contracts (design; not existing APIs)

- BackgroundCompaction.maybeStart({sessionID, runGeneration, effectiveMessages, latestAssistantUsage, selectedPrimaryModel, parentRouteAttribution, abort}) -> Effect<void>. Cheap gate before snapshot/model cost; never blocks on LLM work. Trigger near threshold and after a completed turn using existing message data, not an unconditional history refetch.
- PreparedCompaction = immutable {sourceSessionID, runGeneration, ancestor/root boundary, retainedTailStartID, summarizedPrefixFingerprint, eligibleEffectiveMessageIDs, promptAndPluginDigest, configurationRevision, primaryModelAndVariant, compactionAgentAndTierModel, specialAgentRouteIdentityAndRevision, requestAndOutputBudget, timestamp}; exclude secret-bearing lease bytes from logs/persistence.
- Held = {prepared, state: running|ready|failed|cancelled, completionFiber, summaryText?, usageReceipt?, createdAt}; one current candidate per Session with bounded cross-session concurrency, TTL, byte cap, cancellation.
- Compaction.process receives no caller-selected candidate: it looks up a held candidate by authorized session/generation and revalidates **server-side** after the pending marker exists. Eligibility includes canonical effective-history prefix/retained-tail boundary, model+variant, special-agent tier decision, route account revision, agent/config/plugin/initial instruction digest, safe tail size, flag state, absence of prior newly promoted compaction, source provenance and no overflow/revert/fork.
- If current compaction tier or route selection differs from prepared request, reject candidate. Do not quietly let a stale cheap-model summary stand in for a newly required larger tier or changed account.
- Commit result through V1 summary-assistant storage and marker promotion only after complete successful summary plus persisted validation; preserve its originating actual model, route and usage/cost. Ensure the same batch has revision-/generation-fenced CAS so a concurrent actor cannot promote obsolete candidate. On CAS loss, preserve previous history and discard work.
- Failure policy: failed candidate or provider error -> fallback current process without misleading success; if summary is still running at due threshold, join only under bounded timeout and verified expected latency benefit, else cancel/fallback. Overflow/manual behavior conservative initially (foreground only).
- Dynamic plugin hooks are not guaranteed pure. Phase 1: only precompute when exact prompt/transform semantics and hook compatibility are proven, otherwise skip. If a hook is intentionally invoked speculatively, record that it may run even when summary discarded, and ensure config/hook revisions fence reuse. Do not silently call non-idempotent hooks twice.
- No database schema migration for speculative candidates in v1 release. Protect bounded counters / O(1) health projections rather than storing summary bodies in global UI projections.

### Unknowns and discriminating experiments

1. **Provider economy:** does multi-model special-agent cache miss outweigh reduced wait? Matched 200k-context transcripts, primary model == compaction model vs cross-model tiers, 1/3/6 concurrent sessions; compare p50/p95 wait, actual billable tokens/cache read and wasted speculative calls. If cost/contended latency is unfavorable, adapt trigger/admission policy, retain opt-in only, or do not enable for those routes.
2. **Route and usage owner:** validate a tool-free LLM.stream consumer can use exact route lease/usage settlement without V1 SessionProcessor mutation. Write a small mocked provider/account test before building scheduler. If not, extract shared inference/settlement helper rather than duplicating auth/quota logic.
3. **Checkpoint concurrency:** current LACE plan acknowledges missing atomic CAS. Prove repeat/fork/concurrent prompt/Stop/checkpoint promotion under DB transactional generation fences before allowing speculative promotion.
4. **Prompt dynamicity:** verify the plugin hook/transform semantics and revision visibility. If unsafe to fingerprint, disable speculative preparation for those plugins until a compatible explicit contract exists.
5. **Input-limited windows:** compare overflow.usable and provider authoritative capacities on identical models; fix asymmetric headroom with separate regression tests and measure any changed compaction timing. Do not allow the new feature to disguise an overflow bug.
6. **Tail boundary:** test whole-turn and partial-turn preservation. Start conservatively with whole semantic turns, never cut a tool call from its result or cross an uncompleted host/Goal continuation; relax only after proof.

## Implementation milestones

### M0 — Pin upstream donor and establish isolated baseline

- Depends on: none.
- Actions: snapshot status / dirty ownership; create separate non-destructive worktree outside active main with no force/clean; pin release source commit or PR exact blob set; record required #57444/#58294 diff and #57091 conceptual dependency. Run focused V1 baseline tests, model/overflow metrics and single-session compaction duration.
- Completion: reproducible source/HEAD inventory, passing or explicitly recorded pre-existing failures, test fixtures and rollback-ready worktree. Main unchanged.
- Recovery: abandon dedicated worktree only with provenance/ownership review; never touch shared dirty main.

### M1 — Unify threshold model and special-agent preparation semantics

- Depends on: M0.
- Targets: packages/opencode/src/session/overflow.ts, compaction.ts; packages/core/src/v1/config/config.ts; existing test/session/compaction.test.ts; add new focused tests.
- Changes: define one capacity/trigger interpretation for optional input/context/output limits; add default-off experimental.background_compaction in canonical OpenFork config; refactor existing compaction model resolution and transcript/prompt selection behind one internal preparation contract consumable by **both** foreground process and background execution; preserve tier and account overrides.
- Verification: existing route and tier tests, same-provider inherited lease, hosted Public forbidden, account local billing, cross-provider transient route, custom plugin prompt, zero extra calls when flag off.
- Completion: AC-01/02/03 foundation with byte-for-byte baseline prompt/effective selection parity where applicable. No speculative inference yet.

### M2 — Side-effect-free speculative inference and bounded state

- Depends on: M1 and discriminating route/usage spike.
- Targets: new V1-scoped background-compaction helper under packages/opencode/src/session/ (name finalized on implementation); refactor only the required safe LLM/usage seam in compaction.ts/session/llm.ts if needed.
- Changes: tool-free isolated model call, exact special agent + route, once-only receipts, caller-scoped Effect Fiber, a capped Map per legitimate instance/Session, timeout, memory cap, cancellation, no durable message/parts/checkpoints.
- Verification: zero V1 durable writes and zero user-visible deltas on speculative run; mocked provider identity and account; aborted/failure billing once; cancellation/Stop; worktree, fork and shutdown invalidate.
- Completion: AC-02/03/07/08/09. The existing foreground compaction still owns checkpoints.

### M3 — V1 runner scheduling and snapshot invalidation

- Depends on: M2.
- Targets: packages/opencode/src/session/prompt.ts and compaction.ts; V1 context collectors and run-state.
- Changes: cheaply gate from already-known measured tokens, schedule after legitimate finished assistant and/or before next provider step; never require a separate session or mandatory history hydration. Carry generation/config/prompt/model/account fingerprints. Keep candidate until due; replace only if materially out-of-date. Use bounded global concurrency and let primary responses/Goal audits take priority.
- Verification: enabled trigger at threshold, disabled no-op, delayed background stream, two concurrent sessions isolated, model swap, plugin/config change, long tail, fork/revert, latest user ingress, quiescent prompt and hot-stop. Validate bounded max work/RSS.
- Completion: AC-01/06/07/09; no checkpoint promotion yet.

### M4 — Reuse held summary in normal validated checkpoint promotion

- Depends on: M3 and CAS gate.
- Targets: packages/opencode/src/session/compaction.ts; compaction-checkpoint.ts, session/message-v2.ts only if demonstrably needed; Core DB atomic marker helper where appropriate.
- Changes: after pending marker creation, atomically match and consume held candidate; persist assistant summary as "compaction" special-agent output with provenance/model/actual usage; gate on hasUsableCompactionCheckpoint; transaction/revision fence marker promotion and tail_start_id + checkpoint_message_id + pending=false. Reject stale or race-losing results without truncating any effective context. Preserve existing overflow replay, manual /compact and Goal reproject/continuation logic.
- Verification: success takes zero **additional** summary model calls; failure retains all history; crash at every persistence stage, conflicting concurrent prompt, two competing markers, duplicate activation, Goal continuation and exact authorized operator Stop.
- Completion: AC-04/05/06/07/08.

### M5 — End-to-end proof, docs and guarded rollout

- Depends on: M4.
- Targets: compaction tests, route tests, Goal/worker/session-fork tests, OpenFork config documentation, targeted app fold/indicator only if necessary.
- Changes: pairwise baseline/candidate benchmark, concurrency 1/3/6 then 25/50 if feasible, same vs different summary model, short vs long sessions, cross-provider billed vs cached. Expose bounded telemetry: trigger_count, prepared/used/stale/failed/cancelled, no-op reasons, precompute_latency, waiting_join_ms, saved_foreground_wait_ms, cache_tokens, wasted_spend, provider route (non-secret only).
- Verification: all current V1 compaction/checkpoint and Goal tests; relevant focused local config and generated schema tests; package checks; production-build sanity without deployment. Compare on identical prompt/history/model/auth conditions, separate pre-existing failures from regressions.
- Completion: AC-01–10; evidence-supported default setting decision. Keep OFF unless owner explicitly approves rollout. Revert by toggling feature off (safe because no speculative durable state) and retain old foreground path.

## Verification and acceptance matrix

| Criterion | Test / measurement | Expected | Observed |
| --- | --- | --- | --- |
| AC-01 | flag false / missing, mock provider call count, history/query tracing | no background calls/extra history load | NOT RUN |
| AC-02 | same/other provider, tier and route table tests | same authorized special-agent selection, zero public hosted route | NOT RUN |
| AC-03 | custom prompt/hook/transform tests | no uncommitted message, correct immutable prompt | NOT RUN |
| AC-04 | persisted candidate + CAS conflict + crash injection | only atomic, complete checkpoint accepted | NOT RUN |
| AC-05 | tool-call adjacency, provenance, Goal STATE and 20 repeat compactions | exact required retained tail/continuation; no orphan tools | NOT RUN |
| AC-06 | already ready, still running, oversized tail, stale config, manual, overflow | reuse or explicit fallback, no duplicate summary generation | NOT RUN |
| AC-07 | user Stop, process shutdown, fork, session generation race | bounded cancellation/invalidation | NOT RUN |
| AC-08 | success/fail/discard/billed model and account | each usage receipt accounted exactly once | NOT RUN |
| AC-09 | 1/3/6 concurrent sessions, zero history load off, RSS/CPU/DB | no unbounded or dominant critical-path tax | NOT RUN |
| AC-10 | matched transcript benchmarks, account/provider groups | measured net foreground time benefit with acceptable speculative cost | NOT RUN |

## Risks, rollout and recovery

- **Major risk — double billing / wrong account:** model and route can differ between preparation and admission. Fence model, account, route revision, prompt and configuration; use existing route resolver and receipts, never substitute ambient authorization.
- **Major risk — stale summary loses work:** newer messages, plugin changes, tool attachments, Goal continuation or partial turn straddle candidate boundary. Strict canonical-prefix/retained-tail verification, fail closed and foreground fallback.
- **Major risk — compaction checkpoint split-brain:** observed read-before-write supersession is not a DB CAS. Do not ship background promotion without atomic checkpoint ownership/fencing; retain old history on error.
- **Major risk — hidden dynamic plugin side effects:** treat speculative hook eligibility as an explicit contract, not general plugin re-execution.
- **Major risk — foreground contention:** 6+ Session/provider calls may trigger rate limits, tool stalls or memory pressure. Bound jobs and prefer primary/Goal/worker requests; disable on overload.
- **Risk — stale upstream source:** local upstream/dev is from Oct 2. Pin donor PR changes against current GitHub before coding; don't assume existing local branch contains latest feature.
- **Rollback:** flag false -> stop scheduling; cancel in-memory jobs -> ordinary V1 compaction. No schema migration required for the candidate cache; committed checkpoints remain standard existing V1 checkpoints. Do not revert unrelated current main files.
- No automatic push, tag merge, service restart, PR or production deployment covered by this plan.

## Progress log

- [x] 2026-10-26: validated OpenFork/OXP access and actual main checkout, remotes, dirty tree and worktrees.
- [x] 2026-10-26: inspected uploaded Code Planning skill and relevant root/package architecture.
- [x] 2026-10-26: inspected upstream #57444/#58294 and live V2 reference, local V1 compaction, route tiers, Goal, checkpoints and overflow threshold.
- [ ] M0: isolated pinned donor/bench baseline and exact upstream tag source inventory.
- [ ] M1–M5: implementation, proof, integration and rollout remain **not started**.

## Decision log

- 2026-10-26 — Select **special-agent-preserving V1 backport**, not full upstream merge: upstream V2 runner does not implement OpenFork's authoritative special-agent/account-routing/checkpoint contracts.
- 2026-10-26 — Keep experimental flag OFF by default and candidate cache process-local; no speculative summary should be persistent or visible.
- 2026-10-26 — Treat provider prompt-cache savings as an unproven hypothesis in cross-model special-agent cases, and atomic checkpoint promotion as a release-blocking prerequisite.

## Open questions and handoff

- Which exact upstream tag/commit corresponds to the Oct 25 announcement? Fetch metadata/pin donor hashes in isolated worktree; local upstream/dev is stale.
- What is the cheapest correct owner for route-aware tool-free LLM inference plus usage settlement without V1 message writes? Prove via M1 route spike.
- Does OpenFork's latest active plugin configuration include non-pure compaction hooks? Inventory and decide conservative per-hook background eligibility.
- Which V1 run-generation and Core CAS primitives already exist and can be reused for checkpoint admission? Investigate before introducing a new lock.
- Does changing input-limit headroom itself shift long-session baseline? Measure before attributing it to background compaction.
- **Next action:** M0 only, with protected dirty main and a fresh isolated worktree; pin donor, run narrow baseline, then implement/validate shared special-agent preparation in M1.

## 2026-10-30 main-checkout integration receipt

The historical 2026-10-26 checklist above describes the starting state, **not**
the current main-checkout implementation state. The completed 2026-10-27
implementation was recovered from the separate
`feat/background-compaction-v1-20261027` worktree at the **same base HEAD**
`7193978e53` and integrated into the canonical `main` checkout without a
branch switch, commit, reset, stash, or modification of the donor worktree.
Thirteen previously clean tracked files and two new Core checkpoint files were
copied after byte-level/base-diff safety checks. The one overlapping tracked
file (`packages/plugin/src/index.ts`) was surgically reconciled so that
pre-existing CLI-owned `{ keyless: true }` authentication results remain
intact alongside speculative hook declarations. The older plan text in this
checkout was preserved rather than overwritten by the donor copy.

### Integrated mechanisms

- **M1–M4 implementation present on main:** canonical default-off
  `experimental.background_compaction` flag, foreground/shared preparation,
  bounded isolated speculative inference, quiescence-only scheduling,
  cancellation and full model/account/route/prompt/source fencing, atomic
  marker/assistant/parts checkpoint promotion, V1/Core replay compatibility,
  and a once-per-physical-request maintenance usage receipt.
- **Bounded concurrency verification added on main:** a fake-provider test
  schedules 25 Sessions concurrently with a stalled backend. At most two
  speculative requests are admitted; the remaining Sessions do not allocate
  candidates. Both admitted cancellations settle usage exactly once and
  leave no promotable candidate.
- **Memory improvement on main:** source fingerprinting now streams canonical
  JSON fragments into SHA-256 without materializing a full second transcript.
  A regression verifies byte-identical hashes for sorted nested keys, omitted
  fields, undefined entries, sparse arrays, and large tool text.

### Observed verification on main (this integration)

| Gate | Result | Scope |
| --- | --- | --- |
| Core config/projector/checkpoint/replay | 44 pass / 0 fail | Combined first run |
| Core event writer | 62 pass / 0 fail | Durable projector/replay core |
| New 25-Session saturation test | 1 pass / 0 fail | Fake provider, admitted concurrency cap 2 |
| Streamed canonical digest checkpoint test | 3 pass / 0 fail | Including two CAS/replay checkpoint tests |
| Background compaction + full prompt suite | 193 pass / 16 skip / 9 fail | Nine failures match the donor lane's previously reported baseline; the two new prompt scheduling/cancel cases pass |
| Typechecks | Core, Schema, Plugin, OpenFork: pass | `tsgo --noEmit` |
| Fake-provider latency 1 / 3 / 6 Sessions | Foreground 175.5 / 156.2 / 198.4 ms; precompute 106.5 / 326.6 / 634.5 ms; due-time promotion 15.8 / 41.1 / 56.2 ms | 100 ms simulated inference; zero extra due-time LLM calls, **not** real-provider economics |

The nine broad prompt failures relate to delegated-worker admission,
Goal auditor runtime (`ECONNREFUSED`), orphan/unknown-finish repair,
SPAD, and subtask settling. They are **not counted as passing**; their
failure names match the preceding isolated-worktree baseline, but fresh
clean-main reproduction in this same run has not been performed.
The existing V1 `limit.input` headroom asymmetry is also explicitly
preserved rather than silently changing normal compaction behavior.

### Release blockers still open (M5)

1. Live-provider matched-transcript latency/cost and cache economics, including
   cross-model, cross-account and discarded-candidate spending. The upstream
   cache-reuse claim is not proof of OpenFork cross-route cache reuse.
2. Provider route-health and quota/failover parity for speculative failures:
   the direct isolated LLM path does not enter the foreground
   `SessionProcessor` retry/route-health observer. This needs a reviewed,
   lease-fenced semantic owner and separate tests; do not blindly mark a route
   unhealthy because one background request was cancelled.
3. Expanded stress/corruption/cold-restart testing (50+ Sessions and
   multi-GB/large-attachment cases), independently measured RSS and UI
   foreground latency, production-build sanity, and independent qualification
   of the pre-existing broad prompt failures.
4. **No automatic enablement or deployment.** Release remains
   `background_compaction: false` / unset by default; an opt-in experiment
   may still incur tokens for summaries never used.
