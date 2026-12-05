# OpenFork common-runtime stalls — Phase 4: bounded main-thread CPU attribution
**Date:** 2026-12-01  
**Repository:** `C:\Users\slooshied\WebstormProjects\opencode`  
**Scope:** External Node 24 desktop sidecar only. Does not modify OXP admission, Session history, sqlite transaction semantics, or production data.

## Why this exists

Current external Node 24.21.0 sidecar diagnostics have directly measured approximately 1,105 ms of event-loop delay before the eight-worker audit began and approximately 1,952 ms during additional load, despite much shorter GC pauses in those same windows. This proves a common-JavaScript-isolate scheduling problem but not its exact synchronous cause. The Phase 1 event/source tracing is useful for correlation but records only duration aggregates. In packaged OpenFork, the existing WebSocket inspector endpoint is intentionally unavailable, so a post hoc heap/CPU snapshot of a developer build cannot identify the installed runtime's hot stack.

This facility uses the **in-process** `node:inspector.Session` protocol, enabled only if **`OPENFORK_SIDECAR_CPU_PROFILE=1`** at external-Node sidecar launch. It opens no TCP/WebSocket inspector endpoint and is absent from ordinary launches. It never enables profiling for the Electron utility runtime.

## Source changes

- `packages/desktop/src/main/sidecar-cpu-profile.ts` contains the profiler and bounded sample-summary implementation.
- `packages/desktop/src/main/sidecar-memory.ts` offers a scalar `onWindow` hook. It executes even when a pressure-mode log line would otherwise be suppressed; diagnostic errors cannot interrupt the sampler.
- `packages/desktop/src/main/sidecar.ts` starts one profiler per sidecar, links it to the existing event-loop sampler and stops it on sidecar shutdown. Explicit CPU profiling also enables scalar memory logging for the required window verdict.
- `packages/desktop/src/main/sidecar-cpu-profile.test.ts` covers filtering, malformed profiles, default-off behavior, a bounded capture, exact sample/timer ordering, and inspector failure.

### Admission and bounds

- Disabled by default; exact opt-in string is `1`. Never uses the Electron-sidecar path.
- Sampling interval is **2 ms** (V8 Inspector CPU sampling). Profiles rotate after the existing memory observer resolves a window, not through an independent timer that can discard the hot stack immediately after a long stall.
- Captures on a window whose event-loop delay max is **250 ms or greater**.
- Each rolling profile nominally spans at most **10 s** before rotation; event-loop starvation can delay that timer-driven boundary, but it cannot trigger concurrent rotations.
- At most **2 stall summaries** per launch; profiling stops after **5 minutes** even if no stall occurs. Both timers/observer belong to the sidecar lifetime and are cleaned up on stop or failure.
- At most **50,000 recent samples**, **12 hottest leaf functions**, and **8 hottest stacks** (each with at most 6 frames) can be summarized.
- Only scalar counts, relative shares, fixed source categories and conservative identifier-shaped function names are logged. Raw CPU profiles, script URLs, paths, source text, heap snapshots, model input/output, and error details are discarded. Unknown and remote script URLs become `[external]` and cannot authorize function-name logging.
- A failed Inspector import/start/stop/disconnect reports a fixed `profiler-unavailable` reason and never blocks tool execution.

### Attribution limits

This captures JavaScript CPU sampling, not a complete causal account of asynchronous waits, native worker time or future stalls. Inspector `selfSamples` are approximate and sample-based; idle/native/external frames may be ambiguous. A hot aggregate during a pressure window is substantially stronger evidence than the prior timing correlation, but does not prove all historical incidents share that cause. If profiling induces excessive overhead, unset the env var and restart during an agreed maintenance window.

## Validation

- `bun test src/main/sidecar-cpu-profile.test.ts src/main/sidecar-memory.test.ts --timeout 30000` from `packages/desktop`: **17 passed, zero failed, 94 assertions**. Tests include simulated 1,000ms stalls, no eager profile discard by an independent timer, disable/no connection, masked remote-function names and captured-stack summaries.
- `bun run typecheck` in `packages/desktop`: **passed**.
- Isolated Windows Node **24.21.0** invocation imported `sidecar-cpu-profile.ts`, induced a small bounded synthetic CPU load, and captured **440 samples**. Result events were `start` and `stall-profile`; process exited 0; no raw profile written. **This was a disposable child, not the live OpenFork sidecar**.
- The enhanced summary also records the top **8 sanitized parent stacks** (maximum 6 frames each) so anonymous leaf samples can be associated with the caller. A remote script URL cannot spoof a trusted sidecar source category.
- Final `bun test src/main/sidecar-cpu-profile.test.ts src/main/sidecar-memory.test.ts --timeout 30000`: **17 tests passed, zero failures, 94 assertions**. `bun run typecheck` in `packages/desktop`: **passed**.
- The canonical `bun run installer:dev:rapid --no-downloads` completed **exit 0**. Packaged OXP verification and external-Node staging succeeded (7 compiled files, 21 native files). The disposable **packaged** Node runtime passed `/global/health` HTTP **200** with **32,960 MiB effective V8 heap**. The compiled `out/main/sidecar.js` was independently checked to contain the new `OPENFORK_SIDECAR_CPU_PROFILE` feature gate.
- **Candidate archive**: `W:\Dev\OpenForkBuilds\installers\95c82128bd69da21004d\OpenFork-Dev-Rapid-win-x64-95c82128bd69da21004d.exe` (1,002,406,288 bytes).
- **SHA-256**: `49ce5f1210f8c3af7328e538d0a65b53b18da8d862a617289358d2312703a538`. The same directory contains `BUILD_PROVENANCE.json` and `SHA256SUMS.txt`. Download copy was deliberately skipped; **nothing has been installed, and the running OpenFork sidecar has not been restarted or replaced**. The candidate contains the broader dirty shared development worktree, not only this profiling patch.

## Safe enablement and collection

The external-Node selection (`OPENFORK_SIDECAR_HOST=node` and the validated Node executable) must continue to be enabled. For a **future, explicitly coordinated diagnostic launch**, set `OPENFORK_SIDECAR_CPU_PROFILE=1` in that OpenFork launch environment. Optionally `OPENCODE_EVENT_TRACE=1` for Phase 1 timing correlation. A new external Node sidecar run will then emit `[openfork:sidecar-cpu]` prefixed JSON in the existing local sidecar `server.log`. Only two captured stalls or five minutes are profiled. No callback opens an inspector endpoint; never share raw process logs containing unrelated application lines without review.

If the installed sidecar already runs, changing this environment variable does **not** activate instrumentation in that process. Do not kill or restart the running installation without explicit coordination.

## Still open

**No permanent production runtime resolution can yet be claimed.** A captured pressure stack is needed to distinguish serializing huge events, V1 projection work, large tool-output processing, synchronous third-party code, or native CPU. The independent physical OXP ledger migration remains gated on ownership/migration/old-binary proof and is not touched. This is source-level observability work, not a workaround for fail-closed mandatory OXP history.
