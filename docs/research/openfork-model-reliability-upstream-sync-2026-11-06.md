# OpenFork model reliability and upstream synchronization — 2026-11-06

> Status: **P0 targeted repairs and selected donor backports implemented and regression-tested in main working tree; full v1.19.5 tag integration remains isolated with 33 manual conflicts.** This is not a completed upstream merge, nor is a new Desktop installer deployed.

## Sources, ownership and invariants

Read `AGENTS.md`, `packages/opencode/AGENTS.md`, `packages/core/AGENTS.md`, `packages/opencode/src/session/llm/AGENTS.md`, `README.md`, `FORK.md`, `docs/map/{README,architecture,v1-v2,upstream-fork}.md`, `docs/architecture/compatibility-boundary.md`, and `.openfork/skills/upstream-sync/SKILL.md`. The latter forbids indiscriminate upstream `-X ours/theirs`, rebasing main onto dev, hand-merging generated files, replacing upstream distribution paths, or dropping the production V1 path.

- **OpenFork V1 production execution and local API remain canonical.** V2 is a semantic donor; V2/new-layout desktop presentation remains the UI direction.
- **Strict upstream compatibility** applies to OpenCode-operated Zen, Go and other remote services actually consumed. It does not apply to local host APIs, plugins, installations or behavior.
- **Source-of-truth ownership:** title model selection belongs to its maintenance routing authority and configured user preference; credential resolution belongs to the provider-route owner; SDK adapters encode the resolved exact route. Do not select an unrelated credential or silently substitute models.
- Preserve the existing 247-entry dirty worktree, all unrelated branches/worktrees, forks' branded distribution, runtime/session ownership, secrets, and backward-compatible account IDs.

## Observed incident

User screenshot: `Failed to generate session title` — `The title model's provider/account authentication was rejected`. That wording originates from the `titleFailureMessage` classifier, which maps errors containing an HTTP 401/403, unauthorized, invalid API key, and related phrases to an authentication-specific text. The UI error is **not sufficient** to conclude that all worker models are broken.

User config under the canonical OpenFork config directory sets `small_model` to `openrouter/thinkingmachines/inkling:free`. OpenRouter's published page for this model said it would go away November 4, 2026; this review occurred November 6. That is a concrete retirement risk; a live provider 401/404 for this exact request was **not** obtained. Do not equate a sunset announcement with proof of credential rejection, and do not reveal credentials.

The V1 title producer (`packages/opencode/src/session/prompt.ts`) chooses exactly the explicit request, title agent model, configured small model, provider small model, or active session model in precedence order. A configured user preference is not an invitation to silently pick another provider when a call fails. The V2/Core title producer (`packages/core/src/session/title.ts`) already has a maintenance resolution seam; its extra provider retry was previously unconditional. Replaying an unchanged rejected credential causes pointless, potentially billable requests.

The OXP delegated `worker.model_catalog` returned a dependency-unavailable failure during this audit. This is recorded as a distinct model-catalog runtime symptom, not evidence of the source of the title screenshot.

## Implemented repairs, still uncommitted in main

| Priority | Change | Test/evidence | Status |
| --- | --- | --- | --- |
| P0 | Core's maintenance title request short-circuits an immediate retry on known terminal provider/auth/model failures, retaining retries on transient failures | `test/session-title-provider-failure.test.ts`; Core `session-title.test.ts` integration for one request on 401 | Done, 35 Core title tests pass |
| P0 | V1 title error classifier distinguishes unavailable/retired provider endpoint from auth rejection; recognizes nested OpenRouter model IDs without echoing provider secrets | `test/session/title-failure.test.ts` | Done, 6 tests pass |
| P1 | Backport v1.19.3 configured `reasoning_options`: typed config, explicit variants replace auto-generated variants, user disable overrides remain honored | `test/provider/config-reasoning-options.test.ts` | Done, 4 tests pass |
| P1 | Backport v1.19.x Copilot interleaved `reasoning_opaque`: keep latest state and concatenated reasoning, don't reject multiple tool segments | `test/github-copilot/convert-to-copilot-messages.test.ts`, `copilot-chat-model.test.ts` | Done, streaming and conversion tested |
| P1 | Upstream release-tag merge and verification | Isolated v1.19.5 integration worktree, canonical preflight/resolve | In progress, 33 manual conflicts; not merged/verified |
| P1 | Live account model health across OpenRouter/Zen/Go/Claude with exact route and error category | Provider-owned deterministic probes without credential leakage | Not completed |
| P1 | Deployment and live retitle confirmation | Restart patched Desktop sidecar + one session test | Not completed |

The source corrections do **not** automatically modify user preferences, reinstall Desktop, refresh credentials, or hot-swap the running sidecar.

## Upstream comparison

- Local completed baseline: `v1.18.34`.
- New V1 candidate: `v1.19.5` (October 28, 2026), fetched as a real release tag. Canonical `fork:sync preflight v1.19.5` scoped 99 KEEP paths, generated the 21-manifest snapshot and passed after creating its missing ignored cache directory in the **isolated** worktree.
- New V2 donor: `v2.2.5` (October 30, 2026). V2 tag is not a target for direct migration.

High-value donor candidates identified by actual upstream commit/source diff, prioritized for semantic backport:

| Donor commit | Upstream change | Fork adaptation / gate |
| --- | --- | --- |
| `d12161eecd` | Configured reasoning options generate variant sets | **Backported** through existing fork `fromConfigProvider` instead of importing upstream provider-loader implementation |
| `b2a3926e87` | Preserve interleaved Copilot opaque reasoning | **Backported** both model stream and conversation replay |
| `c5d9c30825` (V2) | Stop merging credential metadata into generic model settings | Review `SessionRunnerModel.fromCatalogModel` and V1 provider plugin settings; preserve provider-specific auth metadata and exact lease; do **not** strip needed auth blindly |
| `5759491ca0` (V2) | Allow local configured providers to override Console-supplied versions | Compare with fork bootstrap-free catalog and multi-account authoritative merge; test precedence for all providers |
| `b5c223182c` (V2) | Defer dynamic npm provider fallback until after plugin SDK hooks | Review V1 fork plugin provider lifecycle and dynamic catalog; test user plugin hook precedence |
| `85699b5ec8`, `8f11d59d4c` (V2) | Model reasoning capability from variants and plugin-supplied variant preservation | Compare against fork V1 model picker and route capabilities; avoid UI-only mismatch fixes |
| `f29e281322` (V2) | Claude Agent provider | Existing fork Claude Subscription/SDK path has its own credentials, sessions, model discovery; compare behavior selectively, not wholesale replace |
| V2 model-switching / compaction fixes | Preserve valid reasoning state, avoid provider cache/token accounting regressions | Backport into V1 prompt compiler/compaction state with exact provider replay tests |

Other V1 tag changes are heavily CLI/TUI, release/installer, session sharing and removed upstream SaaS. Do not reintroduce OpenCode-branded updater, upstream installs, pruned Console/Stats/web/infra trees, removed local V1 API, or a default V2 runtime migration.

## Isolated sync progress and hold point

Branch `integration/upstream-v1.19.5-20261106` in sibling worktree `C:\Users\slooshied\WebstormProjects\opencode-upstream-v1.19.5-20261106`, based on committed main HEAD `7193978e53` (not dirty files).

1. [x] Fetch actual upstream `v1.19.5` and `v2.2.5` tags; confirm remote ancestry.
2. [x] Create isolated clean worktree and branch; preserve main dirty tree.
3. [x] Canonical `bun run fork:sync preflight v1.19.5` (21 manifest snapshot).
4. [x] `git merge --no-commit --no-ff v1.19.5` in isolated worktree.
5. [x] `bun run fork:sync resolve` auto-resolves 170 of 203 conflicts, preserves manifest union and prunes known dropped paths.
6. [ ] Manually resolve remaining **33** conflicts, and re-run `resolve` until none remain.
7. [ ] `bun install`, regenerate clients as required, `bun run fork:prune`, check no DROP path resurfaces.
8. [ ] Run `bun run fork:sync verify --tag v1.19.5` plus Core/OpenFork/App/Desktop typecheck and high-value integration tests.
9. [ ] Review deliberate unions/stubs, complete merge commit **only in integration branch**, then plan a safe integration into main after its ongoing changes are reconciled.

Manual conflicts cluster by:
- **Provider/model authority:** `packages/opencode/src/provider/provider.ts` (union-manual), `packages/core/src/v1/config/config.ts`, `packages/opencode/src/account/account.ts`, `packages/opencode/src/config/config.ts`. Fork account discovery and catalog projection are more advanced; preserve them. Config reasoning behavior has been separately backported to main.
- **Fork-owned install/release:** `packages/opencode/src/installation/index.ts`, `src/cli/{upgrade.ts,cmd/upgrade.ts}`, `script/{publish.ts,version.ts,release}`, `packages/opencode/script/publish.ts`. Upstream OpenCode 2 upgrade paths MUST NOT enter fork.
- **Security/sidecar/bootstrap:** `packages/server/src/middleware/authorization.ts`, `packages/opencode/src/project/bootstrap.ts`. Preserve fork PTY security and non-blocking bootstrap ownership before accepting unrelated upstream changes.
- **CLI and tests:** `packages/opencode/src/cli/cmd/{debug/agent.handler.ts,github.handler.ts,import.ts,pr.ts}`, test fixtures `provider.test.ts`, `message-v2.test.ts`, `tool/skill.test.ts`, `tool/task.test.ts`, CLI help snapshots. Preserve material improvements, regenerate appropriate snapshots, don't blindly accept either side.
- **Meta/generated/low-coupling:** `.gitignore`, `bunfig.toml`, `packages/opencode/src/skill/discovery.ts`, `share/share-next.ts`, `packages/sdk/openapi.json`, `packages/tui/src/{app.tsx,routes/session/index.tsx}`, etc. Generated OpenAPI must be regenerated. Some staging from upstream reintroduced unwanted SaaS and old workflows; prune before verification.

No merge commit or upstream push has occurred; the independent merge remains intentionally unresolved rather than being declared successful.

## Test evidence and limitations

Verified:
- Core title and terminal failure: **35 pass, 0 fail**, including anti-duplicate-auth replay.
- Config reasoning + V1 title failure: **10 pass, 0 fail**.
- Copilot conversion/stream: **31 pass, 0 fail**, including interleaved stream regression.
- Core `bun run typecheck`: pass after title and model-config changes; final post-Copilot run to check.
- OpenFork `bun run typecheck`: pass after title/code changes; final post-config run to check.

Broader V1 `test/session/prompt.test.ts` revealed a delegated-worker admission failure: expected `SessionPrompt.HostOwnedSessionError` but received `UnknownError`. That suite is not a clean baseline. This is a separate **P1** admission/provenance regression; do not classify it as an authentication/title regression without proof.

## Next controlled deliverables

**P0 closure:** inspect the selected title agent and `small_model` under effective settings, present provider/route provenance and sanitized 401/403 vs 404/no endpoint diagnostics, allow user to choose a currently served tool-capable model. Do not silently rewrite `small_model` to a guessed replacement, change account routing, or repeatedly retry unchanged auth. Pass one live title-generation call and one normal worker generation without exposing credentials.

**P1 upstream merge:** manually resolve all 33 in the isolated branch using `FORK.md` classifications, then run the canonical verify/prune/codegen gates. Main has a large unrelated dirty tree and must stay untouched until a reviewed integration path exists.

**P1 V2 donor review:** isolate credential-metadata/model settings, provider override precedence, plugin SDK fallback, model-capability variants, reasoning replay and compaction. For each candidate, write a fork-owner seam, positive and negative tests, bounded perf baseline if relevant, and acceptance criteria. Keep original upstream commit IDs in commit messages for provenance.

**Stop conditions:** code passing in a test does not imply live provider functionality. Full upstream release merge is not complete until all remaining conflicts, pruned trees, package install, generated clients, semantic verification, application tests and deliberate code review are closed. A failing live auth route remains an operational blocker regardless of CI green.
