# P8.8 / P6 — Scoped native Session enumeration and original EventV2 private consumer

**Checkpoint date:** December 1, 2026. **Status:** SOURCE-ONLY, NOT INSTALLED, NOT AN AUTHORIZED MIGRATION OR CUTOVER.

## The original engineering objective

The installed original OpenFork OXP connector still intermittently fails `OXP_HISTORY_UNAVAILABLE` on the mandatory pre-dispatch history admission; recent runtime diagnostics and even backup-tool source reads reproduce `SQLITE_BUSY` and history-admission timeouts. The native Session database and OXP activity/EventV2 persist in the same SQLite WAL; adding more SQLite connections or suppressing pre-dispatch recording would not solve this without losing guarantees. The goal is one independently fenced private OXP original-history owner, paired with complete native authorization and original HTTP/ACP/Desktop consumer routing. The backup connector is an engineering access path, not the product fix.

P8.6 introduced the **real but test-injected** private OXP recorder, original EventV2, immutable one-time claim, HMAC parent identity, terminal ACK and conservative ambiguity handling. P8.7 covered seven independently owned native Session reads. P8.8 and this P6 adjunct extend real authority and prove an original producer/consumer seam without touching the installed process.

## P8.8 — Reviewed multi-Session read authority

`packages/opencode/src/oxp/ledger-claim-authority.ts` now reviews these **specific** `openfork_session` actions in its owner-aware, PRIVATE-only `makeVerifier`:

- `children`: pinned native **parent** Session row from `OxpSupervision.resolve`, its immutable ID/parent/project/workspace/directory/creation identity, connector and actual approved root. Either `sessionID` or `parentID` is accepted per the original native leaf; conflicting aliases, malformed envelopes and wrong roots are refused before CLAIM. Every returned child is independently authorized by the native Session leaf, including opaque cursor traversal and final egress revalidation.
- `list`: strict read-only action fields and authentic `OxpAuthority.authorize(session.list)` with independent pre-/post-CAS root/connector/path checks. The native leaf authorizes each Session row; newly added response-time revalidation refuses egress if any *returned* Session grant has changed.
- `search`: strict read-only action fields and a required text/tool query; authentic `OxpAuthority.authorize(session.search)` with root/connector/path pinning; the native FTS/Session search controls ranked queries, bounded output and directory projection. A new egress check revalidates the full admitted scope after that possibly long-running scan.

**No all-root assumption:** an unscoped enumeration with `sessionSupervision=approved-roots` is NOT reviewed merely because some approved roots exist. Rootless scanning requires the distinct, explicitly granted `all-native` authority. An explicit root must be real and currently approved. List/search can contain multiple native owners, so no synthetic single Session identity is invented or reused as an authorization token.

**No Session mutation inherited:** `send/steer/turn/todo_set/set_selection/goal/checkpoint/pause/resume/abort/archive/delete/background_subagents`, all external/brokered tools and unrelated worker mutations remain unreviewed. The static root-only `verify()` is unchanged; its mere presence in the manifest cannot authorize an actual Session.

### Focused source proof

- Native `SessionInspection` seeded with one parent, one same-root child and one *foreign-root* child, and genuine search index rows.
- An independent native SQLite `BEGIN IMMEDIATE` writer holds the Session WAL while a genuine `OxpServer` with the real P8.6 private recorder executes `children/list/search`. Returned results contain only Session rows in the requested approved root; the foreign Session ID, title and native directory are not leaked.
- Exactly three original private EventV2 admitted, irreversibly claimed and settled histories are verified; the native OXP invocation table receives **zero** rows.
- An independently approved foreign root is accessible only when explicitly targeted. Rootless scans under `approved-roots` are rejected before claim, with admitted/settled denial histories. Under `all-native`, rootless list is allowed without inventing a root.
- Unit-level pre-/post-CAS verifier evidence covers root and connector identity drift, parent Session directory drift, cursor/order/schema confusion, malformed and mutating envelopes, revocation and deliberate omission of the parent alias.

## P6 — Private original EventV2 header consumer

`packages/opencode/src/server/routes/instance/httpapi/handlers/ledger-original-event-headers.ts` adds a **source-only, unmounted** original EventV2 **header pagination primitive**, not a public HTTP or SSE endpoint:

- Caller explicitly provides a live, externally generation-pinned `OxpLedgerDomain` and **mandatory per-activity ACL callback**; merely holding a database service is not a principal grant. The callback is checked **before** the SQLite read and again before response egress.
- Reader proves the exact canonical physical private ledger + live Flock-scoped owner, then verifies pinned `ACTIVE` generation *inside the same query-only private WAL transaction* as EventV2 sequence retrieval.
- Only the original EventV2 `event.id`, `seq` and canonical durable `type` are selected for the requested OXP parent activity, using bounded `after` and `limit` arguments. The response maps recognized original admitted/progress/settled versions to typed headers and labels itself `proof: "private-event-v2-headers-only"`.
- No `event.data`, original MCP input, tool output, credential, execution arg, transcript or staged payload is read or echoed. This **is not** a global event-stream `Last-Event-ID` cursor, a replay subscription, or evidence that the original payload bytes were validated. The existing `OxpLedgerHttpInspection.detail` and exact EventV2 decoder remain authoritative for authorized original-content reads; unknown event types are refused, not silently dropped.
- Source-only tests include three phase headers across page boundaries, explicit ACL revocation after SQL/before egress, malformed cursors, retired generation, wrong/expired owner and unknown durable event type, all with native WAL locked.
- A new CROSS-LAYER real-dispatch test executes an actual `OxpServer.write` with the P8.6 **real candidate recorder** while native WAL is held. The same pinned independent owner exposes its original admitted/settled EventV2 header sequence and the matching authentic HTTP detail projection. The header JSON omits the file write's actual content.

## Non-negotiable limits before installed deployment

**No live code path was switched.** The installed `OxpActivityRecorder.node`, global activity HTTP routes, ACP/Desktop event fanout, global SSE `Last-Event-ID` semantics and native EventV2 publishers remain unchanged. The new consumer cannot legally be exposed without a separately authenticated activity-specific HTTP/ACP principal, complete original-history consumer routing to the SAME generation, durable live-event/replay handoff semantics, signed offline migration provenance, old-binary writer exclusion, trustworthy backup/rollback and the independent P7 native SQLite permit-holder remediation.

Do not create a one-sided read-only feature flag, silently fetch from native WAL on a private error, claim source-level tests verify installed behavior, replay an unknown external mutation, or manufacture missing original EventV2 payloads. The user has not authorized a production migration/restart/release.

## Final independent regression validation

The final runs were executed against the real Windows source checkout on disposable SQLite files. No test file is counted in more than one of these FIVE independent commands; individual focused reruns are SUBSETS and are not added to the totals.

| Working package | Regression command / scope | Verified result |
| --- | --- | --- |
| `packages/opencode` | `bun test test/oxp/oxp-isolated-ledger-real-dispatch-20261130.test.ts test/oxp/oxp-ledger-claim-authority-20261201.test.ts test/oxp/session.test.ts test/oxp/server.test.ts test/oxp/request.test.ts test/oxp/worker.test.ts --timeout 150000` | **128 passed, 1,621 assertions, 0 failed**, exit 0 |
| `packages/opencode` | `bun test test/server/oxp-ledger-original-event-headers-20261201.test.ts test/server/oxp-ledger-http-inspection-20261130.test.ts test/server/oxp-ledger-history-read-20261130.test.ts test/oxp/oxp-history-outage-dispatch-oracle-20261124.test.ts --timeout 150000` | **26 passed, 456 assertions, 0 failed**, exit 0 |
| `packages/core` | `bun test test/oxp-activity.test.ts test/oxp-ledger-call-adapter-20261130.test.ts test/oxp-ledger-owner-fence-20261129.test.ts test/oxp-ledger-private-domain-20261130.test.ts --timeout 120000` | **47 passed, 272 assertions, 0 failed**, exit 0 |
| `packages/core` | `bun test test/oxp-history-delete-atomic-20261124.test.ts test/oxp-history-delete-orphan-ownership-20261127.test.ts --timeout 120000` | **8 passed, 93 assertions, 0 failed**, exit 0 |
| `packages/opencode` | `bun test test/oxp/process.test.ts test/oxp/tool-transcript.test.ts --timeout 120000` | **49 passed, 261 assertions, 0 failed**, exit 0 |

**Combined: 258 DISTINCT passing tests, 2,703 assertions, ZERO failures.**

`packages/opencode: bun run typecheck`: **exit 0** (`tsgo --noEmit`) after adding `durableType` to enforce that an original EventV2 history definition actually has a durable version. It was not sufficient to rely on a type declaration with an optional `durable` field. The 2 P6 header tests and final 128-test dispatcher suite were rerun on this final implementation. The P8.8 standalone verifier had previously passed **20 tests, 310 assertions**, included in the 128-test suite; it must not be added again.

**Release gate remains CLOSED:** this validation does NOT exercise an installed private-ledger build, an HTTP/ACP/Desktop listener, a signed manifest, installed old-binary exclusion or actual production migration/rollback. All native Session and OXP data changed in the tests are disposable. No live database, native OXP runtime, installer, Git staging/commit/push or production credentials were touched.
