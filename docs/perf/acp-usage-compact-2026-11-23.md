# ACP compact usage projection and exact cumulative cost

**Date:** 2026-11-23
**Lane:** acp-usage (native Swarm peer)
**Scope:** V1 ACP usage updates only. No local V1 API/hosted-provider migration,
no live DB/sidecar mutation, no installed Electron p95 claim.

## Trigger and call graph

Before this change every completed ACP prompt called
`sdk.session.messages({ sessionID, directory })` without a limit to obtain the
latest assistant and the session's cumulative cost:

- `packages/opencode/src/acp/service.ts` `makeUsageService` (SDK path)
- `packages/opencode/src/acp/usage.ts` `MessageLoader` (effect-layer path)

That is an unbounded V1 transcript read (messages plus Parts). Runtime-harness
baseline at 20k messages: ACP prompt 2.5–3.1 s, usage `session.messages`
1.75–2.07 s, usage update 1.77–2.12 s, one `messages` call per prompt.

## Ownership and implementation

**Semantic definition.** `session.cost` is the canonical V1 step-finish
producer aggregate. In the normal processor flow the step-finish Part and the
accumulated `assistant.info.cost` are written together, so the aggregate equals
`sum(assistant.info.cost)`; Part removal does not rewrite a message's cumulative
cost, message removal subtracts the full message cost, and import reconciles its
direct writes from the transcript. A synthetic Part-only cost edit with no
matching assistant-info update is outside the V1 producer contract.

1. **Producer aggregate (`session.cost`).** V1 `PartUpdated` step-finish parts
   update `SessionTable.cost` in the same writer transaction. Migration
   `20260510033149_session_usage` backfilled it from every assistant message
   cost. Two exactness defects were corrected:
   - `SessionV1.Event.Updated` no longer writes `cost`/`tokens_*`; a stale
     `Session.patch()` snapshot cannot clobber a concurrent step-finish.
   - `PartRemoved` no longer decrements cost (revert removes Parts without
     rewriting `assistant.info.cost`). A new producer-owned
     `session_message_usage` ledger records each message's applied cost,
     tokens, and step-Part state inside the same projector transaction. Positive
     `parts` means active step Parts; `-1` means it had Parts and all were
     removed; `0` means message-level legacy usage. `MessageRemoved` subtracts
     the ledger contribution. Pre-ledger history falls back to the current
     step-Part sum; when no step Parts exist it recomputes that one Session's
     aggregate from an explicit oracle (ledger > current step Parts > message
     values) instead of guess-subtracting an ambiguous message value.
   - CLI import writes `recovery_state`, per-message ledger rows, and reconciles
     the imported session aggregate from the imported transcript
     (`importedMessageUsage` / `importedUsageTotals`).
2. **Bounded latest assistant.** NEW
   `packages/core/src/session/usage-projection.ts` reads:
   - one `session` PK row (exact `cost`, `time_updated`);
   - the newest producer-certified assistant (`recovery_state =
     assistant_open|assistant_closed`) on the existing
     `(session_id, time_created, id)` index;
   - only when mixed/uncertified rows exist, newest-first metadata pages
     (`id`, `time_created`, `recovery_state IS NULL`, scalar `$.role`) above the
     certified anchor. Exactly one `message.data` row is decoded per candidate.
   - No Part row is read, no Part is hydrated, no message array is returned.
3. **Tier-1 route.** `GET /usage/session/:sessionID/usage` added to the existing
   global `UsageApi` group (`Authorization` only, no workspace routing, no
   `InstanceStore`, no `process.cwd()` fallback). `Usage.Service.sessionUsage`
   reads on the read-only connection and maps absence to 404.
4. **Both ACP adapters consume one owner.** `acp/usage.ts` now exposes
   `make({ projection, contextLimit })`; `acp/service.ts` creates one usage
   service per ACP connection (not per prompt) and consumes the compact route
   through a hand-written SDK adapter (`packages/sdk/js/src/v2/client.ts`).
   `sdk.session.messages` is no longer reachable from the usage path.
5. **Revision-fenced context limit.** The directory snapshot now carries
   `Provider.Model.limit` (acp-directory lane). ACP resolves `size` from the same
   snapshot already loaded for the prompt (`snapshotContextLimit`) and passes
   the snapshot revision. Fallback provider lookup is cached only when an
   explicit revision is present, keyed by
   `(directory, provider, model, revision)`, bounded at 64 entries.

## Evidence

### Runtime harness (real ACP service + generated SDK + real isolated HTTP server + disposable DB)

Command from `packages/opencode`:

```
bun script/bench-runtime-latency.ts --sessions 1 --history 5000,20000 \
  --requests 1 --acp-requests 3 --skip-component --skip-working \
  --max-acp-usage-messages-calls 0 \
  --out C:\...\node_modules\.cache\openfork-performance\acp-usage\report-final.json
```

Result: all gates pass, including `acp.usage.maxMessagesCallsPerPrompt=0`,
`acp.usage.maxProvidersCallsPerPrompt=0`, `acp.usage.updates=3`.

| Scenario | Prompt p50 ms (3 requests) | Usage update ms | messages calls | providers calls |
|---|---|---|---|---|
| 1×5k | 662.9 / 307.3 / 296.6 | 5.7 / 7.2 / 5.4 | 0/0/0 | 0/0/0 |
| 1×20k | 1322.7 / 693.5 / 614.3 | 8.2 / 9.3 / 5.5 | 0/0/0 | 0/0/0 |

Baseline from runtime-harness: 20k prompt 2.5–3.1 s, usage history hydration
1.75–2.07 s, usage update 1.77–2.12 s. `loadSession` still performs one explicit
full-transcript replay (content genuinely requested) and was reset before the
prompt measurements.

### Direct projection microbenchmark

`packages/core/script/bench-session-usage-projection.ts`, 40 rounds, isolated
disposable DB, no HTTP/ACP overhead:

| Scenario | p50 ms | p95 ms | max ms |
|---|---|---|---|
| certified 5k (2.5k assistants) | 1.54 | 2.31 | 4.91 |
| certified 20k (10k assistants) | 2.64 | 3.04 | 4.35 |
| certified no-assistant 20k | 4.57 | 7.32 | 9.32 |
| legacy NULL 5k | 21.40 | 26.65 | 30.24 |
| legacy NULL 20k | 119.14 | 135.17 | 148.39 |

The legacy NULL path is scalar `$.role` metadata only (no Parts); it disappears
as `SessionV1RecoveryProjection` certifies rows. No-assistant certified 20k is
bounded by an integer `recovery_state` scan and cannot hydrate message Parts.

## Tests

- `packages/core/test/session-usage-projection.test.ts` (22 tests):
  exact producer cost vs `sum(assistant.info.cost)`; step cost edit and type
  change; Part removal; Message removal; legacy cost-only removal; removal
  clamp; remove/re-add no duplication; A: message cost 10 + Parts 7 + B 5 →
  remove A leaves 5; B: all step tokens 10+20 removed then MessageRemoved stays
  0; C: non-step Parts do not suppress message-token fallback; D: cost/token-only
  MessageUpdated reconciliation; E: late unchanged MessageUpdated cannot re-add
  removed tokens; F: message-level ledger plus a new step Part adds exactly the
  new contribution; G: aggregate drift is not silently claimed exact; H/I:
  uncertified message-only removal reconciles for S=0 and S=5 without negative
  tokens; J: uncertified removal preserves certified surviving ledgers;
  compaction; multi-model; OPCL skip parity; stale `Session.Updated` clobber;
  mixed certified/NULL newest assistant; malformed Part never consulted.
- `packages/core/test/session-usage-ledger-migration.test.ts`: DDL-only upgrade
  with malformed historical Message/Part JSON, and zero eager backfill rows.
- `packages/opencode/test/acp/usage.test.ts` (9 tests): compact projection maps
  to the exact ACP shape; zero `session.messages` access (hard-failing fake);
  exact cumulative cost; snapshot-limit precedence and fallback; revision-only
  caching; missing/failed projection skip.
- `packages/opencode/test/usage/usage.test.ts`: real Usage service + DB compact
  read (no Part access).
- `packages/opencode/test/server/httpapi-tier0-ownership.test.ts`: route
  200/404, schema shape, zero `InstanceStore` loads.
- `packages/opencode/test/cli/import.test.ts`: import aggregate + per-message
  ledger contribution reconciliation.
- Existing `session-shell-callid-lookup`, `session-v1-part-writer-usage`,
  `session-projector`, ACP service/directory suites pass unchanged.

### Old-database migration (no foreground history scan)

`20261123172353_session_message_usage_ledger` is DDL-only: create the tiny
ledger table + index. It never scans Messages/Parts and cannot fail on
malformed/OPCL payloads. Ledger rows are created lazily for the touched message
(the first PartUpdated/MessageUpdated/removal), bounded to that message's Parts.
CLI import writes them directly.

`packages/core/script/bench-usage-ledger-upgrade.ts` measures a reapply of that
migration on disposable DBs with 1×5k / 1×20k / 1×100k / 6×20k legacy
Messages+Parts (control open vs drop-ledger+journal then reopen):

| scenario | control open | upgrade open | delta |
|---|---|---|---|
| 1×5k | 108.14 ms | 103.95 ms | -4.19 ms |
| 1×20k | 104.03 ms | 97.88 ms | -6.15 ms |
| 1×100k | 105.94 ms | 107.36 ms | +1.42 ms |
| 6×20k (120k rows) | 92.82 ms | 107.58 ms | +14.77 ms |

No row-proportional cost or foreground Part decode was observed. Ledger rows
are lazily initialized for the touched message; direct CLI import writes them.
Malformed/opaque historical JSON cannot break the migration (it never reads it);
the upgrade test proves this, and lazy part decoding is fail-soft for unresolved
OPCL refs.

Commands run:

```
cd packages/core && bun test test/session-usage-projection.test.ts \
  test/session-usage-ledger-migration.test.ts \
  test/session-v1-part-writer-usage.test.ts test/session-shell-callid-lookup.test.ts \
  test/session-projector.test.ts
cd packages/opencode && bun test test/acp/usage.test.ts test/acp/service-session.test.ts \
  test/acp/directory.test.ts test/acp/directory-metadata.test.ts \
  test/cli/import.test.ts test/server/httpapi-tier0-ownership.test.ts
cd packages/core && bun script/migration.ts --check   # 0 schema drift
cd packages/core && bun run typecheck                  # 0 errors
cd packages/sdk/js && bun run typecheck                # 0 errors
git diff --check                                       # exit 0
```

`packages/opencode` typecheck still has only the pre-existing
`src/session/prompt.ts:3326 TS2719`, `seek-bzip` declarations and wasm
declaration errors; no changed file contributes an error.

## Residuals / release gates

- **Installed Electron p95 unavailable.** All numbers are isolated Bun/loopback,
  not the installed app or live sidecar.
- **Legacy NULL rows** (pre-`recovery_state` history/import before this change)
  use the scalar metadata fallback until certification/backfill; 20k measured at
  ~119 ms p50. Never reads Parts.
- **Uncertified pre-ledger message-only removal** (no ledger, no current step
  Parts) is information-theoretically ambiguous. It does not guess-subtract;
  it recomputes that one Session from the explicit oracle (ledger > current step
  Parts > message-level values). Older aggregate drift that predates this
  feature remains outside the exactness claim; no live DB rewrite/backfill.
  H/I/J tests prove S=0, S=5, and mixed-survivor behavior without negative
  tokens.
- **Special-agent/current-only sessions:** the endpoint reads the canonical V1
  `message` table. ACP sessions are normal V1 sessions; special-agent transcript
  ordering is not claimed.
- **Fork of a cost-only legacy assistant:** fork clones Messages/Parts; a source
  assistant with cost but no step-finish Part contributes no child aggregate.
  Scope the exactness claim to non-forked legacy histories until the fork owner
  reconciles.
- **Part edit/type-change without a matching assistant-info update:** the normal
  V1 processor writes the step-finish Part and the accumulated
  `assistant.info.cost` together; the projector owns the step-finish aggregate.
  A synthetic Part-only cost edit can diverge from `sum(assistant.info.cost)`;
  tests exercise the real paired producer update.
- **Historical aggregate drift:** pre-fix sessions may already have lost cost
  from a stale `Session.Updated` race or from the old PartRemoved decrement.
  This lane repairs forward projection only; it does not rewrite a live DB. Any
  historical reconciliation is a separate maintenance/migration decision.
- **Generated SDK/OpenAPI regeneration** for `/usage/session/:sessionID/usage`
  remains a release-gate follow-up; the hand-written `OpencodeClient.sessionUsage`
  adapter is the interim first-party path.
- No claim that `SessionTable.cost` equals a billed provider ledger for
  edits/removals; it is the V1 producer cumulative-cost aggregate and now
  matches `sum(assistant.info.cost)` for the tested producer flows.

## Files

- `packages/core/src/session/usage-projection.ts` (new)
- `packages/core/src/session/usage-ledger.sql.ts` (new)
- `packages/core/src/database/migration/20261123172353_session_message_usage_ledger.ts` (new)
- `packages/core/src/session/projector.ts` (usage regions)
- `packages/core/script/bench-session-usage-projection.ts` (new)
- `packages/core/script/bench-usage-ledger-upgrade.ts` (new)
- `packages/core/test/session-usage-projection.test.ts` (new)
- `packages/core/test/session-usage-ledger-migration.test.ts` (new)
- `packages/opencode/src/usage/usage.ts`
- `packages/opencode/src/acp/usage.ts` (3A4275C2)
- `packages/opencode/src/acp/service.ts` (4ADD682E; directory-owner hunk preserved)
- `packages/opencode/src/cli/cmd/import.ts`
- `packages/opencode/src/server/routes/instance/httpapi/{groups,handlers}/usage.ts`
- `packages/sdk/js/src/v2/client.ts` (hand-written first-party adapter only)
- Tests listed above.
