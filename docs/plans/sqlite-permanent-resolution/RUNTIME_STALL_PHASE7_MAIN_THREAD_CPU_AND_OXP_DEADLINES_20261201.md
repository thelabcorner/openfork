# OpenFork Phase 7 live workload — main-thread saturation and OXP optional deadlines

**Observation date:** 2026-12-01 UTC  
**Investigation mode:** read-only OS sampling, bounded local log inspection, in-memory OXP diagnostics and source inspection. No live process restart, production database mutation, Session control, native debugger attach or CPU inspector activation.

## Verified installed runtime

- Phase 7 Dev Rapid `16a1975ac99fab565e05` is installed. The installed sidecar bundle contains exact markers for `FROM part INDEXED BY part_message_id_id_idx` (Phase 6), `decodeRowsCooperatively` and `lineCountWithoutSplit` (Phase 7), `windowsGitNativeCandidate` and `OPENFORK_SIDECAR_CPU_PROFILE_ARM_AFTER_MS`.
- Parent Electron PID **38752**, external Node sidecar PID **74964**, launched ~21:35:23 UTC. Scalar diagnostic log: `%APPDATA%\ai.openfork.desktop.dev\logs\20261201T213523\server.log`. No `[openfork:sidecar-cpu]` profiler activation/capture records in inspected log windows. The profiler **is compiled in but is not enabled** in the running sidecar.
- Many other user Sessions continued updating while investigating (WebSeal ~21:42:40 UTC, ArcFit ~21:42:32 UTC, Workmark ~21:40:54 UTC). `updatedAt` alone is not authoritative live execution, but restarting this process during these writes risks interrupting unrelated workflows. No active Session was paused, aborted or steered.

## Main-thread CPU attribution, without attaching a profiler

### Process CPU

Read-only Windows .NET `System.Diagnostics.Process` sample of PID 74964: **64 windows of ~200–263 ms**, spanning **14 seconds** around **21:42:16–21:42:29 UTC**.

- **1.02 cores average**; peak short-window consumption **1.855 cores**.
- Working set ~**4.4 GiB**; 18 threads during this window. This is process-wide CPU consumption, not by itself a JavaScript stack attribution.

### Per-thread CPU

A second, read-only `Process.Threads` sample took **41 thread snapshots** at 250ms intervals over approximately 10 seconds, ending **21:42:52 UTC**:

- **Thread 73060**, created **21:35:23.787 UTC**, the same timestamp as Node PID 74964: **9,391 ms CPU**, **85.2%** of all measured process CPU during the sample.
- Next most active thread **79480**, created 21:35:26.038 UTC: only **895 ms CPU**.
- Total observed process CPU across sampled threads: **11,026 ms**, spread over 19 observed threads (some ended/started).
- Strong evidence that the **earliest / almost certainly Node main thread** is saturated; SQLite/native workers are not the dominant process CPU consumers during this interval. This remains an OS thread-identity inference, not a JS function/stack proof. At the instant the snapshot ended the dominant thread was waiting, so the final thread state cannot substitute for a sampled stack.

### Sidecar stall samples

The pressure-mode sidecar memory log reported (max delay is within the prior observation window, GC value is a per-window maximum):

| UTC | event-loop max | GC pause max | JS heap used | V1 resident Parts |
|---|---:|---:|---:|---:|
| 21:36:29 | 1,493 ms | 40 ms | 2.58 GiB | 35,000 |
| 21:38:45 | 1,799 ms | 102 ms | 1.38 GiB | 35,101 |
| 21:40:33 | 1,640 ms | 42 ms | 1.78 GiB | 35,170 |
| 21:40:43 | 1,784 ms | 111 ms | 1.45 GiB | 35,178 |
| 21:40:53 | **1,983 ms** | 73 ms | 1.56 GiB | 35,187 |

Important: V1 loading/blocked counters are sampled **at report time**, not at time of the worst delay; `loading=0` does NOT prove no history reload earlier in that window. Pressure-mode suppression causes irregular **log** intervals, not necessarily missing timer ticks.

## Independent OXP activity deadline evidence

At approximately **21:39:09 UTC**, the OXP in-memory incident log retained three `OXP_ACTIVITY_TIMEOUT` incidents. Their database-permit snapshots included a Session control SELECT with 1,445ms permit holding, an Activity transaction at ~912ms, and a Swarm interactive SELECT at ~860ms with seven pending waiters. These are instantaneous snapshots and do not identify the cause of each timeout.

**Additional incidents at 21:43:37.852 and 21:43:38.780 UTC** were also `OXP_ACTIVITY_TIMEOUT` on optional `link` and `settle`. Their permits snapshots mostly showed **0–2ms** held times, with two/three interactive waiters: a timeout can therefore occur even when the instantaneous SQLite permit snapshot has no long hold. This is **consistent with** an event-loop scheduling stall, queued wakeup or a lock that was released before the snapshot; it does **not** prove SQLite contention was absent throughout the operation.

At the latest diagnostics check:
- **223/223 mandatory activity begins succeeded**, **0 mandatory history/admission failures**.
- **2 optional settle failures**, **5 retained optional activity timeout incidents**.
- Optional attribution uses a **650ms** deadline; mandatory admission uses **5,000ms**. Source: `packages/opencode/src/oxp/admission-diagnostics.ts` and `activity-recorder.ts:197–203`.
- `activity-recorder.ts:1195–1244` swallows optional link failures with diagnostics; `:1479–1562` catches optional settlement failure while separately attempting the canonical EventV2 outcome settlement. Thus these timeout incidents **do not automatically imply that the user tool failed or was retried**. Never replay an unknown-commit tool invocation in response.
- The earlier 49/49 healthy snapshot in `RUNTIME_STALL_PHASE7_LIVE_INSTALL_OBSERVATIONS_20261201.md` was accurate **at that earlier point in time**, but **is not a sustained-workload verdict**.

## Additional source verification: what is and is not compressed

A prior independent event-loop audit mentioned synchronous `compressedJson.fromDriver` decoding; that concern must be scoped precisely.

- `packages/core/src/event/sql.ts:21`: **EventTable.data uses `compressedJson`**. Its `fromDriver` calls `parseDriverValue`; framed data triggers **synchronous decompress + JSON.parse** in `packages/core/src/database/json-codec.ts:746–752,799–801`. This is a genuine *source-confirmed* possible main-isolate CPU path when a large framed event column is read; its contribution to the live stalls remains unmeasured.
- In contrast, `packages/core/src/session/sql.ts:274–285`: **PartTable.data is `text({mode:"json"})`, NOT `compressedJson`**. Phase 6 Part hydration explicitly fetches JSON text in pages of at most 512 Parts and invokes JSON.parse per Part. It is incorrect to attribute compressed frame decoding to ordinary PartTable.data reads.
- `packages/core/src/event.ts:1330–1336`: durable event Schema.encodeUnknownSync and JSON.stringify happen synchronously on the main thread **before** the SQLite writer transaction. That avoids long writer permit holding but cannot prevent a large payload from blocking Node's event loop. Which event types/sizes were active in these specific Windows stall windows remains unconfirmed.

## Next discriminating operation, and safety boundary

The exact hot JS stack **cannot be obtained** from OS CPU counters. The currently running Phase 7 sidecar has **not started** the existing opt-in bounded V8 profiler, so another status/log read cannot create those stacks. Do not start an external inspector socket, force a native debugger/heap dump, or relaunch during active unrelated session writes.

At the next **quiescent, authorized** relaunch, exit the old Electron/Node singleton first, then launch installed OpenFork Dev with **both** `OPENFORK_SIDECAR_CPU_PROFILE=1` and `OPENFORK_SIDECAR_CPU_PROFILE_ARM_AFTER_MS=120000` set in the **parent process environment before startup**. Confirm the sanitized local `scheduled` and `start` records, reproduce the multi-session workload after arming, and use at most two `stall-profile` stacks to guide the next regression + patch. No installed rebuild is required for these settings; Phase 7 already contains the profiler.

**Verdict:** Main-thread CPU saturation is independently established to a high degree of confidence. Remaining missing fact is **the currently hot function/stack**. More speculative source rewrites would risk regressions without stronger discrimination. Production OXP private-ledger migration is still separately gated by all-surface ownership, old-binary exclusion, backups and rollback proof.
