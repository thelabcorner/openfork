# Phase 7 live installation and stall observation — December 1, 2026

**Status:** Latest Dev Rapid build independently confirmed installed and running. **Root cause not yet established.** Read-only runtime inspection and an isolated synthetic benchmark; no installed process, production SQLite DB, Session history or user worktree was mutated by this investigation.

**Later evidence (21:43 UTC):** The early 49/49 healthy OXP admission snapshot below is **not** a sustained-workload conclusion. New optional `OXP_ACTIVITY_TIMEOUT` link/settle incidents occurred at 21:39 and 21:43 UTC; **223/223 mandatory begins still succeeded**. Independent Windows thread-level sampling found the earliest Node thread consumed **85.2% of sidecar process CPU** during a ten-second busy period. See `RUNTIME_STALL_PHASE7_MAIN_THREAD_CPU_AND_OXP_DEADLINES_20261201.md` for the later verified evidence and precise limitations.

## Installed/active version boundary

- Last verified Phase 7 NSIS candidate from `RUNTIME_STALL_SEARCH_INDEX_HOT_PATH_PHASE7_20261201.md`:
  `W:\Dev\OpenForkBuilds\installers\16a1975ac99fab565e05\OpenFork-Dev-Rapid-win-x64-16a1975ac99fab565e05.exe` (SHA-256 `6a54baaa4ecb45d26288ce36aa3fa112775bfce2c9ab88395e6a6f4fe22a478d`).
- Installed EXE `%LOCALAPPDATA%\Programs\@opencode-aidesktop\OpenFork Dev.exe`, last modified **21:31:30 UTC**, process **38752** started **21:35:22 UTC**, external Node sidecar **74964** started **21:35:23 UTC**. The installed file and running processes postdate the previous Phase 7 packaging.
- Independently searched installed `resources\node-sidecar` JavaScript: compiled code contains `FROM part INDEXED BY part_message_id_id_idx`, `decodeRowsCooperatively`, `windowsGitNativeCandidate`, `lineCountWithoutSplit` and `OPENFORK_SIDECAR_CPU_PROFILE_ARM_AFTER_MS`. This validates the **features are installed**; it does not prove their individual impact.
- Latest sidecar log: `%APPDATA%\ai.openfork.desktop.dev\logs\20261201T213523\server.log`.

## Post-install event-loop and owner evidence (UTC)

The pressure-mode sampler logged event-loop delay maxima and process memory. Selected windows:

| Sample ending | Event loop max | GC pause max | Used JS heap | RSS | V1 resident Parts | V1 loading owners at sample |
|---|---:|---:|---:|---:|---:|---:|
| 21:35:58 | 1,478.5 ms | 31.6 ms | 1.31 GiB | 1.91 GiB | 12,942 | 1 |
| 21:36:24 | 1,464.9 ms | 14.0 ms | 2.10 GiB | 2.68 GiB | 34,995 | 0 |
| 21:36:29 | **1,493.2 ms** | 40.4 ms | **2.58 GiB** | **3.18 GiB** | 35,000 | 0 |
| 21:37:14 | 1,301.3 ms | 46.3 ms | 1.18 GiB | 2.81 GiB | 35,038 | 0 |
| 21:38:09 | 1,217.4 ms | 39.3 ms | 2.54 GiB | 3.19 GiB | 35,084 | 0 |

**Interpretation:** Multi-second stalls remain even with the new compiled optimizations. GC pause maxima are much smaller than observed delay maxima in these windows. Residency shows three V1 drain owners collectively holding ~6,943 messages and ~35,084 Parts at 21:38:09. Those owners are **retained projections**, not evidence of three concurrent loaders.

**Important attribution caveat:** `v1LoadingDrains=0` is a **point-in-time** reading when a pressure log is emitted, whereas the event-loop max summarizes the **preceding sample window**. Consequently zero loading in the log does NOT prove a loader was idle when that window's maximum delay happened. Pressure mode deliberately suppresses healthy windows; gaps between log records are NOT evidence of missed timer ticks. Do not infer a definite causal stack from these aggregates.

## Profiling activation gap

- The installed compiled `sidecar.js` contains the delayed-arm profiler, but the new log contains **zero** `[openfork:sidecar-cpu]` `scheduled`, `start`, `stall-profile` or `profiler-unavailable` records after launch.
- Source `packages/desktop/src/main/sidecar.ts` invokes `startSidecarCpuProfiler()` once during module initialization. `packages/desktop/src/main/sidecar-cpu-profile.ts` enables it only when `OPENFORK_SIDECAR_CPU_PROFILE=1` is present **in the sidecar environment at startup**. Setting the variable in a later terminal does not retroactively arm the existing process.
- Do NOT activate Node inspector via `SIGUSR1`/network port or attach an unauthorized heap profiler; the intended diagnostics are in-process and log **sanitized allowlisted function stacks only**, with a hard 2-capture/5-minute boundary.

## OXP admission and failure distinction

An independent read of OXP in-memory diagnostics after the new launch reported **49/49 successful activity begins and 49/49 settlements**, zero admission/history/settle failures and **no retained `SQLITE_BUSY`, `OXP_ACTIVITY_TIMEOUT`, or `OXP_HISTORY_UNAVAILABLE` incident** in this short observation window. Mean begin **17.574 ms**, mean settle **20.495 ms**; p95 upper timing buckets **52.665 ms** each. This supports that current **mandatory OXP history admission is functional**, not that the independent native Session-WAL contention has been permanently repaired. Tool call dispatch tail latency is polluted by long-running process commands and must not be attributed to activity persistence without segmentation.

## Negative-path benchmark

Ran disposable **Bun 1.4.4** model-conversion synthetic data with no user history/DB access, using `MessageV2.toModelMessages`, Anthropic-like text-only model and simple user/assistant parts:

- 500 turns, 2,500 Parts: **9.3 ms**
- 1,500 turns, 7,500 Parts: **10.3 ms**
- 3,500 turns, 17,500 Parts: **34.4 ms**
- 7,000 turns, 35,000 Parts: **52.7 ms**

This suggests **plain-text conversion** alone is an unlikely universal explanation for a 1.5-second event-loop stall, but Bun is not the installed Node 24 sidecar and real tool/attachment/reasoning transcripts may have very different shapes. No risky source rewrite was justified by these results.

## Protected next step

Multiple native sessions were still receiving recent updates at ~21:37 UTC. To avoid terminating work in progress, **do not force-stop or restart the active OpenFork instance** merely to get profiling data.

When an authorized, quiescent relaunch is available, start with *both* settings on the **OpenFork parent process before the Electron app starts**:

```powershell
$env:OPENFORK_SIDECAR_CPU_PROFILE = '1'
$env:OPENFORK_SIDECAR_CPU_PROFILE_ARM_AFTER_MS = '120000'
Start-Process -FilePath "$env:LOCALAPPDATA\Programs\@opencode-aidesktop\OpenFork Dev.exe"
```

Make sure all previous OpenFork Dev and external sidecar processes have exited first, otherwise an already-running Electron singleton may consume the launch request while its old sidecar remains unprofiled. Check for a `scheduled` line, then a `start` line around two minutes later. Resume desired active sessions **after arming** within the short capture window, then inspect the two sanitized `stall-profile` stack summaries. Do **not** restart an active tool-call workload; no tool replay or unsafe DB migration is authorized.

**Bottom line:** The user successfully installed Phase 7; initial diagnosis confirms **remaining runtime stalls** but no current OXP admission failure. Next causal discrimination needs a true post-startup CPU capture, not another unvalidated optimization or speculative live database modification.
