# Native sidecar workload acceptance — 2026-11-30

Continuation of openfork-drain-ownership-runtime-2026-11-30.md. Incident remains the multi-second tab-switch delays in the long-running installed Windows sidecar. This slice closes the native-runtime measurement gap; it does not deploy a fix or certify a long-duration live workload.

## Harness and safety boundary

- Added packages/desktop/scripts/bench-native-sidecar.ts (private canonical build and paired-host supervisor) and bench-native-sidecar.cjs (out-of-process workload parent).
- Reuses the canonical Node build recipe in a unique private dist sibling (all outputs, cache, stamp and artifact lock routed there), and the existing Electron Vite sidecar-only recipe with an external reference to that exact private backend. Shared dist/node, desktop/out and installed resources are not replaced. Build uses cached Models.dev input; no network model snapshot fetch. The private build retains the canonical source-fingerprint refusal if inputs change during compilation.
- The two native hosts use the same compiled backend and sidecar wrapper bytes, checked by SHA-256 before/after each scenario. Standalone Node uses an explicit trusted Node 24 executable and --max-old-space-size=4096; Electron 42.3.3 runs its real utilityProcess.fork without a renderer. These are current-source private builds, not the installed desktop main/IPC routing lifecycle or an installer qualification.
- Fresh profile, workspace, DB, XDG/home/temp roots per scenario; OS/toolchain environment allowlist rather than inherited provider credentials/proxies/storage overrides. Synthetic sessions are created through production HTTP; fixture-only history is then seeded via a separate native SQLite connection in one transaction. No user DB is copied, opened, changed or queried. Fake provider outside measured sidecar; only synthetic requests. Full memory diagnostics and slow SQLite worker timing opt-in. ChunkDB sealing, dedup, worker and OPCL paths explicitly disabled to match the previous Bun history workload; not a hermetic network sandbox or proof of their performance.
- Checks health, exact timeline 200/status/content/owner/50 messages/cursor, actual simultaneous provider admissions, sufficient successful navigation, active owner gauges in every complete held window, successful prompt completion, zero drain counters at release, GC observations, graceful process exit and temporary cleanup. Reports wall-clock windows and request completions, p50/p95/p99 descriptive only. No forced GC, no heap snapshot, no real provider.
- Initially both native hosts passed startup/clean exit but failed fixture insertion: Part INSERT had 10 values for 11 columns. Isolated SQLite diagnostic identified the missing data bind. Corrected fixture; no production code/schema changed. Added explicit cold vs warm measurement and separated mixed admission/startup windows from complete held windows so a prior stall cannot be attributed to steady-state workload.

## Reproduce

From packages/desktop (Windows):

    bun scripts/bench-native-sidecar.ts --node W:\Toolchains\JS\Node\default\node.exe --hosts node,electron --sessions 6 --history 20000 --tool-bytes 1048576 --hold-ms 30000 --requests 20

Bounded configuration supports 1..6 sessions, 100..20k history, up to 1 MiB tool payloads every 2,000 messages, 10..120s hold, 3..100 request target. Both hosts run sequentially, never alongside each other. One cold 50-message page and 20 warm idle requests; 20 alternating timeline/health pairs during held provider response. A held stream is not sustained token generation or sustained tool execution.

Stress pair artifact evidence:
- backend bytes 53,259,818, SHA-256 574c8f28b1741218033446320b86a4227ba784439bc5804eca096a243995766e
- sidecar wrapper SHA-256 8ff285efec5dc0f7b623f1c84bfb1325d42d806f6fbe985426947ceafcc8a711
- Both scenario passes, supervisor exit 0. Same binary pair. Node v24.21.0 effective limit 4,496,293,888 bytes (4288 MiB); Electron 42.3.3 / Node24.15.0 effective limit 4,294,967,296 bytes (4096 MiB).

## Smoke pair (500 historical messages, 1 active session, 10s hold)

Both passed, six held navigation samples each, prompt HTTP 200, zero released drain counts, clean exit. Node held timeline p95 12.137ms, health p95 2.320ms, peak sampled heap 494710920 bytes, max observed GC pause 32.702ms; Electron 11.788ms, 2.284ms, 258363448 bytes, 20.369ms. Startup-inclusive loop max 1642.07/1729.102ms; not steady-state attribution. Smoke precedes the final complete-window classification refinement.

## Stress pair (6 x 20,000 messages, 60 x 1 MiB tool results, 30s hold)

Both seeded 120,000 messages and 120,060 parts. All six prompts reached fake provider and stayed held, all returned 200, no duplicate admissions, zero drain-owned messages/parts/payload code units/pending/buffered events after completion. No forced termination.

| Metric | Node 24 | Electron utility |
|---|---:|---:|
| Cold timeline ms | 79.436 | 115.078 |
| Warm idle timeline p95 ms (n=20) | 11.754 | 12.115 |
| Held timeline p50 ms | 8.895 | 10.314 |
| Held timeline p95 ms (n=20) | 10.791 | 18.867 |
| Held timeline p99 ms | 11.356 | 90.666 |
| Held timeline max ms | 11.497 | 108.615 |
| Held health p95 ms | 2.002 | 2.659 |
| Provider admission elapsed ms | 4852 | 4426 |
| Peak sampled heap bytes | 924032888 | 623114032 |
| Peak sampled RSS bytes | 1517277184 | 1230528512 |
| Max GC pause, complete held windows ms | 46.666 | 46.578 |
| Max loop delay, complete held windows ms | 54.952 | 58.851 |
| Max observed GC pause, all sampled windows ms | 71.28 | 74.616 |
| Max observed loop delay, all sampled windows ms | 1848.639 | 1689.256 |
| Released sample heap bytes | 895036576 | 608295256 |
| SQLite-worker slow warnings observed | 0 | 0 |

Held page response 28,663 bytes on each host. Owner count 120,012 raw messages and 71,273,424 known string code units across all complete held windows. Code units are not unique retained bytes or actual heap. All five complete held windows had six active drains. Electron's largest timeline request (108.615ms) occurred in the first mixed observation window; it cannot be specifically assigned to GC.

Complete-window scalar evidence (heap bytes, GC max ms, loop max ms):
| Window | Node heap | Node GC | Node loop | Electron heap | Electron GC | Electron loop |
|---:|---:|---:|---:|---:|---:|---:|
| 1 | 924032888 | 0 | 31.916 | 604206632 | 3.478 | 58.851 |
| 2 | 858568664 | 46.666 | 54.952 | 608080768 | 0 | 45.744 |
| 3 | 859891936 | 2.486 | 32.244 | 614119740 | 0 | 49.414 |
| 4 | 861460744 | 1.312 | 32.080 | 573291024 | 46.578 | 54.690 |
| 5 | 863227264 | 0.970 | 32.047 | 574439488 | 1.644 | 32.178 |

## Conclusions and remaining limits

Node 24 --check of the CJS workload parent and desktop bun run typecheck both passed. Scoped git status confirmed only the two new benchmark scripts and this record; no leftover copied build scripts or desktop fixture directories appeared in the scoped status. The live OXP history-admission failures intermittently blocked read/write/process dispatch; rejected operations were not bypassed.

Native GC observations now work on both hosts (unlike the earlier Bun harness). No multi-second sustained navigation stall was reproduced by this workload; ordinary raw history residency alone is insufficient under these conditions. Electron used less sampled heap than Node, so a host switch or 32GiB allowance is not established as the causal cure. Zero owner counters at release prove the drain no longer owns these projected references, not immediate GC collection or absence of other owners. Sampled heap remained elevated at completion. No sustained streaming, repeated lifecycle/long-duration GC soak, installed app, renderer, production data, sealing or high-volume simultaneous tool execution. No statistical inference of p99/SLA from 20 samples; no matched before-patch native workload. Zero warnings is only lack of emitted slow-warning records, not an exhaustive SQLite timing distribution. No installed live deployment, restart, commit, or database mutation.

Next discriminating work: native HTTP disconnect propagation across leased reader admission and work, then repeated production-shaped streamed output / compression / recovery workload with post-release observation and separate source-vs-runtime host comparison. Instrumented live acceptance requires coordinating a graceful deployment/restart without replaying or disrupting active sessions.
