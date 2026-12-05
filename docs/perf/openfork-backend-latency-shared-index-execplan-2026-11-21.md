# OpenFork Backend Latency and Shared Compressed Filesystem Cache — Living ExecPlan

**Date:** 2026-11-21 · **Status:** IN PROGRESS · **Method:** user-selected code-planning v1.0.0 Deep/ExecPlan  
**Checkout:** `/webstormprojects/opencode` (Windows: `C:\Users\slooshied\WebstormProjects\opencode`)  
**Authority:** `AGENTS.md`, `docs/map/README.md`, existing design and October 6 Everything closeout. This document does not authorize deployment/restart, destructive Git operations, or rewriting concurrent changes. **Everything Phase 4 is HOLD; not a production search accelerator.**

## 1. Goal, observable symptoms and invariants

**Goal:** Opening new tabs, creating sessions, and switching/revisiting project folders must not incidentally invoke expensive full-project enumeration, block unrelated HTTP/SSE actions, or hide the Build/Plan agent selector. Repeat search and Explorer work must reuse the existing compressed root-index and bounded directory cache where it is correct to do so. Decrease measured p50/p95 end-to-end backend request latency and eliminate zero-progress loops without sacrificing authoritative path freshness or safety.

**Observed:** Desktop backend becomes slow while renderer remains responsive; missing Build/Plan catalog; live samples previously showed >1 s primary SQLite connection contention and repeated snapshot `index.lock` failures. These are independent witnesses; causality remains to be proven by request spans. The index source currently reconciles any persisted index older than 30 s synchronously *during service construction*, via a whole-project `ripgrep.find` walk (`packages/core/src/search/index-service.ts:368-438`). `FileIndex.list` verifies only a requested directory, not the entire root (`filesystem/index.ts:537-547`). Core already has Zstandard-3 front-coded chunks (`search/chunk-store.ts:11-27`), a shared SQLite root cache, watcher-fed deltas, and a small persisted Explorer hot-set (`filesystem/index.ts:18-45`). Everything’s negative measured decision is in `docs/plans/everything-path-search-architecture.md:2557-2607`.

**Do not break:** V1 is the live execution/API target; preserve native semantic search and ignore/ranking/visibility; never serve partially written or corrupt cache chunks as valid; preserve on-disk format and existing DBs; no new duplicate full-repository indexes; do not rebuild every path/string on directory-list requests; keep tool/session mutations authoritative and independent of optional snapshot enrichment; existing ownership, cancellation, interruption and locking guarantees; no destructive operations on a checkout with hundreds of pre-existing changes.

**Non-goals:** Shipping/promoting Everything, UI FPS tuning, changing provider remote APIs, rewriting SQLite engine or migrating DB schemas, arbitrary cache TTL increases, deleting snapshot state, or pretending that test metrics prove live Electron wins.

## 2. Evidence map / architectural call graph

- App new-session/project selection: `packages/app/src/context/global-sync/bootstrap.ts`, `child-store.ts` and `pages/new-session/*` -> explicit location HTTP routes -> workspace routing / instance context when execution is needed.
- Runtime load: `packages/opencode/src/project/instance-store.ts:67-84` -> `Project.fromDirectory` -> `InstanceBootstrap.gate`: config/plugin/toolReload (`project/bootstrap.ts:48-62`); warmup is separate.
- Canonical search: `packages/core/src/filesystem/search.ts:508-668` -> `SearchIndex.layerWith` -> front-coded+zstd `ChunkStore`; slow service-acquisition path in `search/index-service.ts:368-438`.
- Explorer: `packages/core/src/filesystem/index.ts`; client `packages/app/src/components/project-explorer-tree.tsx`; 2026-10-10 incremental/journal benchmarks in `docs/perf/2026-10-10-project-explorer-optimization.md`.
- Snapshot: `packages/opencode/src/snapshot/index.ts`; cross-session producer/waiter isolation previously engineered (see `docs/perf/local-provider-step-finish-2026-10-16.md`), recent lock failures warrant separate trace.
- SQLite/chunk maintenance: `packages/core/src/database/*`; background maintenance must not monopolize authoritative session writer lane.
- Agent catalog: `packages/core/src/agent/catalog.ts`, `packages/opencode/src/server/routes/instance/httpapi/handlers/agent-catalog.ts`, and app bootstrap; Tier-2 catalog should not acquire a runtime Instance. October 1 ledger documents the split.

## 3. Architecture decision ADR-BLC-001 (2026-11-21)

**Chosen:** Reuse `SearchIndex`/`FileIndex` and their shared per-physical-root SQLite store. Separate *service acquisition* from *authoritative root reconciliation*. Restore the compressed base cheaply, but only a path-search request can demand a fresh authoritative root scan; concurrent demands join a **service-owned producer fiber** and cross-host Flock lease. Do not use plain `Effect.cached` for the producer: the first waiter cancelling interrupts it (observed by red test). Keep bounded metadata hydration detached from interactive response and never start it merely because a location layer was constructed. Preserve the existing 60-minute canonical LocationServiceMap lifetime and InstanceStore canonical path cache. Encode the Explorer's bounded plaintext JSON meta with versioned OCDB Zstd-3+Base64, retaining canonical digest, root check, and legacy plaintext read compatibility; no new DB or independent path corpus.

**Rejected:** Another compressed global cache (duplicates data and invalidation burden); simply lengthening the 30 s TTL (incorrectness after unwatched changes); Everything foreground cutover (zero qualifying wins in October 6 three-corpus test); removing verification of requested directory listings (missed changes); skipping snapshot altogether (undo correctness risk).

**Decision experiment:** Red test `age persisted index -> construct service but do not query -> zero rg walks` then `first search demand -> exactly one scan and correct deletes/additions`; repeat with multiple concurrent readers and two contenders. If this cannot preserve query semantics and watcher coherence, do not promote the slice.

## 4. Ordered implementation milestones and proof gates

| ID | Dependency | Work | Objective verification | Recovery |
|---|---|---|---|---|
| M0 | none | Read owner maps/history, establish dirty-tree baseline and existing tests | Status evidence; baseline `search-index-service.test.ts` and selected smoke tests recorded | No mutation |
| M1 | M0 | Add red regression for acquisition-vs-demand and concurrent demand; explicit freshness and watcher races | Existing code fails red test; current tests still pass after patch | Revert scoped new source/test hunks only |
| M2 | M1 | Refactor `SearchIndex` to independently memoized demand-owned reconciliation; move bulk metadata backfill after demand; no new storage format | No rg on idle service build, a single authoritative scan on concurrent first reads, new paths + tombstones observed, unchanged SQLite persisted state | Restore isolated source/test edits |
| M3 | M2 | Inspect remaining `FileIndex` refresh, `ProjectInventory`, watcher, instance-bootstrap and agent-catalog dependencies; remove only proven redundant work | Negative tests for no full traversal from session/tab/project switch; explicit agent catalog loads and failure states | Revert specific changes |
| M4 | M2 | Diagnose snapshot retries/index.lock and ChunkDB no-progress maintenance independently; ensure bounded work admission and correct lock ownership | Lock failure recovery test, mixed interactive/background load tests, no invalid snapshot publication, no unbounded sync SQLite blocking | Preserve DB and snapshot history |
| M5 | M2-M4 | Compare cold/warm/revisit 8k/100k+ roots, 1/4 concurrent sessions, active tool stream, and producer locks; CPU/IO/DB trace attribution | repeatable p50/p95/p99 request/first-agent timings, scan count, event-loop delay, and compressed on-disk bytes; no correctness regressions | No release until measured |
| M6 | M5 | Targeted unit, typecheck, integration, new-session+project-switch+Build/Plan UI smoke; optional build deployment only by explicit authorization | Lint/diff-check, no new TS errors, stable source fingerprint, end-to-end latency gate | Keep running install unchanged |

### Measurable acceptance gates

1. **Zero full-root `ripgrep.find` walks from merely constructing unused SearchIndex services**, even with a stale persisted marker. This is a strict negative assertion; no elapsed-time substitute.
2. At most one authoritative discovery per concurrent generation of a root, with surviving waiters if one reader cancels; external contenders respect the existing DB-local Flock.
3. Read after offline changes reconciles stale paths correctly; index deletes require a complete walk, preserving truncation protections.
4. No new DB path/schema; zstd-3 front-coded paths remain readable by old consumers, per-project root identity is canonical.
5. Background metadata may not be run in the constructor; metadata never delays structural query readiness.
6. Build/Plan visible when configured/available; source and desktop checks distinguish UI visibility from a delayed or failed catalog request.
7. Quantified live improvements are reported only after an activated build is measured against matched workloads. Microbenchmarks labeled separately.

### Adversarial checklist

- Concurrent service objects sharing DB, change while rg is in progress, missing/invalid freshness marker, truncated non-VCS root, empty repo, repo detached/removed, GitIgnore/hidden-path exclusions, config watcher ignores, cancelled first caller, SQLite BUSY and slow reader, dirty in-memory watcher deltas, metadata backfill crossing service disposal, multiple app windows/ACP, prior snapshot Git lock, project switch under an active session.
- Any optimization that makes a stale path authoritative, evades a lock, or creates a separate index without a proven owner is rejected.
- Existing dirty work must remain untouched; any evidence contaminated by concurrent edits is explicitly marked.

## 5. Progress log and current evidence

- [x] **M0**: repository guidance and source ownership reviewed; `git status` shows ~495 pre-existing changes, no cleanup; prior October 6 Everything **HOLD** verified; initial `bun test test/search-index-service.test.ts`: **7 passed, 0 failed, 111 assertions** (before patch).
- [x] **M1**: red regression proved old service acquisition initiated one root walk with stale marker (expected zero, observed one); second red cancellation test proved `Effect.cached` did not isolate the owner.
- [x] **M2**: demand-owned, independent service-scoped producer using `SynchronizedRef`+Fiber; stale reopens do zero walks until first indexed search; 3 simultaneous readers one walk, a cancelled first waiter cannot abort siblings, failed seed evicts memo for recovery; metadata backfill only after a real reader. Existing cross-host Flock retained. **10 SearchIndex tests passing**.
- [x] **M3 (source/cache slice)**: `FileIndex.list` remains directory-local structural verification, not full-tree traversal; `LocationServiceMap` canonicalizes Windows paths with 60-minute idle reuse (`location-services.ts:100-181`); `InstanceStore` caches by `FSUtil.resolve`; agent catalog V1 route already separated from broad instance bootstrap; Build/Plan visibility regression passes 12 agent tests. Compressed the previously plaintext bounded `fileIndex` meta record in existing SQLite, fail-closed with OCDB v3 CRC + original canonical digest, legacy plaintext accepted. Codec benchmark on synthetic 4,096 entries: raw 397,446 B, compressed 10,860 B, Base64 14,480 B; Zstd-3 encode 0.839 ms and decode 0.433 ms per call, sampled 100 iterations (codec-only, not desktop startup). **9 serialization tests passing**. Also identified `ripgrepLayer`'s non-indexed, configured-ignore fallback eagerly forked a whole-root seed on location construction; red test observed a scan with no search demand. Refactored that path to the same service-owned, demand-gated producer while retaining ignore policy. New fallback tests prove zero idle scans and first-waiter cancellation isolation (**2/2 passing**).
- [x] **M4 (regression proof)**: ChunkDB bounded maintenance/crash suite **16/16 passed** (including busy writer recovery, crash atomicity and bounded no-progress passes); full Git snapshot suite **60 passed, 3 skipped, 0 failed** in 199.65 s, including existing `index.lock`, producer sharing, mutation barriers, and corrupt shadow-index recovery. These protect earlier patches already present in the dirty tree; they do NOT prove the cause of current live lag has been eliminated.
- [ ] **M5**: request-level before/after benchmark.
- [ ] **M6**: Core `bun run typecheck` **passed** after all source changes; App `bun run typecheck` **passed**; 21 focused indexed-search/ripgrep-fallback/serialization tests **passed (165 assertions)**, Build/Plan unit tests passed **12/12**; app bootstrap test blocked by Solid `jsxDEV` test-harness import failure. Backend `bun run typecheck` exits 2 with diagnostics in untouched `src/session/prompt.ts:3326` and `test/project/project.test.ts:144` (not attributed to this slice; baseline for the second diagnostic not established). Scoped `git diff --check` exits 0 for changed tracked core files (only existing CRLF normalization warnings). **No patched application build deployed/restarted and no matched end-to-end latency comparison yet.**

## 5a. November 21 uptime-accumulation follow-up (M4b, M5 evidence)

**New user report:** latency gets worse the longer the desktop sidecar remains open. A cold filesystem scan does not by itself explain that trend; diagnose retained owners, periodic work, and global event-loop stalls separately.

**Live evidence, not inferred from database size:**

- Running OpenFork Dev sidecar PID 150260 had RSS approximately 1,074 MiB at one sample and 1,749 MiB in a later sample, private memory 1,102 to 1,834 MiB, handles 599 to 628, and cumulative CPU time 65.5 to 208.3 seconds. Measurements were taken during differing active OXP work, so this is **not** a controlled leak proof.
- Sidecar startup log `20261122T034052/server.log` reported a **2,085 ms** `SessionLegacyToolIndex.unsettledSessions` JSON `part` scan. Previous long-lived sidecar `20261120T163933/server.log` recorded 207 SQLite slow/permit warnings, including 44 in the November 21 20:00 hour across scan-pool, primary, interactive, control and other lanes. Correlated independent slow lanes could indicate synchronous event-loop blockage, I/O congestion or worker scheduling. The log alone cannot distinguish these mechanisms.
- Historical October 6 failure `docs/perf/2026-10-06-prompt-admission-and-interrupted-sessions.md`: PresGEN's obsolete recursive read-indexer plugin previously created 183,922 FSWatchers with 2.26 GiB RSS and blocked `InstanceStore.load`. That plugin was disabled; current sidecar has only ~600 OS handles. Do not automatically attribute this incident to the old plugin without a new watcher-count trend.
- Current release's sidecar memory diagnostics reports `samplingEnabled:false`; no heap/GC/event-loop lifetime series is available without an opt-in launch. Inspector port 9229 is unavailable. No active session or runtime has been restarted.

**Completed M4b corrective work:** `reconcileDeadOwnersAtStartup` may only reclaim a proven-dead, transcript-empty owner. The previous implementation first scanned historical `part` JSON for unresolved tool states even when any existing message made reclamation impossible; this scan also failed on malformed legacy part JSON. Replaced with indexed current/V1 transcript-presence screening, retaining the exact generation/owner CAS and additional indexed `part` and `session_v1_tool_call` negative guards inside the transaction for orphan records. Red regression reproduced the malformed JSON failure before repair and passed afterward. `session-execution-owner-recovery.test.ts` plus `session-v1-tool-call-index.test.ts`: **29 passed, 108 assertions**, Core typecheck passed.

**Completed diagnostic instrumentation:** extended the existing default-off `OPENFORK_SIDECAR_MEMORY_DIAGNOSTICS=1` 5-second sidecar sampler with Event Loop Delay p95/max, measured by Node `monitorEventLoopDelay` only while opted in. Exposed only scalar watcher root/subscription counts from the preexisting active subscription owner registry, via backend owner stats and the explicit sidecar privacy whitelist. No paths, SQL text, prompts, or connection data enter samples. Desktop memory tests **8 passed**, backend owner-metric test **1 passed**; desktop and Core typechecks passed. This does **not** activate sampling in the running binary or prove a lifetime leak.

**Unfinished M5/M6 lifetime gate:** activate a rebuilt backend/desktop with opt-in diagnostics in a controlled session, record identical cold/warm project switch and new-tab operations at 0, 30, 60 and 120 minutes; compare request p50/p95/p99, event-loop delay p95/max, heapUsed/external/GC, watcher subscriptions, V1 hydrated owners, compression/decompression retained bytes, SQLite slow-statement correlations, and database/WAL I/O. Require retained owners and memory to stabilize after project closures/idle expiry; require no unexplained prolonged multi-lane SQL stall and correct Build/Plan. If loop delay spikes without owner growth, investigate synchronous work and worker completions; if watcher counts grow per tab/project, audit disposal/activeRoot ownership; if GC grows with history hydration, profile V1 and decompression retention before modifying cache TTL. Preserve running session and dirty tree.

**Completed M4c lifetime-retention repair:** `InstanceStore` previously kept every completed per-directory `bootstrap.warmup` Fiber in its `warmups` map until explicit directory disposal, unnecessarily retaining the completed Fiber/continuation. Red no-op-warmup regression verified `retainedWarmupFibers=1` after completion. `startWarmup` now checks the exact cache-entry identity before and after forking, interrupts a just-started fiber whose owner was retired, and installs an owner-scoped `Fiber.await` completion observer that conditionally deletes only its own map entry. Active work remains interruptible by `stopWarmup`. The reusable directory `InstanceStore` cache and `InstanceState` service graphs are **not** evicted with an unsafe arbitrary TTL. Added a scoped, scalar-only sampler for `cachedProjects` and `retainedWarmupFibers` to the opt-in sidecar diagnostics. New warmup suite **3/3 passed**: completed release with cache reuse, disposal just after ready, six-project churn and explicit cleanup. Existing `InstanceState` suite plus owner-stats suite **17/17 passed** before the final additional two warmup cases, and desktop diagnostic suite **8/8 passed**. No process restart or production activation yet.

## 6. Stop/replan and handoff

If demand-owned reconciliation causes old paths to be served as authoritative, query error ambiguity, lost watcher changes, or a second scan under concurrent demand, stop and repair the owner before applying any additional optimization. If measured slowness persists with no scans, inspect SQLite native execution, snapshot capture, plugin/config bootstrap and HTTP/SSE spans rather than blaming filesystem indexing. Report tests that were *not* run. Do not restart a user's active application as part of a source-code test.

**Resume:** read this file, the October 6 closeout, `search/index-service.ts` and tests; start at the earliest unchecked milestone, maintain decisions and measurable proof here.

## 8. November 22, 2026 — cross-lane latency correlation and review correction

### 8.1 New installed-sidecar evidence (operator-observed; read-only)

- The installed server log contains six pairs of slow statements on independent SQLite lanes with effectively identical wall times. Examples: at 14:32:19.074, primary `event_sequence` SELECT and interactive `session_message` overlay SELECT both took 2,354 ms; at 14:32:30.074, primary `event` SELECT took 2,122 ms while interactive `swarm_member` SELECT took 2,123 ms.
- Separate read-only, off-process SQLite measurements on the same DB report indexed `event_sequence` median 0.0035 ms and indexed `executionHazards` median 0.003 ms. A full 4,960-message / 17,898-part fetch took 108 ms, with separate JSON parsing taking 251 ms.
- This cross-lane timing coincidence is inconsistent with attributing these pairs solely to one SQLite connection's lock/permit queue. It elevates shared Node event-loop delay, GC pauses, or delayed SQLite worker-result acknowledgement as the leading mechanism to discriminate. The full-history hydration cost is a plausible load contributor, not yet a demonstrated cause of the multi-second pairs.
- OXP `recordWrite` has a hard 650 ms deadline; reported 2,965 `begin` attempts have p50 4.9 ms, p95 in the 811 ms upper bin and p99 in the 2,019 ms upper bin. `packages/opencode/src/oxp/server.ts:733-755` deliberately fails closed when identity/history admission is unavailable. This contract is retained: attribution is not bypassed, and its deadline is not increased.
- Installed sampler was reported disabled. Source `packages/desktop/src/main/sidecar-memory.ts` already provides opt-in 5-second event-loop delay, GC pause, heap and scalar owner sampling; source currently emits `samplingEnabled: false` by default. These data cannot be reconstructed from the installed logs without an opted-in run.

### 8.2 Cause status and bounded conclusion

**Confirmed:** multiple independent SQLite operation timers share nearly identical multi-second wall latency while off-process indexed SQLite execution is sub-millisecond. Therefore, the elapsed time reported by an in-process SQLite query wrapper cannot be interpreted as SQLite engine time alone. The observations are consistent with a shared runtime stall or worker acknowledgement delay.

**Not confirmed:** event-loop blocking vs GC vs worker-result/continuation scheduling; whether full-history V1 hydration, other synchronous JSON/decompression work, worker queue pressure, or unrelated runtime work is the initiating load; prompt ingress p50/p95; whether any owner grows unbounded; and any installed before/after improvement. The provided summary does not contain request-span samples or opt-in sampler series. The exact live process/log/DB paths were not accessible through the approved repository tool root in this investigation, so the values above are recorded as operator-provided evidence, not independently re-read measurements.

### 8.3 Source review and correction

- Producer path: `SessionPrompt.run` -> `MessageV2.makeDrainHistory` subscribes to the durable aggregate, loads a coherent full V1 message/part snapshot through the scan reader, retains that snapshot for the active prompt drain, and incrementally applies events. Prompt history calls reuse the projection until a gap/overflow or unprojectable event requires reload. `v1-drain-residency.ts` records scalar hydrated message/part counts; it does not retain or expose transcript content itself.
- Independent `Database.activityDb` isolates OXP connection permits and bounds its begin/retry deadline, but all file-backed connections still share SQLite's single WAL writer. This is a real cross-connection contention possibility for writes; it does not explain the matching slow read pairs by itself.
- **Review regression caught and reverted:** a proposed `Map<MessageID, WithParts>` lookup replaced the O(1) ID-to-index map with `messages.includes()` plus `messages.indexOf()` for ordinary same-timestamp `MessageUpdated` events. That would have made each common event O(history). The working source was restored to its original `indexByID` O(1) update path; no replacement data-structure change is retained. Existing drain regression suites pass (see §8.4).

### 8.4 Verification and next evidence gate

- Ran `bun test test/session/message-v2-drain-history.test.ts test/session/history-reader-isolation.test.ts test/session/message-v2-six-session-residency.test.ts` from `packages/opencode`: **4 passed, 0 failed, 103 assertions**. This verifies exact event-driven history behavior, independent scan-reader admission and drain teardown in synthetic fixtures; it does not benchmark 5k/20k event throughput or prove live latency.
- No causal implementation change is justified yet. The prior exact-turn waiter patch and its existing installed status remain as documented in §7; this investigation does not claim it fixes the new incident.
- Next diagnostic gate: use the existing desktop owner to run a separately authorized, opt-in installed/development-sidecar capture without restarting or instrumenting the active installed process. Align 5-second event-loop p95/max and GC windows with per-lane SQL duration and worker queue/ack timestamps; compare against prompt ingress spans and owner counts. Keep the active installed process and database read-only. Do not edit `packages/desktop/**` in this change.
- After the mechanism is separated, add the minimal red test at the owning core/opencode boundary before a fix. Any load test must include synthetic 5k/20k histories and 10k common updates plus head insert/remove and rare middle reorder while asserting exact output and cancellation/close behavior. No measured installed p95 is currently available; the incident remains open.

## 7. Exact-turn waiter uptime accumulation (P0, 2026-11-21/22)

### 7.1 Source-verified root defects

- `packages/opencode/src/oxp/session-control-v1.ts` (original lines 390-416): OXP `session.turn` exact-completion waiter polled every 50 ms and called `v1Sessions.findMessage`. `Session.findMessage` (`packages/opencode/src/session/session.ts:2010-2027`) pages 50 `MessageV2.WithParts` at a time from newest and fully decodes every message/part body against a predicate. Cost is O(history × polling rate) SQLite/decompress/JSON work per pending turn.
- Same file (original lines 426-469): on `AbortSignal` cancellation only the JS abort listener was removed; the completion fiber (forked into the long-lived control scope) kept polling. Only observer resources were meant to be released; admitted execution was never to be cancelled.
- `packages/core/src/event.ts:1797-1838` + `:1406-1411`: `EventV2.durable()`'s wake is emitted only by publish in the local process. Cross-process commits to the same SQLite aggregate do NOT wake a peer's local stream, so event-driven-only designs can silently strand a waiter.
- `packages/core/src/session/sql.ts:251-264` / `projector.ts:873-940`: `session_v1_generation_step` has no `parent_id` and missing rows are explicitly not absence proofs; it is not a safe exact-parent completion fact.
- `projector.ts:120-128` sets `recovery_state='assistant_closed'` only from `time.completed`; the original exact predicate is `completed !== undefined || error !== undefined`. Filtering on that scalar would drop error-only assistants. Rejected.
- `packages/core/src/event/sql.ts:23-25`: `event_aggregate_type_seq_idx(aggregate_id,type,seq)` exists; `event.ts:1215,1369-1377` store the **versioned** type. `event.ts:521-519` `rehydrateEvents` restores externalized/OPCL payloads fail-closed. Events are removed on aggregate `remove` (session deletion), not during an active wait.

### 7.2 Measured BEFORE baseline (disposable, synthetic; `test/oxp/session-turn-completion.test.ts`)

Faithful model of the old loop against a 5,000-message session, 4 KiB/body, 6 polls:

- 6 polls × 5,000 = **30,000 message bodies decoded**
- **122,880,000 bytes** modeled as decoded
- Cancellation: polls rose **3 → 5** in two separated 120 ms post-abort samples (orphaned observer proved, not a same-instant tautology)

These are synthetic harness numbers, not live Electron timings.

### 7.3 Independent read-only live SQLite measurements (external operator; recorded as evidence)

On the real `openfork.db` (two long sessions, 5,474 and 4,395 messages), 12 hot read-only repetitions, `EXPLAIN QUERY PLAN` confirmed PK/index use:

- `SELECT seq FROM event_sequence WHERE aggregate_id=?`: primary key; session A frontier 84,101, median **0.006 ms**; session B frontier 66,659, median **0.004 ms**.
- `SELECT seq,data FROM event WHERE aggregate_id=? AND type='message.updated.1' AND seq>? AND seq<=? ORDER BY seq LIMIT 256`: `event_aggregate_type_seq_idx`; session A 100-seq window 38 rows, median **0.033 ms** (max 2.622 ms); session B 7 rows, median **0.013 ms** (max 1.467 ms). Latest-one window: 0 rows, median 0.004/0.006 ms.

Caveat: isolated native SQLite microbenchmarks, not end-to-end OXP latency and not comparable to the earlier 2.4 s slow-query warnings (which were admission starvation, `docs/research/sqlite-history-reader-starvation-2026-11-08.md`).

### 7.4 Chosen design (no migration, no projector change)

Decision: producer-fenced, typed incremental durable-event replay beats both a new projection table/migration and unfiltered `durable()` replay.

- Cursor is `Entry.admittedSeq` from `SessionInput.admitSynthetic` (`packages/core/src/session/input.ts:616-706`), so the admission itself precedes every possible completion and no fast-completion gap exists.
- Fence order is load-bearing: **subscribe → capture durable revision → probe committed events**. Capturing the revision after the probe allows a peer commit between the two and silently strands the waiter (deterministic red test covers this).
- Local wake: `listenSessionType(SessionV1.Event.MessageUpdated, sessionID, ...)`, so PartUpdated token deltas do not trigger a revision/SQL check.
- Cross-process: bounded, revision-gated reconciliation at `DEFAULT_RECONCILE_MS = 250` (liveness bound for peer commits, not a data TTL). Reads `EventSequenceTable.seq` and only re-probes when the revision advances.
- Typed query filters `EventV2.versionedType(MessageUpdated.type, 1)` with `(aggregate_id, type, seq)` index, pages of 256, **no page cap** (cap-and-advance would skip a match past the cap). Canonical `rehydrateEvents` handles OPCL/externalization.
- Exact terminal predicate preserved: assistant whose `parentID === admittedMessageID` and (`completed || error`).
- Cancellation: `Effect.raceFirst` (a failing abort branch must interrupt the main waiter; `Effect.race` does not), per-invocation `Effect.scoped` owns the subscription finalizer, and `Effect.acquireUseRelease` in `turn` aborts a per-call `AbortController` on success/failure/interruption — including when caller interruption happens during `enter` before `StartedPrompt` is returned. This cancels only the observer; the admitted execution is untouched.

Rejected: polling interval increase; whole-history memoization; `recovery_state` shortcut; unversioned event type; adding a DB table/migration (would duplicate an already-indexed, canonically rehydrated durable fact); new independent EventV2 layer.

### 7.5 Changed files

- NEW `packages/opencode/src/oxp/session-turn-completion.ts` — waiter + bound `makeLiveTurnCompletionSource(events,database)`.
- `packages/opencode/src/oxp/session-control-v1.ts` — native `turn` wiring, service capture inside `enter`, per-call cancellation controller.
- `packages/opencode/src/effect/app-runtime.ts` — exports the existing process-global `EventV2.node` (transitive deps are provisioned but not exported to AppRuntime).
- NEW tests: `test/oxp/session-turn-completion.test.ts`, `test/oxp/session-turn-completion-integration.test.ts`, `test/oxp/session-turn-cancel.test.ts`.

### 7.6 Gate results

- Focused suites: **20/20** then **10/10** plus native `session-control-v1.test.ts` **11/11** and native cancel **2/2** — all passing.
- Broad `bun test test/oxp`: **707 pass / 15 fail**; failures are pre-existing/environmental (sympy not installed, capability-search corpus, gate architecture/fixture assertions, process backpressure), none in the changed waiter path.
- `bun run typecheck`: only `src/session/prompt.ts(3326) TS2719` remains — the documented pre-existing baseline error. All new files are clean.
- `git diff --check` on changed tracked files: exit 0.
- No sidecar restart, no live DB write, no build deployment. Dirty tree and other agents' work preserved.

### 7.7 Open gates / not yet proven

- No matched end-to-end Electron request p50/p95 before/after; all numbers are synthetic or isolated SQLite.
- Cross-process live delivery proven only by design + revision-fence unit test, not by two OS processes sharing a file-backed DB. Needed: two-process fixture with distinct EventV2 buses over one WAL file.
- 4,097+ typed-update pagination is exercised by the no-cap loop and unit scan test, not by a real 4k-event DB fixture.
- `childTail()` in `packages/opencode/src/session/subagent-delegation.ts:1073-1082` still hydrates unbounded history to find the latest text part. `findMessage` (newest-first, stops on first match) is a semantically equivalent narrow replacement. Disposable synthetic benchmark `packages/opencode/test/session/bench-child-tail.ts` (`bun run test/session/bench-child-tail.ts 5000 20000`): with text near the head, `messages()` hydrates 5,000/20,000 messages (20.48/81.92 MB) versus 50/50 messages (0.20 MB) for newest-first — 99.0%/99.75% reduction; with no text anywhere both strategies degrade to a full scan (correct, expected). **Deferred**: `childTail` is not exported, so the required equivalence cases (latest has no text but older does, multiple text parts, empty transcript, orphan/revert) cannot be exercised without a larger service-level fixture. Do not patch until those tests exist; no bandaids.
- Other hot call sites remain for follow-up: `ACP.loadSession` full replay (`packages/opencode/src/acp/service.ts:212-239`), `session-read.ts:75-149` legacy no-limit read, several `prompt.ts` `findMessage` sites, `filterCompacted` full scans.

## 9. November 22 follow-through — measured bounded V1 updates and SQLite worker timing

### 9.1 V1 in-memory drain repairs (subsequent to §8's reverted attempt)

The §8 review correctly rejected a proposal that made every ordinary update O(history). A different, tested implementation now preserves the original O(1) message-ID lookup, while removing avoidable suffix reindexing:

- `packages/opencode/src/session/message-v2.ts` retains `Map<MessageID,number>`, with a logical `headOffset`. A newest-first head insertion decrements the offset and inserts one indexed ID; removing the head increments the offset. Rare middle insertions, removals, and timestamp reorders deliberately rebuild only the affected suffix. `MessageUpdated` and `PartUpdated` lookups remain O(1) by ID at the message level. Snapshot reload resets the offset, preventing stale logical indices.
- Previously every `PartUpdated` re-sorted the entire Part array, even when merely replacing a streamed Part with an unchanged ID. Existing Part IDs now update in place. Newly discovered Parts use binary search for canonical ID order, followed by one splice. `PartRemoved` preserves stable ordering.
- Disposable Node v24.21 synthetic algorithm benchmarks, 1,000 newest-head message inserts: 5k-message baseline 88.97 ms / 5.50m map writes versus head-offset 0.98 ms / 1k writes (90.8x); 20k baseline 518.12 ms / 20.50m writes versus 3.09 ms / 1k writes (167.7x). 10,000 updates to an existing Part: 256-part baseline 79.29 ms with full sort versus 8.17 ms in-place (9.7x); 20-part and 1024-part cases also improved (8.95 to 0.74 ms, 286.94 to 37.73 ms).
- Tests: `bun test test/session/message-v2-drain-history.test.ts test/session/history-reader-isolation.test.ts test/session/message-v2-six-session-residency.test.ts --timeout 30000`: **4 pass, 120 expectations**. Regressions include long 1,500-message history, oldest Part after head insertion, head/middle deletion and timestamp reorder, out-of-order Part arrivals and updates, six independent drains and listener closure, with no secondary hydration. `git diff --check` clean on these tracked files. `packages/opencode` typecheck retains only pre-existing `src/session/prompt.ts:3326 TS2719`.

These are synthetic **algorithm-level** numbers, not installed sidecar prompt p95, nor proof that these two optimizations alone eliminate the accumulated stalls.

### 9.2 SQLite native-execution versus JavaScript acknowledgement

- Added opt-in `OPENFORK_SQLITE_WORKER_TIMING=1` scalar-only measurements in both native worker implementations (`packages/core/src/database/sqlite-worker-client.ts`, `sqlite-bun-worker.ts`, `sqlite-bun-worker-client.ts`, `sqlite-worker-timing.ts`). Measured components: worker queue, native preparation, native execution, and the residual delivery/host-acknowledgement time. No query text, parameters, row content, paths, Session IDs or stack traces cross the diagnostic boundary. Timing overhead is gated off in normal operation; slow samples emit structured bounded scalars only when explicitly opted in.
- Extended SQLite permit diagnostics (`sqlite-permit-tracker.ts`) with measured permit wait, distinguishing connection wait from its owner's native operation. Per-lane histograms retain bounded counts and percentile buckets.
- Deterministic two-worker test deliberately stalls the parent JS event loop for about 150 ms after dispatch of a trivial native `SELECT`. Bun baseline (256 queries) round-trip p50=0.061 ms, p95=0.099 ms; native-execute p50=0.002 ms, p95=0.004 ms; blocked-host delivery 150.4 ms. Node baseline p50=0.058 ms, p95=0.088 ms; native-execute p50=0.002 ms, p95=0.004 ms; blocked-host delivery 150.5 ms. Actual numbers vary between runs; the pass criteria are separation of native work from delayed host acknowledgement.
- `bun test` of `sqlite-worker-timing`, `sqlite-worker-permit`, `sqlite-worker`, `sqlite-bun-worker`, `sqlite-bun-worker-begin`: **11 pass, 556 assertions**. Follow-up direct `packages/core` `bun run typecheck` after correcting the fixture's generic request type: **exit 0**; repeated standalone timing tests **2 pass, 522 assertions**.

### 9.3 Still-open gates and safety

- Existing installed Electron NodeService has a measured **4 GiB V8 heap limit**; read-only process RSS rose to ~3.3 GB and later fell to ~2.3 GB, so retention and GC pressure are plausible but an ongoing leak has **not** been demonstrated.
- No current installed p50/p95 before/after, no opt-in 5-second GC/heap/event-loop diagnostic series, and no real 32 GiB **packaged** external-Node sidecar verified yet. Installed process, projects, live DBs, native events and Session owners have not been restarted or mutated by these source patches.
- Project resource residency remains an architectural concern: `packages/opencode/src/project/instance-store.ts` retains successful project entries until explicit disposal, and `packages/opencode/src/effect/instance-state.ts` uses `ScopedCache.make({capacity: Number.POSITIVE_INFINITY})` for many per-directory services. A safe solution needs resource ownership and active-execution leases, not arbitrary time-based eviction. Existing sidecar scalar sampler already includes cached project, warmup, V1 drain, watcher and compression counters.
- Current next gate: install/test a separately built diagnostic-enabled sidecar, correlate `OPENFORK_SQLITE_WORKER_TIMING=1` worker-native/delivery metrics with `OPENFORK_SIDECAR_MEMORY_DIAGNOSTICS=1` GC/heap/event-loop metrics and exact prompt admission spans under 5k/20k history. No false claim of global resolution.
