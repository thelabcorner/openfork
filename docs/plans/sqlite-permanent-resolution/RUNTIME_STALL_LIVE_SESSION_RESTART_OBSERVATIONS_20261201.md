# OpenFork sidecar stalls — live session-restart window, December 1, 2026

## Scope and safety

Read-only inspection of the **currently running external Node 24 sidecar** and its already-written local scalar logs; no production databases, external calls, sessions, processes, or installed files were modified. CPU captures were produced by the existing opt-in profiling launch at sidecar startup, **not** by the subsequent user session restarts. All times below are **UTC**; local Central Standard Time is six hours earlier.

Sidecar log directory: `%APPDATA%\ai.openfork.desktop.dev\logs\20261201T195953`. The same Node process (PID **48208**, Electron main PID **68748**) remained active through the inspected restart windows.

## CPU profiler evidence — startup only

The existing profiler has a hard limit of **two stall captures** (or five minutes), defined in `packages/desktop/src/main/sidecar-cpu-profile.ts`. Both slots were consumed by the first two event-loop pressure windows after launch.

| Time (UTC) | Event loop max | GC pause max | Sampled V8 CPU stacks |
|---|---:|---:|---:|
| 19:59:58 | 1,675.624 ms | 14.403 ms | 2,563 |
| 20:00:03 | 1,912.603 ms | 57.702 ms | 2,216 |

Both events had **zero V1 drain owners and zero V1 resident messages**, so they specifically characterize a *startup* pathway. The sanitized hot stacks include `compileSourceTextModule` (startup), `resolveCommandAttempt/whichSync/sync4/statSync` (Windows synchronous executable lookup), `decodeRowRaw/verifyChunk/decompressFrameRaw/crc32` (search-index/ChunkDB read), `decompressWith/ZstdDecompress`, and Effect scheduling. CPU sample percentages are approximate and the profiler does not establish that any one stack explains every stall. No raw script URLs or raw CPU profiles are retained.

## New evidence from user restarting numerous sessions

149 memory windows were examined in the current sidecar log; a subsequent check captured more. A few decisive samples:

| Time (UTC) | Event-loop maximum | GC pause maximum | JS heap used | RSS | V1 drain *owners* |
|---|---:|---:|---:|---:|---:|
| 20:09:22 | 1,826 ms | 52 ms | 1.36 GiB | 2.74 GiB | 8 |
| 20:11:09 | 2,376 ms | 54 ms | 4.44 GiB | 5.09 GiB | 5 |
| 20:11:17 | 2,844 ms | 73 ms | 5.04 GiB | 5.85 GiB | 5 |
| 20:11:35 | **2,900 ms** | **51 ms** | **5.54 GiB** | 6.38 GiB | 5 |
| 20:11:41 | 1,496 ms | 65 ms | **5.94 GiB** | **6.79 GiB** | 5 |
| 20:11:46 | 870 ms | 125 ms | 1.62 GiB | 5.89 GiB | 5 |
| 20:12:23 | 2,301 ms | 58 ms | 1.52 GiB | 5.69 GiB | 4 |
| 20:13:48 | 1,224 ms | 38 ms | 1.26 GiB | 5.53 GiB | 3 |

During the 20:11 peak, five V1 drain **owners** held approximately **8,100 resident messages** and **91.5 MiB of counted payload strings**. The counted strings are NOT complete object-graph memory. These five owners were not necessarily all hydrating or executing simultaneously: `v1DrainResidencyStats().activeDrains` measures retained projection owners in a `Map`, not concurrently running work (`packages/opencode/src/session/v1-drain-residency.ts`).

At 20:13:48, the **1,224 ms** stall occurred with three retained V1 projections, **6,310 resident messages**, and **zero V1 loading, stale, buffered or pending drains**. This constrains what can be blamed on immediate legacy-history reload/compaction. It does not exclude other Session or shared main-isolate work.

At the severe windows, the scalar owner probes reported zero compression and decompression queued/in-flight jobs, zero inline fallbacks and zero observed tool-output count. These counters are scoped probes, not an assertion that no compression or tools executed elsewhere. Watcher roots/subscriptions remained at three, and cached project instances at four.

**Interpretation:** The JS heap rose to several GiB during multi-session restart and then fell after GC. The GC *pause duration* was far below the multi-second event-loop delay. That establishes a distinct main-thread scheduling/CPU/wait problem, plus significant transient memory pressure, but does not prove that the extra heap allocations or V1 retention are the direct blocking stack. RSS remaining elevated after V8 heap reclamation is not by itself evidence of a leak.

## Correlation with OXP history/admission failures

A source-generated OXP diagnostic incident at **20:11:37 UTC** was `OXP_ACTIVITY_TIMEOUT` during `openfork_info` registration; the retained SQLite permit snapshot included a Session `TRANSACTION` held ~1,298 ms and an activity-admission `UPDATE` pending. Another incident near **20:11:00 UTC** recorded an OXP settlement timeout with a Session `TRANSACTION` held ~2,408 ms and four pending waiters. These failures temporally overlap the multisecond event-loop and memory-pressure windows; they do **not** prove a single causal mechanism, and SQL permit snapshots are instantaneous evidence rather than complete execution traces.

The existing installed OXP recorder still depends on native Session WAL admission; the verified **isolated private ledger** is an uninstalled, migration-gated candidate. Do not disable fail-closed history or partially route readers/writers.

## Implemented and verified source-only CPU-path fix

- `packages/core/src/database/json-codec.ts`: replace the synchronous JavaScript CRC32 lookup loop with `node:zlib.crc32`.
- `packages/core/src/search/chunk-store.ts`: use the same native CRC for sealed index frames.
- `packages/core/test/database/json-codec-native-crc-20261201.test.ts`: new byte-for-byte compatibility/corruption tests, including legacy v2/v3 and v5 delta correction.
- Isolated Windows Node **24.21.0** benchmark, 12 × 8 MiB CRC checks: **377.98 ms** JavaScript vs **23.43 ms** native, equal checksums. Bun 1.4.4 also exposes native `crc32`.
- Final targeted codec/search regression: **25 passing tests, zero failures, 131 assertions**. OpenCode typecheck **passed**. Core-wide typecheck remains blocked by the *pre-existing* `test/migration-checksum.test.ts:17` TypeScript overload mismatch, with no diagnostics in the changed codec modules. Scoped `git diff --check` passed.
- A proposed generic Windows child-process resolution optimization proved unsafe under bare `.cmd` shims and process-output compatibility testing. **It was fully reverted**: `packages/core/src/cross-spawn-spawner.ts` and `packages/core/test/effect/cross-spawn-spawner.test.ts` show no diff. The `captures both stdout and stderr` test also failed in a separate, unmodified baseline run. No such process-spawner patch should ship on the current evidence.

**The live installed app has not adopted the native CRC source patch.** No installer was built and no installed process was restarted during this work.

## Next discriminating evidence, without guessing

1. The current Node sidecar **cannot produce another V8 stack capture**: the installed opt-in profiler disconnected after exactly two startup samples. Session restarts do not rearm it, and no inspector socket was exposed. Log-derived memory/event-loop counters can still be read while it runs.
2. To identify the actual hot stack in *post-startup* multi-session resume, a subsequent coordinated diagnostic build should reserve a bounded capture window for explicitly armed runtime activity (rather than exhausting both captures during startup). This requires tested lifecycle/trigger semantics and a newly launched sidecar; avoid disrupting the current live sessions purely for profiling.
3. Keep separate the two failure modes: synchronous Node-isolate blocking, and native-WAL writer/admission contention. The next patch must be supported by actual execution stack and relevant unit/integration regressions rather than inferring a universal explanation from timing.
