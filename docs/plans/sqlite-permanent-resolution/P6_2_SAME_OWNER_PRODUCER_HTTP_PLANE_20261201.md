# P6.2 — Same-live-owner original OXP producer + private HTTP consumer (source-only)

**Checkpoint:** December 1, 2026. **NOT INSTALLED; no production cutover or native database migration.** Builds on P8.6/P8.10 (real source-only native OXP one-time claim/settlement) and P6.1 (authorized private original activity HTTP subset). Objective: permanently remove mandatory original OXP activity from the native Session WAL **without** replacing it with a different split-brain history failure.

## Closed source-graph gap

The original private OXP recorder and source-only HTTP consumer were independently verified, but **independent validity is not common durable history ownership**. The native OpenFork process uses one shared Effect memo map, and earlier source work reproduced an EventV2 rebinding issue when private activity and HTTP reused a generic native EventV2 node. Two consumers can even hold the same filename and generation text while differing in ownership/lifecycle, or a writer can still be the installed native activity recorder.

P6.2 adds a composable **identity-coupled boundary**, without enabling it in the active app:

1. `packages/opencode/src/oxp/activity-recorder.ts` adds optional `requirePrivateLedgerOwner(domain)` to the OXP recorder service. The **installed native recorder intentionally lacks this capability**. `packages/opencode/src/oxp/private-ledger-recorder.ts` implements it by verifying BOTH objects are the live privately scoped owner and requiring `requested === capturedDomain` object identity. A copied object, equal physical filename or equal signed-manifest string is insufficient.
2. `packages/opencode/src/oxp/server.ts` adds `requirePrivateHistoryOwner(domain)` to the real **host's recorder instance**, the same recorder used by `OxpServer.execute`. The implementation does NOT create, swap, or activate a recorder, and existing native dispatch semantics are untouched. It throws when the real installed native recorder has no attestation, refusing partial private-reader adoption.
3. **NEW** `packages/opencode/src/oxp/private-ledger-plane.ts` exposes `OxpPrivateLedgerPlane.bind(domain, realServer, authenticatedPrincipal)`. It authenticates the EXACT real producer–consumer domain pointer on construction and before/after each real host tool dispatch, then returns the existing P6.1 `OxpLedgerHttpAuthorized` client bound to **that same object**. No generic `Database.Service` or native `EventV2.Service` is exposed. The host alone owns real one-time CAS authorization and dispatch; the HTTP side never calls the raw external dispatcher or manufactures a tool claim.
4. If the private owner expires **after a real external operation has already completed and durably settled** but **before its result is delivered**, the bridge returns `ProducerResponseOwnerLost` (`code=OXP_ORIGINAL_PRODUCER_EGRESS_OWNER_LOST`, `dispatchMayHaveOccurred=true`, `retryPermitted=false`). It does NOT fabricate a `dispatchAttempted:false` or reauthorize a spent private claim.
5. `OxpServer.execute` can hand its transport an `afterResponse()` callback invoked AFTER HTTP sends the MCP result (e.g. runtime refresh); this is a real additional deferred execution boundary. P6.2 preserves this optional callback but **checks the same live owner plus the actual ACTIVE private SQL generation before and after invoking it**, outside any native Session WAL transaction. An old callback cannot arm a new runtime action after owner release or generation retirement. If the callback itself arms an external action then throws or its owner expires, the returned error is explicitly non-retryable/ambiguous, never a safe new dispatch.

## Independently executed real-source acceptance

The disposable integration fixture uses the **actual `OxpServer.Service`**, the source-only **production sanitizer** `OxpPrivateLedgerRecorder.sourceCandidateLayer` (not the fake recorder), real file-system write/read tool leaves, an independently owned private Core EventV2 original history database, and P6.1 authenticated-consumer callback shape. The fixture deliberately holds `BEGIN IMMEDIATE` on the **native Session WAL** while operating through the private original history writer.

- Same-owner acceptance: one real OXP write and read execute successfully, original EventV2 is admitted, claimed and settled **twice** in the private ledger with **ZERO native OXP invocation rows**. The **same live consumer** lists/gets original parents, pages invocations, decodes the original request/outcome, observes original EventV2 phase headers, PATCHes and DELETEs that actual recorder-created activity, with no native OXP history change.
- A host using a native-equivalent **test-only** recorder with no private-generation attestation cannot form a plane; copying an otherwise live `OxpLedgerDomain` object does not grant production or HTTP authority.
- A deliberately retired generation refuses NEW original producer admissions and private HTTP reads and mutations, even when their process still holds the same in-memory domain object. A scope-expired plane refuses dispatch and inspection without silently opening native SQLite or acquiring a new Flock.
- A real OXP write is **already committed** and original EventV2 fully settled, then a test-only transport proxy buffers the reply while the private owner scope/Flock closes. The caller receives only `ProducerResponseOwnerLost`, with mutation preserved; no incorrect retry or second external effect.
- Deferred after-response hook: one legitimate hook succeeds while the private generation remains ACTIVE, whereas an already-returned hook after SQL generation retirement and/or owner release is refused before the hook's side effect. A callback which performs its effect then throws returns a non-retryable unknown post-response error. These are test-only proxies around the **real** host, not installed runtime behavior.

## Release boundary and remaining work

**This is an in-process source-graph coupling proof, NOT a cryptographic release trust anchor or network principal authentication**. A trusted host application must provide the actual `OxpServer.Service` and separately authenticated principal. The callback shape itself does not authenticate a remote client.

All original history producers, HTTP activity, attribution, tool-capture policy, generic `/global/event` SSE, ACP/Desktop subscriptions, history replay/deletion and transcript erasure need to route coherently through the same signed generation. This adapter is not mounted in `oxp/active-runtime.ts`, `server/routes/instance/httpapi/server.ts`, or any installed transport. P5 signed migration, prepared-ledger copy/backup, **permanently excluding every old binary native-history writer**, P7 native Session permit diagnosis, crash-safe rollback and real installed acceptance remain open. NEVER activate one surface independently: the original installed OXP still reports `SQLITE_BUSY`, `OXP_ACTIVITY_TIMEOUT`, and `OXP_HISTORY_UNAVAILABLE`.

## Validated test gates — real Windows checkout

All results below are **independent test files**; the focused P6.2 run (**6/6 tests, 57 assertions**) is part of the first full suite and **NOT** counted again.

| Package | Exact command | Passed | Assertions | Exit |
| --- | --- | ---: | ---: | ---: |
| `packages/opencode` | `bun test test/oxp/oxp-isolated-ledger-real-dispatch-20261130.test.ts test/oxp/oxp-ledger-claim-authority-20261201.test.ts test/oxp/session.test.ts test/oxp/server.test.ts test/oxp/request.test.ts test/oxp/worker.test.ts --timeout 150000` | **143** | **1,791** | **0** |
| `packages/opencode` | `bun test test/server/oxp-ledger-http-inspection-20261130.test.ts test/server/oxp-ledger-history-read-20261130.test.ts test/server/oxp-ledger-original-event-headers-20261201.test.ts test/server/oxp-invocation-history.test.ts --timeout 150000` | **62** | **341** | **0** |
| `packages/core` | `bun test test/oxp-ledger-private-domain-20261130.test.ts test/oxp-ledger-call-adapter-20261130.test.ts test/oxp-ledger-owner-fence-20261129.test.ts --timeout 120000` | **25** | **141** | **0** |

**FINAL: 230 DISTINCT passing tests, 2,273 assertions, ZERO failures** across 13 independent test files in three complete commands. The original history dispatcher/claim suites include real native Session Todo, worker/read-control and fault-injection coverage. The private HTTP suite covers native WAL outage, full original EventV2 decode and scope/authorization/retirement/egress safeguards. The separate Core suite proves independently pinned ledger Flock exclusivity, ownership and EventV2 isolation from the native Session runtime.

- **OpenCode TypeScript:** `packages/opencode bun run typecheck` exit **0** (`tsgo --noEmit`) after adding the actual producer-owner attestation, original shared plane, immutable original deferred-response wrapping and the P6.2 real integration tests.
- **Scoped diff QA:** `git diff --check --` the seven P6.2 changed/untracked paths exit **0**. Independent Bun UTF-8 last-newline/trailing-whitespace checks on all seven paths found **ZERO issues**. Untracked files are included in the independent scan, not silently omitted by Git.
- **Core owner and domain regression:** `packages/core bun test test/oxp-ledger-private-domain-20261130.test.ts test/oxp-ledger-call-adapter-20261130.test.ts test/oxp-ledger-owner-fence-20261129.test.ts --timeout 120000` **25/25 passing, 141 assertions, exit 0**. No Core implementation files were changed by P6.2.
- **No production mutation:** The original installed OXP and its database continue to exhibit the old native WAL admission contention. No installed process, production SQLite, operator keys, signed manifest, staged/committed Git changes, release or installer has been touched. The existing unrelated multi-agent worktree is preserved.

This is a **complete source-level P6.2 producer–consumer identity/terminal callback unit**, NOT an installed permanent original OXP repair.
