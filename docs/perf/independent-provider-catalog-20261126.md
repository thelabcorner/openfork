# Independent provider-catalog warm projection (Lane B)

**Date:** 2026-11-26
**Lane:** `new-independent-20261126/lane-b`
**Owned source:** `packages/opencode/src/provider/catalog.ts`
**Owned test:** `packages/opencode/test/provider/catalog-perf-20261126.test.ts`
**Scratch:** `node_modules/.cache/openfork-performance/new-independent-20261126/lane-b/`

This is an independent performance effort. It does not touch OXP history,
SQLite (test or live), the installed Electron/OXP sidecar, migrations, generated
clients, dependencies, or any file outside the lane-owned paths.

## Question

`ProviderCatalog.Service.list` was historically observed at ~184 ms warm in a
Tier-2 request. Separate the cost into:

1. external account/credential IO and cold ModelsDev initialization, versus
2. redundant local CPU that `list` repeats while its authoritative inputs are
   unchanged.

## Producer call graph (current source)

```
HTTP provider-catalog handler / directory catalog
  -> read config files (per request; content often unchanged)
  -> ProviderCatalog.list
       -> modelsDev.getCached()            // Effect-cached snapshot; in-memory warm
       -> auth.all() + credentials.all()   // durable reads (external-ish, small)
       -> iterate every ModelsDev provider -> fromModelsDevProvider(...)
       -> apply per-request provider config -> fromConfigProvider(...)
       -> contributions.get(directory)      // identity-stable per snapshot
       -> optional WorkBuddy local models   // account-driven, dynamic
       -> projectHostedNeutralModels(...)   // pure; hosted only
       -> optional T3 account projection    // compatibility profile only
       -> toPublicInfo(...) for every provider  // <-- dominant redundant CPU
       -> defaultModelIDs(...) for every provider
```

`toPublicInfo` (owned by `provider.ts`, not modified) deep-copies each provider
and validates every model with `Schema.is(Model)`, then JSON round-trips it.
On the shipped catalog (328 providers, ~10.2k models) that work is large and is
repeated per request even though the ModelsDev snapshot and contribution
snapshots are identity-stable.

## Predeclared experiment

- **Primary metric:** warm `ProviderCatalog.list` p50/p95 local CPU on one frozen
  328-provider / 10,168-model fixture, same host, same harness.
- **Competing hypotheses:**
  - H1: external account/credential IO dominates the warm request.
  - H2: cold ModelsDev disk parse dominates.
  - H3: redundant local conversion + `toPublicInfo` validation/JSON dominates.
- **Falsifier:** if a cold/miss list is not materially slower than a warm list,
  or if per-provider conversion/validation is cheap (<15% of the request), the
  redundant-CPU hypothesis fails and source must stay unchanged.
- **Confounders:** WorkBuddy account vault/local model file, T3 account network
  projection, real DB credential reads, JIT/GC variance, and the host's
  pre-existing dirty edits in the same file.
- **Parity:** cached results must be deep-equal to the authoritative
  `toPublicInfo`/`defaultModelIDs` projection; config, contribution, ModelsDev
  snapshot, connected state, and caller-mutation isolation must remain correct.
- **Acceptance:** >15% warm improvement on the same harness with no correctness
  regression, bounded memory, and a cold path that is not wildly slower.

## Measurements

### Real-catalog phase microbench (read-only host `models.json`, cold process)

| Phase | p50 |
|---|---|
| Model validation (`Schema.is(Model)` over 10,347 models) | ~245 ms |
| `toPublicInfo` full projection | ~278 ms |
| `defaultModelIDs` | ~28-52 ms |
| conversion from ModelsDev (`fromModelsDevProvider`) | ~31 ms |
| full redundant local pipeline | ~345 ms |

All 10,347 models validated successfully, so the same validation is repeated
unchanged on every request. This supports H3, not H1/H2, for the local share.

### Same-harness mock-service measurement (final committed test)

Mocked Tier-0/1/2 services; no DB, network, plugin, or instance bootstrap. All
fixture configs set `disabled_providers: ["workbuddy"]` so the harness performs
zero live account/file IO.

| Case | p50 | p95 |
|---|---|---|
| Pre-change local pipeline (fresh cache, same fixture) | 233.38 ms | — |
| New cold/miss list | 249.69 ms | 290.06 ms |
| New warm `list` | 9.97 ms | 16.11 ms |
| Warm improvement | **23.4x** | cold overhead **1.07x** |

Fresh-cache/miss is the exact redundant work the old code performed; the small
1.07x is the one-time serialization needed to keep cached DTOs immutable and
caller-isolated.

### Bounded memory (scalar, same fixture, `Bun.gc(true)` where available)

| Point | heap delta | RSS delta |
|---|---|---|
| After first list | +25.1 MB | +42.4 MB |
| After 8 warm lists | +25.2 MB | +33.8 MB |
| After layer scope disposal | +15.9 MB | +33.4 MB |

Retention is stable between first and warm calls and drops on disposal. Caches
are layer-lifetime `WeakMap`/`WeakSet`; snapshot replacement invalidates by
object identity. Dynamic config/contribution/account/WorkBuddy DTOs are never
inserted, so stale snapshots and credential-bearing DTO strings are not retained
by this change.

## Change (narrow, in owned file only)

1. Cache the pure `ModelsDev.Provider -> Info` conversion per ModelsDev provider
   object identity.
2. Cache the public `Info` projection as an immutable serialized string only for
   those converted ModelsDev objects; return a fresh `JSON.parse` clone per call
   so callers keep today's mutation isolation.
3. Cache per-provider default model IDs for the same cacheable objects,
   preserving the authoritative `defaultModelIDs` call.
4. Pass `fromConfigProvider` a per-request `models` copy. `provider.ts`
   `fromConfigProvider` writes configured rows into the `models` record it
   receives; without the copy it would contaminate the shared conversion across
   locations and calls.
5. Compute the T3 profile flag once per `list`; T3 keeps the legacy uncached
   projection path (its account projection replaces every provider object each
   request).

No caches bypass invalidation: ModelsDev snapshot replacement, contribution
snapshot replacement, and per-request config all produce new identities and are
recomputed. The caches never hold a strong reference to a stale snapshot.

### Security boundary for cached DTOs

`toPublicInfo` preserves `model.headers` (including `Authorization`). The new
public cache is therefore restricted by `WeakSet<Info>` to converted ModelsDev
providers, whose headers are constructed empty. Config, contribution, account,
WorkBuddy, and T3 provider objects always use legacy per-call `toPublicInfo` and
are never retained.

Pre-existing, out of lane: the WorkBuddy injection path and `toPublicInfo`
together already return live local model headers to catalog consumers. That
exposure predates this change and is not widened by it; it should be triaged as
a separate security issue. This harness disables WorkBuddy rather than reading a
real vault.

## Verification

Executed from `packages/opencode`:

```
bun test test/provider/catalog-perf-20261126.test.ts
```

Result: **9 pass, 0 fail, 46 expect() calls** (`final-test.log` in lane scratch).

Coverage:

- config A/B on the same ModelsDev source: no cross-contamination, including the
  same directory with a later empty config;
- caller mutation of a returned DTO does not affect later results;
- warm cached results deep-equal authoritative `toPublicInfo`;
- dynamic config DTO with a fake `Authorization` header is projected for its own
  request and absent from the later cached-ModelsDev result;
- ModelsDev snapshot replacement and contribution snapshot replacement
  invalidate correctly;
- 1/3/6 directories and connected/unconnected states remain independent;
- warm-vs-fresh measurement with a generous ratio bound;
- bounded heap/RSS after first/warm/disposal.

`git diff --check` passes for the owned source; the new test has no trailing
whitespace. Scoped typecheck reports only pre-existing unrelated errors in
`src/image`, `src/tool/archive`, and `src/tool/shell`; no diagnostics in the
owned files.

## Residual gaps / honest limits

- T3 compatibility profile does not get the full projection-cache win because
  `projectT3CodeAccountModels` replaces every provider object per request. It is
  left on the legacy path deliberately; it may still pay account projection and
  network costs.
- WorkBuddy continues to call `hasWorkBuddyAccounts()` / local model loading on
  each non-disabled catalog request. That dynamic path is intentionally not
  cached and is not optimized here; it may be the dominant cost for users with
  WorkBuddy accounts.
- `auth.all()`/`credentials.all()` durable reads remain per request (pre-existing
  in this file) and are not addressed.
- Measurements are synthetic/mocked-service on this host, not an installed
  Electron/OXP sidecar measurement. No installed-app latency claim is made.
- The file already contained unrelated uncommitted WorkBuddy/Codex/Claude/token
  edits from another worker; those were preserved. The shown `git diff` includes
  them.

## Falsifier outcome

The falsifier was not observed: warm is ~23x faster than the identical redundant
work, and the cold path is within ~1.07x. The change is retained.
