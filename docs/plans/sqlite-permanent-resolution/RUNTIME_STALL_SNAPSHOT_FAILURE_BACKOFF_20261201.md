# OpenFork common-runtime stalls — Phase 2: failed snapshot retry amplification
Date: 2026-12-01

## Proven trigger and limits

An 8-worker DeepSeek Flash investigation of the installed external-Node sidecar reproduced repeated shadow-Git staging failures while multiple agents accessed the dirty OpenFork repository. The observed Windows Git failure referenced `packages/core/NUL`. Crucially, those `failed to add snapshot files` events began **after** the audit swarm launched (zero in the earlier interval); they **cannot** be used as proof of the original pre-swarm SQLite/runtime failure.

Current source (`packages/opencode/src/snapshot/index.ts`) used an in-flight shared producer and discarded every failed Git capture. That was correct for consistency but made each subsequent Session turn try again: source Git enumeration, potentially thousands of stats, `git add`, repeated warning. Existing bounded project inventory/cache reuse applied only to *successful* captures with a complete coverage proof. Under an unfixable Windows path, this became a recurring failure workload.

## Implemented in repository

- New `packages/opencode/src/snapshot/stage-failure-backoff.ts`: monotonic **per-snapshot-instance** scalar gate for Git staging failures, with 2, 4, 8, 16, then 30-second capped exponential cooldowns. No timers, paths, file contents or snapshot trees retained. A real successful capture resets the gate.
- `snapshot/index.ts`: failed `git add` schedules cooldown. `Snapshot.track()` checks the gate **after** returning an already in-flight producer, but before launching new shadow-Git initialization or worktree enumeration. The `add()` path also checks it to prevent `Snapshot.patch()` bypassing the guard. Suppressed calls return `undefined`, never an old Git tree. Ordinary watcher invalidations do not clear the cooldown (otherwise busy worktrees bypass it); time always permits recovery. New `Snapshot.diagnostics()` scalar fields: `stageConsecutiveFailures`, `stageSuppressedRetries`, `stageRetryRemainingMs`.
- Existing correctness semantics remain: a captured Git tree must be committed/validated before reuse; direct file mutations continue invalidating successful materializations; a timed-out or interrupted **non-staging** capture can retry immediately (unchanged behavior). No process lifecycle or production database changed.

## Validation

- `bun test test/snapshot/snapshot-stage-failure-backoff.test.ts test/snapshot/snapshot-capture-timeout.test.ts test/snapshot/snapshot-interrupted-cache.test.ts test/snapshot/snapshot-six-waiter-isolation.test.ts --timeout 30000`: **6 passed / 0 failed, 86 assertions.**
- `bun test test/snapshot/snapshot-stage-failure-integration.test.ts --timeout 30000`: **1 passed / 0 failed, 22 assertions.** The test delegates Git operations to a fresh disposable repository and injects a failure only on `git add --pathspec-from-file=-`. It proved first error -> no snapshot; 12 repeated tracks plus watcher invalidation -> still only **one** actual Git staging attempt; error clears -> after cooldown another attempt creates a verified Git tree.
- `bun test test/snapshot/snapshot.test.ts -t "concurrent same-project|one invalidation fans|existing snapshot index lock" --timeout 30000`: **3 passed / 0 failed, 13 assertions, 61 filtered**. Normal concurrent capture sharing, invalidation refresh, and existing index-lock refusal remain intact.
- `bun run typecheck` in `packages/opencode`: **passed**.
- `git diff --check` for the four touched/added files: **passed**.
- Overall relevant validation: **10 passed / 0 failed, 121 assertions**. No claim of installed-build acceptance is made.

## Known tradeoff

A real Git recovery that occurs during a cooldown can delay the next snapshot by up to 30 seconds; the API returns unavailable in the meantime. This is preferable to incorrectly returning a stale tree, but should be surfaced in UX if prolonged. Do not silently replace the gate with memoized success, drop the safety timeout, or skip the immutable-tree proof.

## Still unresolved

The **original common-runtime stall predates the swarm's Git errors**. The external Node 24.21.0 sidecar still showed ~1.1-second event-loop delay before investigative concurrency, much greater than observed GC pause in the same sample. Mandatory OXP history admission still competes with Session writes on the same WAL, and full-history reload/event serialization require source-attributed live performance evidence using the Phase 1 opt-in counters. Independent OXP ledger cutover remains gated on migration and ownership proofs.

This patch mitigates a reproduced failure-amplification mechanism; it is **not** proof the root condition behind every `OXP_HISTORY_UNAVAILABLE` incident is resolved. No installer was built, and the running installed OpenFork has not picked up this source-only patch. Preserve unrelated dirty worktree changes and do not apply speculative SQLite repairs.
