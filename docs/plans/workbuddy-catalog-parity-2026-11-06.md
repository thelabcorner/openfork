# WorkBuddy model-catalog parity — investigation and executable plan (2026-11-06)

**Status:** LIVE PERSONAL CATALOG + FREE GENERATION + ISOLATED FRONTEND CERTIFIED — WB-0–3 implemented and verified; WB-4 global/personal catalog parity and Hy4 free generation verified against real stored credentials, enterprise tenant/other model executions still pending; WB-5 browser/UI verified in an isolated current-source server, installed desktop rollout and release sign-off pending. No production deploy/commit.  
**Planning method:** user-supplied `code-planning-skill-v1.0.0(1).zip` (`code-planning/SKILL.md`, v1.0.0), deep/ExecPlan discipline.  
**Repository:** `/webstormprojects/opencode` (main; pre-existing uncommitted cross-package work must be preserved).  
**Ownership:** WorkBuddy provider adapter + selected-provider discovery + V1/fork catalog transport + shared V2-style picker. Do NOT migrate the local API onto upstream current/V2 for this feature.

## Goal and bounds

Opening the OpenFork model picker and choosing WorkBuddy must expose the **current, eligible, account-specific WorkBuddy models**, including promotions and accurate credit rates, after one bounded asynchronous refresh, without blocking provider-list startup or changing account routing. Reopened pickers must not remain stale for the lifetime of a process. Exact live-current availability is *not* established by the local cache alone; verify against the authenticated endpoint before claiming parity.

Non-goals: reverse-engineering credentials, rewriting Tencent binaries, inventing model IDs, treating unknown prices as free, broad upstream sync, or changing any unrelated provider.

## Evidence inventory (observed)

1. **User screenshots, 2026-11-06:** official WorkBuddy picker contains Hy4, Hy3 (both Free now / 0.00x), DeepSeek V4.1 Flash (0.11x), GPT-6 Astra (6.67x), GPT-6.1 Sol (1.33x), GPT-6 Sol (1.33x), GPT-6 Luna (0.07x). Gray OpenFork picker instead displays `Hy4 Preview`, `MiniMax M3`, `Kimi K2.5/K2.6`, `GLM-5V Turbo/5.1/5.2`.
2. **Exact match of gray picker with hardcoded fallback:** `packages/opencode/src/plugin/workbuddy.ts:302-310` defines exactly these seven Global fallback entries. `catalogForLocal` at :1371-1381 reads cached catalog or falls back to that list.
3. **Live path is not the ordinary list path:** `WorkBuddyPlugin.provider.models` at `workbuddy.ts:2116-2118` materializes `local`; `.discoverModels` at :2119-2122 materializes `live`. `packages/opencode/src/provider/provider.ts:3466-3468` implements passive `Provider.list` using `currentState()`, whereas `getModel` at :3812 explicitly calls `ensureProviderDiscovery`. The picker uses `model.list()` in `packages/app/src/components/dialog-select-model.tsx:284-292,1608-1611` and frontend provider queries `packages/app/src/context/global-sync/bootstrap.ts:354-380`. Therefore opening the picker does not require live WorkBuddy discovery.
4. **One-shot discovery state:** `packages/opencode/src/provider/provider.ts:3412-3464` stores `discoveryPromises.get(providerID)` and never clears a settled promise. The WorkBuddy adapter's five-minute TTL in `workbuddy.ts:145,1384-1396` cannot refresh a long-lived Provider State unless that state is recreated. Also, the backend discovery error is silently swallowed at `provider.ts:3455`; no freshness/error signal reaches the picker.
5. **Official 2026-11-06 resolved catalog:** `~/.workbuddy-ai/cache/acc-product-config-v3.json` was written at ~20:09 Central (same minute as current desktop login). It contains 23 model records, of which 21 are in `agents[name=cli].models`. Exact current model IDs include `hy4free`, `hy3`, `deepseek-v4.1-flash-sg`, `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6-sol`, and `gpt-6-luna`; credit strings are `x0.00, x0.00, x0.11, x6.67, x1.33, x1.33, x0.07`, respectively. `hy4std` exists separately at x0.29. Do NOT alias `hy4-preview` to `hy4free` without a proven migration rule.
6. **ASAR/CLI inspection:** installed `%LOCALAPPDATA%/Programs/WorkBuddyAI/resources/app.asar`, app version 5.9.4; unpacked CLI package `@genie/agent-cli` version 2.165.0, bundle `cli/dist/codebuddy-lite-wb.mjs`. `CloudProductProvider` still calls `/v3/config` (bundle offset ~8,892,525) and resolves cloud overlays. `main/workbuddy-product-config.js` merges bundled, local, and remote product-config layers; exposes the resolved configuration to CLI via `ACC_PRODUCT_CONFIG_V3` or `ACC_PRODUCT_CONFIG_PATH`. Its sibling bundled `cli/product.json` has 30 model records and older IDs, so **bundled defaults must not be considered the live official picker**.
7. **Promotion schema defect:** actual cache `modelPromotions[]` has `id:hy4-free-trial-202611`, `modelIds:[hy4free]`, `badge.label:Free now`, `discount.factor:0`, and a Nov 4–16 (Asia/Shanghai) schedule. Hy3 promotion maps `modelIds:[hy3]`. OpenFork `promotionLabels` at `workbuddy.ts:1119-1134` ignores `modelIds` and guesses targets by regex `id.replace(/-fr.*$/,"")`: Hy4 incorrectly resolves to `hy4`, not `hy4free`.
8. **Default-context mismatch:** actual `hy4free.contextWindow.defaultLength=200000`, `supportedLengths=[200000,1000000]`, and `maxInputTokens=1000000`. Parser at `workbuddy.ts:1028-1029` prefers `maxInputTokens` over `contextWindow.defaultLength`, so the canonical model may advertise the maximum rather than the published default; the selectable alternative is inverted. Verify transport semantics before correcting.
9. **CLI version mismatch:** `packages/opencode/src/plugin/workbuddy-identity.ts:31-37,66-97` looks only for nested `@tencent-ai/codebuddy-code` version, falling back to CLI 2.137.1, even though current installed `@genie/agent-cli` is 2.165.0. Local probe of `resolveWorkBuddyIdentity()` returned app 5.9.4 / CLI 2.137.1. Whether server gates on this is **unknown**, not established.
10. **Enterprise merge mismatch (fixed in source; live gate still open):** the earlier first-success-wins logic discarded enterprise models. Installed CLI `ModelsProductProvider` uses `SmartMerge`, and only enterprise models tagged `chat` augment agent eligibility. `workbuddy-product-config.ts` now merges overlapping metadata and chat-tagged additions without broadening the global CLI allowlist. The enterprise endpoint's last success is cached during transient 503; a failed global endpoint cannot replace a known complete catalog with only enterprise models. Synthetic contract/integration tests pass; live tenant confirmation remains pending.
11. **Quota/rate is independent of catalog UI:** `packages/opencode/src/quota/providers/workbuddy.ts:493-504` calls `discoverWorkBuddyCatalog` independently and publishes `rateFree`/`promotionLabel` to `use-workbuddy-usage`; the badge `packages/app/src/components/workbuddy-free-badge.tsx:24-47` only displays if this separate projection resolves, and `packages/app/src/components/dialog-select-model.tsx:347-348,3481-3483` is already able to render it.
12. **Baseline tests:** `bun test test/plugin/workbuddy-provider-discovery.test.ts test/plugin/workbuddy-identity.test.ts` executed from `packages/opencode`: **12 pass, 0 fail**. They assert the passive path does not fetch upstream and the live path singleflights; they *do not* assert open-picker freshness, current model IDs, `modelIds` promo targeting, or TTL revalidation.
13. **Historical discovery blocker (superseded by current execution):** The initial investigation had not verified an authenticated live GET. A subsequent read-only catalog certification through OpenFork's already enrolled vault credentials succeeded for 15 of 15 accounts (identical 21-ID roster), and the current 21 CLI IDs matched the official desktop resolved cache exactly. See latest continuation receipt. This does **not** prove all 21 IDs can successfully generate.
14. **2026-11-06 desktop credential format change (confirmed during execution):** The current official `workbuddy-desktop-ai.info` has object-valued `auth.accessToken`/`auth.refreshToken` fields, while `parseCredentialFile()` in `workbuddy-accounts.ts` only accepts a string access token and silently declines import. This does not invalidate previously enrolled OpenFork vault accounts; it means the current official desktop login cannot be imported through the existing plaintext parser. Do not extract, log, decode, or bypass protected token representations. The plugin's existing Tencent OAuth enrollment flow is the supported recovery path; the explicit desktop-import error message now directs users there.

## Root-cause verdict

**P0 confirmed root cause:** Picker's passive catalog path resolves WorkBuddy's dated static fallback; it never invokes live discovery. The exact seven fallback models reproduce the screenshot.

**P0 lifecycle bug:** One-shot `discoveryPromises` prevents repeat discovery for an existing Provider State. Even if the initial catalog is refreshed through model execution, the five-minute WorkBuddy TTL does not operate as intended.

**P1 fidelity bugs:** Promotion targeting ignores explicit `modelIds`; CLI version fallback is stale; canonical context uses max in preference to default. Enterprise configuration precedence and remotely returned JSON shape need a controlled comparison against the actual resolved app catalog.

**Proved in later live run:** The actual WorkBuddy remote endpoint returns the resolved 21-entry CLI roster to all 15 already-enrolled local account credentials; OpenFork sends the corrected installed CLI UA. Model-specific restrictions and enterprise entitlements remain distinct questions.

## Chosen architecture and alternatives

**Chosen:** Preserve the fast local `Provider.list` contract. Add an explicit **provider-scoped, demand-driven model-catalog refresh** that the picker requests on WorkBuddy provider focus/first use, asynchronously, with a cheap local first paint, singleflight, bounded timeout, success/failure/freshness provenance, and a TTL/revalidate lifecycle. Reuse WorkBuddy's existing account-local `catalogFor` and expose refresh through the narrow V1/fork server contract instead of a V2-only migration. On success, publish a provider catalog revision and refresh affected provider/model UI queries; leave all other providers and account routes intact.

**Reject:** Network fetch inside every `Provider.list()` / app bootstrap — would violate the existing no-startup-network test and the repository's Tier 0–2 request-ownership guidance, and let WorkBuddy latency stall unrelated catalog UX.

**Optional later enhancement:** guarded local warm-start from the official resolved `acc-product-config-v3.json` *only* when realm/account/tenant match is verifiable; this is a cache, not execution entitlement, and cannot replace server revalidation. Do not read unrelated local app accounts or expose tokens.

## Ordered milestones

### WB-0 — golden repro and API evidence (no production change)

**Execution status: VERIFIED** — Added sanitized official-cache fixture and reproduced the passive seven-model fallback versus explicit live discovery. Read repository/ASAR and captured native IDs, rates, promotions and context. Baseline 12/12 tests passed.
- Capture sanitized minimum fixture from the **actual current resolved** product config: IDs, names, credit strings, context, agent eligibility, promotions, schedule. No credentials or proprietary prompts. Include stale bundled-vs-current case.
- Prove `provider.models` returns the old seven despite the fixture, and `discoverModels` can return the new catalog when explicitly invoked. Add a test asserting the model picker/server list remains local until explicit selection/refresh.
- Read the related `AGENTS.md`, `docs/map`, `docs/architecture/model-picker-account-routing.md` and tier ownership rules before implementation.
- **Gate:** failing baseline tests for missing freshness and Hy4 promotion targeting exist.

### WB-1 — correct WorkBuddy schema and identity

**Execution status: VERIFIED** — Explicit `modelIds` and schedule validation, correct Hy4 200k default and 1M alternative, native IDs/rates, installed `@genie/agent-cli` version; fixture, identity and cross-account tests passing. No guessed alias from old `hy4-preview` to `hy4free`.
- `packages/opencode/src/plugin/workbuddy.ts`: promotion mapping must use `modelIds` as primary authority, with active schedule/timezone validation and `enabled`; fail closed on malformed promotions. Do not match by promotion ID string except documented legacy fallback when no `modelIds` exists.
- Preserve explicit price unknown-vs-zero distinction, published credit strings, dual paid/free variants, correct native upstream IDs, no guessed aliases.
- Resolve canonical `contextWindow.defaultLength` vs selectable max; ensure `#ctx-` aliases preserve transport behavior. Test Hy4 200k/1M and other models.
- `packages/opencode/src/plugin/workbuddy-identity.ts`: prefer installed CLI manifest's real version with legacy nested key fallback and test version resolution against a synthetic current install.
- **Gate:** new fixture tests pass; existing WorkBuddy identity, context, provider discovery, routing tests remain green.

### WB-2 — reusable catalog refresh lifecycle in the shared provider owner

**Execution status: IMPLEMENTED, ISOLATED LIVE HTTP VERIFIED; INSTALLED SIDECAR RESTART OPEN** — The Tier-2 authenticated provider-specific POST, 5-minute TTL, retry backoff, singleflight, account revision and event publication pass owner/HTTP tests. A current-source isolated localhost sidecar returned 200/fresh, 576 expanded account/context rows, 336 account-aware rate entries and 15 successful global probes. The existing user sidecar on port 4096 returns 404 for this new endpoint because it has not been updated; it was deliberately not restarted.
- `packages/opencode/src/provider/provider.ts`: replace permanent discovery promise caching with inflight-only singleflight plus last-success, last-attempt, TTL and retry-after semantics (or a strictly scoped explicit-refresh path). Provider config overlays/filters/variants must be reapplied on each successful replacement. Never replace a known-good list with empty results from 401/5xx/network/invalid payload.
- Preserve account-qualified aliases and the existing `discoveryMode:"replace"` behavior; suppress removed IDs *only after successful authoritative discovery*. Emit a typed freshness/provenance result rather than swallowing failures silently.
- Expose the smallest locally owned provider-scoped refresh operation compatible with V1/fork clients; classify as Tier 2 if it genuinely requires workspace config, with explicit directory instead of cwd fallback. Avoid accidental global instance bootstrap.
- Preserve unmodified `Provider.list` latency and no-network behavior. Tests for concurrent opens, expired TTL, failed and recovered refresh, config whitelist/blacklist, multi-account, and provider isolation.
- **Gate:** two invocations separated by TTL observe a changed fake endpoint; simultaneous invocations issue one request; other providers remain instant.

### WB-3 — wire into model selector and cache invalidation

**Execution status: IMPLEMENTED; CHROMIUM UI AND LIVE-CURRENT-SOURCE BROWSER PATH VERIFIED, FULL INSTALLED ELECTRON MATRIX OPEN** — V1/V2 selectors revalidate on open, retain local first paint and correct pricing, show degraded/unavailable notices and refresh provider queries. Two mocked Chromium E2E tests pass for stale→current roster, search/selection, cached reopening and degraded status. A separate opt-in Chromium E2E with zero mocked provider calls passed against an isolated current-source real sidecar and already enrolled WorkBuddy credentials (Hy4 Free, GPT-6 Astra visible; obsolete preview absent). One picker-scoped timer schedules promotion expiry and a 5-minute server-last-good rate-trust boundary; stale or missing free rates become unknown rather than inheriting quota badges. Full installed Electron keyboard/pins/account-switch matrix remains pending.
- `packages/app/src/components/dialog-select-model.tsx` and existing sync/model state owner: on WorkBuddy focus/first relevant picker open, request provider-scoped refresh **once per freshness epoch**, with a local-first rendering and a non-blocking loading indicator. Avoid per-row hooks/effects/network.
- On authoritative catalog success, refresh the correct V1+current provider/model queries once and preserve search, focus, favorites, recents, account pin, model-only setting contracts, and provider rail. Existing `refreshProviders()` only refetches UI queries; do **not** mistake it for an upstream refresh.
- Source free badges and published credit multipliers from the same authoritative catalog revision, not from a separately scheduled quota read if that lags or fails. Quota windows remain independently loaded; a model's `Free now` label does not imply unlimited entitlement.
- Show last-known-good/stale/unavailable state truthfully on failures; never reclassify `0` missing-rate as a free promotion.
- **Gate:** cold app, long-lived app, account switch, mid-open refresh, offline return, authenticated data change, and search/filter/focus all covered.

### WB-4 — remote schema layering and parity certification

**Execution status: PERSONAL LIVE PARITY AND FREE HY4 GENERATION VERIFIED; ENTERPRISE / PAID GENERATION NOT YET CERTIFIED** — Existing OpenFork-owned vault records provided 15 real unexpired accounts; no login tokens were printed or changed. All 15 returned exactly 21 live models (matching the official 21-model desktop CLI cache); both free model rates were confirmed across all accounts. A bounded real `hy4free` generation completed through OpenFork's loopback proxy with 200, streaming SSE and exact `OK` output. Its `/v1/models` listing now includes the full 21-model bare union, 576 expanded rows, and unknown pinned accounts fail closed with 404. Enterprise SmartMerge, transient failure preservation and explicit 403 revocation have synthetic coverage; no enrolled enterprise tenant or paid-model generation was exercised. The current official desktop protected `.info` remains unreadable as plaintext but no longer blocks verification through existing OpenFork enrollment.
- With an authorized, nonsecret diagnostic entry point, compare sanitized `GET {credential realm}/v3/config` model IDs and promotions to the official resolved cache for that same realm/account, and inspect enterprise overrides if available. Do not log bearer or refresh tokens.
- Match official `CloudProductProvider` overlay semantics and CLI-selected model restrictions before promising 21-model parity. Filter image/video-only models unless the chosen OpenFork model transport truly supports them. Treat `default-model` and `max-model` as special aliases only if their execution contracts are proven.
- Verify successful lightweight generations (if entitlement permits) for free Hy4/Hy3 and representative GPT/DeepSeek models, while differentiating account restriction, quota exhaustion, unsupported model and transient network errors.
- **Gate:** displayed IDs and prices match the current account-eligible official config; no unrelated stale fallback survives a successful refresh; real execution semantics verified where available.

### WB-5 — release/rollback/handoff

**Execution status: SOURCE AND LIVE BROWSER PATH CERTIFIED; INSTALLED RELEASE NOT PERFORMED** — Backend/provider/HTTP tests and isolated current-source live endpoint pass; real free `hy4free` proxy generation succeeds. New manual live certifier `packages/opencode/script/workbuddy-live-certify.ts` defaults to read-only and opts into one low-cost generation only under `--all-accounts --generate-free`. Two mock-browser Playwright tests and one opt-in live-browser Playwright test pass. Remaining gates: SDK generator must be coordinated with concurrently dirty generated files, full installed Electron UI matrix, an enterprise tenant if available and six unrelated frontend typecheck errors. No commit, deploy, desktop sidecar restart or credential rewrite.
- Run changed unit/contract/integration tests, provider catalog latency baseline, UI smoke in both normal and account-qualified selections, and manual sidecar restart.
- Record model count, source, last success/error time, applied revision, filtered count, and response status/code (no secret values); ensure all logs are sanitized.
- Feature-flag or isolate the new explicit-refresh trigger so it can be disabled without removing the passive fallback. Preserve pre-existing worktree changes. No automatic commit/deploy/restart.
- **Gate:** acceptance table below green, diff scoped, verification receipt saved; then mark plan complete.

## Acceptance criteria and falsifiers

| ID | Requirement | Verification / expected |
|---|---|---|
| AC-01 | Current free models visible | Official snapshot fixture → list includes `hy4free` and `hy3`, both 0.00x/free; badges `Free now` while scheduled promotion is active |
| AC-02 | Current paid models visible | Fixture → `deepseek-v4.1-flash-sg`, `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6-sol`, `gpt-6-luna` with exact published credit multipliers |
| AC-03 | No incorrect alias | `hy4free` separate from `hy4std`; no implicit `hy4-preview` substitution |
| AC-04 | Default context correct | `hy4free` defaults to 200k, explicit 1M choice routes 1M; no duplicate/unbounded context alias |
| AC-05 | No cold-start regression | Existing passive-discovery test stays green; `Provider.list` never requires WorkBuddy internet |
| AC-06 | Refresh after TTL | Fake server changes model list after TTL; reopened picker converges without sidecar restart |
| AC-07 | Error safety | 401, 403, 5xx, malformed JSON, timeout, empty result cannot erase last-known-good or claim free pricing |
| AC-08 | Race isolation | Parallel refreshes coalesce, account changes are generation-fenced; unrelated provider never waits on WorkBuddy |
| AC-09 | Live account parity | Authenticated eligible official UI list and OpenFork list match under explicit per-account model eligibility/filters |
| AC-10 | Quota correctness | Paid credit rates and promotional frequency allowances are distinct; no bogus unlimited claims |
| AC-11 | UX | Focus, search, favorites, recents, keyboard navigation, account submenu, model-only dialogs survive catalog update |
| AC-12 | Observability | Diagnostics show source/freshness/HTTP class without logging credentials or full remote payload |

## Execution receipt — 2026-11-06

**Working-tree policy:** All edits were targeted. The checkout was already dirty, with concurrent modifications across other subsystems. No reset, deletion, commit, deployment, sidecar restart, or mutation of WorkBuddy authentication material was performed.

### Implemented

1. **WorkBuddy source fidelity:** `packages/opencode/src/plugin/workbuddy.ts` parses exact ID, credit and active promotion target metadata, uses the declared default context and exposes account-scoped read-only rate snapshots. `packages/opencode/src/plugin/workbuddy-identity.ts` reads the installed `@genie/agent-cli` version.
2. **Demand-driven backend refresh:** `packages/opencode/src/provider/provider.ts` now owns a WorkBuddy-only TTL/retry/singleflight lifecycle, publishes a provider catalog contribution after successful replacement and keeps stale entries on failure. `POST /provider/:providerID/catalog/refresh?directory=...` is authenticated and requires an explicit workspace, not a guessed cwd.
3. **Fresh model-picker projections:** `packages/app/src/components/dialog-select-model.tsx` triggers an asynchronous WorkBuddy-only refresh on relevant picker opens. The UI remains local-first, shows a progress indicator and a failure notice, and invalidates provider/model queries on fresh success. Rate/free labels now prefer the same catalog response, not a quota service on a separate cadence; frequency windows stay quota-owned.
4. **Safety:** No live request on passive `Provider.list`; a failure cannot replace authoritative models with empty/static entries; catalog ID removal happens only after successful discovery; account roster changes during in-flight discovery abort that result; headers/tokens are not logged.

### Verification evidence

- **Full WorkBuddy plugin and quota regression suite:** `bun test` with all ten `test/plugin/workbuddy-*.test.ts` files plus `test/quota/providers/workbuddy.test.ts` from `packages/opencode`: **99 passed, 0 failed, 872 assertions across 11 files**. Includes current-catalog fixture/rates, expired/disabled/malformed promotions, context aliases, passive-no-network, concurrent singleflight, offline/503/malformed/empty recovery, account-roster fencing, routing fairness, reauth, quota, thinking-mode, timeout and recovery behavior.
- **Picker client/rates/sorting suite:** `bun test --conditions=solid --preload ./happydom.ts ./src/utils/workbuddy-catalog-refresh.test.ts ./src/components/dialog-select-model-sorting.test.ts` from `packages/app`: **14 passed, 0 failed, 166 assertions**. Includes explicit-location security, in-flight coalescing, HTTP fallback, rate/account/context alias mapping and unknown-vs-free pricing.
- **Scoped `git diff --check`:** exit 0 (Git emitted only existing CRLF normalization warnings).
- **Broader toolchain limits:** complete backend/app typechecks are currently blocked by errors outside the WorkBuddy edits (concurrent Exchange/Browser/OFXP, route-intent and OXP UI work); no WorkBuddy changed-file type errors were reported in the latest runs. The large `provider.test.ts` suite cannot load because the current installed Effect runtime lacks an expected named export; `use-workbuddy-usage.test.ts` cannot load under the selected runner due to a Solid JSX export mismatch. These test-environment failures are not passing results and remain open.

### Acceptance status

| Criterion | Status | Evidence or specific remaining gap |
|---|---|---|
| AC-01 | Live catalog and Chromium verified | All 15 current WorkBuddy credentials offer `hy4free` and `hy3` at 0.00x; real Chromium picker connected to current-source sidecar finds `hy4free`; only Hy4 actual generation was tested |
| AC-02 | Live catalog, UI, not paid generation | Real 21-model remote roster and official desktop CLI ID set match exactly. DeepSeek and GPT models are present in the live server; Chromium shows GPT-6 Astra. No paid-model generation attempted |
| AC-03 | Live and mock Chromium verified | `hy4free` and `hy4std` are distinct; current-source provider GET contains all 21 bare IDs and no obsolete `hy4-preview`; both Chromium modes verify the obsolete picker row is absent |
| AC-04 | Live alias routing verified; million-token stress untested | Live `hy4free#ctx-1000000` generated exact `OK` over 200/SSE; the alias correctly lowers to Tencent's bare model ID with 1M client-side context projection. No million-token payload was attempted |
| AC-05 | Verified | Passive provider discovery makes zero upstream requests |
| AC-06 | Verified in owner and browser tests | Provider 5-minute refresh TTL, 30-second retry backoff, singleflight and account revision fencing verified; one-off real backend `fresh` refresh verified; per-published-rate trust expires at server's last-success+5min in browser mode |
| AC-07 | Error regressions verified; real fault injection pending | 401/403/503, invalid JSON and malformed credit values fail closed; enterprise 403 evicts prior cached entitlements; subsequent 503 cannot resurrect them; stale/missing backend rate snapshots become unknown rather than fake Free |
| AC-08 | Local concurrency verified; installed account UI pending | Provider-owner integration verifies singleflight, revision and in-flight stale rejection; live 15-account unified roster; account-qualified proxy GET and invalid pinned-account 404 verified; installed Electron account-switch keyboard UX pending |
| AC-09 | Personal live roster and free generation verified; enterprise/premium pending | Read-only current remote GET returned 21/21 matching official desktop CLI ID roster for every one of 15 enrolled accounts. Actual `hy4free` 200/SSE/OK generation passed. No enterprise tenant or paid-model generation certified |
| AC-10 | Rates and free gating verified; usage allowance edge cases pending | Live rates confirmed 21/21 and two free options across all 15 accounts; stale/unknown prices cannot become Free via quota fallback. Live allowance/reset behavior not exercised comprehensively |
| AC-11 | Mock + real Chromium pass; installed Electron incomplete | Two mock E2E specs pass stale-to-current search/select and degraded notice, one real Chromium spec passes Hy4/Astra search with live current-source sidecar. Browser expiry and catalog hydration tests pass. Full keyboard/favorites/recents/pins/account switch in installed Electron pending |
| AC-12 | Real current-source endpoint verified; installed sidecar outdated | Isolated current-source server HTTP 200/fresh provides 576 model variants, 336 rate entries, 15 successful source probes and nonsecret diagnostics. The pre-existing desktop sidecar still returns 404 for this new endpoint; its rollout is not performed |

### Remaining release sequence

1. Confirm the user-authorized WorkBuddy account is enrolled in OpenFork's own credential vault through the supported Tencent OAuth flow (the newly protected desktop `.info` cannot be imported as plaintext). Then obtain a successful authenticated, sanitized `/v3/config` response for that same account and realm; compare IDs, credits, promotions, and availability with the official resolved desktop cache (and enterprise override only if applicable).
2. Run a server HTTP contract test and GUI smoke in normal/model-only and multi-account pickers, then verify model selection and a low-cost or free generation only when authorized. Check return after 5-minute TTL and after a failed network refresh.
3. Repair the independently failing repository typecheck/test runtime in its owning workstreams, then rerun relevant whole-package checks. Record catalog revision, success/error source and HTTP class with no sensitive payload before deployment.
4. Review scoped diff and mark WB-2 through WB-5 and AC-01 through AC-12 complete **only when the pending gates have evidence**. No automatic commit/deploy/restart.

**Stop condition:** No unsupported live-parity or release-complete claim. Keep unrelated upstream syncing separate; preserve the user's concurrent working tree.

## Continuation / hardening receipt — 2026-11-06 (same checkout)

**New source fixes:**
- Strictly enforce global product-configuration CLI model eligibility: missing/empty CLI model declarations fail closed; enterprise array schema is handled separately.
- Treat an active explicit zero-credit promotion discount as free even if its base rate is paid, and restore its published base rate when the scheduled promotion expires despite stale/offline cache.
- Prefer verified live context defaults, selectable lengths and boolean capabilities to obsolete static metadata; never resurrect stale prices or promotion labels.
- Publish automatic model IDs from the union of eligible accounts; only publish a bare model price or free label when all eligible accounts agree. Keep each pinned account rate distinct and treat conflicting auto-routed prices as unknown.
- In the frontend, authoritative catalog pricing supersedes stale quota/observed pricing; both fresh and server-cached discovery responses invalidate passive picker models.
- Introduce a provider-hook catalogRevision and provider-owned success/attempt revisions: changed account enrollment or credential revision invalidates success TTL and failure backoff; in-flight results for changed revisions are rejected. Unrelated provider IDs remain inert at this refresh endpoint.
- Keep protected object-valued desktop login tokens unparsed and unimported; offer the existing OAuth authorization route, without modifying live account material.
- Harden the cold-picker/bootstrap race: both V1/V2 selectors observe a boolean WorkBuddy-presence memo only while open, so late provider arrival triggers one refresh without model-list invalidation loops (browser-condition reactive test). Published promo expiration/base pricing now propagates into the frontend with the app's single shared wall-clock so expired Free badges revert even on an open offline picker. The economic zero-factor discount is honored with or without a decorative badge.

**Current verification (freshly executed):**
- WorkBuddy plugin, quota, provider-owner integration, pure TTL/retry policy, HTTP OpenAPI contract, and protected-token fixtures: **110 passed, 0 failed, 942 assertions across 16 files**.
- Existing broad Provider service regression: **134 passed, 0 failed, 471 assertions**.
- Frontend refresh-client/rate/picker-sort regression: **16 passed, 0 failed, 185 assertions**; separate browser-condition picker-presence test: **1 passed, 0 failed, 9 assertions**.
- Backend packages/opencode and shared packages/plugin typechecks: **passed**. Frontend packages/app typecheck: **six errors outside WorkBuddy** in route-intent and OXP/session work. No current WorkBuddy edited-file type diagnostic.
- HTTP OpenAPI contract verifies authenticated POST /provider/{providerID}/catalog/refresh and directory parameter; this is not an end-to-end running-server request.
- Scoped git diff --check: passed, with only non-failing CRLF normalization warnings.

**Unclosed release gates (not represented as pass):**
1. Authenticate a WorkBuddy account through OpenFork's own authorized OAuth flow, then compare sanitized current remote /v3/config to the same account's official resolved product configuration. Current desktop .info uses object-valued protected tokens and cannot be reused as a plaintext credential.
2. Certify the implemented enterprise SmartMerge against a real authorized enterprise account, if applicable. Installed CLI behavior and synthetic fixtures are verified, but account-specific entitlements are not.
3. Run real GUI smoke on a rebuilt OpenFork app (normal/model-only selection, keyboard/search/favorites/pins/account switches) and an authenticated lightweight generation. An in-process running-server HTTP handler test now passes (directory required, relative directory rejected, typed/no-credential response); a deployed desktop sidecar smoke is still pending.
4. Coordinate SDK generation with the concurrent SDK owner and finish sanitized source/last-error HTTP-class telemetry.
5. Clear unrelated application typecheck failures in their owning workstreams and perform release/deployment sign-off.

**Disposition:** Significant implementation and local verification complete, but **not deployed or production-certified**. No commit, deploy, restart, authentication mutation or broad Git cleanup was performed.

## Latest continuation receipt — WorkBuddy source parity and failure provenance

**Additional installed-ASAR evidence:** The CLI binary `@genie/agent-cli` 2.165.0 contains `/v3/config` CloudProductProvider and `/console/enterprises/{enterpriseId}/config/models` ModelsProductProvider. The latter returns SmartMerge, overrides existing model metadata and adds models with `tags:["chat"]` to agent model lists. This confirms the earlier OpenFork first-success-wins enterprise logic was incorrect. This is product-binary contract evidence, not proof of live tenant eligibility.

**New production changes (all exercised by synthetic fixtures):**
- `src/plugin/workbuddy-product-config.ts` composes global CLI-eligible models and enterprise Chat SmartMerge before interpreting prices and promotions. A missing/empty global CLI list never promotes its universe; unrelated enterprise non-chat models remain unavailable.
- `workbuddy.ts` retains a bounded, account-identity-scoped last-success enterprise source on transient outage. A failed global source cannot replace an existing complete catalog with enterprise-only entries; the last-good union survives.
- Source status evidence distinguishes 2xx, 401, 403, 4xx, 5xx, invalid payload, timeout and network errors as sanitized account-aggregate diagnostics. It never returns tokens, raw JSON or account email/UID. `POST /provider/:providerID/catalog/refresh` exposes these counts, cached-enterprise count and last-check timestamp. A partially refreshed model set is marked `degraded`, including during a later cached request.
- The frontend recognizes `degraded`, preserves a two-second cached response's actual model count/freshness, keeps pinned pricing account-specific and remains responsive on cached/failure cases.
- Published credit strings now require strict valid nonnegative multiplier syntax; malformed text like `unknown`, `x?`, negative values or embedded multipliers cannot silently become `Free`.
- Promotional price changes use one timer for the next actual expiration while the model selector is active, not a per-second catalog rerender. Browser-mode event-driven expiry test passes.
- Updated `docs/map/architecture.md` with the provider ownership, enterprise composition, explicit workspace refresh and authorization boundary.

**Latest full local verification (separate completed runs):**
- WorkBuddy backend/plugin/HTTP runtime/policy/quota: **118 passed, 0 failed, 1,037 assertions across 18 files**.
- Broader Provider service regression: **134 passed, 0 failed, 471 assertions**.
- Frontend refresh/rates/sorting: **18 passed, 0 failed, 199 assertions**.
- Browser-condition hydration and scheduled-promotion clock: **2 passed, 0 failed, 12 assertions**.
- **Total: 272 passed, zero failed, 1,719 assertions**, across these completed suites.
- Backend `packages/opencode` and shared `packages/plugin` typechecks pass. `packages/app` retains six unrelated route-intent/OXP/session TypeScript errors; no WorkBuddy-edit diagnostics reported.
- Scoped `git diff --check` exit 0, only Git CRLF normalization warnings. New files are untracked by design; tests and typecheck include them.

**Remaining, evidenced gates (do not infer success):**
1. OpenFork-owned authorized WorkBuddy OAuth enrollment and authenticated actual remote `/v3/config` source comparison; the installed desktop login remains protected and is not a plaintext import source.
2. Real enterprise-account SmartMerge parity where a tenant is available; binary/fixture parity does not establish entitlement.
3. Live WorkBuddy generation smoke (Hy4/Hy3 and one representative paid model if permitted), and real installed desktop picker keyboard/search/favorites/pins/model-only/account-switch checks.
4. Clear six unrelated application type errors in their owning workstreams, coordinate generated SDK change with current SDK owner, and obtain release/deploy sign-off.
5. Full server timeout-class source test and current remote upstream failure classification are still pending; synthetic HTTP 401/403/503 and invalid JSON tests have passed.

**Release disposition unchanged:** NOT deployed, NOT committed, NOT authenticated against real WorkBuddy, and NOT production-certified. Concurrent worktree edits were preserved.

## Executed live parity and rollout isolation — 2026-11-06 late continuation

This section supersedes the historical 'no authenticated live evidence' and 'no live generation' statements above. Older evidence and incident records are retained deliberately, but must not be mistaken for the current release disposition.

### Genuine live account and model execution evidence

- A credential-metadata-only preflight found 15 already enrolled OpenFork-owned WorkBuddy records with non-expired timestamps; no existing login token, account ID or nickname was logged or changed. No attempt was made to decode the official desktop's protected object-valued auth fields.
- `discoverWorkBuddyCatalog` used the existing supported authentication transport to read `/v3/config`. Every one of the 15 accounts returned exactly 21 CLI-eligible models, with identical sorted-ID sets. An independent comparison with the official resolved desktop cache found 21 of 21 CLI IDs equal (cache universe: 23). All 15 advertised free `hy4free` and `hy3`.
- `packages/opencode/script/workbuddy-live-certify.ts` is a manual, bounded, sanitized probe. Without generation flags it performs catalog reads only. `--all-accounts --generate-free` or `--all-accounts --generate-hy3` first verifies that the selected model is published free on *every* automatically routable account, then sends exactly one 256-token-capped streaming request through OpenFork's actual loopback transport. Both `hy4free` and `hy3` returned HTTP 200, SSE completion marker, normal stop and the exact user-facing `OK` response. The explicit `--generate-million-context` mode additionally verified `hy4free#ctx-1000000` routes successfully to the bare Tencent model ID and returns the same `OK` response (65 SSE frames); this is alias routing evidence, not million-token payload stress. No paid-model generation was performed.
- The same certifier verifies the loopback `/v1/models` bare union covers all 21 model IDs and rejects a fabricated nonexistent account pin with 404. Its live aggregate contained 576 projected account/context rows. Loopback GET was fixed to use all eligible enrolled catalogs (not the first one) and fail closed on invalid pins; source fake-backend integration tests cover per-account lists and the invalid-pin negative case.

### Actual HTTP and UI integration

- Started an isolated **current-source** OpenFork server on localhost:32989, leaving the user's already running sidecar at :4096 unchanged. Its authenticated, explicitly directory-scoped POST returned HTTP 200/fresh, 576 expanded model rows, 336 rate keys and sanitized diagnostics showing 15 successful global probes. GET `/provider?directory=...` included all 21 bare current models and no obsolete `hy4-preview`.
- The existing installed sidecar at localhost:4096 returned **404** for `/provider/workbuddy/catalog/refresh`: this deployment is still running older code. No restart or production update was performed.
- Added `packages/app/e2e/regression/workbuddy-catalog-picker-refresh.spec.ts`: two Chromium browser tests using a controlled HTTP fixture verify asynchronous refresh, stale model removal, real search/select/reopen behavior and the degraded notice.
- Added an intentionally opt-in `packages/app/e2e/regression/workbuddy-live-catalog-picker.manual.spec.ts`: **one true Chromium E2E** against the live current-source server with no mocked provider responses. Using a separate browser profile, it opened an already registered project in draft mode, found Hy4 Free and GPT-6 Astra through search, and confirmed the obsolete preview model was absent. No model selection was persisted and no prompt was submitted. No screenshot/video/trace was retained.
- The separate installed Electron client, its native selectors, keyboard/favorites/recents/account switching, and production sidecar wiring have **not** been certified; Vite Chromium and isolated sidecar are not an installed-desktop deploy.

### Last-mile safety and regression closure

- The frontend authoritative rate projection now fails closed when its model rate key is missing or the server's **last successful** discovery timestamp is more than 5 minutes old. It ignores stale quota free badges in that case. A single picker-scoped deadline timer expires promotions and the catalog-rate trust boundary without per-second polling. Unit and browser-mode expiry tests pass.
- Enterprise source caches are fenced by credential enrollment/expiry revision. Upstream enterprise 401/403/permanent 4xx evict cached entitlements; after revocation, a transient 503 cannot resurrect old enterprise-only models. Backend integration test verifies revocation and post-revocation outage behavior.
- The existing `Provider` service and HTTP handler tests remain green, including passive zero-network discovery, TTL/backoff, singleflight, concurrent roster changes and model filters.

### Most recent completed verification receipt

| Test/verification surface | Observed result |
|---|---|
| Backend WorkBuddy plugin, provider-owner/HTTP policy, quota and error safety | **118 passed, 0 failed, 1,054 assertions** |
| Broad Provider service regression | **134 passed, 0 failed, 471 assertions** |
| Frontend refresh/rate/sorting unit tests | **20 passed, 0 failed, 209 assertions** |
| Browser-condition hydration/promotion/rate-trust tests | **3 passed, 0 failed, 16 assertions** |
| Chromium Playwright mock sidecar UI | **2 passed** |
| Chromium Playwright isolated current-source real sidecar | **1 passed** |
| Backend & Plugin TypeScript | **Passed** |
| Application TypeScript | Six unrelated route-intent/OXP/session errors; no WorkBuddy-edit diagnostics |

Combined core Bun suites: **275 passed, zero failed, 1,750 assertions**, plus **3 passing Chromium E2E cases**. Scoped diff and production rollout validation are separate gates.

### Remaining work necessary to claim full installed release

1. Integrate the new current-source sidecar with the installed Electron package or restart the desktop sidecar under an explicit non-disruptive release procedure, then run native keyboard/search/favorites/pins/model-only/account-switch smoke.
2. Coordinate the generated SDK refresh with the concurrent owner: `packages/sdk/js/src/v2/gen/sdk.gen.ts` and `types.gen.ts` were already modified by other workstreams. The currently implemented typed frontend helper uses the confirmed HTTP contract and works in live Chromium; do **not** overwrite those generated files unilaterally.
3. Fix the six pre-existing unrelated application TypeScript errors in their owning workstreams before claiming a full application build gate.
4. An enrolled enterprise tenant was not available; real tenant SmartMerge and enterprise authorization cannot be declared verified. Free Hy4/Hy3 and the Hy4 1M context alias have all passed short real streaming generations. The client-side 1M alias is not proof that a million-token prompt will be accepted; representative paid-model generation and million-token stress remain unverified and were not attempted at cost.
5. Perform final release sign-off and a controlled installed-sidecar rollback test. Preserve the currently dirty concurrent worktree. **No commit, deploy, production restart, or destructive cleanup was performed.**

**Disposition:** Fully functioning in the current-source isolated server/Chromium and with actual free WorkBuddy model generation; not yet rolled out or certified in the user's installed desktop process.
