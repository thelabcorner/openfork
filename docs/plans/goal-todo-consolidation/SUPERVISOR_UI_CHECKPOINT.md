# Goal–Todo UI checkpoint (2026-11-30)

## Implemented and independently verified

- packages/app/src/components/goal-composer-shelf.tsx: removed the active legacy Steps disclosure and its now-unused CriterionIcon. Objective, Goal status, independent auditor, activity/evidence history, and lifecycle controls remain.
- packages/app/src/components/goal-composer-shelf-model.ts: removed the unused goalProgress helper that conflated criteria and execution steps; removed its obsolete test only. Existing elapsed-time and lifecycle tests preserved.
- packages/app/src/context/goals.ts: removed legacy steps from app creation/draft update input and SDK update payload. This is not backend contract retirement.
- packages/app/e2e/regression/goal-composer-shelf.spec.ts: updated the focused browser regression for the current objective-only shelf. Retains a legacy step fixture as a negative witness; verifies neither legacy step row nor Steps disclosure renders, no 3/5 completion fraction, independent auditor and continuation/activity controls remain, expansion and collapse work.
- Independently executed in packages/app: bun test src/components/goal-composer-shelf-model.test.ts src/components/goal-revisor.test.ts — 12 pass, 0 fail, 43 assertions, exit 0.
- Independently executed in packages/app: PLAYWRIGHT_PORT=31987, PLAYWRIGHT_REUSE_EXISTING_SERVER=0, bunx --no-install playwright test e2e/regression/goal-composer-shelf.spec.ts --grep 'renders the independent Goal shelf' --workers=1 --reporter=line — 1 passed (18.0s), exit 0. Isolated mock backend and fresh Vite server. No production benchmark or full browser suite claimed.

## Still open: durable native plan visibility in the existing dock

The initial combined Goal + Todo browser fixture failed because the native dock did not mount, including after simulated status/Todo events. This is not proof of a production outage; the fixture must be corrected and a focused integration witness established. The duplicate-step regression was separated and passes; native dock coexistence and lifecycle are not yet verified.

Verified source boundaries:
- packages/app/src/pages/session/composer/session-composer-state.ts:13–24, 52–62, 78–84, 127–188: dock visibility is driven by count/done/live; idle produces clear, and completion closes the dock. UI-side clear writes into directory sync cache. This is an old turn-scoped presentation contract, not durable Todo deletion.
- packages/app/src/pages/session.tsx:1373–1408: existing Todo hydration only runs when working/blocked, with one deduplicated read when no projection exists. Cold navigation to an idle/pause/blocked/auditing Goal can therefore fail to obtain a persisted plan.
- packages/app/src/context/server-session.ts:2190–2194, 2659–2676: server-scoped Todo snapshots are updated by todo.updated and deduplicated HTTP hydration; protocol v2 currently short-circuits to empty. V1 remains the production API owner. Investigate directory-sync and server-session ownership before modifying cache behavior. Do not silently invent IDs for native Todo rows (schema does not define them).
- Existing native todo dock is already rendered immediately beneath Goal shelf in session-composer-region.tsx; no second component or data store needed.

Next implementation: keep existing native Todo dock available for a focused nonterminal Goal across idle/paused/blocked/independent auditing/continuation; do not make completion of the native list complete the Goal or erase the persisted plan. Preserve ordinary non-Goal turn behavior unless a shared correctness defect requires adjustment. Keep Goal focus resolution and native plan hydration independent and deduplicated; use authoritative session Todo state, not timeline scans or a second Goal-owned cache. Do not add per-turn refreshes. Establish actual fixture delivery and cold idle hydration, Goal status changes, both controls independently, session navigation, and non-Goal regression. Record a production performance baseline and comparison per packages/app/AGENTS.md before modifying session controller/page code. Existing session-todo-dock-navigation.spec.ts is a standalone behavioral witness.

## Worker-context review (in progress, not accepted)

Worker created shared nonprivileged host-owned session.todo provenance and SessionTodoProjection. Supervisor directed against system prompt/epoch injection. Review identified read failure silently retaining stale current state, empty state after compaction with reset effective history, and bounded partial list interacting with whole-list todowrite replacement; corrections/verification requested. Partial plan must not authorize dropping unseen items; use native read seam if necessary. No new Goal task store. No commits, deployment, or live DB changes.
