# OpenFork performance swarm: verified Nov 23 recovery checkpoint

Swarm ID: swr_k_251591a4763e521ae94038d44a1ced0b6507333b. Shared dirty repo: /webstormprojects/opencode. 18 DeepSeek V4.1 Flash MAX managed peers and 23 tasks. Installed Electron/live DB remain untouched. See the latency swarm contract in this directory.

## Independent executed regression gates

- Core compression/decompression: 43 passed, 245 assertions.
- OXP admission/recorder and benchmark stats: 40 passed, 316 assertions. Cross-process writer negative case: 13/24 unavailable, p95 6084.8 ms; therefore P0 history admission is NOT solved.
- Exact V1 turn waiter: 14 passed, 180 assertions; concurrent second-process DB bootstrap under held BEGIN IMMEDIATE fails closed at approximately 17 seconds.
- Frontend startup hydration: 10 passed, 74 assertions (three formerly failing cases now green).
- Core and App typechecks exit 0; OpenFork typecheck has the known pre-existing src/session/prompt.ts:3326 TS2719 only.
- These are disposable source-fixture tests, not matched installed-Electron improvements.

## Native task reconciliation

Accepted five reviewed tasks with exact current lease generation: compression, decompression, runtime harness, exact-turn waiter, and OXP activity A+B. OXP C1 remains separate and OPEN.

Three original tasks (ACP usage, InstanceStore leases, child tail) were labeled working but latest runs had status admitted without startedAt. Permission queues were empty and recover.effects had no unresolved external effects. Native member.stop revoked/superseded each never-started run; verified return to ready; native member.resume re-bound the same original DeepSeek MAX agent under a fresh Session suffix _3. Verified real running TaskRun at lease generation 7 for all three. Safe-boundary technical steering sent to fresh sessions. Never manufacture task.settle on admitted-only runs or stop genuinely running workers just to change labels.

## New release-gated work

- C1 P0 history admission: swt_b_77405ddc5960d9e62918f7965c984eae8fefe588. Mandatory durable identity before dispatch, bounded FIFO/backfill only with count+bytes, 1/3/6 and cross-process crash/overflow proof; no timeout inflation or ambiguous replay.
- P0 production ACP Tier-2 directory HTTP integration: swt_b_6ddec49fc963fd484c4c87926d2c4865ceed1af7. Requires ACP usage owner handoff for src/acp/service.ts.
- P1 agent catalog config-mutation invalidation and shared scoped map: swt_b_726ab8c2b6e0a9d9e473543d172f96c48bb601b0.
- Final release gate swt_b_5cc50b00f16d5827cbb4b79cafd80e2a822b8bda has six require_terminal predecessors including all three follow-ups. Task terminal does not imply PASS.

## Outstanding correctness and performance

ACP usage still hydrates full sdk.session.messages on each update (20k-message baseline 1.75–2.12s). SessionTable.cost/tokens is producer-owned by V1 step-finish Part deltas, but must be proved exact across update/removal/revert/compaction/legacy OPCL before using it as a replacement. Instance leases cannot evict without all HTTP/SSE, Session, ACP, OXP/OFXP, schedule, watcher and background owner lifetime proof. Child-tail still has full-history scan pending source patch.

OXP still emits OXP_ACTIVITY_TIMEOUT and OXP_HISTORY_UNAVAILABLE under concurrent loads. Mutation-response uncertainty requires durable status re-read before any retry. External-directory prompts are reject-only; use approved repo-local Git-ignored node_modules/.cache/openfork-performance/<peer> scratch. No installed app restarts, live DB mutations, repository reset, or fake peer approvals.
