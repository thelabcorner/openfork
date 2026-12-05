# P8.7 — Single-Session real-read claim and egress authority (source-only)

**Date:** 2026-12-01. **Status:** SOURCE-ONLY, NOT INSTALLED, NOT a production migration/rollback/cutover.

## Connection to the original OXP failure

The installed original OXP connector still writes mandatory activity and original EventV2 admission/settlement to native Session SQLite. Heavy native Session WAL writers can therefore cause `OXP_HISTORY_UNAVAILABLE` before a tool dispatch; the backup connector is not the sought repair. P8.6 implemented a **real but only test-injected** private ledger recorder with durable admission, irreversible per-invocation CLAIM, original EventV2 and safe terminal ACK handling. P8.7 closes a different real dispatcher permission gap: the private-claim authority formerly refused `openfork_session` entirely, although some single-Session read operations have a durable, verifiable native Session owner.

## Code

- `packages/opencode/src/oxp/ledger-claim-authority.ts`: adds `openfork_session` to the **only** reviewed owner-aware `makeVerifier` path. Static root-only `verify()` STILL refuses Session operations. Each invocation decodes the real `OxpSession.Parameters` with excess-property rejection and enforces exact per-action fields. **Only seven** actions are allowed: `get`, `selection`, `messages`, `context`, `recall`, `read`, `todo_get`. Missing Session ID, missing `read.messageID`, search-mode recall without a query/tool, forbidden cross-action fields, and all Session writes are denied before the irreversible claim.
- For each of those seven actions, the verifier independently resolves the real native `SessionInspection` row through `OxpSupervision.resolve(sessionID, "session."+action, rootID)` and revalidates the actual `OxpAuthority` grant **both before and after the private-ledger CAS**. It pins `sessionID`, `parentID`, project ID, workspace ID, directory, immutable creation timestamp, connector, approved root and canonical root path. A new title can legitimately change; a different Session, Session parent, directory, project, root or connector cannot inherit the original irreversible claim. Rootless `all-native` native supervision remains a real explicit grant, never synthesized from a caller root.
- `packages/opencode/src/oxp/session.ts`: adds response-time `OxpAuthority.revalidate(..., "egress")` for **`get`, `selection`, `messages`, and `todo_get`**. The existing `context`, `recall`, `read`, and `children` response checks remain intact. Native SQLite read completion or a Tier-3 todo-control success is not an authorization token: a grant revoked while a read is underway must suppress sensitive content at egress. No native Session mutations were changed.

## Verified focused evidence

- `packages/opencode/test/oxp/oxp-ledger-claim-authority-20261201.test.ts`: new P8.7 unit cases exercise all seven exact schemas pre/post claim, deny 29 malformed/mutating/multi-owner cases before any Session-owner lookup, block forged roots and unknown Session IDs, and reject post-claim Session parent/ID/project/workspace/directory/creation/connector/canonical-root drift. Harmless title changes preserve the pin; explicit `all-native` rootless reads still use the real owner. **18 total policy tests, 268 assertions, zero failures** (includes earlier P8 policy cases).
- `packages/opencode/test/oxp/oxp-isolated-ledger-real-dispatch-20261130.test.ts`: the actual `OxpServer` with the genuine P8.6 source recorder, real native Session project/message/part rows and a held native `BEGIN IMMEDIATE` WAL writer successfully executes SIX original read leaves: get, selection, messages, context, recall and bounded original message source read. Each independently creates exactly one original private EventV2 admission, one irreversible claim and one original terminal settlement; **zero native OXP invocation writes**. Message content comes from a real native `MessageTable` and `PartTable`, not a fake response.
- Under the same held native writer, a forged **approved** root, nonexistent native Session and mutation/list/search/children attempts fail before their external callback/CLAIM. The denied original private invocation history is still durably settled. Under `sessionSupervision=all-native`, a rootless real native Session get succeeds and claims once.
- The native Session `todo_get` **Tier-3 control response is injected** in a disposable test, NOT a proof of real provider-specific todo persistence. A first read succeeds; on the second read the test's control returns private todo text but **revokes the Session supervision grant before returning**. The new native leaf egress revalidation refuses the reply; no private todo content escapes into the error result or original redacted EventV2 failure. Both reads consumed one irreversible private ledger claim and settled separately; native OXP remains empty. **Three focused real-dispatch tests, 66 assertions, zero failures.**

## Strictly excluded from this checkpoint

- `session.list`, `session.search`, `session.children`: they reveal MULTIPLE Session owners or child authorization/cursor semantics and must never be enabled using only a single Session row.
- Every native Session write/control action: `set_selection`, `steer`, `send`, `turn`, `todo_set`, `checkpoint`, `goal`, `pause`, `resume`, `abort`, `archive`, `unarchive`, `delete`, `background_subagents`. The native Session DB can still block independently of the private OXP ledger, and mutation result uncertainty requires separate review.
- Dynamic/brokered `capability`, `openai_files`, external network/MCP operations, and remaining worker mutations. No authorization inherited from these Session read proofs.
- Installed producer switching, all HTTP/ACP/Desktop original-history consumer routing, event fanout/migration/old-binary fencing, signed provenance, secure backup/rollback, the independent P7 native connection permit issue and actual installed OXP acceptance. **The original installed error remains unfixed.**

No production file/database was modified, no release or live integration was switched, and no Git staging/commit/push was performed.

## Final independent regression gate

All commands were executed against the shared Windows OpenFork checkout; each test file occurs in ONE suite below. Focused replays are covered by the full runs and are not counted twice.

| Workdir | Command / independent suite | Result |
| --- | --- | --- |
| `packages/opencode` | `bun test test/oxp/oxp-isolated-ledger-real-dispatch-20261130.test.ts test/oxp/oxp-ledger-claim-authority-20261201.test.ts test/oxp/session.test.ts test/oxp/server.test.ts test/oxp/request.test.ts test/oxp/worker.test.ts --timeout 150000` | **124 passed, 1,535 assertions, 0 failed** |
| `packages/opencode` | `bun test test/server/oxp-ledger-http-inspection-20261130.test.ts test/server/oxp-ledger-history-read-20261130.test.ts test/oxp/oxp-history-outage-dispatch-oracle-20261124.test.ts --timeout 150000` | **24 passed, 425 assertions, 0 failed** |
| `packages/core` | `bun test test/oxp-activity.test.ts test/oxp-ledger-call-adapter-20261130.test.ts test/oxp-ledger-owner-fence-20261129.test.ts test/oxp-ledger-private-domain-20261130.test.ts --timeout 150000` | **47 passed, 272 assertions, 0 failed** |
| `packages/core` | `bun test test/oxp-history-delete-atomic-20261124.test.ts test/oxp-history-delete-orphan-ownership-20261127.test.ts --timeout 120000` | **8 passed, 93 assertions, 0 failed** |
| `packages/opencode` | `bun test test/oxp/process.test.ts test/oxp/tool-transcript.test.ts --timeout 120000` | **49 passed, 261 assertions, 0 failed** |

**Combined: 252 distinct passing tests, 2,586 assertions, zero failures.**

`packages/opencode: bun run typecheck` completed with **exit code 0** (`tsgo --noEmit`) after fixing one **test-only** Promise return type mismatch (`revoke` expected `Promise<void>`, `config.setGrant` returns the new config). Focused tests were rerun, all passed; no type errors remain in P8.7.

Scoped `git diff --check` passed, and an independent whitespace/EOF scan covered the modified and untracked source, test and documentation files. No Core-wide independent typecheck is claimed.

**Important:** all source-only validation is on disposable ledgers. The installed native recorder is unchanged and continues to show native WAL contention. A safe coordinated production switch still requires complete producer/consumer routing, signed migration provenance, old-binary fencing, independent rollback and live OXP acceptance.
