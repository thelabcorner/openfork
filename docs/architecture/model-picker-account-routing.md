# Model-picker account routing: capability and catalog boundaries

The OpenFork model selector is shared by composer and session menus **and** model-only
configuration fields (Goal agents, scheduled tasks, and Settings). Those fields
do not all persist the same type of selection.

## Authoritative path

Account policy lives in the provider-route intent and durable session routing
domain. The selector consumes the model catalog plus existing quota/account
projections; it does not decide which account executes a turn. The selection
path is:

`ProviderRouteIntent` (Schema) → persisted session/composer selection →
provider-route resolver (Core / V1 bridge) → account binding/lease →
selector's model state capability → account submenu.

WorkBuddy has one additional provider-owned hop: its bare model selection and
strategy intent reach `packages/opencode/src/plugin/workbuddy.ts`, whose
`AccountRouter` owns the live WorkBuddy account roster and execution binding.
The loopback transport receives the strategy through an internal
`x-workbuddy-routing-strategy` header projected from the persisted Session
message; it is not part of the upstream Tencent body or a public wire contract.

The presentation boundary is `model-hosted-account-selection.ts`. Its
`hostedAccountRoutingStrategies` and `showAccountSubmenu` predicates must be
used consistently for submenu rendering **and** pooled-tooltip suppression.

## Invariants

- Account-routing providers (`opencode`, `opencode-go`, and `workbuddy`) with a
  persistent `routeIntent` and more than one live account: offer exactly
  **Adaptive** and **Round Robin** as strategies, and offer independent explicit
  account pinning. Account routes remain sticky across ordinary healthy Session
  steps, but an explicit change of strategy triggers a fresh account selection
  and updates the binding mode. Explicitly switching from a manual pin to a
  strategy releases that pin and selects under the chosen strategy. A missing
  unqualified catalog entry does **not** change which strategies are available.
- Strategy choices (Adaptive / Round Robin) are offered only when the live
  account roster has **more than one** account. With zero or one account/key
  there is nothing to route across, so the Routing section is omitted. This rule
  applies to hosted Zen/Go and WorkBuddy alike. Account *pins* follow the submenu
  gate, not the strategy gate. Rendering must not fabricate accounts or
  credential identities. Direct-provider and model-only pickers retain their
  existing capability gates.
- **Only Adaptive and Round Robin exist as automatic account-selection
  policies.** Their common wire intent is `routeIntent.kind: "strategy"`;
  its `strategy` field selects `adaptive` or `round-robin`, and omission
  defaults to Adaptive. Shared Schema `ProviderRouteIntent.effectiveStrategy`
  owns that default. No third account-selection policy exists.
  Obsolete serialized `kind: "auto"` records decode to Adaptive/Round Robin
  through a one-way compatibility decoder; canonical runtime and encoding
  never emit that obsolete discriminator.
- Explicit `kind: "account"` means a manual account pin, and `kind: "public"`
  is upstream Public transport selection. Neither is an account-routing
  strategy. Internal Core routing modes (`concentrate`,
  `session-round-robin`, `round-robin`) are implementation mechanisms, not
  additional model-picker policies. Hosted Zen/Go Adaptive maps to `concentrate`,
  concentrating new assignments on already-used eligible accounts;
  Round Robin maps to `round-robin` and ignores quota-ranking bias.
  Fresh OpenCode Go quota observations rank used percentage, monthly first,
  weekly second, and five-hour third. Only windows observed across the entire
  suitable candidate pool are compared. Adaptive avoids assigning new work to
  accounts with under 5% headroom in any observed window while another account
  has sufficient headroom; this is a soft buffer, not a hard cap.
  A materially imminent expiry can override concentration, with monthly
  (within 24h), weekly (within 6h), then five-hour (within 30m) priority;
  the remaining-fraction-times-proximity score must reach 0.15 and the
  competing reset must be over twice as soon as the concentrated account's.
  An already-material expiry on that account is protected before shorter
  windows are considered. Missing or stale windows remain unknown rather than
  being treated as unused or exhausted.
  Fresh observed exhaustion makes a Go compatibility key ineligible; normal
  healthy Session bindings remain sticky unless the existing route health
  machinery requires failover. No demand forecasting or request-cost safety
  guarantee is implied.
- WorkBuddy executes the same two intents inside its provider-owned router.
  Adaptive ranks eligible accounts by governor health first, then known credit
  headroom, then live active/queued load, with the stable account id as the final
  deterministic tiebreak. Round Robin advances a process-durable cursor across
  the stable account-id order of eligible accounts. Both strategies keep a
  healthy Session binding sticky; the cursor is only consulted when a fresh
  binding or genuine failover is needed. A manual account pin wins over either
  strategy and is never rewritten into a strategy intent.
- The shared runtime ignores account-routing-strategy hints for unrelated
  providers even if a legacy/stale or external client sends one. A provider
  switch cannot silently turn a third-party route into a round-robin pool.
- Model-only settings, scheduled-task, and Goal-agent selectors: no routing-strategy
  choices and no hosted Zen/Go route-intent pins. Their existing storage contract
  is provider/model identity, not a persistent route intent. WorkBuddy's
  catalog-qualified account models remain ordinary real model IDs there. Never
  offer an action that will throw, be dropped, or silently turn into an
  unqualified model.
- WorkBuddy retains catalog-qualified account model IDs for explicit pins. Its
  unqualified entry remains **Provider default** and is shown alongside the
  Routing choices, so selecting the provider default is distinct from choosing
  an explicit strategy. Selecting Provider default clears a previously persisted
  strategy instead of silently inheriting it. Do not change transport behavior by
  relabeling a catalog alias, and do not synthesize `@...auto:*` model identities
  for strategies.
- Explicit `kind: "account"` pins use the same ownership gate as hosted
  strategies. Core `resolveIfApplicable` returns no OpenCode account route when
  the Console candidate source has no ownership evidence for the requested
  provider/model (zero candidates for that provider, or every known Console
  account reports `model-unsupported`), no issue implicates the exact pinned
  account, and the model is not Public-eligible. The pin then resolves through
  the provider's own direct/plugin path (`Provider.getModel`); catalog-variant
  providers serve their account-qualified ids through their plugin account
  router. The decision is candidate-evidence based, not a provider allowlist,
  so a Console-served non-hosted provider with a real core candidate keeps
  routing through the Console account. A concrete issue for the pinned
  account, or a Public-eligible hosted model, still fails closed instead of
  falling through. For a catalog-variant provider an unknown account id
  therefore fails closed as `Provider.ModelNotFoundError` from the direct
  path and is never substituted with another account.
- The pooled tooltip must be present when there is no usable account submenu,
  including model-only pickers; it is suppressed only for a rendered account
  submenu. No extra per-row quota requests, account projections, or timers.
- A refreshed roster with the same IDs and labels but reordered delivery must
  not churn submenu state or reshuffle click targets. Explicit account clicks
  are revalidated against the latest displayed roster before changing local
  model selection. Final account eligibility remains server-owned.
- Hosted Zen/Go submenu account rows are built exclusively from the live Zen/Go
  roster, even when that roster is empty. WorkBuddy account rows come from its
  provider-owned catalog variants and live account projection. Cached
  account-qualified catalog variants must never resurrect a revoked account. A
  search hit on an old
  `model@account` alias uses a compatible account-neutral catalog group,
  strips the legacy suffix and keeps the newly selected routing strategy or
  account pin separate from the model identity. Mismatched catalog groups are
  ignored. Covered by `model-hosted-account-selection.test.ts` and the shared
  selector integration in `dialog-select-model.tsx`.

### Qualified-only hosted catalog execution (October 15)

V1 `Provider.getModel` and the bootstrap-free `ProviderCatalog.list` must
agree when a legitimate upstream Zen/Go catalog contains only legacy
`model@zen-account` entries. The provider-owned pure projection
`src/provider/hosted-neutral-model.ts` derives an account-neutral
**metadata** row only when all known qualified aliases agree on the same
unqualified API model, expected official Zen/Go HTTPS endpoint, capabilities,
price, limits, options and other execution-relevant metadata. It rejects
malformed aliases, account-specific transport/auth overrides, conflicting
siblings, disallowed or unavailable bases, and wrong-provider identities;
existing account-neutral catalog rows always take precedence. The original
qualified rows remain available for legacy identity lookup.

The V1 runtime applies this at provider finalization and after provider
discovery. `ProviderCatalog.list` applies the same pure projection when
assembling the bootstrap-free listing. When the normal trusted catalog lacks
the base, `materializeZenCompatModel` accepts an *independently reconstructed*
qualified-only witness **only after the actual exact account route is
committed**. It constructs a minimal clean provider, drops ambient auth/options,
and installs only the committed Zen account's transport. This never becomes
an upstream Public witness: Public eligibility still requires the existing
trusted models.dev/catalog, published hosted /models and route-health proofs.
Console account materialization independently validates the selected account's
own capabilities, as before.

Receipts: `test/provider/hosted-neutral-model.test.ts` (positive and
adversarial pure cases), `test/provider/provider-catalog.test.ts` (independent
catalog projection + restrictions), `test/provider/provider.test.ts` (V1
selection and foreign-origin denial), and
`test/provider/console-account-execution.test.ts` (real ProviderRoute account
commit and mocked upstream chat response, exact Authorization bearer and
dequalified model ID, no Public fallback). No live upstream service was used
by these tests; this is not a production external-service acceptance receipt.
- The Core account policy has deterministic 1/3/6-session independent SQLite
  connection tests for both strategies. These check initial durable cursor
  epochs, binding cardinality, policy assignment counts, and two-session-per-
  account caps under concurrent assignment. They are unit/integration receipts,
  not a claim of live remote-provider certification.
- WorkBuddy strategy receipts: `src/plugin/tests/workbuddy-accounts.test.ts`
  covers parsing, Adaptive ranking/tiebreaks, Round Robin cursor rotation and
  fail-closed ineligibility; `test/plugin/workbuddy-routing-strategy.test.ts`
  runs the real plugin loopback proxy with two enrolled accounts and a mocked
  upstream to prove the persisted strategy reaches `AccountRouter`, round-robin
  spreads fresh Sessions, healthy bindings stay sticky, pins win, and strategy
  headers never alter the upstream body. No live Tencent service is used.

Routing semantics must be added at the domain owner first if a model-only
configuration field ever needs a persistent account policy. Do not solve that
future feature with a UI-local preference or invented `@account` model ID.

## Execution verification limitations

Source-level and package-level tests validate the above routing and display
projections. A full live renderer/pointer test additionally requires the
already-running Electron dev renderer and its own sidecar, never a synthetic
backend on a random port. On October 15, the existing
`localhost:9222/json/list` CDP endpoint and the `localhost:5173` renderer
were both unavailable (`ECONNREFUSED`), and OXP reported no registered shared
Desktop browser host. In accordance with `packages/app/AGENTS.md` the
investigation did not start or restart any app/backend process. Do not report
live UI certification from a pure DOM or model-helper unit test.
