# Multi-account model picker — user experience

**Status:** Consolidated into [canonical account-routing spec](../../architecture/model-picker-account-routing.md).

For account-routing providers (hosted Zen/Go and WorkBuddy) with a route-intent-capable picker and more than one live account, the routing section contains exactly two selectable items:

- **Adaptive** — prioritize eligible, highly used / expiring account allowances.
- **Round Robin** — distribute new account assignments across eligible connected accounts.

A separate **Accounts** section shows all connected identities, including those at zero visible headroom or cooling down. Selecting any displayed identity persists an explicit pin; the UI does not override it based on percentages. If execution is presently disallowed, report that exact failure without changing the pin. WorkBuddy additionally keeps a **Provider default** row for its bare catalog model alongside the two strategy rows.

Model-only configuration pickers must not display a control they cannot persist. OpenRouter retains its separate upstream-provider feature.
