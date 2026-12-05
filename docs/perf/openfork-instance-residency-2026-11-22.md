# OpenFork project-instance residency and virtualization feasibility

**Recorded:** 2026-11-22 (UTC)  
**Checkout:** `main` at `e24d916bf6`, very dirty (787 modified entries plus hundreds of untracked files); shared with concurrent campaigns.  
**Allowed edit scope for this investigation:** `packages/opencode/src/project/**`, `packages/opencode/src/effect/instance-state.ts`, and their tests.  
**Safety:** No desktop/core/session/message-v2 source edits, no live DB access, no process restart, no runtime refresh, no installer, no commit, no `clean`/`reset`/`stash`. Only scalar counters were added; no eviction, TTL, LRU, capacity cap, or destructive disposal was introduced.

## 1. Question and verdict

**Question:** after switching project tabs, the installed NodeService backend grows to ~3.3 GB RSS inside Electron's 4 GiB V8 cage on a 128 GB host with many sessions/history. Is backend project-instance virtualization safe, and can it be implemented now?

**Verdict:** **A safe owner-aware unloader is not implementable inside this turn's allowed scope.** No authoritative "who currently owns this directory" registry exists. Every consumer acquires a directory through structural `InstanceRef`/`InstanceStore.provide` composition or a Promise/ALS bridge; none registers a cancellable, observable lease that `InstanceStore` could query. Adding unloading would require editing session runners, subagents, OXP/OFXP hosts, scheduled/background jobs, ACP adapters, HTTP middleware, and worktree lifecycle — all outside the permitted paths. A TTL/LRU/cap or speculative `disposeDirectory` would revoke work in progress and emit false `server.instance.disposed` events, so it was explicitly rejected.

**Implemented instead:** a payload-free scalar diagnostic for the *actual* per-directory resource that grows (per-service `ScopedCache` values), plus deterministic characterization tests and a concrete, phased design for a future owner-lease owner. This is the user-authorized fallback.

## 2. Verified source facts (resource lifetime and scope)

| Fact | Evidence |
| --- | --- |
| `InstanceStore` is a process-global node holding `Map<resolvedDirectory, Entry>` where `Entry = { deferred }`. | `packages/opencode/src/project/instance-store.ts:55-71`, `:39-41`, `:296-302` |
| A successful `load()` inserts an entry and never removes it on idle. Removal happens only via `dispose`, `disposeDirectory`, `reload`, `disposeAll`, or the layer finalizer at shutdown. | `instance-store.ts:192-214`, `:216-236`, `:238-278`, `:283` |
| The retained `InstanceContext` itself is only `{ directory, worktree, project }`. **The map alone is not a leak model.** Growth must be attributed to services keyed by the same directory. | `packages/opencode/src/project/instance-context.ts:5-9`; `instance-store.ts:73-91` |
| Every `InstanceState.make` creates a `ScopedCache<string, A, E, R>` with `capacity: Number.POSITIVE_INFINITY`; one value per directory, retained until explicit invalidation or owner-scope close. | `packages/opencode/src/effect/instance-state.ts:29-49` |
| Invalidation is coupled to instance disposal: `registerDisposer` installs `ScopedCache.invalidate(cache, directory)`; `disposeInstance(directory)` runs all disposers. | `instance-state.ts:42-43`; `packages/opencode/src/effect/instance-registry.ts:1-12`; `instance-store.ts:174-190` |
| Cache-miss initialization is detached into the InstanceState owner scope, so a cancelled request does not abort shared init; the value remains owned by the cache, not the request. | `instance-state.ts:57-75` (`get` forks `ScopedCache.get` into `ownerScopes`) |
| Warmup fibers are in-flight-only: installed in `warmups`, removed by a `Fiber.await` observer, and interrupted before invalidation on dispose/reload. They are **not** a historical retainer. | `instance-store.ts:100-134` (diff already present in the dirty worktree from a concurrent worker) |
| Disposal emits `server.instance.disposed` on two GlobalBus channels; spurious unloading would corrupt V2 instance streams. | `instance-store.ts:154-172` |
| Full instance creation crosses config + plugin + tool-reload gate and may warm LSP/shareNext/format/VCS/snapshot/project services. | `packages/opencode/src/project/bootstrap-service.ts:3-17`; AGENTS incident rules |
| Legacy `ProjectInstance` no longer exists as a separate owner; the only instance identity is `InstanceStore` + `InstanceRef`. (Repo-wide search found no `ProjectInstance` class.) | code search, `packages/opencode/src/**` |

**Lifetime chain (bottom-up):** `ScopedCache value (per directory, per service)` → `InstanceState owner scope (process)` → invalidated only by `disposeInstance(directory)` → driven by `InstanceStore` explicit disposal → driven by HTTP `disposeMiddleware`, worktree deletion, or shutdown. Nothing in this chain observes demand or idleness.

## 3. Owner taxonomy — why leases cannot be inferred today

| Owner class | How it obtains an instance | Observable lease? | Can it be fenced from `project/**`? |
| --- | --- | --- | --- |
| HTTP request | `InstanceContextMiddleware` calls `store.load`, provides `InstanceRef` for the response effect (`middleware/instance-context.ts:23-44`); streaming/SSE effects can outlive the initial response. | No acquire/release protocol; Effect scope ends at response, but no signal reaches the store. | No |
| Explicit lifecycle endpoint | `markInstanceForDisposal` / `markInstanceForReload` use a `WeakMap` keyed by raw request and dispose after response (`lifecycle.ts:16-54`). | Only for *opted-in* endpoints; ordinary requests are unmarked. | No |
| Session runner / prompt / turn recovery / goal | `store.load`/`provide` from `session/*`, `scheduled-task/*`, `session/goal-*.ts`. | Turn scope is internal to the runner; no lease token exposed. | No |
| Subagent / swarm member | `swarm/member-session.ts:125`, `swarm/session-admission.ts:101`, `session/subagent-delegation.ts`. | Separate sessions, possibly separate directories; no parent lease link. | No |
| OXP / OFXP host | `exchange/runtime-v1.ts:35-62` wraps `instances.provide(...)` with an external `AbortSignal`; late completion after signal is possible. | Signal is transport-owned; not visible to the store. | No |
| ACP directory/usage loaders | `acp/directory.ts:122-129`, `acp/usage.ts:128-133`. | No. | No |
| Watchers/subscriptions | `Effect.forkScoped` inside `InstanceState.make` closures; owned by the service's entry scope. | Active with **zero** HTTP requests in flight — unloading on "no request" would break them. | No |
| Background jobs / scheduler | `background/job.ts`, `scheduled-task/executor.ts:87`. | Job lifetime owned by job service, not instance store. | No |
| Worktree maintenance | `worktree/index.ts:319, 549, 569` already calls `disposeDirectory` on delete. | This is the *only* correct explicit unload today. | Already correct |
| Promise/ALS bridge callers | `project/instance-runtime.ts:9-14`, `cli/bootstrap.ts`, `cli/tui/worker.ts`. | No Effect scope at all. | No |

`DirectoryActivityFence` / `DirectoryMaintenanceGuard` (`packages/core/src/directory-activity-fence.ts`) protect two-directory worktree exclusion only. They are not a general demand signal and cannot authorize instance teardown.

**Conclusion:** there is no safe predicate for "no HTTP request, session runner, subagent, OXP host, watcher/subscription or background job uses this context." Building one is a cross-package owner change, not a `project/**` patch.

## 4. Deterministic characterization (baseline before, after diagnostics)

All tests are in isolated Bun test processes with synthetic temp directories; no production DB, provider, session or live sidecar. Readiness is driven by `Deferred`/`pollWithTimeout`, not fixed sleeps.

Baseline run (before adding InstanceState counters), then after run (with diagnostics installed):

```
bun test test/project/instance-store-residency.test.ts --timeout 60000
  (pass) 100 sequential project opens retain 100 instances until explicit disposal [615.27ms -> 424.16ms]
  (pass) a completed load is visible while its warmup fiber is still gated [141.37ms -> 93.69ms]
  (pass) disposing mid-warmup cancels the owner fiber without stalling teardown [107.69ms -> 94.67ms]
  (pass) a foreign-directory owner lease is never revoked by another directory's disposal [114.12ms -> 101.23ms]

bun test test/effect/instance-state-residency.test.ts test/project/instance-store-residency.test.ts --timeout 60000
  (pass) InstanceState residency counters follow per-directory values and reset with the owner scope
  (pass) 100 distinct directories retain 100 scoped service values until explicit disposal [504.23ms]
  (pass) an interrupted first waiter leaves the detached lookup owning the cached value
  (pass) ... existing four InstanceStore tests ...
  7 pass / 0 fail / 133 expect() calls
```

**Measured slope (logical, exact):** 100 sequential opens → `cachedProjects = +100` and `residentDirectoryValues = +100` (one service value per directory in the test's single `InstanceState`). After explicit `disposeAll()`, both return exactly to baseline. Warmup fibers return to baseline after completion without a fixed delay. Disposal mid-warmup interrupts the owner fiber but never stalls teardown. Foreign-directory disposal does not change another directory's context identity.

These are **cached-scope slopes**, not byte measurements. They do not prove a leak, do not extrapolate to the 3.3 GB RSS observation, and are not an attributable V8 heap figure. They do prove the retention is structural and demand-independent: the chain in §2 accumulates one resident service value per project tab and releases only on explicit disposal.

**Regression run (after diagnostics):** 36 pass / 0 fail across `instance-state.test.ts`, `instance-store-warmup.test.ts`, `instance.test.ts`, and both new residency files (204 expect calls, ~20 s). The diagnostics changed no observable behavior; only the exact numbers of a new scalar counter were added.

## 5. Implemented change (safe subset)

1. `packages/opencode/src/project/instance-state-residency.ts` (new, leaf module): a `Set` of samplers, each returning `{ activeCaches, residentDirectoryValues }` as plain integers. `instanceStateResidencyStats()` aggregates them. No directory strings, contexts, values or callbacks escape.
2. `packages/opencode/src/effect/instance-state.ts:6,44-48`: each `InstanceState.make` registers one sampler that reports `activeCaches: 1` and `ScopedCache.size(cache)`, and unregisters it in an owner-scope finalizer. No change to caching, invalidation, concurrency or error channels.
3. Two new deterministic test files listed above.

Existing scalar InstanceStore counters (`instance-store-residency.ts`) and the desktop sampler remain untouched; this change complements them by exposing the per-service scope slope that the InstanceStore map alone cannot show.

## 6. Concrete design for future owner-aware virtualization (NOT implemented)

Prerequisite: a single process-global **InstanceLease** owner in `packages/opencode/src/project/**`, with no dependency on transports.

- `acquire(directory, lease: { id, kind, abort?: AbortSignal }): Effect<LeaseHandle>` — increments a per-directory lease count; returns an unforgeable handle.
- `release(handle): Effect<void>` — idempotent, generation-fenced; a stale handle from a prior epoch cannot decrement a newer lease.
- `active(directory): Effect<number>` — O(1) scalar, no history or payload access.
- `balance(directory, generation): Effect<boolean>` — true only when the count is zero and generation unchanged; this is the **sole** authorization for teardown.

Wiring required before any unloader may exist (all outside this turn's scope):
1. `InstanceContextMiddleware` and SSE handlers acquire around the full response/stream lifetime.
2. Session runner, subagent/swarm task execution, goal/limit-recovery continuations, scheduled/background jobs, and ACP loaders acquire around their execution scope.
3. `ExchangeRuntimeV1.enter` acquires with the transport `AbortSignal`; release waits for durable settlement, not merely signal fire.
4. Watchers/subscriptions either register as leases or are proven to be owned by service entry scopes that are invalidated only after the lease balance reaches zero.
5. `disposeDirectory` gains a `generation` check; the `server.instance.disposed` event is emitted once per real teardown.
6. Worktree deletion keeps its existing explicit disposal path as a privileged owner.

**Negative invariants that must be tested before enabling any unloading:**
- Zero implicit instance creation from Tier 0/1 reads (existing architecture rule).
- Zero teardown while any registered lease is active, including a late OXP owner whose signal fired after settlement.
- Zero `server.instance.disposed` events for directories with active watchers/subscriptions.
- Zero stale-generation release affecting a newer lease; zero double teardown.
- N concurrent sessions produce N leases and N distinct contexts; balance returns to zero only after all settlements.
- No fixed-delay reliance: every lifecycle assertion uses a published signal.

Explicitly rejected: TTL, LRU, capacity caps, "idle" timers, and any dispose that cannot prove zero leases. A directory with an active watcher but no HTTP request is **not** idle.

## 7. Verification, typecheck caveat, and source hashes

- Tests: `bun test test/effect/instance-state-residency.test.ts test/project/instance-store-residency.test.ts --timeout 60000` → 7 pass; broader five-file run → 36 pass.
- Scoped `typecheck` (tsgo) reports **7 errors, none in changed files**: missing `.wasm` type declarations (`image.ts`, `tool/shell.ts`), missing `seek-bzip` declarations, and pre-existing concurrent errors in `src/session/prompt.ts`. `bun --check` likewise reports only unrelated concurrent errors in `core/src/plugin/internal.ts`, `core/src/session/search.ts`, `core/src/session/tool-recall.ts`, `src/ofxp/certificate.ts`, and `src/session/prompt.ts`. Whole-package typecheck remains blocked by others' work; do not attribute those failures to this change.

| Source | SHA-256 |
| --- | --- |
| `packages/opencode/src/effect/instance-state.ts` | `2A318413C6CE02632402AF1EDE0B50EA4B42AE2140C4AB16F6E06DC8907ACE9E` |
| `packages/opencode/src/project/instance-state-residency.ts` | `5685E9A18979ACD260B694E912E3E240E1AAEDAABE6E91C617911DA7C4F19877` |
| `packages/opencode/test/effect/instance-state-residency.test.ts` | `9D0591D8EC405549E752D359491FB38BBB63FF721AD74DB713864244704AFB62` |
| `packages/opencode/test/project/instance-store-residency.test.ts` | `EF131B9DDB77A4C6884A00C2C8A0A77A1F71151ED546B10BB99251ED23390BF4` |
| `packages/opencode/src/project/instance-store.ts` (concurrent worker, unchanged by this task) | `0C6F0875FE023CD8702C6BA8E24A0CE46F2657DA69D9AE6D6FF23586741BF8E0` |
| `packages/opencode/src/project/instance-store-residency.ts` (concurrent worker, unchanged) | `A3F9FC759BD42CA4E5BF76D3EFE2D71FBA7DFE671D430AF5E2AB6E44E2B95A0A` |

## 8. Handoff gates

1. Land the owner-lease owner (§6) in a scoped cross-package change with all owner classes wired and negative tests passing.
2. Run an isolated instrumented NodeService with both scalar samplers, fixed-seed 1/3/6+ sessions and repeated tab churn; correlate `cachedProjects`, `residentDirectoryValues`, heap/RSS/GC. Do not restart or replace the live desktop.
3. Only then evaluate a demand-managed unloader behind an explicit opt-in, with matched baseline/after runs and rollback. Until then, report the retained-scope slope as evidence, not a cure.
