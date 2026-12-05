# OpenFork P6/P8 independent OXP ledger — acceptance recheck
**Date:** 2026-12-01
**Location:** `C:\Users\slooshied\WebstormProjects\opencode`
**Decision:** SOURCE CANDIDATE SUPPORTED; INSTALLED CUTOVER **NOT AUTHORIZED**. No live database, installed binary, running sidecar, OXP connection or user Session was changed.

## Why this check

The last diagnostic installer contains Phase 1-4 common-runtime profiling/CPU/work-amplification fixes, but the installed OXP path still performs mandatory history admission on the native Session WAL. Earlier source plans had already implemented a separate ledger plus caller reservation, irreversible execution CAS, one-commit canonical EventV2 history, read-only ACK reconciliation, backup/retirement fences and read-only private HTTP inspection. The next step was to establish whether these pieces currently work against the latest shared source before considering host migration.

## Tests executed against current shared checkout

All commands were run from `packages/opencode` using disposable fixtures:

| Suite | Result | Assertions | Important boundaries |
|---|---:|---:|---|
| `bun test test/oxp/oxp-isolated-ledger-real-dispatch-20261130.test.ts --timeout 150000` | **11 passed / 0 failed** | **129** | Real OXP read/find/write; native SQLite BEGIN IMMEDIATE held across private dispatch; 1/3/6/12 real claimed writes; revoked grant and escaped root; unsupported process refused; separate OXP ledger held causes fail-closed; lost admission acknowledgment; duplicate callback; actual **abrupt OS process exits** after admission, claim and external execution, new process never replays original mutation and can admit a new invocation |
| `bun test test/server/oxp-ledger-http-inspection-20261130.test.ts --timeout 90000` | **5 passed / 0 failed** | **56** | Original HTTP activity/list/links/resource/detail projections read only externally pinned private ledger under native WAL lock; 1.24MiB admitted/settled original history survives owner restart; fake/stale owner, retired generation and corrupt phase pointer denied, no fallback to native Session history |
| `bun test test/oxp/oxp-history-outage-dispatch-oracle-20261124.test.ts --timeout 90000` | **5 passed / 0 failed** | **253** | Original native-OXP path STILL fails every admitted tool before dispatch under held native WAL, exactly as required for data safety; transient contention recovers; 1/3/6 concurrent callers do not mutate; optional connection permit is independent; late settlement failure neither rolls back a committed mutation nor hides the original error |

**Total: 21 tests, 438 assertions, 0 failures.**

**Interpretation:** The separate private writer is a verified solution to **OXP pre-dispatch admission depending on native WAL** in disposable tests; it is not evidence of resolving the separately measured multi-second Node event-loop stalls.

## Precise uncompleted release boundary

`packages/opencode/src/oxp/activity-recorder.ts` still constructs the installed recorder from generic native `OxpActivity.Service` and `EventV2.Service`. The optional `executeClaimed` callback exists on its interface but is absent from the installed recorder, so real packaged OXP traffic **does not** use `OxpLedgerCall`. The P8 test supplies a deliberately private *injected test-layer recorder*.

`packages/opencode/src/server/routes/instance/httpapi/handlers/global.ts` also resolves generic native `OxpActivity.Service`, `OxpActivityInspection.Service` and `Database.Service`. The validated independent-reader modules `ledger-http-inspection.ts` and `ledger-history-read.ts` are **source-only**, not HTTP route bindings. Simply swapping one recorder/service would split historical OXP invocations from HTTP/ACP, archive/delete, EventV2 notifications and Session/supervision consumers.

The private ledger needs one externally pinned ACTIVE generation and exclusive owner plus genuine host grant/root/Session authority for **all 15 OXP tools**, all OXP readers/writers and all activity lifecycle surfaces, *simultaneously*. The source P8 test intentionally denies unreviewed process/worker/control tools; treating that as a production-wide cutover would regress existing functionality.

P5/P9 additionally require: independently trusted production signing identity; verified native+private backups and custody; old-binary/old-client process exclusion throughout cutover, not just a temporary Flock; complete preflight/quiescence and full OXP/EventV2/canonical value/archive/delete/retired-ID migration; power-loss/crash-interrupted activation; separately attested rollback that preserves irreversible dispatch and tombstones; and explicit operator release authority. Windows directory fsync EPERM and unsigned backup candidate were documented as unmet durability/custody gates in `LEDGER.md`. Do not authorize on merely `verifyPrepared` receipt, source tests or a fresh empty private SQLite file.

## Operational next step and stop boundary

A separately verified rapid NSIS build already exists at:
`W:\Dev\OpenForkBuilds\installers\95c82128bd69da21004d\OpenFork-Dev-Rapid-win-x64-95c82128bd69da21004d.exe`
SHA-256: `49ce5f1210f8c3af7328e538d0a65b53b18da8d862a617289358d2312703a538`.

That installer includes **opt-in** CPU sampling `OPENFORK_SIDECAR_CPU_PROFILE=1`, but this profiler is not active in the existing installed process until the user explicitly installs/relaunches it under the diagnostic environment. Its bounded CPU traces can identify what stalls the Node main isolate, independently of OXP history writer isolation.

**Stop:** Do not auto-install/restart, migrate/activate/retire the ledger, claim production signing or rollback approval, fork another live private writer, or replay a failed OXP tool. No missing source-level regression was discovered in the tested read/find/write and private HTTP seams. The remaining blocker is a coordinated all-surface release/migration and live diagnostic launch; unapproved one-surface cutover would be worse than the known fail-closed behavior.
