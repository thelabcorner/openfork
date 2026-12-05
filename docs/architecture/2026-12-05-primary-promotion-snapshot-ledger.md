# OpenFork primary-source promotion rehearsal — 2026-12-05

## Authority and scope

This ledger applies to the **isolated** worktree
`../opencode-primary-overlay-20261205`, branch
`reconcile/main-promotion-snapshot-20261205`. The initial base was the
committed ACP-inclusive merge `03be057e4c`. The checked-out
`../opencode` `main` branch was **not** reset, checked out, stashed,
restored, committed, rebased or force-updated.

The original primary checkout's current committed base is
`9fe569c0a7`. Its owner has continued concurrent edits. This is a
**point-in-time reconciliation**, not an assertion that all 874 untracked
paths belong in a product commit or that the primary checkout has stopped
changing.

## Captured source and preserved exceptions

- Captured and three-way reconciled the primary's tracked patch in the
  isolated worktree, with **762 tracked changed paths**, **zero unmerged
  index paths**, and verified combined acceptance gates before the new
  October MCP continuity backport.
- The first untracked-source pass copied **554** paths from primary into
  the overlay. Two of these are generated build files and intentionally
  remain excluded from the Git snapshot:
  `extensions/chrome/.build-tmp/sw.js` and
  `packages/out/preload/.openfork-build-modules.json`.
- A second, direct-file, SHA-256-verified copy examined **142** missing
  paths: **131 Markdown** documents, **5 JSON** investigation captures,
  **3 OXP TypeScript tests**, **2 CJS** test/bench helpers and the Chrome
  options HTML. **139** were retained for the source snapshot. The three
  additional P8.13-P8.15 OXP source-only tests were deliberately excluded:
  they exposed 8 failures in 11 tests and missing typed recorder APIs.
  They are unfinished private-ledger authorization work, not authorized
  transport/runtime behavior. Their originals remain in the active primary
  checkout. Do not loosen the tests or silently certify them as shipped.
- Five temporary Core diagnostic probes and two Desktop smoke-output JSON
  files were also excluded. Each original/copy SHA-256 was verified before
  removing only the isolated copy; the two other generated build artifacts
  named above were likewise verified and excluded. The **12 original
  primary files are all still present**, and the isolated overlay has
  **zero unstaged untracked files** after these exclusions.
- Remaining primary-only untracked paths include desktop distribution
  binaries (`.pak`, `.dll`, `.exe`, `.asar`), transient smoke output and
  anomalous top-level filenames. They remain intact on the original
  checkout and are not promoted as source. The source snapshot is not
  intended to make an installer from an untrusted collection of binaries.
- At the later tracked-file comparison, **630 of the 762** dirty primary
  paths were byte-for-byte identical to the overlay; **87** more differed
  only by CRLF/LF; **45** had material content differences. These 45
  include deliberately reconciled upstream conflicts and additional
  donor behavior. Do not call them automatically lost primary edits or
  blindly overwrite the tested merge versions; resolve each semantically
  before an owner-approved `main` promotion.

## Verification already run on this combined tree

- Full package workspace typecheck: **23/23 successful**, rerun on the
  completed source snapshot after excluding the three incomplete ledger
  tests. The temporary tree containing those tests failed on their
  nonexistent `mayMutate` recorder export; no missing security API was
  fabricated to satisfy those source-only expectations.
- Canonical App unit tests: **2,918 passed, 1 skipped, 0 failed**,
  rerun on the complete staged source snapshot.
- Canonical App browser suite: **26 passed, 0 failed**.
- Full MCP protocol tests, after the selective October same-authority
  replacement backport: **121 passed, 0 failed, 373 assertions**, rerun
  on the complete staged source snapshot.
- The source snapshot retains the owner's original formatting, including
  pre-existing whitespace warnings on 31 paths under a CR-at-EOL-aware
  `git diff --check`. Do not mechanically trim Markdown line breaks or
  rewrite template literals just to make this provisional WIP copy appear
  formatting-clean; review before final promotion.
- OXP canonical release verifier: **8/8** pass on the final merged
  source tree (recorded below).
- Session delegation, compaction checkpoints, LLM billing, Go quota,
  source migration digests and scoped tool permissions have separate
  focused receipts in
  `docs/architecture/2026-12-05-main-integration-branch-convergence.md`.

## Promotion boundary

This rehearsal makes a committed source candidate that can be verified
and compared without disturbing the active checkout. It is **not yet a
main commit**, a signed installer, a push, or proof that live installed
OpenFork behaves identically. Before any actual main promotion, require a
stable primary-owner source baseline, reconcile material file divergences,
verify all relevant gates on the final tree, and preserve every untracked
file independently of the Git commit.

## B15 completed two-parent integration and final acceptance

The clean, separately committed source checkpoint is `21d437fcd0`
(`chore(reconcile): checkpoint primary source overlay for main promotion`).
Git then merged `merge/main-integrations-20261205` at `5132068ee6`
into the isolated snapshot branch, producing the two-parent merge
`ca54eba272`. The merge was **automatic, conflict-free**, with only
`docs/architecture/2026-12-05-main-integration-branch-convergence.md`
added/updated at this last step. All code and tests were **unchanged**
between the preceding acceptance runs and this merge.

The acceptance runs on this combined source included:

| Gate | Executed result |
| --- | --- |
| Full workspace typecheck | 23/23 successful |
| Canonical App unit | 2,918 pass, 1 skip, 0 fail |
| Full native MCP protocol | 121 pass, 0 fail, 373 assertions |
| Canonical Solid-browser App | 26 pass, 0 fail, 68,363 assertions |
| Final OXP native release verifier | **8/8 passed, exit 0** |

The final OXP verifier checked generated manifest drift, transport-only
eager dependency boundaries, Core's browser-safe context footprint,
broker/native usage and shared-domain parity, bounded batch/fanout with
real MCP evidence, actual WAL/history outage and mutation safety
(5 passing tests), native project-tool behavior (19 passing tests) and
App context occupancy (10 passing tests).

This **does not** conclude that the currently checked-out primary `main`
source is stable or that every one of its untracked/generated artifacts is
a candidate for source control. Its original commit remained
`9fe569c0a7` at the final merge. There was **no update to that ref**,
no primary index or checkout mutation, no push and no installed-app
acceptance. Review the 45 materially different tracked paths and the
excluded incomplete P8 claim tests against a stable owner-approved
primary baseline before moving the checked-out branch.

## B16 tracked-path semantic audit and missing file-exchange safety correction

The independently re-read live primary HEAD was still `9fe569c0a7`, with
762 changed tracked paths: 630 byte-identical to the B15 candidate, 87
line-ending-only, and the same 45 material differences. This is a
point-in-time comparison, not an atomic snapshot or permission to promote
the concurrently edited primary tree. Expanded untracked inventory:
876 individual paths (Git's default directory-collapsed status showed
573 entries), 678 byte-identical to the candidate, 6 materially different
and 192 absent from the candidate.

### Semantic audit of the original 45 tracked divergences

| Area | Count | Observed disposition |
| --- | ---: | --- |
| Surface ownership map | 1 | Retain ACP opt-in/installed-acceptance boundary. |
| App tooltip/submit/Go quota/i18n/types | 5 | Retain translated tooltip instead of raw reason code, real encoder fixture and authoritative route/account projection. |
| Core title and tests | 4 | Retain explicit same-title rename fence, actual pre-authorized migration digests, and ordinary event-path witness. |
| LLM protocols, event schema and Anthropic test | 6 | Retain compatible unsigned GLM/DeepSeek reasoning, strict native Claude handling, terminal finish mappings and finite provider-billed USD. |
| Account/Go cache/provider and quota tests | 8 | Retain transactionally scoped Console org refresh, bearer+org cache isolation, canonical inference allowlist, V2 credential/variant isolation and opaque quota provenance. |
| OXP authority/file exchange/test/prose/generated manifest | 5 | Recover the three missing safety-related primary files below; retain prior deliberately compact manifest/prose and verified schema fingerprint. |
| Session/HTTP lifecycle and associated tests | 12 | Retain explicit human unarchive/Stop, protected worker route, same-title rename, checkpoint child-handle CAS, bounded image replay, HTTP mutation-origin guard and truthful lifecycle/replay tests; do not restore unsafe same-process owner stealing, heuristic truncation or unknown-finish automatic replays. |
| Code Mode/webfetch and tests | 4 | Retain scoped offline MCP discovery and native reconnect authority; no blanket persistent web approval. |

The 45 were inspected by path-level source/test diffs (not a blanket
copy or textual equality claim). Test-only divergences reflect the
combined runtime's assertions; this audit does not claim each old donor
branch is merged or every changed suite was independently rerun in B16.

**Genuine omission:** B15 lacked the primary's independent P8.13
*leaf* safety correction. The three primary paths
`packages/opencode/src/oxp/authority.ts`,
`packages/opencode/src/oxp/file-exchange.ts`, and
`packages/opencode/test/oxp/file-exchange.test.ts`
were copied only into the isolated promotion candidate, with matching
SHA-256 at copy time. Exact rootless LIST/GET metadata admission pins
the original connector and receive/send grant, revalidates before
egress, and never relaxes root authority for bytes/uploads. Structured
Effect.acquireUseRelease closes the native upload descriptor on failed
or cancelled POST, success and unknown outcome; close failure retains
ambiguous-result semantics rather than licensing a replay. Added
regressions prove root-bound byte operations, no send-to-receive
authority substitution during a metadata GET, and actual native
descriptor closure (fd=-1) after in-flight cancellation. These use
disposable files and mocked HTTP; no real OpenAI API operation occurred.

**Executed B16 checks:** first file-exchange suite 11/11, 42 assertions,
OpenCode typecheck exit 0; expanded authority+file-exchange suite
26/26, 126 assertions, OpenCode typecheck exit 0. The full suite contains
the initial subset; do not sum them as independent tests.

Canonical native OXP parity was independently rerun against the B16
corrected source: **8/8 gates passed, exit 0** (`proc_91c49dca3e1a4c2e9e7aafad8cea784e`).
The generated 15-tool manifest fingerprint remained
`8cbfde0f7ddcdc2c96b026667dc12324121b52f62abfa97e04707d373ed5a8f5`.
This is source/disposable-fixture evidence, not installed parity.

### Concurrent reliability source boundary

The 6 divergent untracked originals are the P8 reliability checkpoint
and LEDGER docs, ledger-claim-authority and private-ledger-recorder source,
and real-dispatch and claim-authority tests. The 192 primary-only files
include four P8/P6 claim/route-coverage tests and a new source-only
HTTP route coverage inventory helper, in addition to generated
distribution binaries, disposable probes, evidence and anomalous names.
The primary reliability checkpoint records newer P8.13-P8.15 and P6/R5
source-only proof; this is **not** evidence that the promotion
candidate contains those newer private-ledger APIs or that any installed
single-generation cutover is approved. The independent ledger remains
unactivated. Preserve these newer originals in the primary checkout;
do not copy partial claim machinery, reclassify unfinished tests,
mount an unbound HTTP history actor, or authorize a production migration.

No primary checkout, primary index or main ref change, no stash/reset,
no push and no installed-app restart. Promotion still needs an
owner-stable, complete source baseline and a final gate on the exact
merged tree. Do not advance the checked-out dirty branch behind its
owner's back.

## B17 selective October mutation-path backport (isolated source)

Historical donor `e81cb38e47` contains a genuine unresolved behavior: a model
may accidentally repeat the current project root in a relative edit, patch or
write path. This was reproduced **RED** on current B16 source: single-file
edit read a nonexistent doubly prefixed source, and native patch reported a
missing file even though the intended exact in-project file existed.

The donor's broad root-discovery implementation is **not** merged wholesale.
Current edit/write/patch already have newer canonical external-directory
permission checks, current CSM write admission, stale-content revalidation,
atomic rollback and byte-preserving line-ending contracts. Historical
recursive detection of neighboring project roots would introduce a second
source-selection authority and risk retargeting a sibling checkout.

Instead `reconcile/path-repair-selective-20261205` adds a constrained
`packages/opencode/src/tool/mutation-path.ts` helper, wired into the
existing **edit, patch and write** entrypoints. It strips only a proven
duplicated **active** project/directory prefix; it never enumerates sibling
repositories, rewrites an absolute path or guesses a missing destination.
The direct existing file or parent directory always wins. A correction
requires real existing source/parent evidence plus resolved physical
containment within the already-selected project. Multi-file paths are
checked together; a mixed direct-and-repaired source is refused. The
patch planner presents path ambiguity as an ordinary per-file conflict,
keeping `apply:false` and `if-clean` nonmutating while `apply:true` fails
atomically. Edit/write return an actionable error for unverified
duplicated prefixes. Repair metadata explicitly identifies the
original requested path and resolved in-project path.

**Executed source receipts:**

- Three original tool-level duplicated-path tests were introduced RED and
  then passed GREEN for edit, patch and write.
- Eight new focused resolver tests cover coordinated sources, mixed direct
  paths, explicit external absolute paths, no sibling search, unverified
  destination parents, already-present direct parents, ambiguous prefix
  candidates, traversal, and a real Windows directory-junction escape.
- A native patch regression proves the `apply:false` conflict plan,
  `if-clean` conflict result, and atomic refusal of forced apply without
  the direct source changing or an unwanted add being created.
- Final exact-source four-file tool suites: **115 passed, 0 failed, 347
  assertions**; OpenCode `bun run typecheck` exit **0**.
- New source/test files pass Prettier; changed tracked paths retain
  their original mixed line endings, and scoped `git diff --check` is clean.

This is a **selective semantic backport**, not an ancestry claim that the
entire October integration donor is now merged. It does not change the
installed host, native private ledger, P8 reliability authority, HTTP
original-history reader routing, user grants, untracked primary files or
the dirty checked-out `main` branch. Advance the isolated promotion branch
only after its own combined acceptance; real main promotion remains subject
to a stable owner source baseline and installed validation.

## B17 final isolated promotion and post-merge verification

The narrow active-project path-repair source/test/ledger checkpoint was
committed on `reconcile/path-repair-selective-20261205` at
`06fece9ac8c5e715d1d81b1a6dbc17ad0caa456e` after the final
115-test mutation-tool regression and 23/23 workspace typechecks.
The parent promotion branch then merged that checkpoint through the
ordinary two-parent Git merge
`92b58edbd9be330ec5c0097d7045882bf5569f5c`
(parents `8d99f76ec2` and `06fece9ac8`) with **no conflicts**.
`git diff --name-only 06fece9 HEAD` was empty: the merged source tree
was byte-identical to the locally validated selective backport.

**Exact merged-tree native OXP verifier:**
`bun packages/opencode/script/verify-oxp-native-parity.ts`
finished **exit 0, all 8/8 selected release gates passed** in
`proc_8603bcc04a7f4e55b680977cd6e4d704`. The eight were
generated transport manifest drift, eager transport import purity,
Core context occupancy, OXP broker/native parity, bounded batch/fanout
including real MCP, history-admission WAL outage and mutation safety
(5/5 fixture tests), native project tool (19/19), and App context
occupancy (10/10). The WAL outage test's history-unavailable incidents
were expected fault-injection observations, not a failed release gate.

**Scope boundary:** These are tested local source and disposable
fixtures, not a signed installer, installed app verdict, operator-approved
ledger cutover, upstream push or active primary checkout mutation.
Historical donor `e81cb38e47` is preserved and remains deliberately
**not** wholly merged. The competing P8 reliability and producer/consumer
cutover source stays independent, with old-binary exclusion and
installed WAL/CPU causal proof unresolved. Do not force-advance the dirty
checked-out `main` ref; preserve its owner changes until a stable
source baseline can be reconciled and separately approved.

## B18: isolated Everything top-K certificate soundness convergence

Donor reviewed: `0f83b8d3c900b4383285f98d7afdd3735cbb7994`
(`fix(search): certify omitted candidates against recency and authoritative corpus membership`, 2026-10-07).
This is a **semantic backport**, not a whole historical branch merge.

**RED baseline on exact B17 source** (isolated worktree
`reconcile/search-certificate-20261205`):
`bun test --timeout 30000` for
`packages/core/test/search-differential-parity.test.ts`,
`search-everything.test.ts`, and `search-everything-ipc.test.ts` produced
**90 passed, 4 failed, 5509 assertions**. Three failures were the
preexisting deliberate soundness tripwires: a fast-score-only proof margin
admitted a fresh omitted row, and the basename heuristic incorrectly
admitted an unscored in-corpus row while vetoing an irrelevant
out-of-corpus discarded row. The fourth baseline failure was
test infrastructure: the coverage test expected a measured result from
an actual Everything IPC daemon, which this isolated environment lacked.

**Source remedy:**
- `MAX_MENTION_RECENCY_BOOST` is exported directly from the production
  live-ranking table (`packages/core/src/search/mention-ranking.ts`),
  not hardcoded in the certificate.
- A full result page certifies only when its fast-score floor is
  **strictly greater** than the omitted upper bound **plus** that maximum
  recency boost. Equality remains unproven.
- Enumerated-but-discarded rows veto only when they belong to the
  **authoritative, same-generation native corpus**, with normalized
  Windows case/roots. An outside-root row is irrelevant; a relative
  malformed discard or absent root/corpus provenance fails closed.
- The production `measuredShadow` proof now passes its own root and
  authoritative corpus to `certifyCandidateTopK`, preserving the
  existing latest-generation cancellation and native ordering.

**Tests and receipt:**
- Reused the historical donor's two exact compatible differential fixtures
  (recency margin and corpus membership) and reconciled stale test labels.
- Added table/edge regressions for hidden tracked paths, absolute
  outside-root discarded rows, missing root/corpus witness, and dynamic
  recency floor equalities.
- Replaced **only the nondeterministic live-provider assumption in the
  coverage test** with its existing test-only injected measured provider.
  The test now verifies that reversed provider listing cannot replace the
  native corpus's deterministic order; independent IPC unavailable/busy
  tests are retained unchanged.
- Exact isolated core triplet after the fix: **97 pass, 0 fail, 5524
  assertions**, compared to pre-fix **90 pass, 4 fail**.
- Broader adjacent search/index/session tests: **218 pass, 0 fail,
  9913 assertions across 14 files** (executed from the Core package). Workspace
  `bun run typecheck`: **23/23 tasks successful**, exit 0.

**Boundary:** no Everything daemon, installed OpenFork, original dirty
`main`, independent P8 reliability source, user grants, private ledger
cutover or remote branch was modified. This certifies local source
correctness, not installed search-provider parity or release eligibility.

## B18 merged-tree acceptance checkpoint

Selective Core search donor checkpoint:
`e66bdf2647e505733e7c264b448fc5fada20b672`,
merged into `reconcile/main-promotion-snapshot-20261205` via
two-parent Git merge `9b06de9a4a38f020b1b1c73e28db313ec0eb291a`
(parents `b21a6b0ef9` and `e66bdf2647`). There were **zero merge conflicts**
and `git diff --name-only e66bdf2647 9b06de9a4a` was empty:
the merged source exactly equals the separately tested donor source.

**Post-merge native parity on the merged source tree:**
`bun packages/opencode/script/verify-oxp-native-parity.ts` ran in
`opencode-primary-overlay-20261205` as `proc_8b48e9f6f44245f3801ced08fcb8691d`.
Process exit **0**; all **8/8** selected gates passed: manifest drift,
transport dependency boundary, Core context projection, broker/native parity,
batch/fanout/real MCP, WAL history-admission and mutation outage oracle,
native project tool, and App context occupancy.
The WAL failure incidents printed by the outage oracle are intentional
failure-injection evidence with **5/5 fixture tests passing**.

Git verification after the post-merge gates: candidate branch clean,
`main...HEAD` left/right `0 128`, original primary main still
`9fe569c0a70fa5abf2c858504e7109543b17d6a7`, with **762 modified
tracked** and **877 individually untracked** paths. Neither its worktree
nor its index nor the installed OpenFork was changed by this checkpoint.

The original 2026-10-07 search donor remains intentionally unmerged
as a **whole ancestry**; its relevant semantics have been transplanted
and independently tested. Main promotion, signed installer parity, native
Everything IPC corpus/live ranking evidence, and independent P8 ledger
authority remain separate acceptance boundaries.

## B19 — early tool-progress recovery and versioned CSM fixture convergence

Historical donor `2ae28c6053` (2026-10-08, "preserve early tool progress and bound cancelled HTTP fixture teardown") contains a genuine missing behavior. The modern processor already owns per-call admission mutexes, durable settlements and CSM supervision. Only the bounded early-progress behavior was backported; no wholesale cherry-pick, stale server teardown change, or timeout inflation.

**RED proof:** An added disposable `processor-effect.test.ts` fixture invoked `Handle.updateToolCall` for `early-call` before `startToolCall` created its durable ToolPart. On the original candidate source it failed **0 pass, 1 fail**: expected "Running task", received undefined.

**Change:** `packages/opencode/src/session/processor.ts` now keeps at most **256 pending call IDs**, scoped to one assistant-message generation, storing only the latest part-update callback for each missing call. The existing `toolAdmissionLocks` per-ID mutex serializes late callback admission and first durable Part creation. The buffered callback is applied only to its own call ID, never to another Part, never as a tool execution/retry, and never after a terminal outcome. Existing slots remain updatable at capacity; unknown IDs beyond 256 are not stored. Pending updates are cleared at settlement and finalization.

**Targeted GREEN:** Two live regressions prove that a preadmission update lands on the matching Part, latest metadata wins, a different tool never inherits it, settled tools stay immutable, a full 256-entry buffer remains bounded, and the 257th unknown ID does not steal progress. **2 pass, 0 fail, 15 assertions.**

**Independent baseline defect in CSM tests:** The full processor file initially returned **35 pass, 2 fail**: two existing consent fixtures started new assistant messages after acquiring a versioned execution lease without publishing exact owner/generation provenance. The same two failures were reproduced on unchanged `reconcile/search-certificate-20261205` source with error "New V1 assistant lacks exact generation provenance" (**0 pass, 2 fail**). The test helper was corrected to pass the **already acquired** owner ID and generation through `Session.updateMessage`, following the current production `SessionPrompt` code. The fail-closed canonical projector and supervision authority were not relaxed. Both recovered CSM tests then passed **109 assertions**.

**Verification:** Full `packages/opencode/test/session/processor-effect.test.ts` suite **37 pass, 0 fail, 282 assertions**, exit 0. Adjacent metadata throttling/tool routing files **33 pass, 0 fail, 109 assertions**, exit 0. Workspace `bun run typecheck` **23/23** tasks successful, exit 0. Scoped `git diff --check` clean.

**Archive decisions:** The T3 Code native alias (`2d8e828671`), recovery-owner GC references (`6e8a5eec2f`), ACP early EOF (`b99d0c500f`), ripgrep exclusions (`3f23fd22bf`), and MCP failed replacement (`e5d14541cf`) were inspected; their pertinent behavior already exists in newer current source. No redundant historical changes were applied.

**Boundary:** Source-only integration candidate, not an installed/packaged runtime. No user grants, original EventV2 records, independent P8 ledger, primary dirty `main` checkout, or remote branches were modified.

**Exact combined-source OXP parity:** In this candidate worktree,
`bun packages/opencode/script/verify-oxp-native-parity.ts` ran as
`proc_1b10a84448934fb5a023b0401d9578b6` and exited **0**.
All **8/8** selected release gates passed: transport manifest, eager
dependency boundary, Core footprint, OXP broker/usage, bounded batch
with real MCP, WAL history admission and mutation outage, native
project tool, and App context occupancy. Expected outage-oracle
`OXP_HISTORY_UNAVAILABLE` incident logs were deliberately injected faults;
the associated oracle suite passed **5/5** tests. No installed runtime
parity is inferred from this source-only verification.

## B20 — read-only present-primary main promotion collision certificate

**Exact inputs (2026-12-05):** primary checked-out `main` committed HEAD
`9fe569c0a70fa5abf2c858504e7109543b17d6a7` with **762** unstaged tracked changed paths, **0** staged
paths, and **877** untracked paths. Verified integration candidate
`reconcile/main-promotion-snapshot-20261205` at `aab7ae195c7260f399a69d39c2bf76fc5d342eb7` was clean,
**0 behind / 130 ahead** of `main`. This is a transient, concurrent
primary worktree snapshot, **not** an approved frozen main baseline.

**Procedure:** Enumerated candidate changed paths with
`git diff main..HEAD --name-only -z --no-renames` (1,684 paths,
including 785 added and 11 deleted); enumerated primary tracked and
untracked paths independently via read-only Git commands. Compared
current working files byte-for-byte; performed only CRLF-to-LF
normalization for semantic equality. For each genuinely divergent
tracked path, a temporary `git merge-file -p` invocation combined
primary working file (ours), committed `main:path` (base) and clean
candidate file (theirs). Temporary input files were released and
**no primary or candidate source file was written**. Git merge-file
returns the **number** of conflict regions; return codes greater
than one are correctly counted as conflicts, not execution errors.

| Tracked primary overlap classification | Count |
| --- | ---: |
| Exact byte-identical to candidate | 624 |
| Same normalized content; CRLF/LF-only difference | 87 |
| Both absent (same deleted file) | 1 |
| Clean three-way result equals candidate | 30 |
| Clean three-way result equals primary | 1 |
| Clean three-way result combines distinct source edits | 1 |
| Three-way conflicts (one or more regions) | **18** |
| **Total** | **762** |

The unique clean primary winner is
`packages/app/src/components/model-tooltip.tsx` and the clean
combined result is
`packages/app/src/components/prompt-input/submit.test.ts`.
Even these **two** require source-owner approval before adopting
active uncommitted work into the integration branch.

**Eighteen text-conflicting tracked paths:**
- `docs/map/surfaces.md`
- `packages/core/test/migration-checksum.test.ts`
- `packages/core/test/session-runner-tool-events.test.ts`
- `packages/llm/src/protocols/openai-chat.ts`
- `packages/llm/src/protocols/openai-responses.ts`
- `packages/llm/src/schema/events.ts`
- `packages/opencode/src/fork/usage-cache.ts`
- `packages/opencode/src/oxp/prose.ts`
- `packages/opencode/src/oxp/session.ts`
- `packages/opencode/src/oxp/transport-manifest.generated.json`
- `packages/opencode/src/session/compaction.ts`
- `packages/opencode/src/session/llm/ai-sdk.ts`
- `packages/opencode/src/session/session.ts`
- `packages/opencode/test/oxp/file-exchange.test.ts`
- `packages/opencode/test/oxp/session.test.ts`
- `packages/opencode/test/server/httpapi-session.test.ts`
- `packages/opencode/test/session/processor-effect.test.ts`
- `packages/opencode/test/session/prompt.test.ts`

**Untracked impact:** 684 primary untracked paths collide with files
introduced or changed by the candidate; **678 are byte-identical**
and **6 are different**. Another **193 untracked primary files**
are exclusive to the primary worktree (including build products,
scratch evidence, and separate in-progress work) and must be preserved
without a blanket clean/reset.

**Six divergent primary untracked paths (independent P8/OXP ledger):**
- `docs/plans/sqlite-permanent-resolution/GOAL_RELIABILITY_CHECKPOINT_20261205.md`
- `docs/plans/sqlite-permanent-resolution/LEDGER.md`
- `packages/opencode/src/oxp/ledger-claim-authority.ts`
- `packages/opencode/src/oxp/private-ledger-recorder.ts`
- `packages/opencode/test/oxp/oxp-isolated-ledger-real-dispatch-20261130.test.ts`
- `packages/opencode/test/oxp/oxp-ledger-claim-authority-20261201.test.ts`

**Admission decision:** **DO NOT advance checked-out `main`** or
replay this candidate over its index. A normal fast-forward/merge could
clobber the 18 source collisions and 6 independent-ledger paths;
a detached ref update without reconciling working/index state would
silently sever the current checkout's ownership. First obtain a
stable owner-approved main snapshot, reconcile these exact paths with
their owners, preserve the 193 primary-exclusive untracked files and
all original grants/EventV2 mutations, and rerun scoped tests and the
8-gate native parity suite on the exact final source. No main ref,
index, checkout, installed binary, remote branch or P8 ledger
authority changed in this rehearsal.

## B21 — pin Code Mode outbound MCP catalog identities across replacements

**Proven missing behavior (not an archaeology-only merge):** Historical
`integration/all-local-worktrees-20261007` commit `849ff3991e` denied
a delayed V1 Session MCP invocation when its physical transport was
rebound. The promoted V1/current Code Mode host invokes MCP through
`CodeModeTool` instead; its active path captured a cached tool definition
but later looked up only a server/tool *name* inside `MCP.invokeTool`.
An operator could replace server A with server B under that same name
and identical tool schema between Code Mode script admission and child
tool dispatch. The pending authorized call would execute on B.

**RED proof on `7173622190fbde7fa1a696cdec7fc34336bdaf93`:**

- New real MCP two-HTTP-server lifecycle test submitted an admitted
  definition from A after replacing the named endpoint with B. It
  **failed** because the call *succeeded* on B instead of being rejected
  before any remote side effect (0 pass/1 fail, exit 1;
  `proc_44a019f2089b4e41963db79e4f2515ea`).
- New real MCP/Code Mode host test configured an invocation fixture to
  require the exactly admitted definition. It **failed**:
  `Code Mode did not pin the admitted MCP definition` (0 pass/1 fail,
  exit 1; `proc_773405b4d64a4988bd138f5bce8e0a95`).

**Narrow fix:** `src/tool/code-mode.ts` passes the original in-memory
definition from the Code Mode catalog to the single authoritative
`MCP.invokeTool` owner as optional `expectedDefinition`. Inside the
existing **per-server call gate**, before reconnect or remote dispatch,
MCP rejects a different cached definition with an actionable rediscovery
error. No registry, provider-visible schema, credential, persistent
Session or MCP catalog is expanded. Existing Code Mode supervision,
`ctx.ask`, before/after plugin hooks, cancellation/abort signal and
per-server execution gate remain intact.

**Additional executable cases:**

- An identical-name/schema replacement server receives **zero**
  calls from the stale admission; a fresh definition reaches it.
- A same-name `tools/list_changed` refresh also rejects the stale
  call before egress; a newly admitted definition remains executable.
- An unexpected transport close retains the exact old cached
  definition and the existing permitted one-call reconnect still
  executes after its schema recheck. A subsequent old script call after
  the rehydrated catalog may need fresh admission (intentional
  fail-closed behavior); no tool RPC is retried after uncertain dispatch.

**GREEN evidence on modified candidate:**

- Full `test/mcp/lifecycle.test.ts`: **55 pass, 0 fail, 194 assertions**
  (`proc_f926f553a74c4794b48d93aa9aa8d06a`).
- Complete `test/mcp` directory: **123 pass, 0 fail, 382 assertions**
  across 14 files (`proc_5174f9b1a06947e9a0c6dd596cb217bb`).
- Real-protocol `test/tool/code-mode-integration.test.ts`:
  **17 pass, 0 fail, 42 assertions**
  (`proc_34ebb45c6d9a43299ba232cca74b707b`).
- Additional `test/tool/code-mode.test.ts`: **41 pass, 0 fail,
  130 assertions** (`proc_b529dda06981465ca5614437f1e09ca0`).
- Workspace `bun run typecheck`: **23/23 tasks successful**, exit 0,
  22 cached and fresh V1 `opencode:typecheck`
  (`proc_b49408b32400467badf844592b261cb2`).
- **OXP native parity verifier:** `bun packages/opencode/script/verify-oxp-native-parity.ts`
completed **all 8/8 selected release gates PASS**, exit 0
(`proc_f79a1c1c26dc422e90ce7a84282c7843`), including
real MCP/batch, native project tool, generated manifest and WAL-history
mutation-safety oracle. The oracle intentionally injected
`OXP_HISTORY_UNAVAILABLE` incidents and passed all **5/5** negative
outage tests. These are source-tree OXP release gates, not installed
or external credential acceptance.

**Scope and parity map:** The executable action-by-surface matrix and
its reviewed external import/export exceptions are recorded in
`docs/architecture/tool-surface-parity.md`; the native dispatch seam
is mapped in `docs/map/architecture.md`. The dedicated OXP MCP
server/client pool, OFXP peer grants, ACP installed runtime and any
direct inbound MCP export remain distinct surfaces, not authorized
by this outbound native catalog token.

**Main promotion still pending:** The shared primary checkout remains
under active owners at `main` commit `9fe569c0a70f` with the B20
owner-collision inventory. This B21 isolated candidate never changes
the primary index/tree, an independent P8 ledger, durable EventV2
records, user grants, installed Desktop, or remotes. An owner-approved
primary freeze and 18 tracked / 6 independent-ledger conflict
reconciliation remain required before a merged-main release claim.

## B22 — keep the shown permission stable under concurrent delegated requests

**Upstream candidate:** donor `01c3c3ffb4` (2026-12-05 V2 audit) fixes
display selection when another permission arrives. OpenFork's UI is
V2/new-layout first, but its canonical runtime remains V1/fork;
the concrete owner here is
`packages/app/src/pages/session/composer/session-composer-state.ts`
and its breadth-first selection helper
`session-request-tree.ts`. Upstream's request-provider files do not
exist in this fork; the donor change was **semantically adapted**, not
cherry-picked or treated as a compatibility requirement.

**Reproduced bug:** A shown, pending delegated-session permission can
jump to an earlier BFS sibling when that sibling issues a second
request. That silently changes the subject of the rendered Allow/Deny
buttons while the user is reading the prompt. Two RED tests against
the promoted candidate at `63732f7b8c2a9fd013c0d3fa2d244a822d14858a`
failed: arrival changed the selection from `perm-second` to
`perm-first`; even an explicitly preferred child lost to a newly
pending parent (`proc_f20a60d8c061435493500cb0296a4a2e`).

**Implementation:** Extend `sessionPermissionRequest` with optional
`shownID`. If a previous request is still pending, passes the existing
auto-response eligibility filter, and belongs to the selected Session
subtree, retain that exact request. Otherwise use the existing
root-first, breadth-first selection. The actual composer `createMemo`
passes its preceding result's ID to the helper. The fast root pending
path remains unchanged when there is no previous selection; no new
polling, subscriptions, permission grants, backend queue ownership or
question ordering is introduced.

**Verification:**

- Pure request-tree and composer tests: **21 pass, 0 fail, 36
  assertions** (`proc_f3bc67021a384287ba5d2e387c05a3a0`).
- A separate **browser-mode Solid reactive regression** covers
  new sibling arrival, settlement, and changing the selected Session:
  **1 pass, 4 assertions**, `proc_f888173b8ba3419e8eb86f5c9655fcca`.
  This is deliberately a `.browser.test.ts` case: the normal
  `--conditions=solid` unit harness resolves Solid's server-side
  implementation and cannot prove client signal propagation.
- Full canonical `bun run --cwd packages/app test`: exit 0,
  **2,920 unit pass / 1 skip**, 6 snapshots, 169,106 assertions;
  **71 browser integration pass**, 460 assertions; and **26 browser
  reactivity pass**, 68,363 assertions, on the source fix
  (`proc_0da818e2a89e4b30a5d1a5e4d7aa00e4`).
- After adding the browser-only reactive test, the complete
  `test:browser:reactivity` suite: **27 pass, 0 fail, 68,367
  assertions**, `proc_66f0d2aebfef4e2f94512697eca2d4ef`.
- Full workspace `bun run typecheck`: **23/23 successful**, exit 0,
  `proc_ece000a4326d4c62a81270b9e3be11df`.
- One earlier concurrent full-App run failed only the unrelated
  project-explorer 50k slicing timer (41.9 ms against a 16 ms
  threshold); that exact suite passed 18/18 standalone with a 4.7 ms
  max slice (`proc_d62edc4cbabb4f25bb5e0ddc31132a77`), and
  the non-overlapping full App rerun passed at 4.05 ms. The
  interrupted second run's OXP process handle was retired and no
  result was inferred; the later successful full run is authoritative.
  Timing comparisons across isolated passes are not production
  performance certification.

**Preservation / promotion:** Only two composer source files,
the pure request-tree test, one browser-reactivity test, and the B22
audit/ledger were touched. No new tool is registered; this changes
UI-only request presentation, not Session/permission authority or
inbound MCP exports. The primary checkout remains dirty and active,
and the B20 18 tracked / 6 ledger divergences still require owners'
approved stable baseline before `main` promotion. Do not infer an
installed Desktop UI acceptance from source-level tests.
