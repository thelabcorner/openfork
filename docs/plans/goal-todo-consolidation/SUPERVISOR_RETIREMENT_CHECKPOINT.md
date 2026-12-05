# Independent legacy contract retirement checkpoint — 2026-11-30

## Historical preservation

Physical goal_step records are kept as historical storage; no automatic migration into native Todo lists, no row rewriting or fan-out. Active Goal.Detail and Core service no longer expose mutable steps. Historical evidence stepID and step_updated audit records remain readable. New evidence may attach directly to the objective without requiring a criterion; forged host-owned auditor_verification remains prohibited.

- New test packages/core/test/goal/legacy-step-archive.test.ts seeds old assigned and unassigned rows, evidence and audit history, multiple focused Sessions with existing independent native plans. Actual draft update, active amendment and cancellation leave all archived rows/IDs and native plans unchanged. Verifies absence of step service methods and active detail.steps.
- From packages/core: bun test test/goal/legacy-step-archive.test.ts test/goal/todo-lifecycle-isolation.test.ts — 3 pass, 0 fail, 46 assertions, exit 0 (proc_5ad0052201794359b4d0e35e1d71df01).

## HTTP and OXP

- New actual HttpApi regression packages/opencode/test/server/httpapi-goal-step-retirement.test.ts, seeded historical row in isolated DB. Former literal PATCH URL is unavailable, no revision or row change, explicit retired stepID evidence rejected with 400, whole-objective evidence accepted.
- From packages/opencode: bun test test/server/httpapi-goal-step-retirement.test.ts test/server/httpapi-goal-dispatch.test.ts — 2 pass, 0 fail, 24 assertions, exit 0 (proc_69d00fa3264a4299af73090f33298ba9).
- Added actual Modern MCP server dispatcher regression to test/oxp/server.test.ts, and explicit live schema assertions to test/oxp/transport-manifest.test.ts. Six retired forms (claim, release, step status progress, step-linked evidence, create steps, update steps) rejected before Session control; legal objective evidence reaches expected nonexistent Session failure. Native todo_get/set still advertised.
- Initial run failed closed because executable schema no longer matched stale generated manifest; explicit parity and retired-field tests also failed. Regenerated using canonical bun packages/opencode/script/generate-oxp-transport-manifest.ts from repo root (proc_2592b6bbbdef46d7bbd15de6a5cc0282), 15 tools, fingerprint f61b5e94d8837ffcb85de66ae4a2a1708ee5eca12de6554c445c5371cf72f556. Generator reflects all current source owners, including unrelated concurrent source changes; no manual edits to generated file or unrelated source.
- From packages/opencode: bun test test/oxp/server.test.ts test/oxp/transport-manifest.test.ts -t "rejects retired Goal step inputs|advertises only native Session Todo planning|reproduces every real direct-tool schema" — 3 pass, 0 fail, 32 assertions, exit 0 (proc_1219d184491e4ad7896494aa6db6983a).
- Broader regression: bun test test/oxp/session.test.ts test/oxp/transport-manifest.test.ts test/oxp/transport-protocol.test.ts test/session/todo-shared-repository-parity.test.ts test/tool/goal.test.ts — 32 pass, 0 fail, 374 assertions, exit 0 (proc_cdbd2c50da2648adb6ba08939b2c17c5). Includes native Session authorization, modern/legacy MCP discovery, native Todo adapter parity, and objective-only model tool.

## Open

SDK/OpenAPI generated types still advertise removed step endpoint as of last inspection. Worker owns canonical generation and residual source/test cleanup, then final documentation and regression runs. No full release acceptance yet: interrupted audit recovery discrepancies, standalone Todo navigation fixture and performance benchmark remain unverified or unresolved (see SUPERVISOR_PROVIDER_CHECKPOINT.md). No live DB, production service, installer, commit/push/deployment changes. Do not interpret generated transport parity as verification of deployed native tunnel or all unrelated concurrent source changes.

## Follow-up verification

- Tracked OpenAPI and generated V2 SDK now reflect retirement. Independent read-only process `proc_c1f12cff8cc14922b30f2eb03e4586ff` ran canonical `bun dev generate`, parsed both JSON documents, deep-compared all ten Goal-related paths and GoalDetail/GoalEvidence/GoalAuditEventType, and verified historical stepID remains only as historical evidence, no step route/step input/detail.steps, and criterionID is optional for new evidence. Exit 0. This is Goal-scoped comparison, not a claim of full-document parity.
- Standalone Todo navigation fixture corrected to use persistentEvents and strictBackendPort, removing the duplicate sessionStatus property. The pre-existing short-lived fixture allowed concurrent streams to consume the same queue; no additional application source change. Focused Chromium run: 1 pass, exit 0, 18.4s (`proc_fc3d8ea90c2441baa98726ad87e1eaa9`). This establishes corrected fixture behavior, not an exact prepatch production comparison.
- Combined browser regression from packages/app: `bunx --no-install playwright test e2e/regression/goal-composer-shelf.spec.ts e2e/regression/session-todo-dock-navigation.spec.ts --workers=1 --reporter=line` with isolated ports 31987/41987 and no server reuse: 4 passed, exit 0, 34.0s (`proc_c4b70242e7e84231a90e9f44f277e1a7`).
- Interrupted audit recovery has been corrected and independently verified; see updated SUPERVISOR_PROVIDER_CHECKPOINT.md. Remaining limitations: no valid production benchmark before/after measurements; full release/typecheck/architecture ledger closure still require verification. No installer/deployment or live DB change.
