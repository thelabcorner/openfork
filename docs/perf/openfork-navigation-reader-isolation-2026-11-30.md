# Navigation reader isolation — 2026-11-30

## Scope and causal boundary

Previous live probes established synchronized multi-second stalls in the shared desktop sidecar, with ordinary off-process indexed SQLite reads remaining sub-millisecond. The installed process is still unmodified. This patch addresses an independently demonstrated reader admission failure mechanism, not the as-yet-unattributed sidecar GC/CPU root cause.

Existing source already routed V1/V2 transcript operations and bulk history recovery away from the single interactive SQLite permit. However, all leased scans competed for the same finite pool; two long bulk leases could occupy the default two workers. A late initial timeline load could time out behind them even with no expensive query of its own. The shared pool also used uninterruptible acquisition: cancellation of a queued reader could wait for the admission deadline.

## Implemented policy

- `packages/core/src/database/scan-read-pool.ts`: one server-owned workload classification and optional foreground capacity reserve. Bulk work takes a class gate before the shared gate. All foreground pages may use any idle slot, while bulk work is bounded by capacity minus reserve. Reader lifetimes, exclusive slot ownership and read snapshots remain unchanged. One absolute admission deadline covers both gates; no execution deadline is added. Interruptible waiting and callback execution use Effect's uninterruptible-mask/restore/finalizer pattern. Release only acquired permits.
- `packages/core/src/database/database.ts`: production factory reserves one of the existing leased-reader slots when capacity is greater than one; single-reader and in-memory configurations retain ordinary admission. No extra workers, migrations, database setting changes, or live data changes.
- `packages/core/src/session.ts`: V2 canonical messages and timeline reads share the same decoding implementation. Only newest-first initial presentation pages within the public protocol's 200-message envelope use the reserve. Canonical reads, cursor continuations, ascending, oversized and unbounded requests remain bulk. V2 lossless content is unchanged.
- `packages/opencode/src/server/routes/instance/httpapi/handlers/session-read.ts`: V1 initial paginated timeline loads use the reserve; cursor continuations, full-message reads and recovery stay in bulk. Classification is server-owned, not a request priority override.
- Existing concurrent dirty changes in these files were preserved; this slice has not been staged, committed, deployed, or packaged.

## Evidence

Red/green: the new late-navigation test failed on the original common pool (150 ms admission budget); passed after the class reservation. Cancellation then independently reproduced a 981.9 ms wait on a queued 1 s acquisition; passed after making gate waits interruptible. Both admission gates are covered; a 100-iteration release/interrupt race fixture passed. V2 service workload classification initially returned undefined for all five requests; the corrected test verifies initial vs canonical/cursor/unbounded/ascending/oversized workloads and exact content parity.

Final focused Core run: 18 passed, 0 failed, 242 expectations, across database-scan-pool, file-backed database-scan-pool-integration, scan-reader-admission-timeout-20261011, session-history. The production factory test holds analytics, queues recovery, admits an initial navigation read and then resumes recovery. WAL snapshot and read-only admission assertions pass; 1,000 writer operations had p95 0.579 ms on final run (synthetic fixture only).

HTTP session route regression: 3 passed, 0 failed, 1,552 expectations (paginated link headers, progressive parts, lossless batch recovery). Raw Bun runner initially failed the pagination test at the fixture's default 5-second internal Effect timeout, including isolated rerun. Correctly aligning OPENCODE_EFFECT_TEST_TIMEOUT_MS=30000 with the requested Bun test budget yielded all three passes. This is not a production latency claim; no source deadline was raised.

Core-wide typecheck passed (exit 0), scoped git diff --check passed (existing CRLF notices only).

## Tradeoffs / remaining gates

Reserve one slot means the default two-reader pool permits one simultaneous bulk lease. This intentionally prioritizes initial navigation but may reduce bulk throughput; sustained canonical-history/analytics coexistence must be measured. Foreground is row-count bounded, not necessarily byte-bounded: V2 current presentation projection preserves all content, and the special-agent V1 current projection can still materialize large payloads. A foreground job can therefore itself be expensive. Do not claim that a reader reservation isolates the shared JS event loop or resolves GC stalls.

V2 message-window.ts currently computes bytes via JSON.stringify of the entire lossless page, before HTTP encoding. The V1 app automatically recovers omitted content for up to 200 messages per batch on activation and can continue through multiple batches. These are candidate allocation/serialization amplifiers, not established live causation. Next: profile lossless projection + transport encoding and recovery lifecycle; preserve content semantics, do not restore truncation or add unsupported retry loops. Then compare matched instrumented sidecar workloads across runtime hosts, including initial tab navigation p95/p99 and memory/GC/event loop/SQLite delivery correlation. Existing larger-heap external Node path is a candidate, not a solution.

Live OXP history admission remained intermittently unavailable during verification (including one explicitly nondispatched process start, successfully retried); no history admission guarantees were bypassed. No installer/restart/live database mutation performed.
