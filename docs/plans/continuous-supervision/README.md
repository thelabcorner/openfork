# Continuous Supervision Mode — experimental implementation dossier

Status: IN IMPLEMENTATION — isolated Lab L0 source/tests exist; not shipped or live-model verified. T08 verification remains open; T09 mechanical correction is partial; T10–T15 not released. Initial planning: 2026-11-29 (US Central); latest evidence: 2026-11-30.
Repository: OpenFork, checkout named opencode. Planning base: 9fe569c0a7, with substantial unrelated dirty work; this is not a clean baseline.

## Start here

**User intent:** a normal worker Session and a persistent independent auditor Session run concurrently. The auditor receives the worker's exposed output at provider-delta granularity, not merely after turns, can reason during active generation, and can guide, redirect, interrupt, object to completion, or veto an interceptable action. It behaves like an attentive human supervisor, not a mandatory critique round or a second coder. Optimize meaningful progress, not intervention count.

**Critical discriminator:** prove a real independent auditor provider request starts and returns a useful decision before the worker's provider request finishes; prove that decision changes the SAME worker Session's trajectory. A post-turn reviewer, periodic OXP poller, two-member task Swarm, or UI animation is not this feature.

## Documentation contract

| File | Purpose |
| --- | --- |
| [SPEC.md](SPEC.md) | Normative experimental behavior, intent, scenarios, invariants and release boundary |
| [DESIGN.md](DESIGN.md) | Proposed technical owners, data contracts, scheduling, intervention and lifecycle design |
| [PLAN.md](PLAN.md) | Dependency-ordered executable implementation slices, exact acceptance IDs, integration and tests |
| [VERIFICATION.md](VERIFICATION.md) | Deterministic integration, fault injection, real-model evaluation and AX release gates |
| [RESEARCH.md](RESEARCH.md) | Prior art, source witnesses, planning methodology and architectural rulings |
| [LEDGER.md](LEDGER.md) | Durable evidence, decision records, open work and restart point |

If artifacts conflict, root and package AGENTS.md and the existing architecture contracts remain binding; SPEC.md expresses the proposed product behavior. Reconcile a conflict explicitly in the ledger, amend affected docs and tests, never silently weaken a requirement. DESIGN.md and PLAN.md are hypotheses until proven against the current checkout. No proposal here is evidence of deployed behavior.

## Resume protocol (for every execution agent)

1. Read root AGENTS.md, docs/map/README.md, packages/opencode/AGENTS.md, relevant package/test guides, and .agents/skills/agent-experience/SKILL.md. Load the repo Effect skill before Effect runtime changes. Read LEDGER.md, then SPEC.md and the assigned PLAN.md slice. Open only relevant DESIGN.md/VERIFICATION.md sections and source ranges; do not replay the entire history or all research.
2. Use typed Git status/log/diff and approved workspace roots. Identify HEAD, local diff and touched paths. Existing changes belong to their owners. Never reset, stash, clean, overwrite, commit unrelated changes, or build/restart the user's active host as part of an experiment. Establish an isolated test database/workspace; coordinate an isolated feature branch/worktree and explicitly account for required dirty dependencies before source changes.
3. Select the earliest unverified task with dependencies satisfied. If existing source already satisfies a proposed step, prove that rather than reimplementing. Record actual command/output/exit status, code revision, evidence refs, and unresolved assumptions. Use RED -> GREEN for new behavioral tests and independent review for cross-owner changes.
4. Work to the next independently testable boundary. If a plan is wrong, resolve at the authoritative owner, record the ruling and update dependent tasks; don't blindly follow stale line numbers. No repeated checks of already verified evidence unless a relevant revision changed. No invented work after the objective is independently complete or genuinely blocked.
5. Update the ledger before yielding/compaction. A receipt, model self-report, schema listing, mock-only test, or passing baseline is not a completed feature. Use the explicit release gates in VERIFICATION.md. Resume the next unverified task, not the last conversational instruction.

## Scope and authorization

The initial planning pass authorized documentation only. Later user requests explicitly authorized implementation, an experimental installer, and **default availability without an `opencode.json` flag**, as recorded in LEDGER.md. Each Session remains **unsupervised by default** until separately enabled, and completion review/correction still requires explicit native confirmation. No hosted two-model comparison, install into the user's active application, commit, merge or production deployment is implied. Existing Goal Mode, Task, Swarm, SPAD, model routes and provider credentials retain their authority. Feature availability must never expand user authorization.

Suggested user-facing label: **Continuous Supervision (Experimental)**. Internal shorthand: CSM. Names and performance targets are planning decisions, not user-confirmed defaults; change via recorded design ruling if source or research warrants it.
