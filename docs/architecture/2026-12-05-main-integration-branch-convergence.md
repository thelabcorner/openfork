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

### Post-ACP graph re-evaluation

After the real two-parent ACP merge, patch equivalence against the **updated
main candidate** falls to **23 unique non-equivalent commits** in
`integration/all-local-worktrees-20261007` (43 before ACP integration),
and **24** in `consolidation/openfork-clean-frontier-20261014`
(44 before). Most are shared across those two archival branches, so summing
their counts would double-count the same change. These are historical patch
identities, not proof that today's runtime is missing the behavior.

Read-only source review of remaining substantive donors identified:

- `8c60725587`: old session-running/config/provider mutation safeguards
  touch 27 files, including the V1 provider and fork-credential authorities.
  The primary owner has newer uncommitted changes in overlapping files; an
  October bulk cherry-pick would overwrite current credential precedence.
- `e81cb38e47`: evidence-based edit/patch/write path repair adds a new
  549-line `mutation-path.ts` and rewires V1 file mutations. No equivalent
  file exists in the current clean or primary tree. **Genuine candidate** for
  a separately tested semantic backport after preserving current stale-content
  and authorization safeguards; do not silently introduce automatic path
  guesses by merging the entire old tree.
- `0f83b8d3c9`: search omission/recency certification changes Core
  search, with different live indexing and exclusion contracts today.
  Investigate against the current search owner before transplant.
- `849ff3991e`, `9f94bef215`: session-scoped MCP catalog
  pinning, config revision and physical-transport retirement. The current
  integration already includes generation-fenced native and isolated OXP MCP
  list-change revocation and on-demand reconnection; transplant only a
  reproducible remaining authority gap, not a competing second lifecycle.
- `2d8e828671`: old T3 Code Windows alias/external-server fallback.
  May be useful but is **not** a reason to switch the fork's primary V1
  runtime, alter ACP ownership, or enable hosted T-series tenants.

Accordingly, **the historical donor branches are preserved for selective
review, not recorded as fully merged or declared equivalent wholesale**.
Merge feasibility was measured (46–209 textual conflicts depending on donor);
individual omitted capabilities are tracked as candidates rather than hidden
behind an artificial Git ancestry merge.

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

## Second-stage primary overlay: tested, not an owner-approved main commit

This section records an **additional, non-mutating reconciliation of the
original main owner checkout** after the ACP history merge. It does not
supersede the owner-freeze requirement above.

- Independent disposable worktree:
  `../opencode-primary-overlay-20261205`,
  branch `reconcile/primary-dirty-overlay-20261205`, based on
  `03be057e4c`. This is deliberately **not** the checked-out `main`.
- Captured original main's tracked binary patch into a temporary file of
  ~7.2 MB (SHA-256
  `D6CFD7B87224F77C1569DC7AF1057FAC4C0446B233A20F2A2C9702142BC867A4`)
  and separately inventoried **871 untracked paths**. The inventory includes
  ~150 Desktop build/artifact entries, substantial architecture/performance
  documents and active source/test additions. This is a _point-in-time_
  observation; never claim a frozen or atomic source revision.
- The ACP-inclusive read-only three-way rehearsal reported **750 clean
  tracked applications and 10 conflicts**. The tenth is
  `docs/map/surfaces.md` (ACP+OXP ownership map). All ten were resolved
  **only in the disposable overlay** by preserving both intended product
  semantics; the index has no unmerged paths. The overlay does not alter
  `main` or its current untracked files.
- Copied **553 source/test/config paths** from that untracked inventory
  (~5.39 MB) into the disposable overlay without overwriting existing files.
  Also copied the missing imported `packages/opencode/src/tool/docker.txt`.
  The other **317** untracked entries were deliberately _not_ assumed
  suitable for source overlay, nor deleted. A final owner-approved
  commit must still account for the complete primary working state.
- Conflict resolution preserved primary V1 compaction checkpoint
  compare-and-swap, pending/background promotion semantics and older
  direct subagent-handle retention; required `CompactionSubagents` witness
  is added to the accepted checkpoint instead of racing marker commit.
  The Session prompt union retains both host principal/Task denials and
  primary mention/delegation tests. History scan retains the worker-owned
  leased workload and 30s admission. OpenAI LLM economics retains both
  hosted usage/cost evidence and rejects duplicate schema fields.
- OpenCode Go uses current `/inference/go/v1/usage` and Console's dedicated
  organization status route, with strict finite 0–100% meter validation,
  malformed-response rejection, cached stale-last-good and account
  provenance. Stale legacy endpoint and percent-clamping assertions were
  updated in the **overlay only**.
- The primary overlay exposed three non-conflicting App regressions. We
  removed raw server `capacityReason` codes from translated inspector copy,
  retained provenance marking for assumed cache-read pricing, and changed the
  older DeepSeek pricing test to supply explicit catalog-decoded peak/off-peak
  rows instead of inventing such rows from a model name.
- The migration registry's existing canonical/alternate SHA-256 digests are
  unchanged. Two old FTS migrations have historical canonical hashes not
  equal to a naive conversion of their current LF files to CRLF; the overlay
  acceptance test now verifies actual checked-out source bytes against the
  already-authorized digest pair. It does **not** bless unknown source
  mutations or rewrite durable journal identity.
- Native OXP capability prose was too long for its compact discovery
  contract after the primary overlay (Read, Find and Process). The overlay
  shortens those descriptions, preserves key permissions and opaque process
  semantics, and regenerates/verifies the **15-tool** transport manifest.

### Second-stage verification receipt

- `bun install --frozen-lockfile` in the overlay: exit 0, 1,637 packages.
- Full 23-package workspace typecheck: **23/23 successful, exit 0** after
  combined fixes (22 cached/1 executed in final pass).
- Canonical App unit: **2,918 pass / 0 fail / 1 skip**, 169,100 assertions,
  347 test files. Canonical App browser: **26 pass / 0 fail**,
  68,363 assertions. Both use the app's required Solid/Browser runner.
- Compaction direct child-handle checkpoint: **1 pass / 16 assertions**;
  delegated-worker/Task/prompt admission: **5 pass / 40 assertions**;
  app timeline reactive equivalence/delegation: **5 pass / 55 assertions**.
- LLM OpenAI chat/responses and billing witness: **115 pass / 209 assertions**;
  Go official-cache and quota-provider adapter: **63 pass / 316
  assertions**; Core event/compaction writer: **9 pass / 35 assertions**;
  App inspector and pricing tests: **33 pass / 22,117 assertions**.
- Core generated migration source-digest acceptance: **1 pass / 0 fail**,
  with no migration registry hashes changed.
- OXP targeted canonical capability descriptions and discovery: **6 pass /
  269 assertions**; the newly generated 15-tool manifest passes its own
  `--check` check. The **full selected 8-gate OXP verifier then exited 0**
  independently on the complete primary overlay: generated manifest,
  transport-only boundary, Core context footprint, broker/native parity,
  batch/fanout/real MCP, WAL outage and mutation safety, native project-tool
  execution, and App context occupancy. The project-tool suite itself
  reported 19 pass / 116 assertions and App context occupancy reported
  10 pass / 12 assertions. This final verdict was executed, not inferred
  from the focused discovery tests.

**Promotion boundary**: The original `main` checkout is active, large and
dirty, so advancing that branch by force, stashing it, or committing all
primary-owner modifications on their behalf would risk unrelated work.
Keep the clean committed merge candidate `merge/main-integrations-20261205`
available. Freeze/commit the owner-approved primary source and untracked
manifest before building a final main promotion candidate from this
overlay's verified union. No remote push, installed Electron acceptance,
signed installer, live provider credential proof, or original main-ref
change is claimed by this receipt.

## Subsequent October donor B14: native MCP replacement continuity

Historical donor `e5d14541cf` contained a useful failure mode not previously
covered: a failed replacement attempt could retire an already healthy native
MCP client even when the remote tool server and credentials were unchanged.
Cherry-picking the 2026-10-07 file wholesale would have overwritten today's
native lease owner, fail-closed `tools/list_changed` revocation, OXP catalog
isolation and reconnect gates. Instead the integration candidate contains a
selective adaptation with four live protocol negatives/positives:

- An active client is retained only when a **failed** forced replacement has
  the **exact same SHA-256 configuration digest** as the configuration that
  established the connected generation. This binds endpoint, headers,
  credentials, command and transport options together. No raw credentials
  are copied into a retained label or public catalog.
- Different URL or rotated credentials on the **same URL** revoke the old
  client and cached tools on replacement failure. An explicit disabled
  configuration revokes too; `needs_auth` and a failed tool-list revocation
  are not treated as successful authorization. Even the normal non-forced
  fast path rechecks config identity before reusing an existing connection.
- Digest state is cleared on client close, transport close and service
  disposal. The OXP-only MCP client/catalog remains separately owned.
- A failed replacement is a pre-dispatch outcome, not permission to replay
  a tool call whose remote completion may be unknown.

Commits: `7d47100a48` (the guarded behavior) and `bc7e029cfc` (restoration
of untouched file formatting plus same-URL credential-rotation regression).
This is **not** a fake merge of the obsolete October branch or a rewrite
of its history. Relative to the prior product tree, the effective native
MCP delta is 39 additions / 6 deletions, plus 70+ focused test lines.

**Executed verification:** the complete native/OXP MCP suite on the clean
merge candidate passed **121 tests / 0 failures / 373 assertions** across
14 files. Root workspace typecheck passed **23/23**. The exact two-file
source/test backport was also applied with `git apply --3way` to the
isolated `reconcile/primary-dirty-overlay-20261205` working tree:
**both files applied cleanly, with zero additional merge conflicts**.
The combined primary-overlay tree independently repeated **121/0/373 MCP**
and **23/23 workspace typechecks**.

The primary checkout still holds uncommitted and untracked concurrent work.
These passing checks authorize the **merge candidate's code**, not a forced
`main` ref update, unreviewed hosted features or live installed-app rollout.
