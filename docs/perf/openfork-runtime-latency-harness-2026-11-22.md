# OpenFork disposable 1/3/6-session runtime latency and resource harness

**Created:** 2026-11-22 (UTC), under the native OpenFork performance Swarm.  
**Repository:** `C:\Users\slooshied\WebstormProjects\opencode` (dirty shared
worktree).  
**Owner:** `runtime-harness`. **No production source, live database, installed
Electron process, OXP sidecar, or user Session was modified or restarted.**

## 1. Result and scope

This change adds an **explicit opt-in, disposable, end-to-end benchmark** for:

- real V1 Session rows and Message/Part histories at 5,000 and 20,000 messages;
- 1, 3 and 6 simultaneously working Sessions held at a local fake provider;
- the production local HTTP server and its route/middleware stack;
- ACP `loadSession` transcript replay and `prompt` completion (real ACP service,
  real generated SDK client, real HTTP server, stub editor connection);
- process RSS/heap/external/array-buffer, event-loop delay, and GC-observability
  support;
- SQLite worker lane queue/native/delivery/permit-wait histograms;
- ChunkDB compression/decompression worker-pool health and retained-byte budgets;
- instance residency counters and teardown convergence.

It is **not** an installed-Electron benchmark. The isolated child runs on Bun
1.4.4, not Electron's NodeService utility process, and has no renderer, IPC
bridge, real provider, real user config, or production database. Installed
Electron p95 is **unavailable** and is not claimed anywhere in this document.

## 2. New files and claims

| File | Purpose |
| --- | --- |
| `packages/opencode/script/bench-runtime-latency.ts` | Supervisor + isolated child worker; fixture, HTTP load, ACP, component and resource phases |
| `packages/opencode/script/runtime-bench-stats.ts` | R-7 percentiles, scalar summaries, structural gates, isolated-run delta |
| `packages/opencode/script/runtime-bench-telemetry.ts` | Fail-closed scalar-only telemetry contract and JSONL writer |
| `packages/opencode/test/perf/runtime-bench-stats.test.ts` | 9 negative/unit tests for stats, gates, leak rejection and JSONL append |
| `docs/perf/openfork-runtime-latency-harness-2026-11-22.md` | This design, evidence and limitation record |

The report artifact is written under the Git-ignored scratch path
`node_modules/.cache/openfork-performance/runtime-harness/`; it is not tracked
and is not required for review.

## 3. Safety contract

The child process enforces all of the following before importing any OpenFork
module:

- a fresh system-temp root with `XDG_DATA_HOME`, `XDG_CACHE_HOME`,
  `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `OPENCODE_CONFIG_DIR`,
  `OPENCODE_TEST_HOME`, `TMP` and `TEMP` all beneath it;
- `OPENCODE_DB` set to a new file in that root, then verified against
  `Flag.OPENCODE_DB` and `Global.Path.*`;
- `OPENCODE_SEAL_ENABLED=0`, `OPENCODE_SEAL_DEDUP=0`, `OPENCODE_SEAL_WORKERS=0`,
  `OPENCODE_OPCL=0`, server password unset, loopback host only;
- no production DB, no installed-app port discovery, no process restart, no
  network beyond the loopback fake provider;
- every telemetry record is validated before append: no paths, session/message/
  part IDs, prompts, response text, SQL, command lines, environment dumps,
  credentials, or raw error strings. A leak throws before any write.

The supervisor removes its temp root after all children unless `--keep` is
explicitly passed. A child has a bounded cleanup path and exits even if a
background fiber or native handle refuses to settle.

## 4. Workload

### 4.1 Sessions and histories

Each scenario creates real root V1 Sessions through the production `Session`
service with the test provider model. It then bulk-inserts valid V1
`message`/`part` rows (alternating user/assistant turns, real parent IDs,
completed assistant times, `recovery_state`, FTS `search_text`, and two 256KiB
text parts per Session) in one disposable SQLite transaction. Seeding is **not**
the measured path; it exists so production read/prompt code sees a realistic
history.

The matrix is `sessions ∈ {1,3,6}` × `history ∈ {5000,20000}`. One additional
ACP Session is created per scenario for ACP load/prompt so the working load is
not consumed by ACP. That extra Session is reported as auxiliary, not as a
working Session.

### 4.2 Phases

1. **idle** — one resource window after seed/server readiness.
2. **requests** — cold open (one), then warm repeated:
   `global/health`, `session.list` (`roots=true`, bounded limit),
   `session.get`, exact `session.message` (a 256KiB part), full
   `session.open` (`/session/:id/message`), and Tier-2 `agent.list`.
3. **working** — every working Session receives a prompt whose fake-provider
   SSE tail is held until all N Sessions have reached the provider. The hold is
   an intentional concurrency load, not prompt latency. HTTP families are
   measured while all N tails remain held.
4. **ACP** — `loadSession` full transcript replay (content genuinely requested)
   then N `prompt` completions against the same isolated server and SDK. The
   editor connection is a stub that records `usage_update`.
5. **component** — direct `compressTextAsync`/`decompressValueAsync` worker
   probes at 256KiB/1MiB/4MiB with `loadUnits = 1/3/6`, plus pool health,
   byte-identity and retained-budget gates. This is deliberately not mixed into
   Session latency.
6. **teardown** — instance counters before/after explicit `disposeAll`, bounded
   listener/LLM/runtime teardown, and convergence gates.

## 5. Measurement model

- **HTTP latency** is wall-clock from `fetch` start through full response-body
  delivery. Full-session opens also measure client `JSON.parse` separately.
- **Working prompt completion** is split into the intentional provider hold and
  `completionAfterReleaseMs`; the total is not presented as latency.
- **Event-loop delay** uses `monitorEventLoopDelay({resolution: 20})`, reset per
  window, reported p50/p95/p99/max in ms.
- **GC** uses a `PerformanceObserver` for `gc` entries when the runtime exposes
  them. Bun 1.4.4's `PerformanceObserver.supportedEntryTypes` does not include
  `gc`; every record therefore carries `gc.supported=false` and this document
  does **not** claim measured GC pauses. This is an explicit host gap, not zero
  GC.
- **SQLite worker timing** enables `OPENFORK_SQLITE_WORKER_TIMING=1`; lane
  histograms are cleared once per child. Histogram percentiles are bucket
  estimates (`1,2,5,... ms`), not exact quantiles.
- **Memory** is `process.memoryUsage()` RSS/heap/external/arrayBuffers per
  window; the default budget is 4096 MiB (the installed NodeService V8 ceiling
  is used as a capacity reference only, never as a latency claim).
- **Exact trace correlation**: every request and resource window carries
  `runId`, `scenarioId`, `phaseId`, `family`, monotonic `startedAt`/`endedAt`,
  and scalar resources. A request can be aligned to the event-loop/SQLite/GC
  window that contains it. `--compare <prior-report>` computes matched isolated
  deltas per scenario/family.

## 6. Negative and structural gates

The benchmark fails (exit 1) unless all collected gates pass. Gates include:

- `isolation.tempOnly`, `isolation.productionDatabase` (zero production DB);
- every request family: all HTTP 200 and exact expected sample count;
- `working.providerAdmission`, `working.concurrent.overlap`,
  `working.sessions.completed`, `working.prompt.completionRecorded`;
- `acp.load.completed`, `acp.prompt.completed`,
  `acp.usage.maxMessagesCallsPerPrompt`, `acp.usage.maxProvidersCallsPerPrompt`,
  `acp.usage.updates`;
- component compression pool healthy/no inline fallbacks; decompression pool
  healthy/parsed jobs/retained budget/byte identity;
- `sqlite.workerTiming.recorded`;
- per-family RSS and heap budget;
- `instances.disposed.projects`, `instances.disposed.scopedValues`,
  `instances.teardown.activeCaches`, `instances.teardown.residentScopeValues`;
- `teardown.listenerStopped`, `teardown.llmStopped`, `teardown.appStopped`,
  `teardown.completed`, `scenario.completed`.

`--max-acp-usage-messages-calls 0` is the post-repair assertion for the ACP
usage projection: a compact producer-owned usage read should make zero
`session.messages` calls per prompt. The default of 1 documents the current
baseline (one full-history hydration per prompt) without hiding it.

## 7. Measured results

Environment: Windows x64, Bun 1.4.4 (in-process `process.version` reports
Node compatibility v26.3.0; the external Node runtime on this machine is
v24.21.0), isolated temp DB with a ~3.54 GiB V8 heap limit, loopback fake
provider, production default seal/OPCL flags. All six scenarios passed all
gates. `gc.supported=false` (Bun has no GC PerformanceObserver entries).

### 7.1 Warm HTTP latency, no working load

p50 / p95 / p99 in ms; `open` response bytes in parentheses.

| Scenario | list | get | exact message | full open |
| --- | --- | --- | --- | --- |
| 1 × 5k | 2.68 / 3.74 / 4.63 | 1.36 / 2.06 / 2.10 | 4.02 / 5.34 / 5.94 | 476 / 588 / 607 (3.54 MB) |
| 1 × 20k | 2.09 / 6.94 / 46.97 | 0.99 / 1.63 / 1.66 | 2.74 / 4.53 / 10.00 | 1,784 / 2,164 / 2,255 (12.63 MB) |
| 3 × 5k | 2.19 / 3.06 / 3.84 | 1.07 / 1.65 / 1.89 | 3.16 / 4.02 / 4.03 | 360 / 493 / 497 (3.54 MB) |
| 3 × 20k | 2.48 / 6.81 / 39.25 | 1.17 / 2.04 / 2.10 | 3.05 / 5.54 / 13.32 | 1,936 / 2,316 / 2,449 (12.63 MB) |
| 6 × 5k | 4.39 / 5.89 / 6.17 | 1.82 / 3.69 / 3.76 | 5.12 / 7.12 / 7.65 | 422 / 488 / 495 (3.54 MB) |
| 6 × 20k | 2.65 / 3.72 / 4.27 | 1.26 / 1.84 / 1.94 | 3.69 / 4.68 / 9.33 | 1,890 / 2,474 / 2,478 (12.63 MB) |

Cold full open (one sample): 795 ms / 1,997 ms / 740 ms / 2,636 ms / 997 ms /
2,128 ms for the six scenarios in order. Client JSON parse of the 12.63 MB
20k response was p50 ~26 ms / p95 ~31 ms in the earlier run; the final run's
per-request `jsonParse` fields are in the report. `agent.list` p50 1.6–2.8 ms,
p95 13–31 ms; it is a Tier-2 full catalog, not the narrow summary projection.

### 7.2 Working-set HTTP latency and prompt completion

All N working Sessions were simultaneously held at the fake provider before
these requests (`working.providerAdmission` and `working.concurrent.overlap`
passed). Full open remains O(history); exact message/list/get stay
millisecond-scale. `prompt completion` is after release, excluding the
intentional hold.

| Scenario | working list p50/p95 | working get p50/p95 | working exact message p50/p95 | working open p50/p95 | completion after release p50/p95 |
| --- | --- | --- | --- | --- | --- |
| 1 × 5k | 2.07 / 2.83 | 1.02 / 1.51 | 3.59 / 17.99 | 365 / 436 | 60 / 60 |
| 1 × 20k | 3.07 / 8.26 | 1.47 / 9.02 | 4.36 / 9.45 | 1,949 / 2,323 | 119 / 119 |
| 3 × 5k | 1.94 / 14.61 | 1.00 / 1.55 | 2.87 / 4.88 | 476 / 648 | 223 / 238 |
| 3 × 20k | 1.84 / 2.64 | 1.00 / 2.13 | 3.53 / 4.69 | 1,915 / 2,141 | 266 / 277 |
| 6 × 5k | 2.13 / 4.16 | 1.09 / 1.31 | 3.71 / 5.46 | 440 / 719 | 272 / 302 |
| 6 × 20k | 4.12 / 46.51 | 1.43 / 1.83 | 3.88 / 5.06 | 1,960 / 2,495 | 434 / 540 |

The held provider intervals were 7.4 s / 36.7 s / 9.6 s / 39.5 s / 9.7 s /
43.5 s (p50); they are concurrency load, not application latency. The
`completionAfterRelease` column is the post-release prompt completion time.

### 7.3 ACP transcript load and prompt completion

`acp.load` is full transcript replay (content genuinely requested). `prompt`
is the real ACP service call; `httpMs` is the inner SDK prompt, `messagesMs` is
the full-history `session.messages` call in the usage update, and
`usageUpdateMs` is the time from prompt HTTP completion to the usage update.
`messagesCalls=1` per prompt is the current full-history baseline.

| Scenario | load ms | prompt total ms | prompt http ms | usage messages ms | usage update ms |
| --- | --- | --- | --- | --- | --- |
| 1 × 5k | 1,257 | 723 | 336 | 369 | 385 |
| 1 × 20k | 9,265 | 2,519 | 747 | 1,751 | 1,770 |
| 3 × 5k | 1,547 | 964 | 382 | 558 | 579 |
| 3 × 20k | 10,142 | 2,763 | 848 | 1,893 | 1,912 |
| 6 × 5k | 1,478 | 755 | 357 | 379 | 396 |
| 6 × 20k | 12,391 | 3,114 | 994 | 2,074 | 2,116 |

This is baseline evidence for `acp-usage`: the per-prompt usage update still
hydrates the whole Session. At 20k history it costs ~1.8–2.1 s, comparable to
the entire inner prompt HTTP leg at 6 × 20k. After the compact projection
lands, rerun with `--max-acp-usage-messages-calls 0`; the gate must then pass
with zero `session.messages` calls.

### 7.4 Resources

Peak values across all windows in each scenario; the 4096 MiB budget is the
installed NodeService V8 ceiling used as a capacity reference only.

| Scenario | peak RSS MiB | peak heap MiB | peak event-loop p99 ms | GC |
| --- | --- | --- | --- | --- |
| 1 × 5k | 2,573 | 962 | 2,128 | unsupported |
| 1 × 20k | 3,600 | 1,131 | 1,485 | unsupported |
| 3 × 5k | 2,584 | 963 | 1,686 | unsupported |
| 3 × 20k | 3,973 | 1,251 | 1,389 | unsupported |
| 6 × 5k | 2,536 | 1,001 | 1,312 | unsupported |
| 6 × 20k | 3,945 | 1,230 | 1,984 | unsupported |

The large event-loop p99 values are dominated by startup/seed and the held
provider/summarization windows; per-family windows (request rows) are recorded
separately and can be correlated by timestamp. RSS is near the installed
NodeService cage at 6 × 20k even though this host is Bun; that is a capacity
warning, not an installed-latency measurement.

### 7.5 SQLite worker native/ack

Histogram buckets are 1/2/5/10/25/50/100/250/500/1000+ ms. Across scenarios the
primary lane round-trip p95 was 2–5 ms (max 270–416 ms), with worker queue p95
~1 ms and delivery p95 ~1–2 ms. Maintenance native-execute p95 rose to 250 ms
at 6 × 20k (max 428 ms), and primary permit-wait p95 reached 100 ms at 6 × 5k.
The seeding phase independently logged a 2.2 s native INSERT and 0.9 s DDL,
confirming that writer/native execution—not worker queue or delivery—dominated
that phase. These are bucket estimates, not exact quantiles.

### 7.6 ChunkDB component

Direct worker-pool probe at 256KiB/1MiB/4MiB and `loadUnits=1/3/6`:

- compression: 0 queued/in-flight at rest, 0 inline fallbacks, 0 admission
  bypasses, 0 worker crashes/restarts/retries; peak outstanding input ~8.4 MB
  of a 128 MiB budget;
- decompression: 0 inline fallbacks, 0 pool-disabled, 6/18/36 parsed jobs
  (1/3/6 load), parse max 3–12 ms, peak retained 7.3–44.0 MB of a 64 MiB
  budget, zero worker data/infrastructure failures at this snapshot;
- 4 MiB frames stayed above the 64 KiB worker threshold; no capacity fallback
  was observed.

This component does not exercise ChunkDB sealer saturation or worker crash
recovery. Those remain owned by the `compression` peer's separate real-worker
benchmark; its reported post-repair saturation/68MB/worker-crash numbers are
component evidence, not part of this Session matrix. The `decompression` peer's
standalone bench is the worker-error/capacity/jumbo evidence and fills the GC
gap this Bun-hosted harness cannot: on Node 24, 32MiB/6 worker-raw loop95
82.3 ms with gap95 85 ms and GC 24/11.6 ms, worker-parsed loop95 147 ms with GC
10/27.5 ms, versus a 1.87 s sync gap. Its final artifact uses the same JSONL
schema with additive `storedBytes`, `compressedFrame`, `rawBytes`,
`capacityFallbacks`, `workerAdmission`, `workerTiming`, and extended
`decompressPool` counters.

### 7.7 Resident scopes

Before explicit disposal every scenario reported
`cachedProjects=1`, `activeCaches=29`, `residentScopeValues=24` for the one
benchmark workspace. After `InstanceStore.disposeAll()` the scoped values and
projects returned to 0, and after bounded runtime teardown the active caches
also returned to the baseline. All residency gates passed. This is a
one-workspace convergence check, not a 100-location slope; `instance-lease`
owns the cross-runtime lease graph and the 100-location characterization.

`instance-lease` final counters (its own evidence, not rerun here): its
side-effect-free `InstanceLease.stats()` exposes `trackedDirectories`,
`pinnedDirectories`, `activeLeases`, `fencedDirectories`, `staleReleases`,
`unknownReleases`, `staleAcquisitions`, `disposedWhileActive`. 100-location
churn plus explicit `disposeAll` returns `trackedDirectories` and
`activeLeases` to baseline 0 (100/1k/10k throwaway keys verified); 1/3/6
concurrent provides show exactly N active leases and balance false, then 0/true
after settlement. The load lease protects the full forked boot even if the
caller is interrupted; direct `load` callers are protected during boot but are
not post-load owners. `provide` acquires at the context's exact pinned
generation and retries on mismatch. A loaded instance holds one pin, dropped on
entry removal, so during this harness's one-workspace phase `pinnedDirectories`
should equal the cached project count and return to 0. Its forced-`Bun.gc` RSS
for 100/1k/10k one-shot dirs was 42.9→43.7, 43.7→45.3, 45.3→51.9 MiB with
structural keys at 0; it makes no steady-state heap/GC claim. Latest lifetime
suite result is 50 pass / 0 fail / 618 expect. `balance(directory,generation)`
is deny-only and has no production caller, so it is not eviction permission
and must not be used as a memory-claim gate.

## 8. Isolated vs installed correlation

**What is comparable:** matched isolated runs on the same host, same history
shape, same fake provider, same Bun version. `--compare` emits per-scenario,
per-family p50/p95/p99 deltas against a prior report.

**What is not comparable:** installed Electron. The isolated child differs in
process host (Bun vs Electron utility NodeService), heap ceiling, renderer/IPC
presence, real provider latency, real user config/plugins, production DB size
and cache state, and absence of the installed app's active Session set. The
installed NodeService 4096 MiB V8 ceiling and the verified external-Node 32,960
MiB capacity are **capacity** facts; neither proves installed p95. The report
therefore sets `installedComparison.available=false` and
`installedElectronP95="unavailable"`. A future installed trace can be correlated
by runId/phase/family/timestamp if one is produced; this harness does not touch
or restart the installed app.

**GC gap:** Bun 1.4.4 does not expose `gc` PerformanceObserver entries. The
harness records `gc.supported=false` and makes no pause claim. A Node-hosted
variant or an external Node GC trace is required for GC-pause closure. The
`decompression` peer's standalone Node 24 bench emitted GC counts/pauses
(32MiB/6: 24 GC events, 11.6 ms max; worker-parsed: 10 events, 27.5 ms max);
those are peer component evidence, not this end-to-end Session matrix.

## 9. Reproduction

From `packages/opencode`:

```powershell
# Fast smoke, no ACP/component:
bun script/bench-runtime-latency.ts --sessions 1 --history 200 --requests 2 --skip-acp --skip-component --memory-budget-mib 4096

# Full matrix (six isolated child processes, ~5 minutes on this host):
bun script/bench-runtime-latency.ts --sessions 1,3,6 --history 5000,20000 --requests 20 --acp-requests 3 --out ../../node_modules/.cache/openfork-performance/runtime-harness/report.json

# Post-ACP-usage repair assertion:
bun script/bench-runtime-latency.ts --sessions 1,3,6 --history 5000,20000 --requests 20 --acp-requests 3 --max-acp-usage-messages-calls 0
```

Unit/negative tests:

```powershell
bun test test/perf/runtime-bench-stats.test.ts
```

`bun --check script/bench-runtime-latency.ts` and `bun --check` on the test
file's imports are clean for these files. The repository's full typecheck still
has unrelated concurrent-tree diagnostics; they are not attributed here.

## 10. Limitations and residual gates

- No installed Electron p95, no renderer long tasks, no IPC/main-process
  measurement.
- No real provider or network latency; the fake provider intentionally holds
  SSE tails for concurrency.
- Bun has no GC PerformanceObserver entries; `gc.supported=false`.
- The Session matrix does not reach ChunkDB sealer compression admission; the
  component probe is direct pool use.
- The ACP editor transport is a stub connection; the ACP service, SDK client,
  HTTP route, Session prompt, and usage path are real. External editor
  JSON-RPC/framing is not exercised.
- The 100-location instance slope is owned by `instance-lease`; this harness
  records one-workspace convergence only.
- `agent.list` measures the full Tier-2 catalog, not the narrow summary
  projection; `agent-catalog` owns that picker path.
- Cold open is a single sample; warm p50/p95/p99 are the repeated population.
- Seed rows are producer-schema-valid but bulk-inserted; the measured path is
  read/prompt, not the event projector write path.

## 11. Peer coordination and review

- `instance-lease`: no objection to its owner-lease design; received the
  harness path and scalar counter interface. I did not implement its lease
  counters; the harness exposes residency convergence for its correlation. Its
  final `InstanceLease.stats()` and 100-location results are cited in §7.7 as
  its own evidence.
- `decompression`: agreed JSONL schema and standalone component-benchmark
  boundary; its `decompressPoolStats()` is consumed read-only and keys are
  normalized to scalar-safe names. Its final artifact is
  `packages/core/test/bench-decompress-clone-parse.ts` with
  `BENCH_SIZES/BENCH_LOADS/BENCH_SHAPE/BENCH_OUT`; all gates pass and its
  worker-error/capacity/jumbo plus Node 24 GC evidence is separate from this
  Session matrix.
- `compression`: reviewed its fallback/recovery design; required byte-bounded
  waiters, exact codec identity, sealer call-site coverage, bounded poison
  behavior, and backward-compatible scalar stats. Its post-repair component
  numbers are cited only as its own evidence.
- `exact-waiter`: reviewed the cross-process fixture design and results; no
  objection, with the residual Database.layerFromPath writer-lock startup gate
  called out as a cross-owner finding.
- `agent-catalog`: reviewed the additive `/agent/summary` projection and
  spelling-only canonicalization; no objection subject to exact directory
  identity and full-detail route preservation.
- `oxp-admission`: shared telemetry schema/caveats and the process-global
  SQLite-timing ownership boundary; its activity-admission baseline is separate
  from this Session matrix. Its final isolated after-repair result (its own
  evidence, not rerun here) is 1/3/6 p50/p95/p99 3.19/4.14/4.85 ms,
  46.74/48.69/49.62 ms, 92.29/94.27/97.47 ms with event-loop p99 3.97 ms;
  activity native-execute p95 25 ms, delivery 1 ms, permit-wait 1 ms. Under a
  250/5 ms writer loop, its `activityTransaction` p95 was 676 ms while
  `historyAdmission` p95 was 12.5 s, consistent with this harness's finding
  that primary native SQL is millisecond-scale but a heavier writer can hold
  the lane.

All statements above distinguish measured isolated behavior from modeled,
source-supported, or installed-app behavior. No installed-Electron latency
claim is made.
