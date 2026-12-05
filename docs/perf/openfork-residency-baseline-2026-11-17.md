# OpenFork v0.15 — adaptive memory residency: first implementation baseline

**Recorded:** 2026-11-17 (UTC 20:06 sample window)  
**Status:** M0 **PARTIAL**, M1 **PARTIAL**; no OOM cure or release certification claimed.  
**Source checkout:** `main` at `e24d916bf6`, heavily dirty (more than 500 worktree entries observed; parallel work may change this).  
**Safety:** No live database changed, no sidecar stopped/restarted, no installer produced, no Git reset/clean, no prod heap snapshot. Synthetic benchmark uses `:memory:` database.

## Reason for the campaign

Forensic logs inspected during the earlier investigation show NodeService V8 OOM near **2,309.8 MiB live heap** on November 16 and an additional OOM-class crash on November 11. These are historical evidence, **not** a reproducible benchmark from this checkout. Neither the actual object retainers nor their causal link to SQLite/snapshot locks have been proven.

## M0-A: actual Electron utility-process heap experiment (isolated)

Ran `packages/desktop/scripts/probe-sidecar-heap.cjs` and its dedicated utility child under the installed Electron **42.3.3** binary, Node **24.15.0**, V8 **14.8.178.28-electron.0**. Launch shell explicitly unset `ELECTRON_RUN_AS_NODE`, which was present in the OXP shell environment.

| Requested utility `execArgv` | `getHeapStatistics().heap_size_limit` | Old-space flag visible inside child |
| --- | ---: | --- |
| None | 4,294,967,296 bytes (4096 MiB) | No |
| `--max-old-space-size=1024` | 4,294,967,296 bytes (4096 MiB) | No |
| `--max-old-space-size=4096` | 4,294,967,296 bytes (4096 MiB) | No |

**Decision:** Do not implement a speculative utility `execArgv` heap-limit fix. In this isolated Electron build the flags did not change the reported isolate limit; the 2.3 GiB OOM therefore cannot be explained by treating the *reported* effective limit as 2.3 GiB. This does **not** prove an installed/product sidecar's flags or memory behavior. Re-test the actual dev and packaged NodeService through the integrated startup line.

## M0-B: live Windows OS memory observation

Read-only WMI `Win32_Process` samples of the **OpenFork Dev.exe** utility process matching NodeService type. Saved scalar-only output in `docs/perf/openfork-sidecar-os-samples-2026-11-17.jsonl`.

- Same PID **18312** over four observations, between 20:06:19 and 20:06:38 UTC.
- RSS bytes: **1,075,191,808 → 1,111,851,008 → 1,130,872,832 → 1,145,978,880**.
- Private bytes: **1,371,533,312 → 1,401,937,920 → 1,419,345,920 → 1,438,109,696**.
- This is a short **uncontrolled** activity window, without in-isolate heap/GC counters. The upward trend alone is **not evidence of a leak** or post-GC retained heap. The NodeService identification is from process command-line *matching only*; the command line itself was not logged.

Replay sampler: `powershell -NoProfile -File packages/desktop/scripts/probe-sidecar-os-memory.ps1 -Samples 6 -IntervalSeconds 5`.

## M0-C: isolated Core hot-value benchmark

Ran from `packages/core` (Bun **1.4.4**), `BENCH_N=500`, `BENCH_M=250`, `BENCH_ITERS=3`, `bun run test/bench-rehydration.ts`.

| Metric | Cold | Warm |
| --- | ---: | ---: |
| Events/sec | 3,595 | 40,241 |
| Read latency | 139.10 ms | 12.43 ms |
| p99 | n/a | 15.37 ms |
| Cache hit rate | 0% | 100% |
| Source-byte charge | 31.00 MiB | 31.00 MiB |

This **does not measure true parsed-object heap charge** and is not a comparable six-session resident-memory benchmark. It does establish that naive cold eviction could have a significant read-latency cost and must be benchmarked against compressed-warm rather than assumed cheap.

## M1: safe instrumentation landed in the worktree

- `packages/desktop/src/main/sidecar-memory.ts`: on startup reports actual utility `heap_size_limit`, numeric allowlisted observed old-space argument, process role/PID, Node/V8/Electron versions, observed inspector argument boolean. Never records raw `execArgv`, `process.env`, prompts, tool output, URLs or user content.
- `packages/desktop/src/main/sidecar.ts`: starts one process-level observer early, stops it on graceful exit.
- With `OPENFORK_SIDECAR_MEMORY_DIAGNOSTICS=1`, samples `process.memoryUsage()` and GC pause windows every five seconds. Default is **off**; no forced GC and no heap snapshots.
- `packages/desktop/src/main/sidecar-memory.test.ts`: tests startup truthfulness, flag sanitation, scalar sampling, disabled-by-default behavior, opt-in lifecycle/teardown, logging-failure resilience.

**Verification:** from `packages/desktop`:
- `bun test src/main/sidecar-memory.test.ts src/main/sidecar-inspector.test.ts src/main/sidecar-liveness.test.ts src/main/sidecar-readiness.test.ts` — **13 pass / 0 fail**.
- `bun run typecheck` — **pass**.
- V1 baseline: `bun test test/session/message-v2-drain-history.test.ts test/session/history-reader-isolation.test.ts` from `packages/opencode` — **3 pass / 0 fail**.
- Core baseline: `bun test test/tool-output-store.test.ts test/database/chunkdb.test.ts` from `packages/core` — **27 pass / 0 fail**.
- Combined focused verification for this campaign so far: **43 passing tests**, no failures; no claim of full repository test-suite coverage.

The real running OpenFork sidecar has **not** been restarted or replaced with the instrumented source, so there are no integrated in-product memory samples yet.

## Retention audit: targets, not causal claims

- Core EventV2 `RehydrateCache` already caps **1,024 entries / 64 MiB source length** and uses refs-weighted hot retention; the source budget is not a heap estimate. No rewrite yet.
- The compression pool still queues `json` jobs with no evident total **queued-byte admission cap**; a bounded caller may prevent a specific overload but the pool's interface itself is not inherently byte-bounded.
- The checkpoint diff cache evicts after **128 entries**, not on resident byte charge.
- V1 `makeDrainHistory` retains a full hydrated message/part graph and derived compacted history for the active drain; correct event-frontier handling makes indiscriminate paging unsafe.
- ToolOutputStore bounds projected text but preserves `structured` and media; lossless parity must precede externalizing those values.
- Existing SQLite lock and OXP history contention remain **correlated symptoms / independent suspects**, not demonstrated causes of retained heap.

## Source identity hashes (SHA-256) recorded after the first telemetry integration

| Source | SHA-256 |
| --- | --- |
| `packages/core/src/event.ts` | `744D8B0E96F8E3FFD223FE6A6F3CAA5AE690FAF6427AE83CE02FB2A8A59B0C0C` |
| `packages/core/src/database/compress-pool.ts` | `D5B04814E19054EF116B9F8B68B596CF9791E4E0180429D8448358F264D0F073` |
| `packages/core/src/checkpoint.ts` | `5145A82BB7155A77C3AB35102DC3A59B7047DAED934565F3A9D37E2AE3826366` |
| `packages/opencode/src/session/message-v2.ts` | `A581873DB5BA334EF882C4BAAC7DC30624F8C6F76E66A517403200DB491FA946` |
| `packages/opencode/src/session/prompt.ts` | `61BB121C0C9BCC289044DAF10A5773E14A79BB8BD3C7C0B407CD450649520462` |
| `packages/desktop/src/main/server.ts` | `154340C9A04EEE963F41E351815B066467D59B3FFC1A35FD5293366417AB3A74` |
| `packages/desktop/src/main/sidecar.ts` | `EB608B02C17D56BEE19D14526C2D5340F59950214DBFAD1B505AA0203F494660` |
| `packages/desktop/src/main/sidecar-memory.ts` | `DD1E7C4344188859AA3EA2583F07937B937EB3C2AF3F5D7CF4B7D10CF9F4D7D2` |

## Remaining gates before any optimizer or release

1. Run instrumented actual *dev* NodeService and **packaged Windows** NodeService without replacing the active live service. Prove startup measurement matches the correct process, and collect reproducible five-second series in an isolated test profile.
2. Create a sanitized deterministic fixture and exercise one long V1 Session, six sessions, streaming tool/media, and repeated teardown; report workload and fixture hashes.
3. Add owner-local counters for active V1 drains, event-cache decoded charge/count, checkpoint diff weights, and queue bytes with no payloads. Attribute post-GC retained heap; use isolated, explicit opt-in heap analysis only if counters cannot discriminate.
4. Decide by evidence between **B** byte-budget eviction/canonical reload and **C** conditional Zstd-warm cache. Do not touch dirty `event.ts`, `message-v2.ts`, `prompt.ts` while other work may own them.
5. Independently design and test bounded, generation-fenced sidecar crash recovery; the utility's ignored heap flag does not solve the OOM.
6. Complete AC-01 through AC-12 and matched holdout/Windows package/soak tests before claiming an OOM fix or producing an installer.

**Current engineering verdict:** First instrumentation verified; **M0 and M1 in progress**; M2–M8 not completed. Source changes are uncommitted and have not been deployed.


## Continuation: M3/M5 first bounded-retention slice (2026-11-17)

**Status:** IMPLEMENTED AND FOCUSED-TESTED IN WORKTREE; NOT DEPLOYED; NOT an OOM cure.

- Added `packages/core/src/checkpoint-diff-cache.ts` and `.test.ts`. Checkpoint service now uses a 128-entry **and** 16 MiB conservative estimated-byte LRU. The previous limit was count-only. UTF-16 path/patch lengths and fixed allowances are used without inspecting contents or allocating a serialization buffer. This *estimated charge is not true V8 retained heap*. Oversized results bypass caching and return unmodified to callers; canonical snapshot diffs remain recomputable. No durable database format changed.
- Added payload-free `compressPoolStats()` to `packages/core/src/database/compress-pool.ts`, tracking queued/in-flight job counts and conservative UTF-16 input-byte estimates, outstanding input high water, completion and failure. Decrement logic covers worker success/error and pool close. **No compression admission cap or scheduling change has been made**; this is instrumentation, not a proven queue-pressure fix.
- `packages/core/src/database/compress-pool-metrics.test.ts` exercises six concurrent jobs, tracks estimated outstanding input, verifies count/charge return to zero and close behavior.
- Verified from `packages/core`: `bun test src/checkpoint-diff-cache.test.ts test/checkpoint-read.test.ts` **11 pass / 0 fail**; `bun test src/database/compress-pool-metrics.test.ts src/checkpoint-diff-cache.test.ts` **7 pass / 0 fail**; `bun run typecheck` **pass** after each change. These are overlapping focused runs, not 18 distinct tests.

### Repeated isolated Node checkpoint-cache comparison

Fixture: 128 synthetic immutable diffs, each with a deterministic 256 KiB non-repeating ASCII patch (xorshift32-index-v1), fresh Node v24.21.0 subprocess per policy, `--expose-gc`, two explicit GCs after construction, identical source fixture, interleaved policy execution. No production session content/DB was accessed.

Command: `node --expose-gc test/bench-checkpoint-diff-residency.mjs legacy|bounded` from `packages/core`.

| Metric | Legacy count-only median (4 runs) | Byte-bounded median (4 runs) |
| --- | ---: | ---: |
| Retained diff entries | 128 | 31 |
| Post-GC `heapUsed` | 41,871,160 bytes | 16,422,480 bytes |
| Post-GC heap increase from same-process preconstruction reading | 33,622,688 bytes | 8,174,008 bytes |
| Post-GC `rss` | 104,679,424 bytes | 78,817,280 bytes |
| Post-GC `external` | 8,148,576 bytes | 8,148,576 bytes |
| Evictions | 0 | 97 |

Interpretation: The byte-bounded cache reduces component-level retention substantially *for this synthetic diff-heavy fixture*. It does not measure the electron-utility NodeService, active V1 prompts, six-session workload, codec queue peaks or a real OOM reproduction. The exact GC-normalized result may depend on this Node build and synthetic patch distribution. Do not extrapolate it into an OpenFork-wide percentage.

### Read-only owner audit (independent session `ses_e14cfefb5ffeEANIAdPjHiKTf2`)

Audited current Core EventV2, V1 drains, compression/decompression workers, ToolOutputStore and checkpoint cache without edits. Key unproven suspects: `message-v2.ts` retains hydrated `messages` and `compactedHistory` while active; event rehydration can overlap source rows/resolved maps/decoded arrays during wide reads; the compression worker pool's public API has no total queued-byte admission cap; ToolOutputStore preserves structured/media even when text is bounded. V1 event buffers are capped by event count, not payload bytes. None establishes the original 2.3 GiB retained-heap owner. Source-level probes must separate peak transient overlap from post-GC retention.

**Remaining highest-priority gates:** integrated actual dev + packaged NodeService memory observations, deterministic long-V1/six-session workloads, owner attribution (especially drain lifetime, event decode overlap, tool structured/media and compression queue under load), conditional safe backpressure/eviction, M2 generation-fenced restart design, and unchanged provider-context/replay semantics before any deployment. Do not edit currently dirty `event.ts`, `message-v2.ts`, or `prompt.ts` opportunistically.


### Additional read-only live NodeService observation (UTC 20:33:13–20:33:25)

The same live OpenFork Dev utility PID `18312` remained running, with OS-reported RSS `1,152,299,008 → 1,358,999,552 → 1,522,860,032 → 1,550,344,192` bytes over four samples. Private bytes were `1,427,329,024 → 1,632,641,024 → 1,802,674,176 → 1,827,524,608`. This was an uncontrolled concurrent-work window, not post-GC heap sampling. It is not evidence that our *undeployed* patch is increasing memory; the running sidecar was not replaced or restarted. It confirms that a richer in-isolate attribution series is worthwhile.


### Audit correction: V1 compacted history is a shallow reference projection

A follow-up inspection of `message-v2.ts:2073-2152` shows `compactionCollector().push(msg)` retains existing `WithParts` object references and `finish()` rearranges/filters arrays; it does **not** deep-copy each message's parts or media. While the full hydrated `messages` graph is retained for the drain lifetime, the additional `compactedHistory` array should not be counted as a second independent copy of the entire payload graph. Any M6 claim of large duplicated-object savings must be based on actual retained-object attribution and caller lifetimes, not array count.


## Continuation: M2 Electron V8 flag transport and recovery boundary

Re-ran the **actual installed Electron 42.3.3 utilityProcess** in isolated one-shot children (no app server, renderer, Session or DB), now including `--js-flags` transport. `getHeapStatistics().heap_size_limit` results:

| `utilityProcess.fork(..., { execArgv })` | Effective isolate heap |
| --- | ---: |
| [] | 4,294,967,296 bytes (4096 MiB) |
| [`--max-old-space-size=1024`] | 4,294,967,296 bytes (ignored) |
| [`--max-old-space-size=4096`] | 4,294,967,296 bytes (ignored) |
| [`--js-flags=--max-old-space-size=1024`] | 1,174,405,120 bytes (1120 MiB) |
| [`--js-flags=--max-old-space-size=2048`] | 2,248,146,944 bytes (2144 MiB) |
| [`--js-flags=--max-old-space-size=6144`] | 4,294,967,296 bytes (clamped at default) |

**Decision:** This transport is valid for controlled *lower-budget* experiments but did NOT raise the observed 4 GiB ceiling. Do not claim a heap increase as a mitigation. Added a default-off opt-in `OPENFORK_SIDECAR_OLD_SPACE_MIB` parser for 1024–4096 MiB, rejecting malformed/injected values and settings greater than half of physical RAM. The desktop spawn path passes the exact vetted `--js-flags` argument when explicitly configured. In-isolate startup telemetry reports the actual effective heap size; *requested is not effective*. No live sidecar was restarted or modified and no default heap configuration was changed. Packaged Electron remains an explicit verification gate.

The read-only M2 lifecycle audit (worker `ses_e14c6dae5ffeW6nhCcllGVcUBe`) confirmed automatic crash restart cannot be safely landed as a single `onExit` patch: `index.ts` uses one-shot `serverReady` Deferred, the renderer memoizes the initial origin, OXP tunnels and mobile handshake have owned generations, and accepted requests must never be automatically replayed. The safe follow-on is a generation-fenced, bounded supervisor with invariant same origin/password, health-before-publish, OOM reason precedence over exit code (including code 0), separate app shutdown ownership, and dedicated fault-injection tests. No automatic recovery was added in this slice.


### M0 synthetic six-session V1 differential fixture

Added `packages/opencode/test/session/message-v2-six-session-residency.test.ts`, a deterministic V1 `makeDrainHistory` regression with six independent mock session owners and **1,500 messages + 1,500 1KiB text parts each** (9,000 messages/parts total). Verifies exact first/last part contents, session separation, single snapshot read per session, memoized repeated `history()` identity, and six event-listener closures. No production SQLite/session/provider is read. `bun test test/session/message-v2-six-session-residency.test.ts test/session/message-v2-drain-history.test.ts` from `packages/opencode`: **3 pass / 0 fail**. This establishes logical lifecycle/correctness baseline but does not prove object collection or end-to-end six-agent OOM stability.

### M2 child-process-gone ordering probe

Added isolated `packages/desktop/scripts/probe-sidecar-gone.cjs` (no OpenFork server, DB or renderer). On installed Electron 42.3.3 Windows, a deliberate `utilityProcess.kill()` following child readiness produced `utility-exit` code `0` but **no corresponding app-level `child-process-gone` observation within 1.8 seconds**. This *single controlled graceful-stop scenario* cannot establish crash-event ordering or whether OOM-specific reasons fire; it means recovery cannot depend solely on a `child-process-gone` notification. The installed `electron.d.ts` `Details` has `type`, `reason`, `exitCode`, optional `name` and `serviceName`, but **no PID**, so matching an app-global event to a particular utility incarnation is not automatically proven by the type. Any crash recovery must treat child-specific exit as authoritative, distinguish intentional stop, and use reasons only when ownership and event correlation can be verified.


## Continuation decision: reject aggressive 16 MiB default after cache traffic benchmark

**Correction to earlier draft:** the first checkpoint-cache implementation used a 16 MiB default. That aggressive limit is now **experimental only**. Following a synthetic access-pattern benchmark, the current code's default is **128 entries AND 96 MiB estimated retained contents**, with the 16 MiB mode retained only as an explicit comparative benchmark setting. The earlier 31-entry / 15.7 MiB post-GC retention result is for the **16 MiB experimental candidate**, **not the current default**. No memory improvement of that magnitude is claimed for the revised default.

The synthetic traffic fixture (`packages/core/test/bench-checkpoint-diff-traffic.mjs`) performs 512 accesses against deterministic 256 KiB patches: eight-key hot set, sequential 128-key scan, and 80% hot / 20% broad mixed. Every cold miss generates the patch through a deterministic JS routine. It is a *stand-in for compute*, **not** real Snapshot.diff I/O / p95 interactive latency. A single-run comparison first exposed that 16 MiB retains only 31 of 128 and the 128-key sequential scan falls from 75% to 0% hits (512/512 cold misses), with elapsed time ~379 ms versus ~104 ms. This would violate a sensible latency requirement for such a workload; it is an explicit negative result.

With the revised **96 MiB default** on the same 128 × 256 KiB fixture, the broad-scan cache retains all 128 keys and matches the legacy hit rate:

| 512-request synthetic trace | Legacy hit rate | 96 MiB bounded hit rate | Legacy total time | Bounded total time |
| --- | ---: | ---: | ---: | ---: |
| 8-key hot | 98.44% | 98.44% | 7.805 ms | 8.346 ms |
| 128-key scan | 75.00% | 75.00% | 94.849 ms | 92.716 ms |
| 80% hot / 20% broad | 78.52% | 78.52% | 78.283 ms | 80.314 ms |

This is a single-run **non-release** check: p95/p99 tail behavior and other patch distributions still require multiple matched runs and real Snapshot.diff coverage. The 96 MiB policy limits pathological retained patch bodies without needlessly shrinking the representative 128-entry synthetic set. It does **not** cap concurrently computed diffs, and no guarantee of bounded peak live heap is claimed. Concurrent same-key computation remains a separate admission/single-flight research item.

Independent read-only adversarial review (`ses_e14bea21affeiGChpKpBxe5WCP`) found no demonstrated critical correctness blocker. It emphasized that compression input estimates omit worker-side copies/codec outputs and that diff retention bounds exclude concurrent compute peaks. The revised diagnostic sidecar heap override also consults `process.constrainedMemory()` when available (falling back to physical RAM on unknown/zero constraints), to avoid admitting a requested heap based only on abundant host RAM when a process has a tighter memory limit. Never treat the user-specified value or machine capacity as a confirmed V8 heap limit: the sidecar reports the effective number.

**Latest focused verification:** `packages/core` 39/39 targeted tests across new cache/queue counters and existing Checkpoint.ReadService, ToolOutputStore, ChunkDB; `packages/desktop` 18/18 targeted diagnostics, heap override, inspector, liveness, readiness; `packages/opencode` three V1 history tests including six-session synthetic fixture. Core and desktop typechecks passed. No production process was restarted; no installer, database mutation, generic compressor or crash-restart wiring was deployed.

**Milestone state:** M0/M1 **partial** (synthetic baseline, limited sidecar OS samples and instrumentation in source; real active/packaged NodeService in-isolate series not measured); M2 **partial** (validated optional lower-heap diagnostic transport and isolated termination study, auto-recovery blocked pending generational readiness/OXP/renderer plan); M3 **partial** (checkpoint retention and compression-pool ownership counters; no queue admission or all-owner attribution); M5 **partial** (checkpoint cache only, tool-output unchanged); M4/M6/M7 **not implemented**; M8 **not certified**.


### M2 Stage 0 — Pure bounded recovery gate (source-only)

Added `packages/desktop/src/main/sidecar-recovery-gate.ts` and `.test.ts`: a **pure, currently unintegrated** generation-fenced unexpected-exit retry policy. It has no timers, process handles, network operations, Session access or side effects. The policy accepts only child-specific generation IDs, preserves a finite retry budget (default 3), exponential delay with cap (default 1–30 seconds), resets failure count only after a stable healthy interval (default 120 seconds), rejects stale/duplicate callbacks, and treats code-zero OOM/unrequested exits as unexpected. Explicit stop, app quit and unready startup failure do not restart. Caller must separately perform exact-child correlation; the `child-process-gone` event in installed Electron typing does not expose a PID.

Verification from `packages/desktop`: `bun test src/main/sidecar-recovery-gate.test.ts` **7 pass / 0 fail**; `bun run typecheck` **pass**.

**No auto-recovery is enabled.** Do not wire the gate into `index.ts` until per-generation readiness replaces the one-shot Deferred, the renderer's endpoint/credentials remain valid (or gain explicit generation updates), OXP tunnels are retired before reattach, browser-host registration is refreshed, and accepted turns/tools cannot be replayed on uncertain settlement. A pure gate is a test-backed prerequisite, not a working restart supervisor.

## Continuation — M0/M1/M3/M4/M5/M6, same day, source-only

All numbers below are from **independent, isolated synthetic Bun processes** and targeted tests, not a deployed Electron NodeService. Production databases, the live desktop process, OXP/OFXP bindings, and installer were not changed. The worktree is concurrently edited by other sessions: reconcile each touched file before editing; no force checkout/cleanup/reset/commit was performed.

### M3 — Bounded compression-worker admission

- `src/database/compress-pool.ts`: hard **16 queued jobs / 64 MiB UTF-16 estimated outstanding input** (queued + in-flight) limits; expose counts, bypasses, and caps via payload-free `compressPoolStats()`. Pure admission rule is separately testable. On rejection, `compressTextAsync` takes the preexisting exact synchronous codec path without retiring otherwise healthy workers. On worker exit *including zero exit code* or `postMessage` throw, release owned job and input charge, reject its promise and replace worker as applicable. No frame or persisted format changes.
- `src/database/chunk-sealer.ts`: reduce worker-submission `Effect.all` concurrency from 16 to **2**, matching the pool's maximum workers. Existing direct asynchronous callers retain the admission limit and fallback.
- Targeted admission and ChunkDB tests passed; overflow test decodes all 24 burst results bit-for-bit and verifies later pooled execution. This bounds **the worker request queue**, not the sealer's source batch, producer-held strings, worker-side copies, native buffers, transient compressed outputs, or arbitrary callers' synchronous-fallback CPU cost.

Single-run, deterministic 48-item small-payload comparison from `test/bench-compress-admission.ts` (new process per policy, 7,442,572 aggregate conservative UTF-16 input bytes):

| Max submit concurrency | Elapsed time | Peak outstanding estimated input | Worker completions | Admission bypasses |
| ---: | ---: | ---: | ---: | ---: |
| 2 | 85.08 ms | 310,108 B | 48 | 0 |
| 16 | 83.53 ms | 2,480,864 B | 48 | 0 |
| 32 | 70.64 ms | 2,790,952 B | 18 | 30 |

Do **not** interpret the faster 32-way burst as a CPU/latency win: 30 tasks used synchronous fallback, potentially blocking the foreground. Repeat with representative large incompressible data, event-loop delay, p95/p99 and matched multiple trials before release. These are within the **new** bounded policy, not a controlled comparison against the original unbounded code.

### M0/M6 — Synthetic real-V1 drain lifetime measurements

Added `packages/opencode/test/session/bench-v1-drain-memory.ts` invoking real `MessageV2.makeDrainHistory` with in-memory synthetic DB readers/listeners and explicit **benchmark-only Bun GC**. Each run uses 1,500 messages + 4 KiB text parts per Session, three sequential open/project/close waves. One run per session-count configuration:

| Concurrent drains | First-wave active post-GC heap | Initial heap | First-wave post-close heap | Total hydrated messages |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 45,152,400 B | 37,214,562 B | 37,626,456 B | 1,500 |
| 3 | 60,306,015 B | 37,210,648 B | 37,671,719 B | 4,500 |
| 6 | 83,015,085 B | 37,221,009 B | 37,747,407 B | 9,000 |
| 12 | 128,446,863 B | 37,224,592 B | 37,910,533 B | 18,000 |

All expected subscriptions closed on every wave; first two/three waves usually return close to baseline. There was some explicit-GC noise (one 12-session third-wave post-close heap ~45.1 MB), so do not report a perfect post-close plateau. This shows **active** V1 hydrated histories scale with concurrent Sessions in the synthetic runtime, without proving the original 2.3 GiB NodeService OOM owner or certified collection in a live provider/tool run.

Added narrow, process-local `src/session/v1-drain-residency.ts`: tracks active drain owners and counts of **last fully hydrated snapshot** messages/parts using opaque scalar tokens; stores no Session IDs, message objects, part content, or callbacks. `message-v2.ts` registers after subscribing, updates the counts during existing snapshot index construction, and unregisters in the unsubscribe Effect finalizer. These are snapshot counts, *not* exact live bytes or event-mutated counts. The six-session differential fixture asserts 6 owners / 9,000 messages and parts while loaded and owner cleanup at close. V1 differential and isolated history-reader tests pass. A real NodeService owner sampler still needs to ingest or report these counters without causing Instance/Location bootstrap.

### M4 — Rehydration budget consistency and conditional cache experiment

The `resolveCdbRef` single-reference path initialized the per-DB cache with fixed defaults while `rehydrateEvents` used environment-adjusted budgets. Which reader ran first could change policy for both. The readers now share one bounded parser in `src/database/rehydrate-cache-budget.ts`; defaults remain **1,024 entries / 64 MiB raw/source charge**, with hard caps **4,096 entries / 256 MiB source charge**, invalid/non-finite env values rejected. This is **not** a V8 heap cap. The existing refs-weighted eviction, SHA/CRC checks, cache ownership and storage format are retained.

Two small matched-process rounds on `test/bench-rehydration.ts` with 360 events/180 unique payloads (3 warm repetitions each):

| Raw source cache cap | Warm hit rate | Observed warm mean latency range |
| ---: | ---: | ---: |
| 16 MiB | 83.2% | 23.1–24.7 ms |
| 32 MiB | 100% | 4.64–8.97 ms |
| 64 MiB | 100% | 5.86–7.07 ms |

The small 16 MiB policy was much slower for this fixture and is **not** shipped as a default. The same-process cache-clear post-GC heap delta was tens of kilobytes despite raw source charge of 16–22 MiB, showing the measurement cannot isolate cache ownership while other fixtures/DB/results remain reachable. **Reject that statistic as an attributable retained-cache memory saving.** A true isolated NodeService/heap-profile A/B/C, including warm compressed frames and external/RSS cost, remains pending; no generic warm compressor was added.

### M5 — Tool-output ingress pressure counters, no protocol change

Added process-local, payload-free `src/tool-output-pressure.ts`: bounded-cardinality numeric histogram for text and file-URI UTF-16 size estimates, peaks, count of large ingress objects and structured-opaque observations. `ToolOutputStore.bound` calls it before output projection. It **never serializes/traverses structured objects or retains media URIs, filenames, tool names, Session IDs or text**. This is an estimate of incoming *string* pressure, not the retained JS heap of structured/media objects after settlement. Native file/media and structured output contracts, managed Brotli retention, and error semantics are untouched. Three new tests + 10 existing ToolOutputStore tests pass, including 6 MiB native-media preservation and structured-only archival.

### M2/M7/M8 gates remain evidence-conditional

Independent read-only M2 audit found: one-shot `serverReady` Deferred, initial renderer origin/password, generational OXP tunnels and browser registrations, child process exit classification without a trustworthy per-child global `gone` reason, and uncertain accepted-turn settlement. Do not wire autonomous restart until a single generation-fenced lifecycle owner has authenticated health, replayable readiness, OXP/browser reattach, deliberate-shutdown fencing, and **zero automatic request replay** tests. Pure recovery gate exists but is not runtime recovery. M7 shared adaptive pressure scheduler is not authorized before at least two beneficial independent consumers are measured. M8 packaged Windows, standalone Bun, ACP/OXP/OFXP, and >=2h six-agent soak are **not certified**.

### Focused verification and independently developed typecheck blockers

- Core 28/28 focused tests passed across admission, budgets, ChunkDB full read cases, small sealer and journal prune. Tool output 13/13 passed. Desktop 29/29 focused tests passed across heap/diagnostics, pure recovery gate, readiness, liveness and control. V1 4/4 passed including isolated history-reader and six-drain fixture. Desktop typecheck passed.
- A later **whole-Core typecheck** fails in a new unrelated concurrent file `test/session-exact-scope-m0.test.ts` (four Drizzle insert type errors). This is another Session recall project, not changed by this memory track; do not overwrite it.
- A later **whole-opencode typecheck** reports unrelated concurrent `src/session/prompt.ts` and `test/session/context-recovery/*` errors, plus two branded-ID expectations in the existing six-session fixture; the latter have been corrected with `MessageID.make(...)` and need the next verification run. Do not assert global typecheck success until that run and the unrelated errors are reconciled.

**Current verdict:** Source-level instrumentation and lower-risk bounded-retention patches continue to pass targeted tests. The root-cause retained heap owner, actual instrumented packaged NodeService benchmark, all M2 recovery integration, and M8 release/soak acceptance remain open. **No evidence supports marking the November 16 OOM fixed or shipping a universal compression layer.**

### Follow-up — End-to-end source wiring for M1 owner sampler

- `packages/opencode/src/diagnostics/residency-memory-owners.ts` exposes **bootstrap-free, scalar-only** owner metrics from the current server module: active V1 drain snapshots, compressor queue/byte state, decompression queue/parse/byte reservations, and tool-result ingress histograms. `packages/opencode/src/node.ts` exports this function for the compiled backend module. It does not add a client endpoint, new tool permission or Session bootstrap.
- The Electron sidecar's existing optional `OPENFORK_SIDECAR_MEMORY_DIAGNOSTICS=1` sampler reads owner metrics through `httpBackend.current()`, **not a closure holding the initially imported module**. A hot-swapped OXP backend therefore supplies its own generation-local owner counters; an older compiled module lacking the optional export is tolerated. The diagnostics boundary accepts only an explicit whitelist of safe integers. Payloads, Session IDs, auth, paths and structured objects cannot appear in owner log records. Owner-probe errors are isolated: process RSS/heap/GC sampling still completes.
- Verification: isolated Core/NodeService producer test, V1 projection tests, Electron diagnostics tests including malicious backend data and owner-probe failures, and transactional HTTP backend replacement/rollback tests. The tests show accepted owner generation switches with the listener and reverts correctly. **The actively running desktop has not imported these new source exports:** a new dev/packaged sidecar process is still required to measure real live owners.

### M2 preparatory source — replayable, credential-free readiness status

`packages/desktop/src/main/sidecar-readiness.ts` now maintains a replayable `{generation,state}` projection for `starting|ready|stopped`, with unsubscribable observers. Endpoint values (including passwords) stay inside the separate privileged `get()` lease and are not broadcast. Duplicate termination notifications are idempotent; stale owners cannot invalidate a newer process; observer failures are isolated. Immutable/frozen status snapshots prevent observers from mutating shared readiness, and an exact event snapshot is delivered under reentrant observer calls. Five focused readiness tests and Desktop typecheck pass.

This source-only primitive does **not** change the one-shot renderer initialization path in `index.ts`, schedule child respawn, reset accepted turns, reattach OXP/browser ownership, or claim recoverability. Those remain required M2 integration tests and source changes before enabling anything.

### Compression and decompression ownership refinements

The existing decompression worker pool already reserves input + decoded raw output under its own 64 MiB total byte budget, and parses at most one completion per event-loop turn. **No second decompression admission system was added.** It now has read-only scalar introspection of queued workers, in-flight jobs, pending parse completions, current/peak reserved bytes and maximum reservation; an independent test verifies count/charge transitions across dispatch, parse, settlement and close. This data joins the sidecar owner sampler. The existing pooled decode contract and read paths are unchanged.

Re-ran compression submission comparison as three **interleaved independent Bun processes per configuration** on the same 48-item test fixture:

| Submit concurrency | Independent elapsed times | Median | Peak charged worker input |
| ---: | --- | ---: | ---: |
| 2 | 79.64, 84.67, 89.05 ms | **84.67 ms** | 310,108 B |
| 16 | 81.67, 83.51, 90.75 ms | **83.51 ms** | 2,480,864 B |

At these sizes, 16-way submission retains eight times the estimated request input for near-identical median time. This supports keeping ChunkDB submission concurrency at two, while larger/incompressible stimuli and p95 foreground event-loop responsiveness are still **not measured**.

### Updated verification and explicit blockers

- Source-only decomp/compress/budget 17/17 pass; NodeService owner producer/V1 fixtures 4/4 pass; desktop diagnostics/readiness/OXP transition 16/16 pass, plus standalone OXP/readiness/recovery gate 17/17 pass. Tests are partly overlapping; **do not add these as unique test totals**. Desktop `bun run typecheck` remains passing.
- Whole-Core typecheck continues to be blocked by a concurrently authored **untracked** Session exact-scope test, not modified here. Whole-`packages/opencode` typecheck also reported concurrent `prompt.ts` and context-recovery characterization type errors; branded assertions in the memory track's six-session fixture were fixed. A clean global check requires separate reconciliation of those unrelated changes and is not asserted.
- M0/AC-07 still require the **actual** running/isolated Windows NodeService, matched corpus and post-GC owner attribution. M2 still requires an integrated generation supervisor with no automatic accepted-turn replay; M4 warm compression and M6 V1 pagination remain gated on that attribution; M7 remains deferred by its two-consumer evidence requirement; M8 has no packaged Windows, six-agent soak or rollback certification.

### Consolidated regression run and environment preservation

One final regression pass after the owner-sampler and decompression integrations:

| Package | Command scope | Result |
| --- | --- | --- |
| `packages/core` | Compression admission, cache budget, decompression, ChunkDB, sealer/prune, checkpoint reads, tool-output contracts | **55 passed / 0 failed**, nine test files |
| `packages/desktop` | Diagnostics, readiness/recovery gate, heap override, liveness, control transport, OXP backend replacement/rollback | **40 passed / 0 failed**, eight test files |
| `packages/opencode` | V1 drain, history-reader isolation, bootstrap-free NodeService owner stats | **5 passed / 0 failed**, four test files |
| `packages/desktop` | `bun run typecheck` | **Passed** |
| `packages/core` | Whole-package `bun run typecheck` | **Blocked:** four TS2769 diagnostics in unrelated concurrently developed `test/session-exact-scope-m0.test.ts` |
| `packages/opencode` | Whole-package `bun run typecheck` | **Blocked:** concurrent `src/session/prompt.ts` + `test/session/context-recovery/*` errors; **no remaining errors reported from the six-session residency fixture or newly added memory-owner files** |

These **100 focused test passes** are unique within this final combined run (55+40+5), not a complete repository test suite or release gate. Tests use synthetic fixtures and isolated temporary databases. A read-only Windows process check found the original OpenFork Dev process PID **18312** still present with its original November 17 13:24:45 CST start time. Do not infer whether its current internal NodeService is running the new source: nothing was deployed or restarted. No commit, installer replacement, production DB edit, active-session interruption, runtime refresh, or destructive cleanup was performed.

**Handoff priority:** build/test an isolated instrumented Windows NodeService using the new backend-owner export (without touching the live desktop profile); run fixed-seed 1/6/12-session and large media/tool workloads, record heap/RSS/GC plus owner metrics, and classify E2 with matched baseline. Follow M3/M4/M5/M6 gates based on evidence rather than adding a generic compression layer. The last-resort 2.3 GiB OOM has not yet been reproduced or eliminated by this implementation.
