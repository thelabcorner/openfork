# OpenFork V1.19.5 promotion: bounded dirty-main reconciliation

**Status:** planning and inspection only. No changes to the active main checkout, running services, credentials, or production database are authorized by this document.

## Provenance and current evidence

- Protected main checkout: `C:\Users\slooshied\WebstormProjects\opencode`, checked at base `7193978e53`; **308 dirty entries at the original checkpoint**, increasing to **329 or more** as independent agents continued work. Counts are snapshots, not live totals; recalculate ownership, hash and status at the promotion boundary.
- Isolated integration: `C:\Users\slooshied\WebstormProjects\opencode-upstream-v1.19.5-20261106`, branch `integration/upstream-v1.19.5-20261106`, with true upstream merge `8123e33f11` and subsequent verified fixes.
- Original base-to-integration overlap: 117 changes, 17 directly overlapping paths. **Updated probe after selective main feature reconciliation:** 127 integration paths, **19 directly overlapping** paths (including new main/integration add/add paths). See the versioned JSON report for the precise comparison.
- These 17 represent direct path intersections, **not** all potential semantic conflicts. New untracked files, renamed paths, runtime state, dependency locks, generated files, concurrent agents, and process-loaded versions require separate review.
- Do not call this promotion ready until the checklist below is closed and the resulting application is tested after reconciliation.

## Directly overlapping paths (17)

### Native provider, account, and session execution (highest runtime priority)

- [ ] `packages/core/src/v1/config/provider.ts`
- [ ] `packages/opencode/src/provider/provider.ts`
- [ ] `packages/opencode/src/provider/transform.ts`
- [ ] `packages/opencode/src/session/llm.ts`
- [ ] `packages/opencode/src/oxp/worker.ts`
- [ ] `packages/opencode/test/oxp/worker.test.ts`

Preserve account/route ownership, explicit OXP model selection, Go/Zen API compatibility, and error/reasoning invariants. These files intersect the exact user-visible failure surface. Compare base-to-integration and base-to-main-dirty hunks separately before adapting, and rerun actual OXP MCP discovery and inference-route regression tests.

### GitHub Copilot compatibility

- [ ] `packages/core/src/github-copilot/chat/convert-to-openai-compatible-chat-messages.ts`
- [ ] `packages/core/src/github-copilot/chat/openai-compatible-chat-language-model.ts`
- [ ] `packages/core/test/github-copilot/convert-to-copilot-messages.test.ts`
- [ ] `packages/core/test/github-copilot/copilot-chat-model.test.ts`

Do not allow upstream backports to drop fork-specific prompt/tool/context handling. Keep tests paired with their implementations.

### Desktop/UX and packaging

- [ ] `packages/app/src/components/session-menu/session-model-picker-runtime.tsx`
- [ ] `packages/opencode/script/build.ts`
- [ ] `packages/opencode/package.json`

Model-picker consistency must follow the canonical prompt-composer dialog; packaging and runtime launch paths must be checked independently from isolated HTTP boot.

### Generated/build contracts and documentation

- [ ] `bun.lock`
- [ ] `packages/sdk/js/src/v2/gen/sdk.gen.ts`
- [ ] `packages/sdk/js/src/v2/gen/types.gen.ts`
- [ ] `docs/architecture/oxp-native-tool-parity.md`

Treat the lockfile and generated SDK as derived artifacts: reconcile source dependencies and schemas first, regenerate deterministically, compare outputs, then re-run typechecks. Documentation must reflect what tests actually prove, not just implementation intent.

## Read-only three-way merge and dependency-closure probe

The repeatable evidence probe is `script/fork-main-reconciliation-probe.ts`; its captured latest run is `docs/architecture/2026-11-06-v1195-main-overlap-report.json`. It compares the committed common base, current active-main working bytes, and isolated integration bytes with `git merge-file --diff3`. It never checks out, stages, resets, stashes, or writes to the protected main checkout. Each directly overlapped main file is SHA-256 rechecked before and after its analysis, and the working-tree status listing is compared at the beginning and end. The probe's only temporary files have unique probe-owned names.

At the November 6 checkpoint: **17 direct overlaps**, **10 mechanically auto-mergeable**, **7 with text conflicts**. The seven conflicts are:

- `packages/app/src/components/session-menu/session-model-picker-runtime.tsx` — 2 regions. Active main has a maintenance-only model selection flow; integration canonicalizes legacy route intent. **Resolve behaviorally**, not by choosing either file wholesale.
- `packages/core/src/github-copilot/chat/convert-to-openai-compatible-chat-messages.ts` — 1 region. Both branches accumulate interleaved reasoning and use the latest opaque value; compare tests and comments before choosing.
- `packages/core/src/github-copilot/chat/openai-compatible-chat-language-model.ts` — 1 region. Review the Copilot reasoning continuation semantics and the related tests.
- `packages/core/src/v1/config/provider.ts` — 2 regions. The two variants disagree on `Schema.mutable` treatment for reasoning controls. Preserve producer/consumer type compatibility.
- `packages/core/test/github-copilot/copilot-chat-model.test.ts` — 1 region. Tests must accompany their implementation, not silently select the smaller test matrix.
- `packages/opencode/package.json` — 2 regions. Active main adds PDF/browser dependencies while upstream updates versions/other declarations. Reconcile dependency *semantics*, then regenerate the lockfile deterministically.
- `packages/sdk/js/src/v2/gen/types.gen.ts` — 2 regions. **Regenerate from resolved API schemas**, never hand-merge conflicting generated type declarations.

The probe detected at least one further **main-only relative import**: `packages/app/src/components/session-menu/session-model-picker-commit.ts`; its untracked companion `session-model-picker-commit.test.ts` also exists on main. These are not counted in the 17 direct overlaps. Additional package-alias imports and unrelated concurrent features are outside this simple relative-import closure; they require follow-up source review. **Mechanical conflict freedom is not functional parity.**

## Newer snapshot: selective resolutions and newly exposed dependencies

The refreshed SHA-256/three-way probe, run after the isolated branch absorbed the model-picker feature, Core reasoning-array schema and Crouton Alpha stateless reasoning safeguards, reports **127 integration-changed paths, 19 direct overlaps, 11 mechanically auto-mergeable, 8 textual conflict paths, with main status stable during inspection**. The comparison now handles add/add paths absent from `7193978e53` with an explicit empty-base model rather than treating a missing Git blob as source corruption.

Completed on the *isolated integration branch* (not accepted as a wholesale merge of dirty-main work):

- [x] Model-picker: SHA-256-confirmed copy of the main one-shot maintenance-select helper, paired tests and picker flow, plus integration canonicalization of legacy routing intents. Three focused tests pass and App typecheck succeeds. Main's originals remain untouched. Source-level behavior is reconciled; release UI certification still outstanding.
- [x] V1 configured reasoning options: main-compatible mutable effort/options schema restored; Core and Host typechecks pass.
- [x] Go/Zen Crouton Alpha stateless reasoning replay: ported alongside Muse, retaining durable history, tool causality and negative cases; five new tests and the full provider transform file pass.
- [x] Copilot core behavior: both current adapter implementation files differ from dirty main only in commentary. The prior source's 31 Copilot conversion/streaming tests pass (**89 expectations**). A main-side test-file refactor is not itself a missing wire behavior; maintain pairwise test coverage.

Still unresolved for *promotion*:

- [ ] Main-only WorkBuddy policy dependency `packages/opencode/src/provider/workbuddy-catalog-refresh-policy.ts` is imported by the concurrent main provider implementation but not in the isolated integration. Its catalog behavior and tests require independent feature-owner reconciliation; a clean three-way merge of `provider.ts` alone would be unsound.
- [ ] Main's `@napi-rs/canvas` and `pdfjs-dist` package dependencies must be semantically unioned with V1.19.5 upstream versions through the canonical package merger, then regenerate/check `bun.lock` in isolation. Do **not** hand edit the lock.
- [ ] V2 SDK generated types differ under contemporaneous main changes. Reconcile schemas and deterministically regenerate generated SDK; never manually merge generated output.
- [ ] Main-only delegated-worker meaningful-title enforcement and Claude steering/instructions changes have extra Core/Host dependencies. They have **not** been overwritten in main or silently declared part of this release; review ownership and port only with paired tests.
- [ ] The new 19-path report still shows eight text conflicts, including formatting/comments on semantically resolved code. Textual conflict count is not equivalent to outstanding *semantic* work, but semantic resolution is not production certification either.

A Windows server suite spanning CORS Vary, custom origin, legacy PTY, canonical V2 PTY and actual ConPTY completed **16 passed, 8 Unix-shell-only skips, 0 failures, 59 assertions** after one earlier transient long-run V2 socket timeout. Retain that isolated timeout in release QA history; installed Electron was not tested because the checkout did not contain the expected Electron executable. A disposable HTTP+OXP single-process catalog fixture passed twice, and a disposable process loading the dirty-main source with HTTP preboot independently enumerated 388 models. Neither certifies the long-running deployed OXP host, which must remain untouched until a controlled promotion.

## Reconciliation procedure (fail closed)

1. **Freeze ownership:** establish which agent owns each dirty-main path, and a short explicit non-destructive promotion window. A dirty-path count alone does not establish disposability or consent to replace content.
2. **Capture exact provenance:** record main HEAD, integration commit, complete porcelain-v1 path status, hashes (including newly created files), and independent diffs `B→D` (base-to-dirty main) and `B→I` (base-to-integration). Keep a durable evidence manifest in a separate approved path; do not reset, stash, clean, bulk delete or forcibly overwrite the main tree.
3. **Use a clean, isolated staging worktree:** begin from an explicitly chosen base, then apply integration and only the independently reviewed dirty-main changes. Perform three-way/per-hunk reconciliation on each of the 17 overlaps. Do not automatically apply every dirty patch; account for concurrent edits and file identity between read and apply.
4. **Validate generated boundaries:** regenerate SDK, verify OpenFork/Go/Zen public API behavior, reinstall only when dependencies require it, and inspect any lockfile changes before merging.
5. **Run complete release gates on the reconciled *result***: fork sync preservation, typechecks across Core/LLM/Host/App/Desktop/SDK/Protocol, focused OXP and provider tests, actual OXP catalog through MCP, isolated server, installed Desktop model chooser/session continuation/PTy, and an inference result where quota/upstream allows. Skipped PTY flows are not certified.
6. **Require a deliberate human-approved promotion:** verify the protected main tree has not changed since the ownership snapshot. Preserve a reversible, reviewable commit/merge plan and audit receipts. Do not push, deploy, reload, or terminate running processes as a side effect of this planning phase.

## Catalog-specific evidence and gate

- The main HTTP runtime was able to enumerate native providers for the integration directory, while the older live OXP worker catalog returned only a generic dependency error.
- Integration commit `50c4b0f33f` adds safe, typed model-catalog failure metadata and exercises the real MCP worker catalog in an isolated OXP host.
- A read-only copy of the existing ~6 MB user models.dev cache was replayed inside separate disposable XDG state. **Native OXP discovery succeeded: 390 total models, 10 returned, not degraded.** No production credentials or database were copied.
- A second disposable MCP host imported the **current main checkout source** (not the integration checkout) with a read-only copy of the same models.dev cache: **388 models, 10 returned, native discovery, not degraded**. The integration checkout's independent replay enumerated 390. Thus both fresh code paths work under isolated state, while the already-running host fails. This narrows suspicion toward the live host's process-loaded version, runtime initialization/service boundary, configuration or instance state. It does **not** establish a precise live root cause. Do not restart the deployed OXP/server as a diagnostic shortcut; promotion requires full ownership and session continuity checks.

## Promotion definition of done

This document may be closed only when all overlapping paths in the **latest** read-only snapshot (19 at this checkpoint) have explicit reviewed resolutions; other dirty paths are accounted for; the resulting integrated checkout passes all release gates; the active runtime's model catalog succeeds or fails with proven external circumstances and actionable diagnostics; and the installed UI/PTY paths have been exercised. Any blocked criterion must retain a specific observation, owner, and next bounded experiment.
