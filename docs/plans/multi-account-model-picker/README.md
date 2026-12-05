# Multi-account model picker — current routing contract

**Status:** Former proposal superseded. This page reflects the implemented OpenFork routing contract; prior design iterations remain in Git history.

For OpenFork account-routing providers (OpenCode Zen, OpenCode Go, and WorkBuddy), there are precisely two account-selection strategies: **Adaptive** and **Round Robin**. Manual account pinning is independent and always remains selectable for connected accounts, regardless of displayed quota/cooldown state. Execution-time authorization and eligibility remain server-owned; an explicit pin must never be silently substituted.

Adaptive prefers eligible accounts using the provider's own ranking: Zen/Go use time-adjusted quota-expiry pressure and measured usage, while WorkBuddy uses governor health, credit headroom, and live load. Round Robin advances the durable account cursor without Adaptive's preference. Existing healthy Session bindings remain sticky until the route must legitimately fail over or the user changes selection.

Canonical design and acceptance criteria: [Model-picker account routing](../../architecture/model-picker-account-routing.md).

WorkBuddy keeps its catalog-qualified account ids for explicit pins and exposes its bare model as **Provider default** alongside the strategy choices. OpenRouter upstream-provider choice remains a provider-specific behavior, not an account strategy. The old three-policy proposal is retired.
