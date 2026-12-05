# OpenFork backend performance: native peer-to-peer implementation contract

**Created:** 2026-11-22, under OpenFork native Swarm coordination.
**Repository:** `/webstormprojects/opencode`. This is a **dirty, shared,
multi-agent worktree**. The connected installed Electron/OXP sidecar and live
databases are not disposable test fixtures.

## Purpose and source of truth

Remove verified superlinear or redundant work at its **authoritative producer**.
Measure twice, cut once: reproduce the real trigger, record baseline and
counterexample, design the correct ownership boundary, implement the minimum
complete source-level repair, run negative and integration tests, compare
before/after, and obtain a peer review. Don't optimize the wrong layer.

Mandatory reads before any implementation:

- `AGENTS.md`; nearest package/subtree `AGENTS.md`; `FORK.md`
- `docs/map/README.md`, `docs/map/architecture.md`,
  `docs/map/v1-v2.md`, `docs/map/surfaces.md`
- `docs/handoff/ARCHITECTURE-OWNERSHIP-PLAYBOOK.md`
- `docs/perf/openfork-hot-path-inventory-2026-11-22.md`
- `docs/perf/openfork-backend-latency-shared-index-execplan-2026-11-21.md`
- `docs/architecture/tool-surface-parity.md` where tools/surfaces change
- `docs/perf/external-node-sidecar-32g-2026-11-22.md` where NodeService,
  sidecar/IPC, runtime or heap assumptions are relevant

## Hard invariants (not negotiable)

1. **V1 production execution first, new-layout UI allowed.** Do not quietly
   migrate a hot path to current/V2 persistence or provider transport. Preserve
   real Session/Message/Part identity, exact parent/turn provenance, event
   sequence, commit visibility, OPCL/ChunkDB and cross-process authority.
2. **Shared DB and process ownership:** never restart or install/rebuild over
   the active Electron/OXP service; never write/compact/checkpoint/vacuum/
    migrate/delete the user's live SQLite DB. All destructive, migration, codec
    and concurrency tests need disposable file-backed fixtures under an
    **approved, repository-local, Git-ignored scratch directory**, not the
    user's live DB and not an agent tool call to Windows TEMP.
3. **No repo-wide cleanup.** The checkout has unrelated concurrent edits.
   Never `git reset`, `git clean`, `git stash`, overwrite peer work, reformat
   entire files, or commit a shared dirty tree without explicit approval.
   Keep canonical LF/mixed existing EOL through repo edit paths.
4. **Ownership:** fact → producer/event/table → domain service/lifetime →
   read projection → middleware/transport → consumer. A semaphore, retry,
   debounce, infinite cache, larger heap, partial transcript, extra
   per-session polling loop or arbitrary time limit is not a substitute for
   eliminating redundant work. Indexing needs complete legacy/backfill
   semantics and authoritative event-based invalidation.
5. **Safety and performance:** prove non-regression in permission/auth, model
   selection/Go upstream request semantics, streamed completion, cancellation,
   retry, unknown outcome and teardown. Use bounded cardinality **and bytes**,
   measured p50/p95/p99, memory/GC/loop and native SQL-vs-delivery timing.
   Preserve zero-run-time-instance metadata access and no unbounded event
   listeners/subscription fanout.
6. **Scope lock:** each managed peer owns only its assigned files and tests;
   acquire a native Swarm claim for a file/lane before editing when available.
   Cross-owner files require a direct `message.send` request and an explicit
   release/hand-off. Discover the live claim contract, don't fabricate it.
7. **Peer-to-peer review:** each implementer sends a concrete proposed design
   to one different named peer **before** applying a risky cross-layer change;
   receives challenge or an acknowledged no-objection. After changes, send
   a **finding/handoff** with touched files, measured before/after,
   test commands/results and risks. Every peer actively checks its inbox and
   answers `replyExpected=true` requests with a correlated `responseTo`.
   Don't merely publish an unread report or rely exclusively on coordinator.
8. **Honest status:** distinguish measured, modeled, source-supported,
   independently rerun, and installed-Electron verified. A green synthetic
   benchmark does not certify end-to-end latency or production deployment.
   If an invariant cannot be proved, stop the hazardous mutation and send a
   blocker with a concrete fixture/experiment.
9. **Peer review before settlement:** publish deliverable with evidence, send
   a review request to a peer and revise on objections. Only accept a task when
   its specific tests and absence of conflicting edits are independently
   established; unknown is not passed.

## Workspace-bound scratch and permission policy

All managed agents' existing Swarm permission boundaries already allow
ordinary read, execute, and write *inside approved roots* and deny network
expansion. A generic "auto-accept everything" does not enlarge the OXP
root authority, and **external_directory is reject-only** through the
supervised OXP connector. Do not repeatedly request access to
`C:\Users\...\AppData\Local\Temp`, Downloads, or other host paths using
agent file/command tools while bound to `/webstormprojects`.

Use
`/webstormprojects/opencode/node_modules/.cache/openfork-performance/<peer>/`
for explicitly authored scratch benchmarks, report JSON/JSONL, generated
config, and disposable SQLite WAL files. This location is inside the approved
root and ignored by the repository's `node_modules` rule. Create unique
peer-specific directories, avoid changing existing dependency files, and
clean only **your own** scratch artifacts when no active test needs them.
Use repository-relative paths in subsequent read/process calls. A test
framework's internal temporary work is distinct from an agent-authored
tool call that directly reads or writes an out-of-root path.

If a permission request is rejected, **inspect its exact tool path**, do
not reissue it using `reply=always` or an unapproved root, relocate the
intent to approved scratch, and resume the same task with evidence. Do not
confuse a Swarm task in `review_pending`, a Session marked `active`, or
an `unsettled` worker run with a pending permission: those are independent
states requiring durable lease/review recovery, never blanket approval.

## Roster, responsibility, and write boundaries

| Peer | Owns | Critical cross-peer challenge |
|---|---|---|
| acp-usage | V1 producer-backed exact usage/cost metadata, ACP adapter(s), corresponding tests. Coordinates a narrow contract for projector/session files | shell-index, acceptance-auditor |
| summary-turn | `packages/opencode/src/session/summary.ts` and snapshot/turn tests; no unbounded first-step historical scan | child-tail, acp-usage |
| compression | `packages/core/src/database/compress-pool* ` and focused Core tests; preserve exact codecs | decompression, runtime-harness |
| decompression | `packages/core/src/database/decompress-pool* ` and focused Core tests | compression, runtime-harness |
| instance-lease | `packages/opencode/src/project/instance-store*`, `effect/instance-state*`, ownership tests; no eviction without full lease graph | runtime-harness, integration-auditor |
| agent-catalog | `packages/core/src/agent/catalog.ts`, agent catalog HTTP handler/tests; picker payload/latency | startup-hydration, integration-auditor |
| child-tail | `packages/opencode/src/session/subagent-delegation.ts`, child tail equivalence tests | summary-turn, prompt-tails |
| runtime-harness | `docs/perf/` new benchmark scripts, disposable replay/sidecar load tests, no current production DB; measurement report | compression, decompression, instance-lease |
| shell-index | `packages/core/src/session/projector.ts` and owned SQL/projection tests, **after acp-usage** releases overlapping projector changes | acp-usage, integration-auditor |
| renderer-cache | `packages/app/src/context/server-session.ts`, renderer cache tests; no changes to source backend | startup-hydration, integration-auditor |
| startup-hydration | `packages/app/src/context/layout.tsx`, `server-sync.tsx` startup tests and ownership; no server-session edits | renderer-cache, agent-catalog |
| prompt-tails | `packages/opencode/src/tool/plan.ts`, explicit summarize HTTP handler, exact latest-worker-turn tests | child-tail, summary-turn |
| exact-waiter | isolated cross-process EventV2/turn waiter test fixture, `packages/opencode/src/oxp/session-turn-completion*` tests; **no algorithm replacement absent failure** | runtime-harness, integration-auditor |
| acceptance-auditor | read-only provenance, cost/revert/compaction, assistant-closure adversarial review of ACP+summary | acp-usage, summary-turn |
| storage-auditor | read-only adversarial review of compression/decompression, SQLite single writer, memory/fallback behavior | compression, decompression |
| integration-auditor | read-only integration/surface/lifecycle reviewer of all changes, performance closure audit | all owners |
| oxp-admission | `packages/opencode/src/oxp/activity-recorder.ts`, core `oxp-activity/activity.ts`, focused disposable SQLite and OXP admission tests; **no identity bypass** | runtime-harness, exact-waiter, integration-auditor |
| acp-directory | P0 Tier-2 ACP directory snapshot and project-switch startup test seam; `src/acp/directory.ts` and new owner modules; `src/acp/service.ts` only after acp-usage releases edit claim | acp-usage, agent-catalog, startup-hydration, integration-auditor |

The native Swarm started with 16 implementation/review peers and expanded to
18 on independent P0 findings. The original all-peer audit is followed by a
second final gate that explicitly waits for the OXP-admission and ACP-directory
peers as well. A task in `review_pending` whose worker run is marked
`unsettled` is **not a completed deliverable**. The reviewer must require
changes and retry with the exact lease generation; do not accept it as a
shortcut around tests.

The native Swarm task DAG may gate some work pending another owner's files or
test evidence. A roster member's existence is **not** proof that its execution
has started. Named `swarm_member` peer mail, `blackboard` CAS, deliverables,
task lease generation, and per-file claims are the durable coordination
primitives. Avoid direct untracked peer-to-peer editing of one another's files.

## Minimum deliverable per implemented path

Record: **trigger and real call graph**, cost dimensions (messages, Parts,
bytes, sessions, directories, listeners), baseline with exact test command,
rejected alternatives, existing producer authority, change scope/paths,
adversarial tests with rejection cases, post-change measurements, package
typechecks, `git diff --check`, cross-surface consequences, remaining
unverified end-to-end gates, and name of independent reviewing peer.

If native multi-process fixture is unavailable, finish durable tests/docs and
state that gap rather than claiming the installed 4 GiB/32 GiB sidecar is
repaired. Preservation of live user work outranks throughput.