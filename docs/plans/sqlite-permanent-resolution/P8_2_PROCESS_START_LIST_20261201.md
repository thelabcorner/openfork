# P8.2 — Reviewed root-bound process START/LIST against the independent OXP ledger

**Date:** 2026-12-01. **Status:** SOURCE-ONLY. **Not installed, not enabled in production.** No active user process, Session or production database was changed.

## Objective

After P8.1 covered seven local tools through the real `OxpServer` + test-injected private-ledger recorder, the remaining process/control families still used the native Session activity writer when actually installed. Expanding all `process` actions by only adding its tool name to the allowlist would be dangerous: `status/poll/write/wait/kill/remove` are addressed by an opaque handle, and the caller's optional rootID is **not** proof of the handle's actual originating root. A private irreversible CLAIM must not be issued under a forged root while the leaf eventually acts on another owned process.

## Reviewed source-only extension

- `packages/opencode/src/oxp/ledger-claim-authority.ts`: admit only `process.start` with exactly one `argv` or `command`, explicit approved root and *no* misleading handle/poll/write fields, and `process.list` with only `action/rootID`. The exact public Process schema is decoded fail-closed before a durable dispatch CLAIM. The existing `OxpAuthority.authorize` checks `process.start/spawn` and `process.list/control` before and after the one-time CAS; the actual `OxpProcess` leaf independently authorizes spawn, workdir, connector grant, running process ownership and archive reads.
- All six handle-addressed actions remain DENIED at pre-CLAIM even if a caller supplies a syntactically valid approved root. They need a source-backed, preclaim **handle -> connector/root** ownership proof that is revalidated at claim and leaf execution. No claim is issued on a caller-supplied root alone.
- Other unreviewed tools remain denied, including brokered `capability`, network `openai_files`, session, request and worker controls. Information/diagnostic tools use their existing nonhistory Tier-0 path.
- The installed `OxpActivityRecorder` still lacks `executeClaimed`. Nothing here reroutes installed OXP traffic, native Session WAL, HTTP or ACP.

## Regression and real-host acceptance

- Policy test added to `test/oxp/oxp-ledger-claim-authority-20261201.test.ts`. It checks correct process action grammar, exact root binding, pre/post authority, all six handle denials, and revoked process grant refusal.
- Real-host test added to `test/oxp/oxp-isolated-ledger-real-dispatch-20261130.test.ts`: the **native Session WAL is held in BEGIN IMMEDIATE**, but a real `process.start` launches a disposable `bun -e` child under the authorized temporary root; its file witness contains exactly one byte, and `process.list` sees the actual opaque process handle. Both admissions, durable CAS claims and EventV2 outcomes live **only on the private ledger**; native `oxp_invocation` remains empty. Separate test proves a forged root plus unbound process handle cannot reach leaf execution, retains a durable denied original admission and no claimed dispatch.
- The private process archive is a scoped filesystem service, not a SQLite alias to the native Session WAL; its live process owner still independently tracks connector/root grants.
- Earlier private ledger normal read/find/edit/write/patch/git/batch and abrupt-exit tests remain part of the same source-only dispatcher suite. Test outcomes must be reported from actual completed runs; never infer full-suite pass from a single focused test.

### Completed Windows Bun 1.4.4 receipts

| Actual command (from packages/opencode unless otherwise stated) | Result | Assertions |
| --- | ---: | ---: |
| `bun test test/oxp/oxp-ledger-claim-authority-20261201.test.ts --timeout 30000` | **6 passed, 0 failed** | 59 |
| `bun test test/oxp/oxp-isolated-ledger-real-dispatch-20261130.test.ts --timeout 150000` | **14 passed, 0 failed** | 149 |
| `bun test test/server/oxp-ledger-http-inspection-20261130.test.ts test/server/oxp-ledger-history-read-20261130.test.ts --timeout 150000` | **10 passed, 0 failed** | 88 |
| `bun test test/oxp-ledger-owner-fence-20261129.test.ts --timeout 60000` from packages/core | **5 passed, 0 failed** | 27 |
| `bun run typecheck` from packages/opencode | **exit 0** | — |

Across four **distinct** test suites: **35 passed, 323 assertions, zero failures**. The focused `process` pattern run and one standalone executed-crash run additionally passed, but overlap these suites and are not counted twice. The full real-dispatch suite includes all **three** actual subprocess crash/restart cutpoints and a real private-ledger held-owner fail-closed denial. Scoped `git diff --check` on modified P8 files returned **exit 0**. One earlier, separate full P8 run's Windows owner successor failure remains a documented repeatability concern despite this clean rerun.

## Still required

1. Full handle-root/connector attestation for status, poll, write, wait, kill, remove, including archived handles and revocation after durable CLAIM. This cannot rely on the caller's optional rootID.
2. Action-specific worker, Session and request control authority, event-aware external/brokered tools, and all HTTP/ACP/desktop history readers/writers must use the same externally pinned ledger generation.
3. Old host binary exclusion, complete signed native-history migration and provenance, verified durable backup/rollback on Windows, crash/owner race repeatability, and a controlled installed cutover.
4. The earlier intermittent executed-crash Flock reacquisition was **not reproduced** in the latest targeted execution; this is not a proof that the flake is fixed.

**No rollout or migration authority is granted by this document.**

## Subsequent implementation: P8.3

The six opaque-handle actions have since gained a **source-only** host-owned
pre/post-CLAIM authority proof and real live/archived dispatcher tests.
The original P8.2 limitation at lines 12 and 37 remains the historical
checkpoint, not the latest source state. See
[P8_3_PROCESS_HANDLE_CLAIM_20261201.md](P8_3_PROCESS_HANDLE_CLAIM_20261201.md)
for the updated implemented boundary, uncertainty handling and remaining
production cutover gates.
