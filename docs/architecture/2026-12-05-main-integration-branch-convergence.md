# Main integration-branch convergence — 2026-12-05

## Objective and non-destructive boundary

Merge useful, owned OpenFork integration histories into a tested, current-main
candidate without losing the primary checkout's concurrent uncommitted work or
silently shipping obsolete/hosted experiments. This is a product convergence
exercise, not a mandate to replay every historical branch's obsolete file
content into the current tree.

- Committed production `main` started at `9fe569c0a7` and remained checked
  out in `../opencode` with hundreds of tracked edits and untracked additions.
  The primary owner's working files were **never** reset, stashed, cleaned,
  force-checked-out, overwritten, or committed on their behalf.
- Clean primary-merge candidate:
  `../opencode-main-integration-20261205`,
  `merge/main-integrations-20261205`; real two-parent non-fast-forward
  merge `d257e04a57` of
  `integration/v2.4.5-selective-20261205` into committed main.
- Selective integration tip `ff936d45db` itself already descends from
  `merge/v1196-main-convergence-20261127` (`828b9af9b2`) and
  `integration/upstream-v1.19.6-20261127` (`ce3b1edc23`).
  Merging these a second time adds no commits.
- Experimental **ACP-only** sibling candidate:
  `../opencode-acp-integration-20261205`,
  `merge/legacy-acp-reconciliation-20261205`. A real merge from
  `integration/safe-local-acp-20261007` reconciled two manual paths:
  `packages/desktop/package.json` (union legacy ACP artifact commands with
  modern installers), and
  `packages/opencode/src/server/routes/instance/httpapi/handlers/session-control.ts`
  (retain modern V1 authorization/directory hint guards and original comments).
  This is separate from primary main until validation and explicit promotion.

## Integration branch inventory

Branch differences below are **relative to the current V2.4.5 selective
integration or main-merge candidate**, not arbitrary differences from old
October release tags. The archived branches have different ancestry; Git
merge-tree conflicts are necessary but not sufficient evidence of unsafe
semantics, and patch-equivalence does not prove content identity.

| Branch / family                                                               | Graph and merge evidence                                                                | Treatment                                                                                                          |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `integration/upstream-v1.19.6-20261127`                                       | Ancestor of selective integration; 0 unique commits                                     | Already merged through the current path                                                                            |
| `merge/v1196-main-convergence-20261127`                                       | Ancestor of selective integration; 0 unique commits                                     | Already merged                                                                                                     |
| `integration/v2.4.5-selective-20261205`                                       | 89 commits after original main; clean after B13                                         | Real merge into `merge/main-integrations-20261205` at `d257e04a57`                                                 |
| `integration/safe-local-acp-20261007`                                         | 20 non-equivalent non-merge patches; 2 textual merge conflicts                          | Reconciled in isolated candidate, verification below                                                               |
| `integration/all-local-worktrees-20261007`                                    | 43 unique patch IDs, 46 merge-tree conflicts, including Chrome/browser and search files | Preserve donor branch; inspect individual semantic fixes only after active primary owner state is accounted for    |
| `integration/local-acp-runtime-cert-20261005`                                 | 71 unique patch IDs, 77 merge-tree conflicts                                            | Older overlapping ACP/hosted work; do not transplant wholesale onto the newer ACP candidate                        |
| `consolidation/openfork-clean-frontier-20261014`                              | 44 unique patch IDs, 51 merge-tree conflicts                                            | Old aggregate overlay; selectively review against current V1 product, do not overwrite current guards              |
| `review/semantic-commit-series-20261016`                                      | All 52 commits patch-equivalent to current, yet 209 textual merge conflicts             | Already carried semantically; no destructive historical content replay                                             |
| `integration/settings-route-router`                                           | 2,286 unique patch IDs, 14 equivalent, ~2,300 divergent commits                         | Entirely different old router family; requires separate architecture review, not product main auto-merge           |
| `integration/hosted-*` and hosted multi-tenant branches                       | Archived T-series/DR-series hosted development, distinct product/runtime ownership      | **Explicit hosted cloud multi-tenant hold** in the current architecture; do not turn it on by merging old branches |
| Older `integration/upstream-v1.18.*`, `integration/upstream-v1.19.5-20261106` | Historical donors; v1.19.5 already committed in main and the active path is v1.19.6     | No downgrade or reintroduction of retired upstream packages                                                        |

This is an integration inventory, not an instruction to delete archived branches,
rewrite their history, or record sham `-s ours` merge commits just to silence
the list.

## ACP reconciliation and safety decisions

- New, fork-owned KEEP packages:
  `packages/electron-runtime` (standalone host/runtime lifecycle)
  and `packages/embedded-runtime-artifact` (manifest, checksums,
  platform/arch and fail-closed verification). Both are registered in
  `keep-manifest.json` and `FORK.md` to survive future fork prunes.
- ACP stdio framing/connection and Core host event-stream client remain owned by
  their original domain packages. The orphaned
  `packages/desktop/src/main/host-channel/**` protocol was explicitly
  **DO NOT INTEGRATE** in its donor's ACP README; remove its files from the
  merged candidate while retaining the original branch/commit for audit.
- Embedded foreign-host packaging can change the actual Electron installer,
  so `OPENFORK_EMBEDDED_RUNTIME_PACKAGING=1` is required for beta/prod
  `beforePack` and `extraResources`. Default and dev releases preserve
  their existing artifact footprints. Six child-process configuration
  acceptance cases cover all three channels with opt-in off and on.
- This does **not** claim a real installed Electron host, active ACP SDK
  transport, signed runtime or PresGen external-host operation. No automatic
  ACP/host-channel tool authority is granted through a source merge.

Verification on the isolated ACP candidate:

- `bun install --frozen-lockfile`: exit 0, 1,637 packages installed.
- Workspace `bun run typecheck`: **23/23** successful (including the two
  new packages).
- `packages/electron-runtime`: **172 pass / 0 fail / 447 assertions**.
- `packages/embedded-runtime-artifact`: **90 pass / 0 fail / 176 assertions**.
- Desktop ACP connection and stdio/normalization: **99 pass / 0 fail /
  269 assertions**. The rejected host-channel donor separately passed
  44 tests before final removal; those tests are **not** claimed as a shipped
  feature.
- Core event stream: **32 pass / 0 fail / 72 assertions**.
- Desktop packaging scripts: **100 pass / 0 fail / 400 assertions**, with
  opt-in six-case regression explicitly **6 pass / 0 fail / 18 assertions**.
- `bun run fork:prune`: exit 0, no DROP paths resurrected.
- Selected OXP release parity, canonical App and installed-Desktop gates must
  be recorded separately; typecheck and isolated unit suites do not replace them.

## Primary working-tree reconciliation remains separate

The main owner's working tree was already extensively dirty before this task.
The read-only B12 three-way rehearsal applied 749 of 759 tracked paths cleanly
with nine conflicts; it explicitly **excluded 871 untracked files**. Those
numbers are a past snapshot, not a claim of today's immutable baseline.

Nine known conflict paths:

1. `packages/app/src/hooks/use-workbuddy-usage.test.ts`
2. `packages/app/test-browser/timeline-projection-per-turn.test.ts`
3. `packages/core/test/session-runner-tool-events.test.ts`
4. `packages/opencode/src/fork/usage-cache.ts`
5. `packages/opencode/src/session/compaction.ts`
6. `packages/opencode/src/session/llm/ai-sdk.ts`
7. `packages/opencode/src/session/message-v2.ts`
8. `packages/opencode/src/session/session.ts`
9. `packages/opencode/test/session/prompt.test.ts`

An owner-approved frozen baseline plus inventory of the untracked runtime
source/test additions is required before advancing the checked-out main ref.
Preserve the active checkout; use a new overlay worktree to rehearse conflicts,
then run Core, canonical App, OXP, Desktop and provider gates on the _actual_
combined tree. Do not force-update a checked-out dirty branch's ref: that can
leave its HEAD/index/working-tree relationship inconsistent and put untracked
files at risk.
