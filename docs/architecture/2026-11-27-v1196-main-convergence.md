# OpenFork V1.19.6 main convergence — 2026-11-27

## Scope and provenance

Local, isolated integration only. V1 remains the production runtime and local API owner; V2.4.2 is a selective donor, not a wholesale migration. Preserve concurrent primary work and do not push, deploy, restart the installed client, or make live-account requests as part of this reconciliation.

- Frozen primary parent: `6f4550fe3aed14fcaab09294f4121c4957dd76d0`.
- Source parent: `ce3b1edc23a22a3ef4746f2c579e67b932b8e796` (`integration/upstream-v1.19.6-20261127`).
- Common ancestor: `bd5a07a645fae636a8b2207e4f714f2ceddf341d`.
- Divergence: 67 primary-only and 55 integration-only commits.
- Actual two-parent merge: `34928319e226ab9962fc6b301f5b8013ffdd1b47`; tree `93626fd3229172df88e157b46f5c5124f9def9be` equals the precomputed merge-tree result.
- Candidate branch: `merge/v1196-main-convergence-20261127`; isolated worktree `opencode-merge-v1196-main-20261127`.
- `7090272f8c`: test-only correction for three missing EventV2 interface methods in the runner publisher capture fixture. Unexpected durable-writer calls fail loudly; production event semantics are unchanged.

## Verified gates on the combined code

| Gate | Result |
| --- | --- |
| Git merge | Clean automatic committed-tree reconciliation; 105 incoming changed paths, 5,781 insertions, 446 deletions relative to frozen primary |
| Stable release ancestry | V1.19.6 release commit is an ancestor; V2.4.2 is not |
| Frozen dependency install | Passed; 1,637 packages installed; optional platform packages skipped; warning for no-longer-installed standard-openapi patch |
| Canonical sync verification | Passed after copying the original ignored preflight snapshot (21 manifests, SHA-256 `24DAE41D09C82A486DBA57D3B5297F1AF4A84DA1E23098C16C05D3A8EDFEA39E`) from source worktree and verifying byte identity |
| Prune / diff check | Passed; nothing to prune |
| Core, Code Mode, LLM, App, Desktop typechecks | Passed (Core after the test-fixture correction) |
| V1 opencode typecheck | Fails with seven existing historyPage/stats diagnostics; concurrent history reader not imported from dirty primary |
| Core Console/account/move tests | 68 pass |
| Code Mode tests | 292 pass |
| LLM error/cost/compatible chat tests | 18 pass |
| V1 quota/account/provider tests | 113 pass |
| MCP OAuth tests | 16 pass |
| V1 compaction/message/retry/webfetch tests | 232 pass, 1 skip |
| Core runner fixture tests | 6 pass |
| Total for these distinct focused groups | 745 pass, 1 skip, 0 fail |
| Broad root script selection | 46 pass, 4 fail; all four reported failures in unchanged `script/translate-app.test.ts` (locale surfaces/CLDR plurals). Targeted invocation with root override also selected other script files. Do not report an entirely green script suite. |

Earlier full V1 prompt (118 pass, 14 skip) and monolithic HTTP-session (63 pass) results belong to the source integration checkpoint. They have not been rerun as full files on this combined candidate.

Older resync branch checks: `integration/upstream-v1.18.34-20261003`, `integration/upstream-v1.19.5-20261106`, `merge/v1195-main-overlay-20261107`, and `upstream-sync` are already ancestors. `integration/upstream-v1.18.32-20260926` is not an ancestor (three unique commits); its clean-worktree preflight cache-directory fix is already implemented in the candidate with `mkdirSync(dirname(snapshotPath(tag)), { recursive: true })`. Its stale diagnostic wording and historical merge are not sufficient reason to merge an obsolete tree. Other historical hosted/ACP/settings branches remain separate and require scope/ownership review; do not merge indiscriminately.

## Promotion boundary

At the frozen primary snapshot, the status contained 830 porcelain records and no staged changes at the initial inspection. Sixteen incoming paths intersected tracked dirty primary paths; no untracked overlap was found. Counts are snapshots, not claims that concurrent work stopped.

Primary remained at `6f4550fe3a` when the fixture correction was committed. No changes were made to the primary checkout. OXP activity recording intermittently returned `OXP_HISTORY_UNAVAILABLE`; the actual merge and follow-up commit were independently confirmed from process/Git output before further mutations. A malformed Windows shell argument temporarily produced a bad candidate-only fixture edit and an empty untracked redirection artifact; both were corrected/removed before verification and the selective commit.

Before promotion, active writers must converge and commit their intended work, notably the V1 `historyPage` reader. Reconcile their actual committed tip into this candidate, check each overlap semantically, and re-run package typechecks, full V1 prompt/HTTP regressions, sync/prune, affected parity checks, isolated runtime and appropriate hosted/desktop gates. Do not treat previous source-branch passes as combined-tree certification. Only fast-forward main when its exact intended tip is an ancestor of the final validated candidate and the primary checkout is clean with no competing writer. If any guard fails, do not reset, stash, clean, rewrite, or update the checked-out branch behind the worktree.
