# OpenFork CPU profiler — Phase 5: delayed post-startup capture

**Date:** 2026-12-01  
**Scope:** Diagnostic source changes and a verified **uninstalled** rapid NSIS candidate for the external-Node sidecar, following the live November 30–December 1 stall audit. Does not alter OXP admission, Session history, database writes, tool execution, production keys, or live processes.

## Problem confirmed by production evidence

The opt-in Phase 4 CPU profiler acquired both of its permitted two V8 samples within approximately the first ten seconds of startup (19:59:58 and 20:00:03 UTC). When the user resumed multiple live sessions ten minutes later, the same sidecar logged delays up to **2,900 ms**, memory pressure above **5.9 GiB heap**, and native SQLite Session-WAL admission contention — but **no additional CPU stacks** because profiling had already stopped. Both original profiles had zero V1 history drain owners. We need to reserve the very small, privacy-bounded capture budget for the requested **post-startup** workload without keeping a profiler attached all day.

## Source changes

`packages/desktop/src/main/sidecar-cpu-profile.ts` now recognizes an optional, explicit second setting:

- `OPENFORK_SIDECAR_CPU_PROFILE=1` continues to be required. Normal launches still never enable the CPU inspector.
- `OPENFORK_SIDECAR_CPU_PROFILE_ARM_AFTER_MS=120000` delays starting the **in-process** V8 inspector by **120 seconds** from sidecar launch (choose another decimal number of milliseconds if required). Omission or `0` retains Phase 4 immediate-start behavior; setting the delay alone never enables profiling.
- The parser accepts only a canonical unsigned integer from 0 through **900,000 ms (15 minutes)**. Negative, fractional, non-decimal, leading-zero and out-of-range values refuse profiling and emit a fixed, payload-free `profiler-unavailable/invalid-arm-delay` record. They do **not** fall back to immediate profiling.
- When delayed, the inspector is neither imported, connected nor sampling until the timer expires. A fixed `scheduled` line reports the bounded delay but not environment contents. The ordinary **two-stall** budget, 10-second rotating profile windows and **five-minute** maximum CPU-profiling lifetime then run exactly as before, counted **after** arming.
- If the sidecar stops before arming, the timer is canceled and the inspector is never imported. Delayed import that finishes after owner shutdown disconnects immediately. All diagnostics are local, scalar/sanitized, and fail open; no TCP inspector server or raw CPU profile is written.

## Validation

- Desktop `bun test src/main/sidecar-cpu-profile.test.ts src/main/sidecar-memory.test.ts --timeout 30000`: **21 passed, 0 failed, 120 assertions**. New cases cover strict delay parsing, no inspector before arming, no startup capture budget consumption, post-arm stall capture, cancellation before arming and invalid-delay refusal. Previous default-off, sanitization, fail-open, bounded memory/GC and rotation-order tests remain green.
- Desktop `bun run typecheck`: **passed**.
- Isolated Windows **Node 24.21.0** real `node:inspector.Session` smoke test with a 130 ms arm delay: observed exactly `scheduled -> start -> stall-profile`, successfully captured **193 CPU samples** from a bounded synthetic workload, and exited **0**. An initial pre-arm synthetic stall did not consume the budget. This was a **disposable child process**, not the running user's Node sidecar.
- No source change is made to `packages/desktop/src/main/sidecar-memory.ts` or any installed process. The current installed profiler remains exhausted; source and newly generated installer artifacts cannot change code in an already-running sidecar.
- The separate measured Git PATH-lookup optimization is recorded in `RUNTIME_STALL_WINDOWS_GIT_LOOKUP_20261201.md` and its scoped regressions passed **12 tests** (34 assertions).

## Verified candidate build (not deployed)

- Canonical `bun run installer:dev:rapid --no-downloads` completed successfully, exit code **0**, from `packages/desktop` using Windows Node 24.21.0. **15 OXP tools** verified. CLI version and ChunkDB capability smoke tests passed. Packaged OXP tunnel-client version **0.0.21** and external-Node staging passed with **7 compiled and 21 native files**.
- Disposable packaged Node runtime check: `/global/health` returned **HTTP 200**, effective heap limit **32,960 MiB**.
- Installer: `W:\Dev\OpenForkBuilds\installers\517fa0a627cf9c1b2458\OpenFork-Dev-Rapid-win-x64-517fa0a627cf9c1b2458.exe`.
- Independent streamed SHA-256 check: **`86bf02c5b1dbc8886ac7e3ee1e06d14de5a91b65e9176848205c842a01da7418`**, matching the builder's hash. File size **1,002,413,446 bytes**. `BUILD_PROVENANCE.json` and `SHA256SUMS.txt` exist in the same verified output directory.
- The compiled desktop `out/main/sidecar.js` contains `OPENFORK_SIDECAR_CPU_PROFILE_ARM_AFTER_MS`, and the compiled backend `dist/node/node.js` contains `windowsGitNativeCandidate`. Both checks guard against accidentally shipping stale output.
- The NSIS build packages the **existing shared development worktree**, including work unrelated to this diagnostic change. It was **not installed or launched**; no production process or data was changed. The Dev updater remains disabled.

## Usage after a future coordinated build

For the next user-authorized diagnostic launch, enable both environment values in the **same** OpenFork parent process, in addition to retaining the already verified external Node selection and heap limit:

```powershell
$env:OPENFORK_SIDECAR_CPU_PROFILE = '1'
$env:OPENFORK_SIDECAR_CPU_PROFILE_ARM_AFTER_MS = '120000'
& "$env:LOCALAPPDATA\Programs\@opencode-aidesktop\OpenFork Dev.exe"
```

The installed sidecar will emit `[openfork:sidecar-cpu]` **scheduled**, then **start** two minutes later. Resume the relevant sessions **after** arming to reserve both captures for post-startup rather than launch. At most two later stalls produce sanitized function/stack summaries. If the process is already running, adding an environment variable externally has no effect: use a properly coordinated relaunch rather than trying to attach an unauthorized inspector.

## Still open

Neither a smaller synchronous Git launch block nor a CRC path speedup proves resolution of the user's 2–3 second long-uptime stalls. The new delayed option is a **measurement capability**, not a live fix. The native Session WAL admission dependency is independently demonstrated and its private-ledger cutover remains subject to exclusive ownership, migration and old-binary proof. Do not disable mandatory OXP history or report a production cure without a post-workload CPU capture and validation.
