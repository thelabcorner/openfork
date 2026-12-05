# OpenFork Continuous Supervision Mode — implementation campaign

**Status:** planning only; no implementation, live-provider proof or release. **Spec revision:** 1 · 2026-11-29 (America/Chicago).

## Mission

Build an opt-in first-party OpenFork mode with a normal worker Session and a real independent special-agent auditor Session. The auditor continuously receives available worker stream deltas and execution events, evaluates meaningful intermediate states while the worker continues, and selectively guides, interrupts or vetoes a pending supported action within the user's authority. This should behave like an intelligent human supervisor, not another sequential post-turn review. Healthy work should proceed without unnecessary interruption. Preserve human instructions, existing permissions, independent evidence and normal disabled behavior.

This evolves the September Macroturn Mode proposal (../macroturn-mode-plan/README.md) from settled-step reviews into continuous observation and selective control. Reuse OpenFork's existing special-agent transcript and routing, SessionInput/owner/steering, Swarm coordination and SPAD stream recovery; keep Goal Mode's existing independent final auditor authoritative. Borrow the methodology of Interwhen, not its provider-specific rollback assumptions. Do not create another Swarm scheduler or a competing worker runtime.

## Agent entry point: read the smallest relevant slice

| Artifact | Authority / when to read |
| --- | --- |
| SPEC.md | Normative product, architecture, identity, state machine, control boundaries, AX and hard invariants. Read §1–3, §7 initially, then relevant contract sections. |
| EXECPLAN.md | Living execution plan, actual source map, baseline, M0–M10 dependency sequence, task details, review, risks, progress and handoff. Read §1–3, current milestone in §4 and §7–8 first. |
| VERIFICATION.md | AC01–AC24 acceptance oracle; failure schedules, actual dispatch matrix, AX-16 and comparative experiment. Read §1–2 and the tests relevant to the current milestone. |
| Existing repository contracts | Root/nested AGENTS.md, FORK.md, docs/map/README.md and referenced architecture docs, .agents/skills/agent-experience/SKILL.md, .openfork/skills/effect/SKILL.md. They govern implementation. |

Do not inject all documentation or repeatedly reread the entire plan into every agent context. Use headings and bounded source reads with continuation; keep the compact objective, acceptance IDs, evidence pointers, decisions, and current task. Before a cross-boundary change, read all relevant normative sections and resolve contradictions rather than assuming earlier summaries are complete. The codebase remains source of truth for actual behavior; proposed interfaces are clearly labeled.

## Delivery sequence

M0 revalidate baseline/feasibility → M1 protected pair/binding → M2 continuous relay → M3 actual concurrent auditor → M4 durable guidance → M5 scoped active interruption → M6 enforced harmless-action gate → M7 actual dispatch/authority coverage → M8 completion/recovery → M9 UX/AX/integration → M10 authorized live two-model evaluation and convergence.

**First meaningful prototype:** one worker emits a prefix and remains held open; a second actual host-managed auditor request receives the prefix and returns an evidence-grounded verdict before the worker completes; both streams and real independent session transcripts observable. Next, demonstrate effective steering and an exact controlled veto. No UI toggle or isolated simulator substitutes for this proof.

## Current checkpoint and safe continuation

- Source repo: OXP /webstormprojects/opencode (not /openfork runtime storage). Observed main HEAD 9fe569c0a7; working copy is dirty and concurrent. Relevant source status from preceding investigation was 45 modified/untracked entries; later Git summary truncated. Never assume total or clean checkout. Reconcile exact affected paths before edits; preserve unrelated work. Do not reset/stash/clean or overwrite another agent's changes.
- Prior baseline: 15 existing focused tests passed, 0 failed, 122 assertions, 17.70s (see EXECPLAN and VERIFICATION for exact command and limitation). No CSM test or implementation has run. All AC01–AC24 open.
- The original code-planning v1.0.0 skill was recovered from /downloads/code-planning-skill-v1.0.0.zip and read in Deep/ExecPlan mode; repository AX v1.1.0 applied. Research provenance is in SPEC §8.
- Originating request authorized planning documentation, not product changes, live-model spend, Git commit/push, install/restart or release. Continue only under current human authority. Default-off and actual authority are non-negotiable.
- Next action upon implementation authorization: M0 reconcile actual worktree, rerun baseline and perform S0-A–D feasibility probes; then M1–M3. If route lacks simultaneous model requests or safe cancellation, explicitly restrict that capability rather than call a boundary-only implementation continuous. Do not re-prove unchanged work to avoid the next substantial task.

## Continuation prompt

Continue implementing the experimental OpenFork Continuous Supervision Mode exactly as specified in docs/plans/continuous-supervision-2026-11-29/{SPEC.md,EXECPLAN.md,VERIFICATION.md}. Recover the latest evidence and progress from the living plan, reconcile with the actual worktree and current human authorization, execute the next unfinished dependency-ready milestone using test-first vertical slices and independent review. Preserve Goal/Task/Swarm semantics, existing permissions and concurrent edits. Verify observable behavior rather than declarations. Update the progress/decision log with exact results and any falsified assumptions. Continue until the bounded overarching objective is met or a genuine authority, infrastructure or user-only decision blocks useful work. Do not invent work or claim completion from a source change or mock alone.
