# OpenFork runtime stalls — Phase 8: fingerprinted Usage model-profile scan

**Date:** 2026-12-01. **Scope:** Source-only changes in the shared OpenFork checkout. No active app restart, installed binary update, production SQLite access, migration, index creation, tool replay, Git commit or worktree reset.

## Live incident identification

At **21:45:42.219 UTC** the installed Phase 7 sidecar/OXP snapshot contained a `SQLITE_BUSY` incident. Its `scan-pool` owner was `sqlOrigin=Usage`, `sqlClass=WITH`, `sqlFingerprint=1eb9be58`, `heldMs=1872`, and `sqlMs=1872`, overlapping Session and Context operations. A later 21:45:43 cluster recorded optional `OXP_ACTIVITY_TIMEOUT` incidents. Pressure-mode Node sidecar logs also reported event-loop delays of **2,944 ms** and **2,676 ms** in other windows, well above measured GC maxima.

Unlike a broad guess about Usage analytics, the **exact compiled-template fingerprint was matched**. A source AST walk reconstructed literal Drizzle `sql` tagged templates with bind-value placeholders, and computed the repository's `sqliteFingerprint` algorithm (`packages/core/src/database/sqlite-query-forensics.ts`). **Only `Usage.modelProfile` at the pre-change `packages/opencode/src/usage/usage.ts:1227` matched `1eb9be58`** among the Usage `WITH` templates. This proves the identity of that observed query, **not** that its entire 1.872-second elapsed interval was native SQLite CPU: a starved event loop, worker queue and delivery latency can inflate the tracked statement time.

## Source-confirmed amplification

The old `Usage.modelProfile` used `ROW_NUMBER() OVER (PARTITION BY provider_id,model_id ORDER BY completed_at DESC,message_id DESC)` over *every eligible historical `usage_record`*, then took only rank <= 200 per model. The planner had to walk and rank old generations on each cold request. Its 10s cache TTL also requires matching `UsageRecord.revision()`, which advances with settlements. Under sustained multi-session activity that can repeatedly invalidate the cache.

The request checked the cache **before** waiting for a leased analytics reader, but did not recheck after reader admission. A burst of concurrent cold callers could therefore issue repeated identical full-ledger scans while queued behind the shared bulk reader. The result was cached only **after** returning the read lease, leaving a scheduler window for another queued reader to start the same work.

## Changes

- New `packages/opencode/src/usage/model-profile-query.ts`. A single read-only SQL statement enumerates distinct `(provider_id,model_id)` using the **already-deployed** `usage_record_model_completed_idx` index; for each pair it retrieves at most **200** non-maintenance `rowid` values ordered by **exactly** `(completed_at DESC,message_id DESC)`. The tiny JSON integer array is expanded via SQLite's existing `json_each`, and a primary-key `rowid` lookup retrieves the original cost/token columns. The final aggregate expressions are **unchanged**.
- Provider/model columns are NOT NULL, completed_at is NOT NULL and message_id is unique in the historical schema. Model pairs containing only maintenance rows produce an empty array and no aggregate, identical to the old WHERE filter. JSON arrays are limited to at most 200 numeric rowids per group, not application payloads. All reads occur in **one SQL statement and SQLite snapshot**; no SQLite schema or persisted data changes.
- `Usage.modelProfile` now rechecks the revision/TTL/database cache **after** acquiring its leased reader. It builds and publishes the compact aggregate while **still holding the same analytics-reader lease**, so queued callers observe the published value before they can launch duplicate scans. If the revision advances during the read, it still returns the snapshot to that caller but does not cache a stale version.
- Existing result shape, 200-sample boundary, cost/count formulas, null/zero semantics and public API remain unchanged.

## Disposable SQL benchmark / equivalence

**Windows Node 24.21.0, built-in SQLite 3.53.4**, disposable in-memory `usage_record` table with the existing compound model/completion index. Seeded **42,000** records, **76** provider/model groups, mixed maintenance modes, NULL and zero costs, token totals and timestamp ties.

Five runs each; means exclude the first sample:

| Query | Mean SQL time |
|---|---:|
| Original window ranking | **50.444 ms** |
| Final indexed/bounded query | **20.752 ms** |

All 76 aggregate rows were **identical**. The optimized query was about **2.43x faster (58.9% less time)** in this isolated workload. `EXPLAIN QUERY PLAN` confirmed a covering scan of `usage_record_model_completed_idx` for distinct model keys, index seeks for top-200 rows and primary-key rowid lookups. This benchmark is NOT a sidecar live performance measurement or proof of a 2.4x app speedup.

**Bun 1.4.4** differential checks against the original SQL likewise matched on timestamp ties, maintenance-only groups, nonpositive/NULL costs, randomized records and multiple providers. The replacement has no live database dependency.

## Validation and boundaries

- `bun test test/usage/model-profile-query.test.ts --timeout 30000`: **3 pass, 0 fail, 1,108 assertions**. Confirms top-200 parity, randomized equivalence, existing index and no data mutation.
- `bun test test/usage/usage.test.ts --test-name-pattern 'coalesces queued model-profile' --timeout 30000`: **1 pass, 0 fail, 6 assertions**. Twelve concurrent cold requests share the same actual result object after reader admission; explicit history cache reset invalidates it.
- `bun test test/usage/usage.test.ts`: the prior suite (before coalescing addition) passed **26 tests, 724 assertions**; the updated complete suite and final TypeScript check were started and must have their final results recorded once known.
- Scoped `git diff --check` for the two pre-existing modified Usage files: **exit 0**. Unrelated user/worktree edits are preserved.
- During test editing, an OXP `patch` attempt returned `OXP_HISTORY_UNAVAILABLE` with **"tool was not dispatched"**. Read-only verification showed the test still lacked the insertion; a single later retry applied and committed it. This is additional evidence that the **mandatory OXP history gate still has intermittent outages** in the installed Phase 7 process. No unknown execution or mutation was replayed. OXP's optional link/settle timeouts also remain unresolved.
- This **Phase 8 source** is NOT present in the user's currently installed Phase 7 `16a1975ac99fab565e05` executable. No installer or new package has yet been built for this change.

## Outstanding original objective

The confirmed Usage fingerprint provides a targeted and source-validated improvement that should reduce repeated expensive scans. It does **not** establish the cause of the multi-second **main Node-thread CPU saturation**, correct native Session WAL admission architecture, or replace the missing post-startup CPU stacks. The native private-ledger cutover still requires coordinated ownership/migration/proof; do not activate a single reader/writer surface.

Next safe steps: finish typecheck/regression validation; build a separately verified candidate if tests pass, **without installing or restarting active sessions**. The next decisive live discrimination remains a properly armed, opt-in two-capture in-process CPU profiler on a coordinated relaunch, plus repeat incident fingerprint comparison.
