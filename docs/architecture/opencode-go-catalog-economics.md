# OpenCode Go capacity economics

2026-12-03 — source migration

## Ownership

The server capacity service owns quota projections. The public catalog at
https://opencode.ai/inference/go/v1/models provides model identity, text-token
prices, conditional price overrides and multipliers, and model-specific monthly
allowances by plan. Do not use the retired GitHub go.mdx document or the
independent price-watcher service as the authority for request capacity. The
watcher remains useful for historical price monitoring.

## Shared pure contract

The decoder/evaluator is `packages/schema/src/model-select/go-catalog.ts`. It is
browser-safe and has no IO, so the renderer and server capacity service share one
semantic implementation. `packages/opencode/src/capacity/go-catalog.ts` is a
server re-export; do not fork decoding or pricing.

Public exports: `GO_CATALOG_URL`, `MIN_METERED_CHAT_PRIORS`, `GO_PLANS` /
`GoPlan`, `WINDOW_FRACTIONS`, `GoWindow`, `Tokens`, `CatalogModel`, `Pricing`
(with `Price`, `PriceOverride`, `Term`, `Multiplier`), `decodeCatalog`,
`minimumPlan`, `windowBudget`, `priceTokens`, `isQuotaExempt`.

- `decodeCatalog` validates the official list and preserves exact model IDs,
  plan allowances, privacy flags, limits, and structured prices. Unknown
  predicates or malformed price dimensions omit that model's pricing rather than
  guessing.
- `priceTokens(model, tokens, at)` prices an exact UTC instant; omit `at` for
  the expected weekly cost. `windowBudget` uses the verified plan or the
  smallest published allowance; an unknown plan fails closed.
- The renderer should consume these functions directly instead of rebuilding a
  second pricing table from documentation.

The catalog cache is process-global, not workspace-scoped or per-model. Its
public last-good snapshot is persisted separately from credentials and account
usage. Refresh after one hour, retry failures after one minute, and reject
  snapshots older than seven days, suspiciously shrunken catalogs, or a cold-start
  payload below `MIN_METERED_CHAT_PRIORS` usable metered chat priors. Last-good
  results retain explicit stale provenance.

The official account meter cache uses the documented Console endpoint
`https://opencode.ai/inference/go/v1/usage`. An HTTP-success response with no
valid meters is a failure to refresh, not evidence of zero utilization. Reject
out-of-range percentages and unknown explicit meter states; accept valid
partial observations without inventing the omitted windows. Preserve the
five-minute physical-credential gate and original last-good timestamp.

## Capacity semantics

Go's rolling five-hour, weekly, and monthly windows represent 20%, 50%, and
100% of the model-specific normalized monthly allowance, respectively. Models
share the account allowance; their individual request projections are
alternatives, not additive budgets. The catalog publishes Go, Go Plus and Go
Teams allowance values. A verified account plan selects its value; without
plan evidence use the smallest published allowance and disclose the assumption.
Never infer a plan from a percentage.

For each metered chat model, reprice the existing standardized workload corpus
using structured catalog prices. Its median cost anchors the cold-start
capacity; historical user workload evidence continues to personalize this
estimate. The corpus is a local standardized workload, not a claim about the
provider's current per-model typical request. Evaluate settlement price at
the settlement UTC timestamp and normalize the debit against the matching
window allowance. For projections, time multipliers are weighted uniformly
over the week. When the ledger lacks cache-write duration, select the highest
published duration price rather than silently underestimating cost. Text
tokens only; unsupported or ambiguous pricing conditions fail closed.

Explicit zero-price/no-allowance entries are quota-exempt, not infinite
request projections. Non-chat models do not enter chat-capacity rankings.
Retain their catalog identities for supported local accounting.

Observed account window usage comes from the account endpoint, not the public
catalog. Keep totals distinct from observed remaining capacity. Never convert
unobserved consumption into zero usage. Do not reuse the legacy per-model
profile confidence calibration after changing the economics anchor. Publish
the server-owned point, withholding a calibrated interval until replay and
recalibration are supported. The app must not fabricate a range or remainder
using a separate pricing source.

## Verification and follow-up

Public smoke: 37 current catalog entries (31 chat, 29 metered chat priors, 2
quota-exempt chat models, 3 decision + 3 embedding). No credential or paid
inference is required. Regression coverage: structured conditions, UTC time
boundaries, expected-vs-settlement pricing, plans, cache-write pricing, missing
prices, refresh/retry/last-good behavior, partial cold-start rejection, exact
bare-id joins, and capacity/rendering provenance.

The credential service stores optional, explicitly configured plan overrides
by stable physical account identity. GET /fork/go-plan lists overrides;
PATCH /fork/go-plan accepts accountID and plan (go, go-plus, go-teams, or null
to clear). A non-null override requires a known pool, vault, or direct account.
The override does not change the provider subscription or routing default.
Capacity marks it configured rather than verified. The current quota endpoint
does not document a plan field; never infer a plan from a percentage.

The model picker and OXP model catalog now consume the structured economics.
OXP reports public reference capacity, not a credential's balance. Usage
summary valuation prices historical tokens at their UTC completion timestamp
under the available catalog, not necessarily the price actually charged then.

Local chronological replay (2026-12-03): 66,098 source rows, 37,556 usable,
31,153 attributed, 26,289 tuning and 11,267 held-out observations across nine
models. Held-out mature-heavy point estimates had a median multiplicative error
of 1.29 and geometric bias of -0.57%. Evidence-band interval coverage at
budgets 5/20/100 was 79.9/81.4/86.6 percent. This is not sufficient coverage of
cold starts and all catalog models to enable the interval automatically.

Remaining integration work:
- Capture and validate provider billing/allowance settlement metadata before
  preferring it over locally modeled debits. The `/v1/usage` endpoint exposes
  only whole-percent window consumption and reset times; the documented
  `usage.opencode.allowance` (Gemini: `usageMetadata.opencode.allowance`) is
  reported in the final usage frame, not a response header. It is denominated
  in dollars of the plan's monthly limit, not the model's list-price USD.
  `usage.cost` is the balance charge and `opencode.list_cost` is model-price USD;
  neither is interchangeable with the allowance. The reported amount may
  exceed the ultimate debit at an exhausted limit. Ingest the bounded witness
  at the provider-response/usage-recorder boundary, not in Capacity, and use
  an independently established plan denominator. Native response decoders
  and the SDK event bridge capture the witness; durable ledger settlement
  and provider-side billing reconciliation are still unverified.
- Expose plan overrides through a dedicated account-settings UI and validate
  the new route in an installed desktop runtime.
- Broaden interval calibration and verify in an installed desktop runtime. Catalog-anchored
  capacity deliberately reports `economics-prior-changed` instead of reusing the
  legacy per-model calibrated interval.
