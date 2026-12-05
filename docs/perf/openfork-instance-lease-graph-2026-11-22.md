# OpenFork instance ownership: cross-runtime lease graph and bounded lease owner

**Date:** 2026-11-23 (UTC)
**Checkout:** `main` at `e24d916bf6`, shared dirty worktree.
**Lane:** `instance-lease` (`packages/opencode/src/project/**`, ownership tests, docs).
**Wired production files:** `src/project/instance-lease.ts` (new),
`src/project/instance-store.ts` (lease/pin/fence wiring only).
**Peer context:** pre-edit design `swmsg_df692e1a5ffeIjOGVNfxU2RAKb`; adversarial
coordinator review required bounded residency and ABA proof, which replaced the
first registry draft. No eviction, TTL, LRU, or capacity cap was added.

## 1. Verdict

The cross-runtime owner **inventory is complete at source level**; the
generation-fenced lease **primitive is implemented and proven**; only two
production lifetimes are actually leased (`load` bootstrap and `provide` use).
Teardown (`dispose`, `disposeDirectory`, `disposeAll`, `reload`) fences and
reports live owners but **never blocks or authorizes eviction**.

This is deliberately not an unloader. `balance()` has no production caller.
HTTP/SSE response lifetime, direct `load` callers, OXP transport-late work, ACP
(which goes through HTTP), watchers, and background jobs remain **unleased and
are declared OPEN** in §7.

## 2. Source-verified owner inventory

| Owner class | Acquisition and lifetime | Ends | Observable today | Lease |
| --- | --- | --- | --- | --- |
| HTTP request / SSE | `server/routes/instance/httpapi/middleware/instance-context.ts:23-44` calls `store.load` then provides `InstanceRef` for the response effect; a stream may outlive it | response/stream | request attribution log only | **OPEN** (no lease around response/stream) |
| HTTP explicit lifecycle | `.../lifecycle.ts:23-53`: `markInstanceForDisposal/Reload` defer store dispose/reload until after the response via a `WeakMap` keyed by raw request | response | teardown emits `server.instance.disposed` | teardown wired; request lifetime OPEN |
| Session runner / prompt / recovery | HTTP, control-plane, or scheduler enters; `session/prompt` runs inside the provided `InstanceRef` | owning effect/session | none | `provide` sites wired |
| Goal continuation | `session/goal-continuation-recovery.ts:71` `instances.provide` | recovery attempt (bounded, interrupted on shutdown) | durable Goal lease only | wired |
| Goal audit recovery | `session/goal-audit-recovery.ts:48-52` `instances.provide`, 7-minute bound, forked into service scope | recovery attempt | durable audit lease only | wired |
| Limit recovery | `session/limit-recovery-runner.ts:298-302` `instances.provide` | wake attempt | session execution owner claim | wired |
| Scheduled task | `scheduled-task/executor.ts:199-204` `store.provide` (the only Tier-3 materialization) | run | durable run row | wired |
| Swarm member Session | `swarm/member-session.ts:154-161` `store.provide`; admission at `swarm/session-admission.ts:178-181,368,416` | member operation/admission | durable member/task lease | wired |
| Subagent / child Session | `session/subagent-delegation.ts` has no `InstanceStore` call; child runs under a parent Session/tool scope | parent tool scope | child Session identity | indirect; not separately leased |
| Control-plane workspace | `control-plane/workspace.ts:282-283` `store.provide` | workspace operation | workspace routing context | wired |
| Plugin PTY environment | `plugin/pty-environment.ts:15-20` `instances.provide` | `shell.env` plugin trigger | none | wired |
| OXP / OFXP host | `exchange/runtime-v1.ts:35-62` `instances.provide` with transport `AbortSignal` | wrapped effect settlement/interruption | transport signal | wired only through effect; transport-late work OPEN |
| ACP | No `InstanceStore` import under `src/acp`; directory/usage loaders use the SDK → HTTP | HTTP request | ACP protocol | **OPEN** via HTTP lifetime |
| Background jobs | `background/job.ts:18-38` uses `InstanceState.make(() => BackgroundJob.make)`; jobs are owned by the instance entry scope | entry invalidation | job registry/status | **OPEN**; disposal cancels them |
| Watchers / subscriptions | `effect/instance-state.ts:29-49`; service closures use `Effect.forkScoped`; entries are invalidated by `disposeInstance` (`effect/instance-registry.ts:3-12`) | entry scope close on dispose | none | **OPEN**; active with zero requests |
| CLI / Promise bridge | `cli/effect-cmd.ts:88` `store.load`; `project/instance-runtime.ts:9-14` load/dispose/reload | command / caller | none | **OPEN** post-load |
| Worktree maintenance | `worktree/index.ts:319` boot `store.load`; `:549,:569` explicit `disposeDirectory` after worktree deletion | worktree lifecycle | `server.instance.disposed` | boot lease; teardown wired; privileged owner unchanged |
| Shutdown | `server/global-lifecycle.ts:16-25` `disposeAll` uninterruptibly | process | global disposed event | teardown wired |
| Eager warmup | `instance-store.ts` `startWarmup/stopWarmup`; in-flight-only map, interrupted before cache invalidation | completion/dispose | scalar `retainedWarmupFibers` | owned by store; no extra lease |

`InstanceState.get` detaches cache-miss initialization into the owner scope
(`effect/instance-state.ts:66-73`), so a cancelled request does not abort shared
init; the value remains owned by the entry scope. That is why "no HTTP request
in flight" is not an idle predicate.

## 3. Bounded lease owner (implemented)

`src/project/instance-lease.ts` is leaf, payload-free accounting:

- A **handle** is `{ directory, generation, kind }`, an object-identity token.
- A **pin** is `{ directory, generation }` held once per cached `InstanceStore`
  entry. A pin is not an owner lease and never blocks teardown.
- Generations come from **one process-global monotonic clock**. A state created
  later always has a strictly greater generation than any retired one.
- Directory keys exist **only** while at least one owner lease or pin is held.
  `release`, `unpin`, and `fence` delete an idle key. There are no tombstones and
  no historical directory map.
- `release`: `unknown` if the key/handle is gone, `stale` if the generation
  differs, otherwise decrement. It never fails and never touches a newer
  generation.
- `fence`: advances generation, snapshots `{ activeLeases, kinds }`, detaches
  current leases, notifies observers synchronously (observer throws are
  contained), and drops an idle key.
- `balance(dir, generation)`: true only for a **live** state in that generation
  with zero current leases. Unknown/retired generations deny. No production
  caller authorizes reclamation with it.
- Stats: `trackedDirectories`, `pinnedDirectories`, `activeLeases`,
  `fencedDirectories`, `staleReleases`, `unknownReleases`, `staleAcquisitions`,
  `disposedWhileActive`. No paths, contexts, or values; cost is O(live states).

**ABA proof.** Deleting a retired key cannot alias a recreated directory: the
new state takes the next global generation, so an old handle's generation cannot
match; even if it did, `leases.delete(handle)` is object-identity membership and
fails. Executed: old generation `1`, fence, recreate generation `3`, late release
`stale`, active count remained `1`, final `0`, keys `0`. Pins are unique objects,
so an old entry's `unpin` removes only its own pin, never a new entry's.

**Wiring.** The `load` lease lives in `completeLoad`, the forked boot, not in
`load`'s caller await: an interrupted caller cannot make a still-booting
instance look idle, and teardown observes the boot owner until that fiber
settles (success, typed failure, defect, interruption). `reload` waits for the
previous deferred before fencing, and the new epoch's `completeLoad` carries
its own boot lease. `provide` loads, reads the exact generation pinned for that
context from a per-store `WeakMap<InstanceContext, generation>`, and acquires
only at that generation via `acquireAt`. If a reload/dispose replaced the
context in between, `acquireAt` denies (scalar `staleAcquisitions`) and
`provide` yields and retries `load`; it never counts a retired context as an
owner of a newer instance. If a fence lands after a successful acquisition, the
owner is reported at fence and its release is rejected; the effect can still run
on a retired context (the pre-existing invalid-context window) but accounting is
never a false zero. `completeLoad` pins only the current entry; `removeEntry`,
`disposeEntry`, and `reload` unpin the retired entry. `disposeContext` and
`reload` fence **before** cache invalidation/disposers. Explicit dispose remains
non-blocking and emits a typed `InstanceLeaseFence` observation plus a warning
when owners were active.

## 4. Adversarial tests and exact results

Commands (isolated Bun test processes, disposable temp directories, no live DB):

```
cd packages/opencode
bun test test/project/instance-lease.test.ts --timeout 60000
bun test test/project/instance-store-lease.test.ts --timeout 120000
bun test test/project/instance-lease.test.ts test/project/instance-store-lease.test.ts \
  test/effect/instance-state-residency.test.ts test/project/instance-store-residency.test.ts \
  test/effect/instance-state.test.ts test/project/instance-store-warmup.test.ts --timeout 120000
```

Results (final source):

- Unit: **13 pass / 0 fail / 307 expect**.
- Integration: **12 pass / 0 fail / 132 expect**.
- Combined lifetime regression: **50 pass / 0 fail / 618 expect**.
- `bun --check` on the four changed/added TS files: **exit 0**.
- `git diff --check` on the touched tracked source: **exit 0**.
- Full-package `bun run typecheck`: **zero errors in `instance-lease.ts` or
  `instance-store.ts`**; pre-existing errors remain in other lanes
  (`core/src/session/projector.ts`, `session/prompt.ts`, several tests).

Covered: stale release after fence; double release; forged handle; release after
`disposeAll`; release after `reload`; typed failure, defect, and interruption;
caller interruption with a still-booting forked load; reload during a gated boot;
dispose racing a reload; repeated explicit dispose churn against `provide`;
three-owner scope interruption; dispose under a live owner; reload under a live owner; `acquireAt` generation binding and stale
denial; foreign-directory isolation; observer defects; idle fence not reported as
live-owner disposal; pinned vs pruned generations; ABA recreate; 1/3/6 concurrent
owners; 1/3/6 distinct locations; 100/1k/10k throwaway directories; stats contain
no path.

## 5. Memory/residency gate (measured, bounded)

Independent repro (`node_modules/.cache/openfork-performance/instance-lease/bounded-repro.ts`,
Bun 1.4.4 win32-x64, `Bun.gc(true)` before/after each phase):

| Phase | trackedDirectories after | RSS before → after | Heap used before → after |
| --- | --- | --- | --- |
| 100 throwaway acquire/release | **0** | 43.6 → 44.4 MiB | 0.1 → 0.2 MiB |
| 1,000 throwaway | **0** | 44.5 → 45.8 MiB | 0.2 → 0.2 MiB |
| 10,000 throwaway | **0** | 46.0 → 52.6 MiB | 0.2 → 0.3 MiB |
| 1 live (pin + lease) | 1 during, **0** after | — | — |
| 3 live | 3 during, **0** after | — | — |
| 6 live | 6 during, **0** after | — | — |

The earlier adversarial repro (`trackedDirectories = 100/1,000/10,000`) was
against the superseded draft and is now false: keys are `0` at every size. The
RSS deltas are one-shot string/allocation churn in a non-steady-state script and
vary by run (an earlier run measured 42.9→43.7, 43.7→45.3, 45.3→51.9 MiB); they
are not retained registry keys. **No steady-state heap or GC claim** is made,
and installed Electron was not touched.

InstanceStore-level slopes (tests): 1/3/6 distinct locations retain exactly
`cachedProjects +N`, `trackedDirectories +N`, `activeLeases 0`; per-directory
teardown returns both to baseline. 100 locations retain `+100` pins and return
both to baseline after `disposeAll`. 1/3/6 concurrent provides hold exactly
`N` active leases, `balance` false, and return to `0`/true after settlement.
Dispose-under-owner reports `{activeLeases:1, kinds:{provide:1}}`, completes
under 5 s, then a late release is rejected as `unknown` or `stale` without
decrementing the new epoch.

## 6. Safety

- No live SQLite DB, installed sidecar, Electron process, OXP host, or app
  restart was touched. All fixtures are disposable temp directories.
- No eviction/TTL/LRU/cap; explicit teardown behavior is unchanged except for
  generation accounting and observation. Dispose does not wait for owners.
- No HTTP/ACP/worktree/session/background loader edits, no generated clients,
  no commit/reset/stash/clean.
- File claim: `instance-lease/claim-2026-11-23` (shared state v2).

## 7. OPEN gaps and blockers (not claimed as protected)

1. **Post-acquisition invalid-context window.** The generation-mismatch window
   is handled: `provide` acquires only at the context's exact pinned generation
   and retries on mismatch, so a retired context is never counted as a newer
   epoch's owner. If a fence lands *after* a successful acquisition but before
   the effect starts, the effect can still run on a retired `InstanceContext`;
   the fence already reported that owner and the release is rejected. This
   invalid-context window is **pre-existing** (direct `load` callers already
   have it); closing it needs a cross-owner contract change (epoch token on the
   load result or caller-held pre-load lease), not eviction or retry loops.
2. **HTTP/SSE response and stream lifetime** is unleased
   (`middleware/instance-context.ts:23-44`); an SSE stream can outlive the
   request effect. Needs middleware ownership, deliberately outside this lane.
3. **Direct `load` callers** (CLI bridge, worktree boot, some session paths) are
   protected for the full forked boot by the load lease, but not as post-load
   owners.
4. **OXP/OFXP transport-late work** after an `AbortSignal` is not covered beyond
   the wrapped effect's settlement.
5. **ACP** acquires via SDK/HTTP, so it inherits gap 2.
6. **Watchers/subscriptions and background jobs** are owned by the
   `InstanceState` entry scope; disposal cancels them. They are not separately
   observable owners.
7. **No unloader / no eviction.** `balance()` is deny-only for unknown states
   and has no production caller. Any future reclamation requires gaps 1-3
   closed and a separate owner-authorized change.
8. **No installed Electron p95, cross-process, or long-run heap claim.** The
   measured matrix is isolated/synthetic.

## 8. Handoff gates

1. Wire HTTP/SSE ownership with an explicit lease spanning the response/stream;
   obtain integration-auditor review before changing middleware.
2. Close the remaining post-acquisition invalid-context window with an epoch
   token on the load result or a caller-held pre-load lease; the generation-
   mismatch accounting is already closed by `acquireAt` + retry.
3. Register watcher/background-job owners or prove their entry-scope ownership
   is sufficient for the proposed unloader.
4. Only then evaluate demand-managed reclamation behind an opt-in, with matched
   before/after and rollback. Never use lease counts as eviction permission
   without the complete graph.

## 9. Review and hashes

Pre-edit design: `swmsg_df692e1a5ffeIjOGVNfxU2RAKb` (integration-auditor).
First audit no-objection with conditions: `swmsg_df7fa14c6ffe8ALQfrW4PT5eKR`.
Second audit (`swmsg_df68100f8ffe9vUpnilAvmQYzP`) required the load lease to
follow the forked boot, reload bootstrap protection, context-generation-bound
`provide`, and global-monotonic stale-handle proof. Implemented: boot lease in
`completeLoad`; reload awaits previous boot before fencing; `provide` uses the
context's pinned generation with retry; `staleAcquisitions` scalar; added
caller-interruption, reload-during-boot, and dispose-race-reload tests.
Adversarial coordinator review drove the bounded registry rewrite (no permanent
keys, ABA test, observer-defect containment, scope-interruption release).
Final review request: `swmsg_df681aaafffeRTgtl6HpEGM6Z8`; this revision supersedes
its hashes and is resent after the second-audit fixes.

| File | SHA-256 |
| --- | --- |
| `packages/opencode/src/project/instance-lease.ts` | `BBB2D83424F39F24B3EF256FDBC3C1E9AFC014847959FD83351D5C44CB1D0ACE` |
| `packages/opencode/src/project/instance-store.ts` | `06F256042893E5B3F60F7E05945AD0141FC0C5E57F13C7EEA05074A6BDBD9F77` |
| `packages/opencode/test/project/instance-lease.test.ts` | `99D8F047E812B35414FA04CE6C3519E1851D10B4AD31D76E8340A4768432BA9C` |
| `packages/opencode/test/project/instance-store-lease.test.ts` | `860D1D08353857E6D93FA77C6530C16CEDCB857DD9D4A1EC28C2F6150CA1BE9B` |
