# ExecPlan — Artificial Analysis Intelligence + Price in OpenFork Model Selector

**State:** in execution (2026-11-17). **Scope:** V2 `dialog-select-model` and bootstrap-free reference-data transport, no provider execution/routing changes.

## Outcome and invariants
The model-selector popup lets users switch between **Price (lowest first)** and **Intelligence (highest first)** without removing either metric from any model row. Prices retain their existing provider-specific unit and the workload-normalized cheapness sort. Scores are explicitly identified as Artificial Analysis Intelligence Index (with source/version), not a universal truth or a quality prediction. Models with unknown scores retain price/display information and sort below known scores. No score is inferred, hallucinated, or transferred across ambiguous model identities.

Preserve recent/favorite sections, provider rail grouping, canonical account-collapse and account-specific search, keyboard/focus/navigation, virtual row sizing, model routing, existing quota/capacity UI, and first-paint responsiveness. Follow shadcn zinc/New York dense V2 palette using existing `v2-*` tokens. No secrets in renderer or persisted client data. No forced provider bootstraps, subscription tiers, or schema migrations.

## Evidence and source
- Prior price-sort session: `ses_e1e94b125ffeHa4ZPy0nICrRck` (2026-11-15/16); live source supersedes history. It deliberately did not use AA pricing.
- `packages/app/src/components/dialog-select-model.tsx:1740-1829`: workload-normalized `sortByCheapness`, open-order pin, idle-gated expensive work. `1897-1913`: search uses canonical ranked order.
- `.../dialog-select-model.tsx:426-488`: ModelRowMeta hides price when capacity estimates exist, violating “always show price.”
- `.../dialog-select-model.tsx:810-1115,3374-3591`: three concrete row variants share ModelRowMeta. `3611-3908`: 316px dense popover, virtual rows (25px), header and provider rail.
- `packages/opencode/src/server/routes/instance/httpapi/groups/openrouter-reference.ts`, `handlers/openrouter-reference.ts`, `server.ts:335-340,672`, `api.ts:157`: existing Tier-0 reference-data transport and tested fixture.
- `packages/app/AGENTS.md:32-81` and `packages/opencode/AGENTS.md:54-94`: no history scanning or Instance bootstrap for decorative model metadata.
- AA official API: `https://artificialanalysis.ai/data-api/docs/reference`, `GET /api/v2/language/models/free` with `x-api-key`. `data[]` carries `slug`, `name`, `model_creator.name`, `evaluations.artificial_analysis_intelligence_index`; top-level `intelligence_index_version`. Endpoint paginates using `pagination.has_more`.
- Working tree was dirty (hundreds of unrelated modifications including selector); preserve edits. Bun available 1.4.4, previously 1.4.3.

## Decision and alternatives
**Chosen:** read-only, authenticated, process-global Tier-0 proxy with small bounded TTL cache, limited pagination, single flight, secure env key; client only fetches on picker open, then a pure exact/unique model match and a secondary intelligence sorting projection. Keep the price sort unchanged as the baseline/tiebreak. Integrate score + price into all existing row variants via the single shared row-metadata primitive.
**Rejected:** browser-direct AA request (leaks API key; origin/CORS); substitute AA pricing for user price (conflates benchmark/advertised prices with actual provider tariffs); fuzzy name matching (false confidence); always-on provider-bootstrap fetch; separate full-screen redesign (breaks existing interaction density).
**Policy:** no AA key => `unconfigured` and “—”; outage with stale cache => explicitly `stale`; outages without cache => `unavailable`. Never downgrade normal price sorting or block selection.

## Milestones
- **M0 — Baseline/contract:** map repo ownership; confirm AA payload/availability; add fixture tests for null, malformed, duplicate, pagination and mismatches. **Gate:** deterministic parsing and no secrets in output.
- **M1 — Transport:** add API contract and Tier-0 handler; fixed outbound hostname, auth, bounded fetch, in-flight coalescing, TTL, no Instance. **Gate:** endpoint fixture demonstrates paginated scores, cached/retry, empty/unconfigured behavior, no key exposure.
- **M2 — Matching/ranking:** pure resolver for exact slug + name only with unique identity and canonical account variants; intelligence descending, absent last, ties inherit price-sort order; no mutation. **Gate:** test collisions, null/zero, same model across providers, and predictable toggling.
- **M3 — Premium dense picker:** small two-option segmented sort control, source explanation and status; persistent choice for picker, explicit AA index values and existing price visible simultaneously on standard, OpenRouter and multi-account rows even with capacity estimates; same tokens, no rainbow pills, no horizontal clipping; keyboard and focus retained. **Gate:** JSX/runtime test and manual inspection.
- **M4 — Verification:** focused app and backend tests, typechecks, diff inspection and smoke if host reachable; record source build and runtime limitations precisely. **Gate:** tests green or scoped known baseline issues captured.

## Adversarial cases
- AA model with same display name but a different generation/revision, ambiguous canonical slug, and unavailable score => never attach a different model's score.
- Account-qualified `@id` or context-size variant must map to its canonical base only when the variant is expressly an alias.
- Sorting mode changes while popover open; late AA fetch; errors/429/timeouts; free/subscription/credits models; first-paint and provider grouping.
- Price should be shown even when quota-backed capacity exists. Tooltip must clarify that AA score measures benchmark performance, and that `Price` displays OpenFork's existing provider rate (not AA index test cost).
- API key must not appear in HTTP response, client storage, logs, git diff, or visible source; no key required for models without an AA record.

## Execution evidence (2026-11-17)

**M0/M1: verified.** Added `groups/artificial-analysis.ts`, `handlers/artificial-analysis.ts`; registered the new API group in `api.ts` and bootstrap-free route in `server.ts`. The proxy reads `GET /api/v2/language/models/free`, pages over a capped result set, validates indices at the boundary, keeps `x-api-key` on the server, single-flights fetches and caches successful results (24 hours, five-minute transient retry). Existing provider pricing is unchanged. The reference response retains the index version and source freshness. The lookup accepts `ARTIFICIAL_ANALYSIS_API_KEY` or `AA_API_KEY` and existing `artificial-analysis` credentials from the V1 Auth / V2 Credential stores; no key is exposed to renderer.

**M2: verified.** Added pure `utils/artificial-analysis-intelligence.ts`: creator-qualified/unique-score matching, absent-vs-zero distinction, stable Intelligence Index descending order, original price rank as tie-break. Search uses the same ranked canonical model order; account variants and ambiguous cross-creator models remain isolated.

**M3: statically verified/typechecked.** The existing V2 popover has compact Price/Intelligence segmented controls and persistent browser preference. Source status links to Artificial Analysis for required attribution; row metadata always shows AA index plus the existing price whether or not capacity information is available, including normal, account-selector and OpenRouter rows. Popover width expands to 380px while remaining viewport-bounded. No unrelated UI replacement or provider-routing changes.

**M4: test receipts.**
- `packages/app: bun test src/utils/artificial-analysis-intelligence.test.ts src/components/dialog-select-model-sorting.test.ts`: 15 passed, 0 failed (151 assertions).
- `packages/app: bun run typecheck`: passed.
- `packages/opencode: bun test test/server/artificial-analysis-parser.test.ts test/server/httpapi-artificial-analysis-reference.test.ts`: 4 passed, 0 failed (22 assertions). HTTP test asserts two-page fetch, cache/single-flight, no Instance layer and no key in JSON.
- `packages/opencode: bun run typecheck`: existing unrelated failure `src/session/prompt.ts:3326` on Effect error/requirement types; additional test typing defects were corrected and the final result must be checked.
- No native desktop screenshot, running-sidecar rollout, end-to-end real AA key test, installer rebuild, commit or push is claimed.

**Operational dependency:** The inspected OXP process did not have either supported AA key in its environment. To populate live scores, configure a valid free-tier Artificial Analysis key for the local OpenFork sidecar through one of the documented credential sources (or set `ARTIFICIAL_ANALYSIS_API_KEY` / `AA_API_KEY` in its environment and restart that host). With no key, display honest “—”/“AA API key required,” not fabricated scores. No credentials were echoed or embedded in code.

**Acceptance/rollback:** Existing Price mode retains the original `sortByCheapness` output. If the source is unconfigured, missing, or stale, model selection remains fully operational. New changes are additive; revert only the new API group/handlers, ranking utility, selector edits and their tests if rollback is necessary; do not reset the dirty working tree.

