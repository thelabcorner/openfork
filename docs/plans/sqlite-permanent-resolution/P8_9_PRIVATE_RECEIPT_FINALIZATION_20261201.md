# P8.9 — Private recorder receipt finalization without SQL CLAIM replay

**Date:** December 1, 2026. **Status:** SOURCE-ONLY. Not installed; no migration, authorization of native history cutover, process restart or real production database mutation.

## Original goal and discovered boundary

The installed original OpenFork OXP continues to fail `OXP_HISTORY_UNAVAILABLE` because its mandatory original history admission acquires native Session SQLite WAL. The P8.6 source-only real private recorder and P8.8 P6 private original EventV2 reader are steps toward a single isolated history owner; neither is installed. This checkpoint fixes a real resilience defect *in that candidate*: if `OxpLedgerCall.settle` failed or lost its terminal COMMIT ACK after an irreversible external dispatch, `private-ledger-recorder.ts` kept the invocation in its **in-memory** `receipts` and `mutatingDispatchBegan` collections, because their deletion occurred only on acknowledged settlement. The original recorder's `MAX_ACTIVE_RECEIPTS=4096` could eventually reject every new invocation after repeated unknown-ACK or interrupted calls, even though all those durable claims had already been consumed or abandoned. Simply retrying the external dispatch or resetting the claimed SQL row would be unsafe.

## Implementation

- `packages/opencode/src/oxp/activity-recorder.ts`: adds **optional** `OxpActivityRecorder.Interface.release(handle)`. It is a synchronous, idempotent release of ephemeral host admission bookkeeping only; it may not alter durable EventV2/CLAIM or grant external replay authority. The installed native activity recorder does NOT implement this optional hook.
- `packages/opencode/src/oxp/private-ledger-recorder.ts`: implements `release` using the exact already-acknowledged pair `{activityID,invocationID}`. A release with a fabricated activityID cannot evict another invocation's genuine receipt. Release deletes only the private in-memory receipt and the in-memory external-dispatch-start marker. It never changes `oxp_invocation`, original EventV2 admitted/settled events, immutable execution intent, Flock lease, generation, or SQL claim, and does not retry settlement.
- The real candidate's already-successful `success` and `failure` terminal paths proactively call this same idempotent release after ACK. The outer host is the final backstop when an ACK is absent.
- `packages/opencode/src/oxp/server.ts`: its real `executeToolCall` JS `finally` invokes `activity.release(recording)` when the optional hook exists, after any normal result, rejected authority, failed terminal ACK, cancellation or unexpected host exception. Exceptions from this best-effort local cleanup become diagnostics and cannot silently replace a durable tool result. The native installed recorder has no hook, so original behavior remains unchanged.

**The durable safety distinction is explicit:** releasing a receipt means the original request cannot be entered again with the old host handle. It **never** means that no external effect happened, never makes the durable claim unspent, and never supplies a retry token. Existing read-only reconciliation can inspect claimed-but-unsettled history across restarts. A durable SQL admission that was released before any claim is likewise not replay-authorized by that discarded host receipt. Future recovery policies must be separately reviewed and must not blindly dispatch it.

## Adversarial real-source verification

In `packages/opencode/test/oxp/oxp-isolated-ledger-real-dispatch-20261130.test.ts`, three P8.9 tests use the genuine source-only `OxpPrivateLedgerRecorder` and actual isolated Core ledger:

1. **Forged release and cancellation**: releasing a handle with another `activityID` but the same invocation ID cannot evict the valid receipt. The valid original call claims and settles once. The same release can safely run twice. A second admitted call whose receipt is released on cancellation cannot enter the external callback or claim under its old handle; both original admissions remain in private EventV2, neither native history nor external leaf is contacted for the cancelled call.
2. **Direct genuine terminal SQL failure after CLAIM**: a fixture-only SQLite trigger rejects the terminal `oxpHistory.invocation.settled` INSERT. The already-dispatched original claim stays permanently spent, original admitted EventV2 survives, and original terminal history is absent rather than manufactured. Releasing the exact handle then prevents a second attempt to dispatch; a fresh, separately admitted invocation still works without restoring the old claim.
3. **Real host finally on an ACTUAL external file write**: `OxpServer.write` changes a real disposable file under a held native Session WAL, then the same kind of private EventV2 terminal trigger loses the original settlement ACK. The caller receives `OXP_AMBIGUOUS_EXTERNAL_RESULT` with no-replay guidance; private admission and SQL CLAIM survive, terminal is absent, and native OXP history remains empty. After the test drops the private trigger, invoking the recorder's `success` directly using **exact persisted invocation and activity IDs** still fails, proving the actual host's `finally` cleaned its receipt. No late forged success, mutation repeat or new terminal EventV2 can occur.

The test fixture explicitly exposes the **same overridden recorder service instance** used by the real `OxpServer`, rather than creating a second `OxpActivityRecorder` layer or pretending a fake recorder's release proves the real host. This exposure needs a narrow test-only Effect type cast due to `AppNodeBuilder` override's static output type; the live runtime tests prove the concrete service is present. No product layer injects a second recorder.

## Remaining critical work

**The installed original OXP is still NOT fixed.** This source-only lifecycle guard cannot be installed alone. Remaining user-facing work includes complete original-history producer/HTTP/ACP/Desktop event consumers within one independently pinned generation, signed offline migration, old-binary writer exclusion, safe backup/rollback, reviewed unimplemented tool/control families, P7 native SQLite permit-holder deadlock/contention remediation and sustained installed OXP acceptance.

No live native database, installed OXP process, production keys, installer, Git staging, commit or push was modified.

## Final independent regression validation

The real source/fixture validation completed against disposable native and private SQLite databases on Windows. Each file appears in **exactly one** of the five independent test suites below. P8.9 focused tests (three cases, 35 assertions) were separately rerun and are **already included in** the 131-test dispatcher suite; do not double-count them.

| Package | Independently executed test suite | Passing tests | Assertions | Failure count |
| --- | --- | ---: | ---: | ---: |
| `packages/opencode` | `bun test test/oxp/oxp-isolated-ledger-real-dispatch-20261130.test.ts test/oxp/oxp-ledger-claim-authority-20261201.test.ts test/oxp/session.test.ts test/oxp/server.test.ts test/oxp/request.test.ts test/oxp/worker.test.ts --timeout 150000` | **131** | **1,656** | **0** |
| `packages/opencode` | `bun test test/server/oxp-ledger-original-event-headers-20261201.test.ts test/server/oxp-ledger-http-inspection-20261130.test.ts test/server/oxp-ledger-history-read-20261130.test.ts test/oxp/oxp-history-outage-dispatch-oracle-20261124.test.ts --timeout 150000` | **26** | **456** | **0** |
| `packages/core` | `bun test test/oxp-activity.test.ts test/oxp-ledger-call-adapter-20261130.test.ts test/oxp-ledger-owner-fence-20261129.test.ts test/oxp-ledger-private-domain-20261130.test.ts --timeout 120000` | **47** | **272** | **0** |
| `packages/core` | `bun test test/oxp-history-delete-atomic-20261124.test.ts test/oxp-history-delete-orphan-ownership-20261127.test.ts --timeout 120000` | **8** | **93** | **0** |
| `packages/opencode` | `bun test test/oxp/process.test.ts test/oxp/tool-transcript.test.ts --timeout 120000` | **49** | **261** | **0** |

**TOTAL: 261 DISTINCT PASSING TESTS, 2,738 ASSERTIONS, ZERO FAILURES; all five commands exited 0.**

`packages/opencode: bun run typecheck` completed with **exit 0** (`tsgo --noEmit`). The final test-only fixture typing uses a narrow cast where `AppNodeBuilder` does not statically reveal its extra, concretely verified overridden recorder service. The exact fixture's real runtime test confirms the recorder is the same instance consumed by `OxpServer`.

Scoped `git diff --check` and an independent whitespace/EOF scan of changed and untracked source/test/docs ran after the implementation. The existing dirty shared worktree was not staged, cleaned or committed. The full independent Core-wide typecheck was not separately run and is **not** claimed green.

**These are source-only tests, not installed OXP acceptance.** The native mandatory history admission still fails intermittently on the running connector. A production release cannot proceed before externally signed P5 migration and old-binary exclusion, single-generation routing of all HTTP/ACP/Desktop original-history/event consumers, safe rollback and P7 native permit-holder work.
