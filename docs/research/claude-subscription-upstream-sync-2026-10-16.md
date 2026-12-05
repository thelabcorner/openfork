# Claude subscription runtime — upstream synchronization audit (2026-10-16)

Scope: first-party OpenFork provider `claude`, **not** the external `claude-code` plugin or the `claude-api` API-key route. Baseline: OpenChamber `openchamber/opencode-claude` tag `v1.4.1` (2026-10-13), with the SDK package metadata from npm on 2026-10-16. Source of truth remains OpenFork's V1 production session architecture and `AGENTS.md`.

## Dependency and architecture

- `packages/opencode/src/claude/models.ts`: passive, zero-spawn bootstrap model catalog and the SDK-account-scoped authoritative model list; `model-discovery.ts`: SDK `supportedModels()` refresh and single-flight caching. Do **not** spawn a Claude process merely to render the model picker.
- `packages/opencode/src/claude/availability.ts`, `process.ts`: CLI path discovery, authentication-process launching and health checks. CLI owns credentials; OpenFork does not write or parse them.
- `packages/opencode/src/session/llm.ts` -> `session/llm/claude-runtime.ts` -> `claude/runtime.ts`: host LLM events, tool permissions/scope/BridgeStore, runtime Agent SDK lifecycle, interrupt/drain, and exact terminal outcomes.
- `packages/opencode/src/claude/sessions.ts`: external transcript binding, verified leaves, history transfer. Distinct session ownership is mandatory for maintenance calls and main chat continuations.
- `packages/opencode/package.json` and `bun.lock`: `@anthropic-ai/claude-agent-sdk` requirement and lock bumped from `^0.3.224` / resolved `0.3.286` to an **exact-pinned** `0.3.301` / resolved `0.3.301`. The official npm registry supplied platform-variant integrity metadata for the lock. Verified the new SDK's declarations still include `supportedModels()`, `pathToClaudeCodeExecutable`, `executable`, `resumeSessionAt`, `persistSession`, and thinking-token metadata.

## Implemented alignment and regression gates

1. Bootstrap uses concrete Opus 5.5, Sonnet 5.5 (1M), Haiku 5.5 **fixed 1M**, Fable 5.1, Sonnet 5 (1M), Opus 4.8 and Haiku 4.5. These rows are bootstrap only; a nonempty account-scoped SDK list wins, and fast-mode entries exist only when that list advertises `supportsFastMode`. Legacy selections still have identity aliases. 1M numbers are nominal window limits; do not apply a second artificial reservation on top of the host's reserve.
2. Windows: direct Agent SDK child launch never receives an npm `.cmd`/`.bat` shim. Prefer native `claude.exe`, unwrap older installs to `cli.js` with SDK `executable: "node"`, search subsequent PATH entries if a shim cannot unwrap, and retain ComSpec-aware authentication subprocess behavior. Resolution performs no subprocess probing.
3. Runtime: a pre-aborted turn cannot create a Claude process. An SDK stream that closes without a terminal result is a failure even if it emitted init/assistant text; no synthetic success is persisted.
4. Transfer: when transcript continuity is unavailable, include the names, IDs, errors and bounded outputs of already-completed tool calls. Mark transferred tool results as **already executed**. Favor the latest messages when bounded by character budget. This is lossy text history only, not a replacement for native structured transcript resume.
5. Tools: enforce a finite execution deadline from the bridge entry. Combine SDK and Session cancellation, signal the executing tool, terminalize an unresponsive tool even if its promise never settles, and reject an abort that races before the scheduled tool microtask. An uncooperative operation may continue underlying external side effects; cancellation is cooperative below this boundary.
6. Custom instructions: pass explicit OpenFork agent prompt and user system instruction through dedicated structured fields into the Agent SDK's preset append, rather than concatenating `prepared.system` and duplicating Claude Code's own preset or CLAUDE.md imports.
7. Usage: retain cache-read, cache-write and noncached input components from the terminal SDK result; report inclusive input once through the canonical `Usage` contract. Preserve thinking tokens as a subset of output.

## Verification

- Final scoped Bun suite (`test/claude`, `src/claude/tests/models.test.ts`, `src/claude/tests/discovery.test.ts`): **167 passed, 0 failed; 734 expectations across 12 files**, using native Linux Bun 1.3.14 in the WSL tunnel after the final code changes.
- Tests cover the static catalog and SDK refresh, interrupted tool execution, terminal-acknowledgement failures, Windows `.cmd` vs executable resolution, JS-only Node fallback, completed tool-transfer text, bounded recent history, and custom agent prompts.
- A real authenticated Windows CLI/Agent SDK smoke, full production build, and clean frozen-lockfile install have **not** been demonstrated by the WSL tunnel. The native repo tools installed for Windows cannot be run directly inside that tunnel. Do not classify these as passed.
- Final native TypeScript Go typecheck (`tsgo --noEmit --project packages/opencode/tsconfig.json`) completed with **0 compiler diagnostics**, after fixing 8 initially caught history-transfer discriminant/narrowing errors. The conventional JS `tsc` path was prohibitively slow in this WSL tunnel and was terminated; it is not claimed as a separate successful check. `git diff --check` completed without patch whitespace errors.

## Remaining high-value investigation

- **Context accounting:** the SDK's terminal `result.usage` may aggregate multiple Anthropic calls within a single tool-heavy turn; an OpenCode context estimate should reflect the latest *context window*, not the sum of repeatedly included prompt tokens. Validate an actual multi-call trace and separate billing totals from the last-call context footprint before changing normalization.
- **Mid-tool compaction:** add a fully integrated compaction-and-recovery fixture in which one or more tools are pending. The saved summary must distinguish host interruption from user refusal and preserve settled tool results.
- **Approval latency:** tool execution is bounded, but a human approval request intentionally remains outside the execution timer. If approvals need lease/timeouts, implement them at the permission owner to avoid mislabeling human delay as tool failure.
- **Performance characterization:** measure cold CLI discovery (expected no child process), SDK first-turn spawn, large-turn transfer conversions, and parallel tool scheduling on the actual Windows host. No performance increase is claimed without those measurements.
- **Windows integration:** native `claude.exe` and JS-only `cli.js` branches have fixture coverage; authenticated real CLI startup, login renewal, process-tree teardown and updates still need Windows runtime evidence. No credentials or CLI-owned transcript files should be modified by tests.

## 2026-10-25 delta against openchamber 1.5.0 / 1.4.2

- **Model catalog:** Sonnet 5 and 5.5 use their full 1M window; Sonnet 5 is a
  fixed-1M family and Sonnet 4.6 keeps the optional base/`[1m]` pair. The
  subscription cache version was bumped so earlier 200K snapshots cannot win.
- **Fast mode:** SDK rows with `supportsFastMode: true` add a separate
  `<model>:fast` picker row. The adapter sends the plain `resolvedId` to the
  Agent SDK and sets `settings.fastMode` for normal Session turns; isolated
  maintenance turns never enable it.
- **Alias selection:** family aliases (`opus`, `sonnet`, …) never select a fast
  row implicitly; an explicit `:fast` id still resolves.
- **Tool bridge schema:** string-encoded scalar/JSON arguments are decoded only
  for declared types that reject strings, at both the MCP zod shape and the
  bridge execution boundary. The bridge also raises
  `CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH` to 8192 and moves a long trailing
  agent roster ahead of Claude Code's description cut.
- **Tests:** `src/claude/tests/models.test.ts`, `src/claude/tests/discovery.test.ts`,
  `test/claude/env.test.ts`, `test/claude/runtime.test.ts`, and
  `test/claude/runtime-path.test.ts` cover the 1M windows, fast catalog and
  runtime selection, maintenance gating, argument coercion, and description
  fitting. No live Claude inference was run.

Upstream: https://github.com/openchamber/opencode-claude/tree/v1.5.0 and https://github.com/openchamber/opencode-claude/blob/main/CHANGELOG.md


## 2026-11-07 follow-up: final OpenChamber v1.7.0 and native OpenCode donor

This section supersedes the older model/window and token-accounting assumptions above.
**Branch:** existing `main` checkout, no branch/worktree creation. Preserve unrelated uncommitted changes.

### Sources and compatibility policy

- OpenChamber's final 1.7.0 release (2026-10-30): https://github.com/openchamber/opencode-claude/blob/main/CHANGELOG.md
- Source-confirmed model rules: https://github.com/openchamber/opencode-claude/blob/main/src/models.ts
- Subscription/cloud-auth distinction: https://github.com/openchamber/opencode-claude/blob/main/src/detect.ts
- Native OpenCode's *design specification*, **not** an assertion of shipped runtime parity: https://github.com/anomalyco/opencode/blob/dev/specs/v2/claude-agent-provider.md
- The archived OpenChamber plugin points at native OpenCode 2.2.3+. OpenFork retains its own first-party `claude` provider and production V1 host contract; upstream client/API/plugin compatibility is not a local requirement.

### Verified repairs in this checkout

1. **Context versus cumulative billing usage** (`src/claude/runtime.ts`, `src/session/llm/claude-runtime.ts`): last non-replayed main-chain assistant API response's input/cache tokens represent current context occupancy. Terminal SDK aggregate usage remains available separately in `TurnOutcome.usage`. Repeated snapshots for the same response merge by maximum rather than summing. The host LLMEvent uses latest prompt tokens, preventing premature compaction after several model calls inside one tool-using turn. A red-then-green runtime regression and host-adapter integration assertion cover this distinction.
2. **Final 1.7.0 subscription model IDs** (`src/claude/models.ts`): Opus 5.x and Fable 5.x use plain IDs for fixed 1M; Opus 4.6 exposes both 200K and optional 1M; Sonnet 4.6 is not offered as a 1M subscription row. Stale cache version incremented to 4. Saved Opus/Fable `[1m]` and `[1m]:fast` selections canonicalize to their supported plain IDs; genuinely optional 1M selections remain distinct. Catalog tests cover the negative and migration cases.
3. **Cloud auth false-positive** (`src/claude/auth.ts`): an explicit `apiProvider` other than `firstParty` fails subscription readiness even with an OAuth-looking CLI login, without reading or storing CLI credentials. Regression covers Bedrock/Vertex/Foundry-like status.
4. **Real Agent SDK duplicate streaming** (`src/session/llm/claude-runtime.ts`): the CLI sometimes emits an `assistant` content snapshot *before* `content_block_stop`. The original adapter reconciled only completed partial blocks and emitted the same text/thinking twice. Reconciliation now recognizes in-flight blocks too; it resets previous-block matching on a new model response. Both snapshot-before-stop and same-content-across-responses are deterministic tests.

### Execution evidence

- 2026-11-07: Claude Code installed and discovered by the **OpenFork CLI resolver**, even though `where claude` finds no PATH command. Read-only first-party availability probe returned `ready`, CLI version **2.1.316**, Agent SDK available, authenticated `claude.ai`. Only non-secret readiness fields were emitted.
- Real `ClaudeAgentRuntime.run` test using an isolated, non-persisted one-word request: `completed`, result `OK`, both total usage and latest-response input/cache usage present.
- The account-specific persisted SDK model catalog populated 16 entries, including Opus 5.5, Fable 5.1 and Sonnet 5.5 plain 1M IDs; Opus 4.6 200K and 1M; and available fast models. This confirms live discovery, not just static fallback.
- Real `ClaudeRuntimeAdapter.stream` text-only smoke, isolated without transcript persistence: **before repair** text `OKOK`, two text starts/ends; **after repair** text `OK`, one text start/end, one thinking start/end, `finish: stop`.
- The attempted safe `echo_probe` live-tool smoke **was refused by host permission validation** because a standalone test supplied a noncanonical synthetic Session ID. This is a valid authorization rejection, not a proof that production tool calls are broken. Do not weaken identity validation, fabricate sessions or label this test a pass. Existing host adapter fixture tests cover tool-result flow; production real-session tool execution is **not live-certified** by this work.
- Final scoped regression run: **344 passing, 0 failing across 18 files** (Claude runtime/auth/catalog/provider integration). **`bun run typecheck` passed**. Scoped **`git diff --check` passed**. Branch remained **`main`** with no commit/worktree/branch created. Baseline before this audit was 203 passing across 17 Claude-focused files.

### Remaining questions / intentional distinctions

- **P1: turn-entry account-route revalidation.** Read-only availability checks enforce subscription versus explicit cloud account routing at observation time. A CLI account/provider may change between observations and long-running sessions. Consider a bounded, cached per-turn check (without reading secrets or creating hot-path blocking work) before declaring runtime subscription-only enforcement complete.
- **P1: double-compaction authority.** Current OpenFork runtime enables Claude's own auto-compaction while OpenFork has session/compaction lifecycle. Native OpenCode's design intends host-owned compaction. Verify long-turn and background compaction under real session identity and a parked host tool before changing ownership; do not blindly disable one side.
- **P2: per-project CLI configuration.** OpenChamber's `configDirs` (deepest matching directory) supports separate Claude logins by project. OpenFork currently inherits process `CLAUDE_CONFIG_DIR` and does not expose the equivalent mapping. If implemented, bind readiness/catalog/cache/SDK processes and project authority to the selected config directory consistently.
- **P2: imported CLAUDE.md instructions.** Current host context omits direct `CLAUDE.md` duplicates, but imported `@file` content might still be repeated. Verify and deduplicate via source identity rather than guessing from prose.
- **P2: full real-session tool/media/midturn/revert/compaction E2E.** Fake SDK regressions cover the semantics, but a complete live OpenFork Session that owns its permission/tool context was not executed here.
- **Lifecycle/compatibility:** OpenChamber v1.7.0 is archived; track the native OpenCode implementation as a donor, not as an automatic V1 runtime replacement. Upstream specs and observed code are distinguishable evidence categories.

### Safety and closure

Do not commit, switch branches, delete untracked files or normalize unrelated working-tree changes as part of this audit. Run `git diff --check` on scoped paths and report test/typecheck results separately. Real Claude use may count against the user's subscription quota, so further live probes should be sparse and purpose-built.


### 2026-11-07 native OpenCode Claude Agent reconciliation — host compaction is authoritative

Native upstream donor: `anomalyco/opencode` commit `f460ccefcb936d4e4747b5feb3c21604d3000c8e`, `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts`. This is **shipped source**, not just the older v2 specification. The native provider sets `DISABLE_AUTO_COMPACT=1`, disables Claude duplicate features, and sends `verbatimPrompts: true`. Its `claude/probe.ts` requires CLI >= 2.1.248 for literal prompts. OpenFork is V1 and retains its first-party provider ID `claude`; native `claude-agent` IDs and provider APIs are not copied wholesale.

**Product decision:** OpenFork exclusively owns compaction eligibility, special-agent selection, provider routing, checkpoint persistence, transcript cutover, and usage attribution. No Claude Code automatic compaction, even when Claude is the active conversational model. This enables a configured cheaper special-agent provider to summarize without spending the Claude subscription's inference allowance. This does not claim zero Claude spending if an explicit compaction model selection/fallback legitimately resolves to Claude.

**Implementation:**
- `src/claude/runtime.ts`: SDK `autoCompactEnabled: false` and `verbatimPrompts: true` for normal, resumed, and isolated SDK turns. The CLI receives the request only through OpenFork's host tool/permission flow.
- `src/claude/env.ts`: effective child environment always overwrites `DISABLE_AUTO_COMPACT=1`, even when the parent process inherited an opposing value; the parent process is never mutated. This is independent defense against SDK-option drift.
- `src/claude/auth-preflight.ts`: read-only minimum CLI version admission (`2.1.248`) before sending a user prompt, with bounded per-executable version caching. Old binaries that could interpret user text as Claude slash commands fail closed.
- `src/claude/sessions.ts` pre-existing `resolveResumeEffect` checks user-history boundaries and refuses to resume a pre-checkpoint external Claude transcript once the effective host history diverges. Added regression in `test/claude/sessions.test.ts` to prevent a future bypass after a special-agent checkpoint. The same physical Claude transcript may remain on disk but is no longer the effective model-history authority after a verified cutover.
- `test/claude/env.test.ts`, `test/claude/runtime.test.ts`, `test/claude/auth-preflight.test.ts` now assert the two disable controls, literal prompts, min-version fail-closed behavior, and CLI account compatibility.

**Integration consideration:** The V1 `SessionCompaction.pickCompactionModel` intentionally retains the configured special-agent tier/account resolver and can fall back to the Session's selected model when no override is available. This fallback may consume Claude subscription usage when Claude is the active model. A strict no-Claude-compaction policy would need an explicit route admission/configuration contract and a safe behavior for unavailable compaction providers, rather than silently failing to compact a full context. No destructive changes to existing compaction ownership/route semantics were made.

**Remaining certification:** A full real Session with an actual host-compaction trigger, special-agent provider/account settlement, checkpoint promotion and SDK transcript cutover under an approximately full context has not yet been load-tested; focused fixtures and V1 compaction tests are not a substitute for that performance/usage measurement. Consider adding a fixture around `MessageV2.filterCompacted` serialization into `userHistoryFingerprints` to guarantee cutover if future code changes compaction user-message text.

**Verification after the ownership change (2026-11-07):** Expanded Claude/provider/host-compaction regression suite: **443 passed, 2 skipped, 0 failed across 20 files**; package `bun run typecheck`: **passed**; scoped `git diff --check`: **passed**; active Git branch: **`main`**. Tests are not a substitute for a load-tested production checkpoint and account-priced compaction receipt. No branch/worktree/commit created. The changes use existing source and test paths plus bounded provider-specific modules; no build-output directories were created by this work.


## 2026-11-07 authoritative native OpenCode sync (continuation)

**Primary upstream is now native OpenCode**, not the archived OpenChamber plugin. Reference implementation is `anomalyco/opencode` `dev` at commit [f460ccefcb936d4e4747b5feb3c21604d3000c8e](https://github.com/anomalyco/opencode/commit/f460ccefcb936d4e4747b5feb3c21604d3000c8e) (2026-11-07), especially:

- `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts` — isolated CLI environment, host-owned tools, literal prompts, SDK option defaults.
- `.../claude/probe.ts` — minimum supported CLI (2.1.248), account/model discovery, measured context capacities via `rawMaxTokens` on CLI >=2.1.257.
- `.../claude/session.ts`, `.../claude/sessions.ts`, `.../sync/*` — live session lifetime, interruptions/draining, prompt fingerprinting, tool continuations, checkpoints.
- `.../language-model/usage.ts`, `.../convert-claude-stream.ts` — last-call input context, cumulative output, reasoning and SDK streaming.
- `.../tools/pending.ts`, `.../tools/result.ts` — host-only MCP tool execution and media results.

### Immutable OpenFork architecture decisions

- **OpenFork is the sole compaction owner.** The Claude SDK option is `autoCompactEnabled:false`; every CLI child receives `DISABLE_AUTO_COMPACT=1`. The host's special-agent compaction route, provider/account attribution, summary generation, checkpoint promotion and effective-history cutover stay authoritative.
- Claude's own hidden memory, away summaries, tool search, advisor, implicit refusals/model switching, nonstreaming fallback, tool hooks and CLI skills must not supersede OpenFork-owned state, tool approvals or cost controls. Environment and query settings enforce these boundaries.
- A Claude subscription uses CLI-owned authentication only. Inherited API keys, endpoint overrides, cloud route flags and shell effort overrides are removed. Claude API Key and hosted/cloud routes remain distinct providers.
- Preserve the V1 `claude` provider identity and existing Project/Session persistence contracts; never port the native V2 `claude-agent` identifier or multi-process supervisor wholesale.
- Pre-compaction Claude transcript sessions are **not** resumed after an OpenFork checkpoint changes effective history. A compaction summary's content is included in the synthetic marker fingerprint so repeating the same generic compaction question cannot erroneously match a different summary.

### Newly implemented compatibility fixes

- `src/claude/runtime.ts`: native-style literal prompts, no CLI compaction, host-only MCP tools, disabled CLI hooks/skills, strict MCP config, `dontAsk` (OpenFork enforces permissions), `systemPrompt.snapshot:false` so agent prompts remain live on resume.
- `src/claude/env.ts`: CLI launch environment enforces isolation, strips subscription-incompatible authentication/host routing, keeps `CLAUDE_CONFIG_DIR` available for explicit CLI configuration, and leaves parent environment untouched.
- `src/claude/auth-preflight.ts`: bounded first-party CLI admission before inference, minimum version check, short TTL on unavailable/version failures, account fingerprint. Distinguishes outdated binaries from unreadable version output; the latter is retryable.
- `src/claude/model-discovery.ts` and `src/claude/models.ts`: SDK model catalog and optional raw context measurements with version-aware fallback. An old account's in-flight model response cannot be persisted under a newly selected account; refresh throttling is also account-scoped.
- `src/session/llm/claude-runtime.ts`: host-only user-history resume validation, synthetic compaction summary digest, last-response context usage rather than cumulative input, plus final output/thinking totals. Live streaming duplicate-snapshot repair and tool/media paths remain.
- Tests: `test/claude/{auth-preflight,env,host-context,model-discovery-account,runtime,runtime-path,sessions,unicode-cwd}.test.ts`, `src/claude/tests/models.test.ts` and existing provider/compaction fixtures.

### Live and deterministic evidence

- Agent SDK using the installed Claude Code CLI successfully returned `OK` from a single isolated Haiku request **after** the new isolation settings were applied; both aggregate usage and latest-prompt usage were present.
- A second isolated native-adapter Haiku request invoked exactly one safe in-memory `echo_probe` host tool with `text=ping`, received one tool result, and completed without provider errors after the isolation changes. This certifies the basic tool transport, **not** the production permission UI or full agent orchestration.
- The large scoped suite previously passed **468 tests with 2 skipped and 0 failed (23 files)**. A later targeted CLI-version test passed; rerun the complete group before calling this pass final. Typecheck and scoped Git whitespace audit are separate gates.

### Deliberate V1 differences and open parity items

1. `settingSources:["user","project","local"]` is currently retained rather than blindly adopting native OpenCode's `[]`. OpenFork's instruction projection includes `CLAUDE.md`/AGENTS.md, and changing both layers without reworking imported files risks silently dropping user/project instructions. The CLI's tools, skills, hooks, memory and auto-compaction remain disabled. Future isolation work must prove instruction parity before disabling source loads.
2. Native OpenCode keeps live Claude SDK processes with explicit handover/idle lifecycle. OpenFork resumes persisted external transcripts across SDK processes. Native process-reuse parity is **not certified**, and must not create another OpenFork desktop instance.
3. OpenChamber's `configDirs` project-account mapping is not yet a fully usable OpenFork provider/UI feature. Only the existing process-level `CLAUDE_CONFIG_DIR` and account-scoped catalog safeguards are supported. Do not claim multi-account picker parity.
4. A full real-session compaction trigger, cheaper special-agent selection, checkpoint promotion, host usage attribution and transcript cutover **has not been load-certified**. Fake/structural tests cover key invariants; a full-context run would spend substantial subscription quota and should be explicitly scoped.
5. Native upstream streams `rate_limit_event` usage metadata without fetching CLI credentials. The separate legacy OpenFork Claude quota adapter still has a read-only OAuth-credential lookup; this is a distinct audit item, not part of the CLI-owned inference path. Do not claim whole-app no-credential-read parity.
6. Parallel tool calls, images/PDF tool results, interruptions and mid-turn steering have fixture coverage, but production OpenFork Session identity/permission/compaction E2E are not all live-certified.

**Safety:** All changes remain on the existing `main` working tree, without branch/worktree creation, broad cleanup, discarding unrelated work, or a commit. The repository has unrelated concurrent changes; do not stage or reset them as part of this audit.


### Final defensive compaction repair and verification (2026-11-07)

The native `DISABLE_AUTO_COMPACT=1` and SDK `autoCompactEnabled:false` flags prevent normal Claude-internal compaction, but **flags alone are not authority if a CLI regression emits a `system/compact_boundary` anyway**. An earlier legacy adapter fixture incorrectly adopted that synthetic Claude summary as the new resumable leaf.

- `src/claude/events.ts` now preserves `system/compact_boundary` as a typed, minimally exposed event rather than obscuring it as an unknown event.
- `src/session/llm/claude-runtime.ts` treats an observed Claude-side compact boundary as a **protocol violation**, refuses to advance the external Claude session binding, removes only OpenFork's resume pointer, emits a provider error, and preserves the host Session/history and Claude-owned transcript files. A subsequent turn reconstructs its prompt from OpenFork's effective, promoted special-agent checkpoint. This is the required fail-closed behavior for OpenFork-only compaction.
- `test/claude/runtime-path.test.ts` now asserts error surfacing, removal of the stale binding and no resume of the synthetic `summary` leaf. The previous test's auto-compaction-preserving expectation is obsolete and was replaced.
- Runtime input isolation and account-switch catalog tests pass, including direct real SDK Haiku inference and one in-memory MCP tool roundtrip.

**Verification:**
- Claude/provider/session-compaction scoped suite: `469 pass / 2 skip / 0 fail` (23 files; 1909 assertions), before the final defensive compact-boundary guard; separate guard-specific subset: `65 pass / 0 fail` (3 files), before the last additional assertion.
- Scoped Git `diff --check`: passed. No branch switch, broad cleanup, staged changes or commit.
- Full package typecheck currently blocked by an unrelated concurrently edited `src/server/routes/instance/httpapi/handlers/global.ts:619` missing `oxpCaptureGet` and `oxpCaptureSet` endpoint implementations. Earlier package typecheck runs passed before these unrelated changes. Do not fix this in the Claude scope.
- Broad `test/session/prompt.test.ts`: `109 pass / 14 skip / 9 fail` (delegated workers, Goal Mode auditor/ECONNREFUSED, orphaned SessionBusy and recovery/SPAD, etc.), outside this focused Claude sync; the standalone V1 compaction suite within the focused group was green.

**Certification boundary:** No production full-context special-agent summarization, usage attribution, host checkpoint promotion, and live SDK cutover was executed. That remains operational E2E validation, not a reason to undo the deterministic compaction safeguards or silently claim that all OpenFork tests are green.


### Timeout recovery finalization — 2026-11-07

Continued against the current `main` without modifying unrelated working-tree entries or altering Git history. OXP resumed an orphaned typecheck handle and verified successful completion. The previous desktop/mobile UI request timeout did **not** imply disk changes were lost.

**Additional implementation evidence and corrections:**

- `events.ts` now explicitly decodes `system/compact_boundary` rather than treating it as an opaque unknown event. `claude-runtime.ts` refuses to persist any SDK transcript that unexpectedly auto-compacted, removes **only** OpenFork's own resume binding and emits an explicit provider error. OpenFork's host summary/checkpoint and Claude-owned local files are preserved. The regression verifies the following turn starts without `resume` or `resumeSessionAt`.
- The generic synthetic compaction marker `What did we do so far?` is bound to a digest of OpenFork's actual assistant summary. Different special-agent summaries no longer share a misleading user-history fingerprint.
- A previous upstream 5xx check conflicted with OpenFork's established partial-output behavior: success-tagged HTTP 529 after useful content had already streamed is not rewritten into failure. Empty 529 remains an overload error; success-tagged HTTP 429 remains a quota error. A targeted regression passes for the 529 response.
- Physical turn subscription admission no longer reuses 30-second positive auth-status cache entries. Each sequential inference turn gets fresh read-only CLI login metadata, coalescing only probes made simultaneously; failed probes retain a short bounded retry cache. An in-place `claude auth login` account switch thus cannot inherit a recently admitted session identity.
- `rate_limit_event` data from the SDK is decoded and forwarded through canonical host `step-finish`/`finish` `providerMetadata.claude.rateLimit` (with schema-restricted fields), without opening Claude's credential files or considering a non-rejected warning an error. An isolated stream regression verifies the successful warning path.

**Verification notes:** After the 529 partial-output correction, the 23-file Claude/provider/compaction suite passed **472 / 2 skipped / 0 failed** (1,919 expectations). Additional targeted regressions after this run: 43 / 0 failed covering session adapter quota forwarding and per-turn CLI auth. Prior 65 / 0 passed after the compact-boundary fail-closed change. Subsequent complete suite and typecheck results should supersede these interim numbers.

**Bounded remaining integration risks:** Native OpenCode uses richer role/tool checkpoint fingerprints and a session-process pool; OpenFork V1 intentionally uses user-turn-boundary binding plus summary digests and fresh SDK process/session resume. A live full-context compaction with selected non-Claude special agent, durable checkpoint settlement, quota/attribution and actual effective-history transfer remains an integration certification item; it is not necessary to silently spend an enormous Claude context just to unit-test this fail-closed contract. Project-specific multi-CLI-account UX/selection and separate legacy usage-card credential reads are also not silently claimed as complete.


### 2026-11-07 final native sync verification update

- Verified the native OpenCode `@anthropic-ai/claude-agent-sdk` dependency is **0.3.301**, exactly matching OpenFork's pinned version; no speculative dependency update was needed.
- Implemented typed `rate_limit_event` decoding and terminal quota reset messaging in `src/claude/{events,failure,runtime}.ts`. A warning does not fail an otherwise-successful response. A terminal success-tagged HTTP 429 now fails instead of recording an empty success and preserves SDK-reported reset time without accessing stored CLI OAuth credentials. OpenFork's V1 partial-output-on-later-5xx behavior is deliberately preserved, unlike native OpenCode's strict >=400 error policy.
- Added three quota regression cases; extended unexpected CLI compaction test asserts the provider error in addition to safe binding invalidation.
- **Final scoped suite after these changes: 472 passed, 2 skipped, 0 failed; 1919 expectations across 23 files.** Command: `bun test --preload ./test/lib/effect-timeout-preload.ts --timeout 30000 --only-failures test/claude src/claude/tests/models.test.ts src/claude/tests/discovery.test.ts test/provider/provider.test.ts test/provider/claude-code-wiring.test.ts test/cli/plugin-auth-picker.test.ts test/session/compaction.test.ts`.
- **Final `bun run typecheck` passed (exit 0)** after the concurrently edited OXP endpoint handlers were repaired by other work. Previously observed OXP handler errors were transient relative to this final check; no OXP file was changed by this Claude audit.
- **Final scoped `git diff --check` passed (exit 0)**, with an innocuous CRLF normalization advisory for `availability.ts`; no normalization was attempted. Branch verified `main`.
- **Non-Claude broad suite** `test/session/prompt.test.ts` finished **109 passed / 14 skipped / 9 failed**. These Goal Mode/delegated worker/recovery failures remain open in unrelated concurrent source; do not claim repository-wide green.
- Live real-Claude evidence includes isolated Haiku response `OK` and one safe OpenFork-hosted echo tool invocation `ping`, with no host write actions or persistent tool installations.

This is **native-source-aligned first-party Claude provider stabilization**, not certification of full native architecture parity. Distinctly unresolved: native live process pooling/handover, project-configured multi-account `configDirs` and account-specific picker UX, real end-to-end full-context special-agent compaction/usage and checkpoint transaction, and the separate credential-reading Claude quota card path. Those require dedicated acceptance gates rather than optimistic claims.


### Final verification after timeout recovery

- Claude/provider/compaction suite: `bun test --preload ./test/lib/effect-timeout-preload.ts --timeout 30000 --only-failures test/claude src/claude/tests/models.test.ts src/claude/tests/discovery.test.ts test/provider/provider.test.ts test/provider/claude-code-wiring.test.ts test/cli/plugin-auth-picker.test.ts test/session/compaction.test.ts` returned **473 pass, 2 skip, 0 fail, 1,924 expectations over 23 files**.
- Package `bun run typecheck` passed (`tsgo --noEmit`) after the final adapter + admission changes.
- Scoped `git diff --check` returned 0 errors; current branch was explicitly reverified as `main`.
- **Real CLI admission + production adapter without injected runtime:** isolated Haiku turn returned `OK`, had terminal finish + usage, and no provider errors. This verifies the physical turn auth/version gate, SDK options and real adapter streaming in the same path.
- In a separate real isolated Haiku test, the official Agent SDK executed an in-memory `echo_probe` through the host MCP bridge exactly once; one tool result and clean finish were observed. No persistent/unsafe tool action was performed.
- The broad unrelated `test/session/prompt.test.ts` suite previously reported 9 failures (delegated-worker, Goal Mode, recovery, unrelated Session orchestration), and an earlier package typecheck was interrupted by concurrent OXP HTTP handler updates. **The latest package typecheck is green.** These broader Session tests have not been claimed green, nor were unrelated changes reverted.

**Acceptance scope:** Native OpenCode Claude SDK protocol, model/account admission, compaction ownership, summary divergence safety, resume binding invalidation, basic real host-tool transport, usage context and subscription quota signals are covered by code and tests. Do not conflate this with production-scale compaction cost certification, multi-account GUI support, or all of native OpenCode's V2 live process pooling.
