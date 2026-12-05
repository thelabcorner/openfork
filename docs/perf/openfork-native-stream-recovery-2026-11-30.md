# Native repeated streaming and recovery — 2026-11-30

Continues the native sidecar and HTTP reader cancellation records dated 2026-11-30. Objective: discriminate the multi-second navigation stalls in the installed long-running Windows sidecar, without restarting it or opening/mutating its live database. Current-source disposable fixtures only.

## Implementation

- `packages/desktop/scripts/bench-native-sidecar.ts` and `.cjs`: bounded repeated cycles with a real local read tool against a synthetic workspace, a fake provider outside the measured sidecar, deterministic streamed text, SHA-256 verification of completion and recovered persisted parts, concurrent timeline/health/part recovery/sealed history, and cooldown observations. Exact admissions, successful content recovery and zero released ownership counters are required. Each turn uses the latest user marker, not the earliest historical marker. No real provider calls or inherited provider credentials. No changes to installed resources.
- For sealing, bootstrap a private unsealed DB, stop that owned child, seed unique synthetic cold aggregates in the disposable DB, and restart the test host with sealing, dedup and workers enabled. Semantic pruning is disabled to isolate representation-level behavior; production cooling policy is unchanged. Verify all stored values and references, each recovered group, and completed codec jobs. Sealing precedes the measured held windows; decompression occurs concurrently with streamed execution/navigation. Synthetic cold event types are only used for history retrieval, not replay. The historical 1 MiB seed outputs are distinct from the live ~38 KiB read results.
- `packages/core/src/tool-output-pressure.ts` and `packages/opencode/src/session/processor.ts`: the old V2-only tool-output metric remained zero after a real V1 tool returned. Record separate V1 successful settlement metrics after terminal durable update under the existing per-call mutex/nonterminal guard; duplicate settlement cannot increment the counter. Length-only UTF-16 code-unit estimates and fixed-size histogram; no retained output, media copies, or metadata serialization. These are cumulative settlement metrics, not live heap ownership or failed tool-ingress coverage. Existing V2 metric semantics unchanged.
- `packages/desktop/src/main/sidecar-memory.ts`: expose major-GC count and completed compression/parsed decompression jobs alongside V1 settlement scalars. Major GC observed naturally, not forced; a five-second window's sampled heap is not necessarily the heap immediately after collection.

## Reproduce

From packages/desktop (Windows):

    bun scripts/bench-native-sidecar.ts --node W:\Toolchains\JS\Node\default\node.exe --hosts node,electron --sessions 3 --history 5000 --hold-ms 20000 --requests 20 --cycles 3 --stream-bytes 8192 --live-read 1 --recovery 1 --cooldown-ms 10000 --tool-bytes 1048576 --seal-groups 12

Each host runs serially, using identical compiled artifacts within the pair. Fresh workspace and database per host. Three sessions x 5,000 historical messages; six historical 1 MiB tool results; 384 distinct cold payloads (12 groups x 32 x 192 KiB text) totalling 75,508,936 raw bytes, exceeding the 64 MiB per-DB rehydration cache source-byte budget. Highly compressible synthetic data (42,403 stored bytes); not a representative compression ratio. Request target is not a guarantee of sample count. The real read tool is restricted to the fixture. Fake provider writes every 250 ms while held, and tracks skipped backpressure pulses and hashes. The sync frontier selects one cold group while excluding known other events; response bytes can include concurrent changes.

## Verified observations

Initial Node two-cycle smoke: 500 history, 1 active session, 10 s hold, 4096-byte pulses. Each cycle delivered 155,686 verified bytes in 38 pulses, one 38,966-byte tool result, zero drain ownership after completion. Timeline p95 14.05/10.30 ms; part recovery p95 12.84/11.34 ms.

Sealed smoke: 64 values, 12,584,812 raw bytes, 7,042 stored bytes; 64 completed compression jobs and 64 parsed decompression jobs, 2/2 groups recovered exactly, no inline fallback. The original V2 ingress counter stayed at zero, motivating V1 instrumentation.

Matched three-cycle stress artifact evidence:
- backend 53,261,777 bytes, SHA-256 4985592dca5737ffe5a4a6c818fa67a51a27e913170a347b06f93a2b63cbb4e7
- wrapper SHA-256 6ae8f5576729c807aedefa96d7e15be794998097c11289322b34186ebdea2aa3
- Node v24.21.0, effective heap limit 4,496,293,888 bytes; Electron 42.3.3 / Node 24.15.0, 4,294,967,296 bytes.
- Both workload stages completed; each had 9/9 prompt HTTP 200, 9 exact provider admissions, 18 provider requests (tool then stream), 0 duplicates, 9 V1 successful settlements, 5,603,670 verified stream bytes across 9 turns (622,630 bytes/76 pulses each, zero skipped), 38,966-byte live read per turn. All 12 cold groups recovered exactly. No forced stop. Sidecar exit code 0 each. Node overall passed; Electron overall failed solely at fixture cleanup; original pair supervisor exit 1. Do not recast the original run as an unconditional pass.

| Metric | Node | Electron utility |
|---|---:|---:|
| Compression jobs | 384 | 384 |
| Parsed decompression jobs | 1536 | 1472 |
| Sealed history response bytes | 302211728 | 289619466 |
| Peak sampled heap bytes | 680008840 | 515483016 |
| Peak sampled RSS bytes | 1375748096 | 1061220352 |
| Maximum GC pause, complete held windows (ms) | 29.789 | 21.500 |
| Maximum event-loop delay, complete held windows (ms) | 60.883 | 64.455 |
| Maximum GC pause, all sampled windows (ms) | 309.968 | 97.356 |
| Maximum event-loop delay, all sampled windows (ms) | 1229.980 | 1432.355 |
| SQLite worker slow warnings observed | 0 | 0 |
| Decode capacity/infrastructure errors, inline fallbacks | 0 | 0 |

| Cycle | Host | Held samples (requests) | Timeline p95 / max ms | Health p95 ms | Part recovery p95 ms | Sealed history p95 ms | Admission ms | End cooldown heap bytes |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| 1 | Node | 16 | 22.439 / 27.695 | 3.486 | 22.417 | 320.836 | 1940 | 538614000 |
| 2 | Node | 16 | 114.049 / 386.251 | 5.782 | 30.206 | 310.099 | 1628 | 527625640 |
| 3 | Node | 16 | 22.619 / 25.076 | 4.835 | 19.470 | 324.734 | 1281 | 672646576 |
| 1 | Electron | 16 | 17.396 / 19.884 | 3.414 | 21.207 | 351.388 | 1845 | 327496908 |
| 2 | Electron | 15 | 36.050 / 40.506 | 5.894 | 29.559 | 422.115 | 1419 | 325106996 |
| 3 | Electron | 15 | 27.523 / 32.511 | 4.163 | 23.219 | 380.806 | 1403 | 328626296 |

Baseline sampled heap Node 588,972,392 bytes, Electron 335,641,520. All complete held windows had 3 active drains and 15,009 / 15,018 / 15,027 resident messages for successive cycles. After every completion and throughout cooldown, drains, hydrated/resident messages and parts, pending/buffered events, compression/decompression queue/in-flight/retained-input gauges were zero. Instance caches/service values remained steady after first warmup. Peak estimated retained decoder input 3,148,026 bytes on both hosts. Cumulative parsed counts exceed distinct values due to repeated decoding under cache pressure; cache charged-byte count itself is not directly measured. Node final cooldown had no GC in either complete window; higher heap is not evidence of retained-reference growth. Electron observed major GC during each cooldown; end-cooldown heap remained near baseline. Node's 386.251 ms navigation outlier appeared in a mixed admission/held observation window, not a synchronized multi-second health stall. No definitive per-request GC or DB attribution.

## Cleanup correction

Electron test parent originally attempted removal of its own temporary profile before its process exited. This is a Windows handle-lifetime race; the exact locked file was not captured. The failed stress fixture was subsequently identified by unique creation timestamp, directory identity and synthetic sentinel, and removed after host exit; deletion verified. No live process termination or user DB cleanup.

Move fixture ownership and deletion to outer supervisor. It creates an empty root and passes it explicitly to the measured host; delete only after a host exit with reported owned sidecar exit, verify absence, otherwise mark failed and retain fixture path. The workload parent no longer deletes its profile. Follow-up matched smoke (500 history, 1 session, 1 cycle, 10 s hold, 4096-byte pulses, 2 seal groups, real read + recovery, 10 s cooldown) passed both hosts including cleanup, overall exit 0, exact content, 64 compression + 64 parsed jobs per host, 1 V1 settlement, 0 drains at release. Timeline p95 19.230/18.860 ms; part recovery p95 27.545/17.386 ms; sealed history p95 307.631/401.735 ms (Node/Electron). Follow-up artifact pair hashes backend 9eae8888ac85c9b6579e0f971987ec7d66968cc801bdcb32eda32f8a6897cacd, wrapper beb60c861a16b6ff3833eba42ee2c5bc1a190776a885569886b08d8f702fbd8a. Full three-cycle workload not repeated after harness-only cleanup correction.

## Verification and decision boundary

- Four core output-pressure tests / 11 assertions, two focused V1 processor tests / 21 assertions, ten desktop memory tests / 58 assertions: 16 tests, 90 assertions. V1 missing-count regression red then green; duplicate settlement and bounded scalar tests passed. Core and desktop typechecks passed, including desktop after supervisor cleanup change; CJS Node syntax check and scoped git diff --check passed. Whole opencode typecheck not repeated in this slice (prior unrelated Goal fixture failure).
- Earlier smoke fixture/harness failures corrected before the measured stress. OXP history admission/settlement failures intermittently blocked tool calls; rejected dispatches were not bypassed. No staging or commits; preserve the concurrent dirty worktree.
- The tested current-source workload does not reproduce the installed synchronized multi-second navigation/health stalls. It does not prove absence of leaks, all codec saturation behavior, live renderer/IPC behavior, production data equivalence, or a long-duration SLA. Samples per cycle are small and descriptive. A larger heap or a host switch is not established as the causal fix.
- Next discriminating evidence requires the installed incident lifecycle: obtain authorization for a graceful quiesce/restart/deployment of an instrumented current-source sidecar, retaining existing profile/database and avoiding replay of active work; record paired timeline/health, GC, owner, SQLite and OXP admission observations across the actual problematic long-running session. Do not independently restart or claim production resolved. Continue only if a concrete untested failure mechanism remains or live evidence permits causal isolation.
