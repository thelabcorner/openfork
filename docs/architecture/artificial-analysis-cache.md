# Artificial Analysis Intelligence Index: durable cache and request budget

## Purpose

OpenFork uses the Artificial Analysis Free-shape language-model benchmark only for sorting by the published Intelligence Index. Scores are metadata, not inference or actual provider billing. Ordinary model-picker navigation must not repeatedly download the same reference list.

Official specification: https://artificialanalysis.ai/data-api/docs

Published REST API usage limits (November 2026):
- Free: **100 requests per fixed 24-hour window**.
- Pro: **500 requests per fixed 24-hour window**.
- Keys in the same user/organization scope share a quota.
- **Each paginated page consumes one request**.
- AA supplies X-RateLimit-Remaining, X-RateLimit-Reset (Unix seconds), and Retry-After.

## Implementation policy

1. **On demand, never polling.** No background timer, cron, idle refresh or model-picker-opening fetch while the snapshot is valid. The frontend also has a small separate presentation cache.
2. **Durable weekly snapshot.** The complete, validated paginated response remains fresh for **seven days**. It survives process restarts and application updates in the OpenFork XDG cache. An unexpired snapshot makes **zero outgoing AA requests**.
3. **Per-key isolation.** A cache filename uses SHA-256 of the API key; no key bytes or suffix appear in this cache file. Rotated keys cannot reuse the previous key's in-flight response.
4. **Request budget.** OpenFork admits **at most 12 outgoing requests per rolling 24 hours per key**, independent of the AA subscription. Every page, including timeouts and errors, is reserved and written to the durable ledger **before** sending the request. Typical two-page refresh: **approximately two calls per week, zero on other days**.
5. **Provider quota information.** AA's actual remaining/reset response headers are honored. When two or fewer organization-wide requests remain, OpenFork stops refreshing until reset. If AA omits Reset, a 24-hour conservative hold applies instead of immediate retries or permanent lockout.
6. **Failure cooldowns.** HTTP 429 follows the published Retry-After/reset and never spins. HTTP 401/403 suspends automatic retries with that key for seven days. Network errors, timeouts, malformed responses and incomplete pagination postpone retries for **12 hours**. These cooldowns survive restarts.
7. **Stale on failure.** Previously completed snapshots remain available as explicitly marked stale; a partial run never overwrites a complete previous dataset. Missing scores are unknown, not zero, and a missing previous snapshot yields unavailable.
8. **Pagination defense.** The upper bound is 10 pages per weekly refresh. Read AA's advertised total_pages on the first page, and abort early if it would exceed that budget. A changing index version across pages is rejected.
9. **Cross-process deduplication.** A shared Flock protects each per-key fetch/ledger transaction. Other OpenFork servers re-read the saved complete snapshot instead of duplicating requests. The persisted file is written through a unique temporary file and atomic rename.
10. **Fail-closed accounting.** If cache/ledger storage cannot be read, validated or atomically written, the backend declines new AA requests rather than resetting counters or guessing remaining quota.

## Persistence and secrets

Cache path: OpenFork XDG cache / artificial-analysis / SHA256-of-key.json

The cache stores only public benchmark scores, timestamps, reset information, cooldown and request counters. Credentials stay in the existing OpenFork Auth/Credential service or explicitly configured environment and are never returned to the UI.

## User interface

Settings → Models → Artificial Analysis offers Save/Replace, Remove and Check benchmark data. The last control uses this same cache policy. It will **not bypass the weekly cache**: the UI explicitly reports when saved scores were used without any AA API call. This avoids a misleading "Test connection" button that burns quota or asserts that a saved snapshot validated a key live.

## Tests

- packages/opencode/test/server/artificial-analysis-cache.test.ts
- packages/opencode/test/server/httpapi-artificial-analysis-reference.test.ts
- packages/opencode/test/server/httpapi-artificial-analysis-credential.test.ts
- packages/opencode/test/server/artificial-analysis-parser.test.ts
- packages/app/src/utils/artificial-analysis-intelligence.test.ts

The tests use mocked AA responses; they perform no real AA calls and do not require the user's key.

Coverage includes: durable restart, cross-process locks, weekly TTL, fixed local 24-hour window and cap, crash-safe pre-request reservation, remaining/reset/429 headers, authentication/network backoffs, corrupt-state fail-closed behavior, complete-pagination integrity, and credential rotation.

OpenFork app TypeScript checking passes. Main backend currently has an unrelated preexisting TS2719 type error in session/prompt.ts, separate from this implementation.
