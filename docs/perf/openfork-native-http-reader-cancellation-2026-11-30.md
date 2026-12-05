# Native HTTP reader cancellation — 2026-11-30

Continuation of openfork-native-sidecar-workload-2026-11-30.md. Incident scope remains V1 navigation responsiveness and backend shared-runtime resource ownership. No live app deployment, production DB mutation, restart or commit.

## Confirmed defect and patch

The pinned Effect NodeHttpServer adapter interrupts a request fiber on premature ServerResponse close; HttpRouter restores interruptibility for ordinary routes even though HttpEffect.toHandled protects response handling. V1 session-read directly awaits its leased reader. The existing read-only native scanner cancellation hook was already present, but SqliteScanProcessClient.request awaited readiness before registering its job. cancelActive saw no jobs in this window, allowing an interrupted caller to dispatch late. New deterministic warm-readiness regression returned SELECT 1 successfully before the patch (expected SQLITE_SCAN_CANCELLED).

- Reserve exclusive request ownership before the readiness await, including warm and cold/recovery readiness. cancelActive retires that owner even when no IPC job has registered, fences stale continuations from successors, marks an abandoned read snapshot for existing rollback handling, and kills only the disposable read-only subprocess. Native job admission remains exclusive. Old-generation message handlers ignore retired children. A cancelled owner's finally cannot clear successor ownership.
- No changes to writable worker acknowledgment/transaction semantics, SQL admission policy, timeout budgets, HTTP contracts, or scan-pool reserve.
- This fixes the demonstrated pre-dispatch race. It does not claim every cancellation/reaping race is eliminated; native process termination and OS close are distinct. Existing close barrier still awaits all recorded generations on owner shutdown.

## Actual V1 route integration

Added a regression to httpapi-session.test.ts using the actual full SessionRead HTTP route and real Node HTTP socket destruction (Bun test process, existing isolated in-memory DB fixture). A test-only witness holds the sole scan lease, observes the route entering admission, disconnects before release, checks an interrupted exit and zero callback entry, then repeats after the route acquires a lease with a deliberately suspended body. A subsequent real timeline request returns the exact expected persisted message/part. Test passed (1 test, 9 assertions). This verifies transport-to-route-to-lease propagation, not native SQLite C-loop execution by itself.

## Paired native acceptance

New fixture files under packages/core/test/database:
- sqlite-scan-dispatch-cancellation.test.ts (deterministic warm/restart cancellation regression)
- native-http-reader-cancellation.ts (real loopback NodeHttpServer + HttpRouter + production lease pool + SqliteNode read-only subprocess layer, file-backed disposable WAL)
- native-http-reader-cancellation-electron.cjs (genuine Electron utilityProcess parent, isolated profile)
- run-native-http-reader-cancellation.ts (synchronous paired-host build/run/cleanup)

Reproduce from packages/core on Windows:
    bun test/database/run-native-http-reader-cancellation.ts W:\Toolchains\JS\Node\default\node.exe

Same bundled fixture SHA-256 d11c1cb305285ff114abe5c3cdbcd2b7be5dd35be4707814ce020fa124d3b761, both host exit codes 0, supervisor exit 0, cleanup true. One bulk holder occupies one slot; queued HTTP bulk request is disconnected and never enters its body. Foreground HTTP request enters a deferred transaction; witness confirms actual native WITH statement dispatched and pending before client socket is destroyed. A concurrent writer commits v=68 during the read snapshot. Cancellation interrupts the transaction; successor uses the same foreground slot and reads v=68. Bulk lease remains independent. Final isolated WAL TRUNCATE checkpoint busy=0/log=0 and database owner teardown + physical fixture deletion complete before emitting success.

| Observation | Standalone Node 24.21.0 | Electron 42.3.3 / Node 24.15.0 |
|---|---:|---:|
| Queued cancellation ms | 1.983 | 1.527 |
| Active native cancellation ms | 1.349 | 1.621 |
| Same-slot successor read ms | 66.668 | 95.376 |
| Abandoned callback count | 0 | 0 |
| Abandoned native query returned | false | false |
| Writer commit and checkpoint release | pass | pass |
| Clean process exit | pass | pass |

Single controlled observations, not percentiles or installed-app/renderer acceptance. The native fixture uses the actual transport and reader owners but a synthetic route, complementary to the full V1 route test above.

## Verification and fixture issues

Final focused core suite (after scanner dispatch refactor): 20 pass, 0 fail, 275 assertions, including scan-pool integration (writer p95 0.256ms), authorizer, hard deadline, process exit barrier, IPC failure recovery, interrupted read transaction, and new regression. Full V1 route regression 1 pass/9 assertions. Core typecheck passed after adding the final supervisor. Opencode package typecheck failed only on existing unrelated test/scheduled-task/executor.test.ts:316 Goal steps schema mismatch; no new changed-file diagnostics.

Initial Electron fixture attempts exposed launcher-specific issues: positional argument shifted by Electron switch; PowerShell GUI execution returned early and removed the temp bundle before startup; Electron utility IPC keepalive required explicit process exit after the scope and file cleanup barrier; profile cleanup must happen in the supervisor after Electron main exits on Windows. The final synchronous supervisor addresses these and passed both hosts with verified cleanup. One *earlier* failed-launch Electron main remains visible in the process inventory (PID 48652, exact native-http-reader-cancellation-electron.cjs command-line match, not installed OpenFork). OXP process handle proc_b9a038d03339477bb1f547a3a86e3a15 refused to prove process-tree retirement on two kill attempts. Do not bypass the process ownership boundary or kill unrelated processes. This is an isolated probe startup-error residue, not a new runtime/database owner. User can dismiss its startup-error dialog. Final successful paired run left no additional matching Electron main.

## Next gate

Sustained repeated streaming/tool payload growth with compression/sealing enabled and history recovery, natural GC after multiple release cycles, and matched native workload evidence. Live long-running instance remains unmodified and the original multi-second stall root cause is not fully resolved. No deployment until graceful lifecycle and live acceptance are coordinated.
