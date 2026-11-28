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
- `5e0b53f090117aadc15a3f0784af21e273f52a95`: selectively restored the canonical V1 `MessageV2.historyPage` adapter with a bounded scan-pool lease and legacy-injection fallback, without copying the much larger uncommitted primary `message-v2.ts` changes.
- `9e706ffbe175e2ba86e54b499422f9721f4cd0ab`: aligned the canonical V1 package test command's `OPENCODE_EFFECT_TEST_TIMEOUT_MS=30000` with Bun's already configured 30-second deadline; raw `bun test --timeout 30000` had still been using the Effect harness's independent 5-second default.
- `784026b24887e24207ce8247b1b783683d6381e7`: follow-up two-parent merge incorporating the new committed primary `9fe569c0a70fa5abf2c858504e7109543b17d6a7` OXP WAL-admission verifier. The previously frozen primary and V1.19.6 source branches remain ancestors.

## Verified gates on the combined code

| Gate | Result |
| --- | --- |
| Git merge | Clean automatic committed-tree reconciliation; 105 incoming changed paths, 5,781 insertions, 446 deletions relative to frozen primary |
| Stable release ancestry | V1.19.6 release commit is an ancestor; V2.4.2 is not |
| Frozen dependency install | Passed; 1,637 packages installed; optional platform packages skipped; warning for no-longer-installed standard-openapi patch |
| Canonical sync verification | Passed after copying the original ignored preflight snapshot (21 manifests, SHA-256 `24DAE41D09C82A486DBA57D3B5297F1AF4A84DA1E23098C16C05D3A8EDFEA39E`) from source worktree and verifying byte identity |
| Prune / diff check | Passed; nothing to prune |
| Core, Code Mode, LLM, App, Desktop typechecks | Passed (Core after the test-fixture correction) |
| V1 opencode typecheck | Passed after the scoped `historyPage` restoration; all seven earlier diagnostics eliminated |
| Core Console/account/move tests | 68 pass |
| Code Mode tests | 292 pass |
| LLM error/cost/compatible chat tests | 18 pass |
| V1 quota/account/provider tests | 113 pass |
| MCP OAuth tests | 16 pass |
| V1 compaction/message/retry/webfetch tests | 232 pass, 1 skip |
| Core runner fixture tests | 6 pass |
| Total for these distinct focused groups | 745 pass, 1 skip, 0 fail |
| Broad root script selection | 46 pass, 4 fail; all four reported failures in unchanged `script/translate-app.test.ts` (locale surfaces/CLDR plurals). Targeted invocation with root override also selected other script files. Do not report an entirely green script suite. |
| Full combined V1 prompt file | **118 pass, 14 skip, 0 fail**, 649 assertions, 95.67 seconds, normal test order |
| Full combined V1 HTTP-session file | **63 pass, 0 fail**, 2,132 assertions, 376.57 seconds, normal test order; canonical `bun run test test/server/httpapi-session.test.ts` carries the matching 30-second Effect/Bun timeout |
| CLI stats-stream parity | 1 pass, 1 opt-in memory benchmark skipped |
| V1 message model projection and timeline pagination | Passed |
| OXP parity quick after current-main merge | All 6 release gates passed, including real-MCP batch and added WAL admission / mutation oracle (3 pass, 238 assertions) |
| OXP parity full after current-main merge | All 12 gates passed with `--with-typecheck`: generated 15-tool transport manifest, import purity, core occupancy, broker/usage, batch, WAL outage, native project tool, app occupancy, and strict Schema/Core/App/V1 host types |
| Remaining Code Mode, LLM, Desktop typechecks | All passed independently again on the final merged implementation |
| Canonical upstream-sync verifier | `bun run fork:sync verify --tag v1.19.6` passed all static checks |
| Pruned tracked paths | Read-only `git ls-files` on all 21 prune entries returned empty; `bun run fork:prune` confirmed nothing to remove |
| Targeted translation baseline | `bun test --config=NUL script/translate-app.test.ts`: 11 pass, 4 fail; the exact source and test files are unchanged between committed `main` and candidate, and not dirty on primary. These are inherited failures, not merge-specific regressions. |

The merged candidate now has both complete V1 regression receipts, rather than relying on the source integration checkpoint. The four inherited translation failures and installed-runtime / live hosted acceptance remain explicitly **not green**; do not infer final release readiness from the passing local suites alone.

Older resync branch checks: `integration/upstream-v1.18.34-20261003`, `integration/upstream-v1.19.5-20261106`, `merge/v1195-main-overlay-20261107`, and `upstream-sync` are already ancestors. `integration/upstream-v1.18.32-20260926` is not an ancestor (three unique commits); its clean-worktree preflight cache-directory fix is already implemented in the candidate with `mkdirSync(dirname(snapshotPath(tag)), { recursive: true })`. Its stale diagnostic wording and historical merge are not sufficient reason to merge an obsolete tree. Other historical hosted/ACP/settings branches remain separate and require scope/ownership review; do not merge indiscriminately.

## Promotion boundary

At the frozen primary snapshot, the status contained 830 porcelain records and no staged changes at the initial inspection. Sixteen incoming paths intersected tracked dirty primary paths; no untracked overlap was found. Counts are snapshots, not claims that concurrent work stopped.

Primary remained at `6f4550fe3a` when the fixture correction was committed. No changes were made to the primary checkout. OXP activity recording intermittently returned `OXP_HISTORY_UNAVAILABLE`; the actual merge and follow-up commit were independently confirmed from process/Git output before further mutations. A malformed Windows shell argument temporarily produced a bad candidate-only fixture edit and an empty untracked redirection artifact; both were corrected/removed before verification and the selective commit.

At the latest post-merge snapshot the primary committed tip was `9fe569c0a7`, now an ancestor of the isolated candidate. Its checkout had **997 porcelain records (502 untracked, 0 staged)**, and **17** files intersected the candidate's 107 changed paths. Those are volatile snapshots, not a quiescence claim. The overlaps cover the Core runner-event test, V1 account/provider/session/compaction/history/HTTP source, and their corresponding provider, quota, HTTP, session, retry, and webfetch tests. The primary checkout was not edited, stashed, reset, or checked out.

**Primary promotion is blocked by concurrent uncommitted work.** The narrowly restored `historyPage` interface resolves the current merged-tree typecheck, but it does not represent wholesale adoption of active primary changes. After the owners commit their intended work, reconcile the then-current committed primary tip, review all overlapping changes semantically, and repeat affected verification. An isolated installed runtime/desktop boot and any authorized hosted acceptance are still required before claiming deployment readiness. Only fast-forward `main` when its exact intended tip is an ancestor of the final validated candidate **and** its checked-out worktree is clean with no competing writer. Otherwise stop; do not reset, stash, clean, rewrite, push, deploy, or advance the checked-out branch behind its owners.

## 2026-11-28: inherited translation-script compatibility gate

- **Baseline:** isolated `bun test --config=NUL script/translate-app.test.ts` reproduced 11 passed / 4 failed (native-desktop path expectations and Arabic CLDR plural checks). These tests and source were byte-identical between committed primary and candidate before this repair. The failures were inherited rather than introduced by the V1.19.6 merge.
- **Intended product boundary:** `cf20e52955` deliberately removed all shipped non-English app, UI, and native-desktop dictionaries. Do not restore those resources, declare additional shipped locales, or make live translation/model calls merely to make a test green.
- **Repair:** `script/translate-app.ts` now discovers only non-English locales with both app and UI source dictionaries present, separately includes desktop-native targets only where actually declared, and uses independent BCP 47/CLDR plural rules with explicit alias normalization (including `br` as Brazilian Portuguese). Unsupported explicit locales fail closed; `all --check` reports the English-only catalog as **not applicable**, rather than claiming translation parity over an empty set. Tests capture these contracts without inventing translations.
- **Verification:** targeted translation test became 16 passed / 0 failed; broad `bun test --config=NUL script` passed **224 tests / 787 assertions / 0 failures** across 23 test files; targeted CLI `all --check` exited 0 with an explicit not-applicable message, while `fr --dry-run` exited 1 with `Unknown locale`. Targeted oxlint produced **0 warnings / 0 errors**; Prettier check, `git diff --check`, and `bun run fork:sync verify --tag v1.19.6` passed. Root `bun run typecheck` passed **21 tasks / 21 successful**, 0 failures.
- **Scope:** candidate-only edits to the translation script, its regression tests, and this evidence ledger. Primary `main` remained untouched. This closes an inherited root-script gate but **does not** clear the primary dirty-worktree promotion block or certify installed Desktop, hosted inference, or release deployment.
