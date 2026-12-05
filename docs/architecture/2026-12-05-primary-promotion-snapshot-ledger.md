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