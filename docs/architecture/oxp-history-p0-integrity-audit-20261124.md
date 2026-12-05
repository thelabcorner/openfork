# OpenFork OXP history integrity: P0 continuation audit (2026-11-24)

Status: **not production accepted**. This is a live-source, native-test audit of the working tree; it is not an installed-app certification or a claim that the OXP journal prototype is deployed.

## Scope and authority

- Repository: \`/webstormprojects/opencode\` (Windows developer checkout).
- Core owners: \`packages/core/src/event.ts\`, \`oxp-activity/{activity,projector,backfill,sql}.ts\`.
- Read surface: \`packages/opencode/src/server/routes/instance/httpapi/handlers/global.ts\`.
- The normal history recorder still uses \`EventV2.publish\` with fresh event IDs. \`publishWithAdmission\` is an opt-in atomic seam proven by tests, not an integrated production caller.
- \`OxpHistoryProjector.node\` is explicitly composed in test graphs; **served production graph registration remains unverified/missing**. Do not assume a green unit test activates the projector.
- All destructive/crash oracles below use disposable file-backed WAL or \`:memory:\`, never the installed database.

## Corrections implemented in this continuation

| Area | Source change | Native proof |
|---|---|---|
| Projector ownership | Same EventV2 writer transaction; invocation activity authoritative; foreign event rejected and rolled back | \`packages/opencode/test/oxp/oxp-history-pointer-identity-20261124.test.ts\` |
| Phase immutability | First durable admitted/settled seq wins; out-of-order opposite phase fills missing slot; duplicate divergent phase refused | Same suite, 6 pass / 22 expect |
| Legacy migration provenance | \`migrated_from\` derived from admitted event provenance, stamped with pointer inside the event transaction | Same suite; removed later separate backfill UPDATE |
| Detail without legacy projection | Tier-0 detail handler checks canonical invocation row if \`oxp_invocation_detail\` absent; reads exact history | \`test/server/oxp-invocation-history.test.ts\` focused test, 1 pass / 4 expect; Tier-0 null control passes |
| Backfill memory | PK keyset scan of at most 128 invocation/detail rows per page; migration limit enforced inside each page | \`packages/core/test/oxp-history-backfill-bounded-20261124.test.ts\`, 512 rows with limit=1 |
| Backfill verification | Exact \`(aggregate_id, seq)\` and phase-type checks, EventV2 rehydration before identity comparison, terminal settlement required, 128-row invocation pages | \`packages/core/test/oxp-history-backfill-verification-20261124.test.ts\` (5 cases; 300KiB staged data included) |
| Gzip source fidelity | Presence without readable transcript skips migration; request-only or outcome-only capture has explicit unavailable counterpart; never substitutes summary for unavailable gzip bytes | \`packages/core/test/oxp-history-backfill-gzip-source-20261124.test.ts\`, 4 pass / 15 expect |

Additional passing suites: \`test/oxp/oxp-atomic-seam-20261124.test.ts\` 12/12, and the OXP dispatcher outage oracle 3/3 (238 assertions), plus the full invocation history reader suite 32/32 before the new detail test was added. These prove those scoped contracts only.

## P0 RED gates: independently executable

### 1. Exact event exists, projector pointer absent, backfill publishes duplicate

\`packages/core/test/oxp-history-backfill-interrupted-20261124.test.ts\`:

- First runtime stores exact \`InvocationAdmitted\` without a projector pointer.
- Reopen the same disposable database with the projector; invoke legacy backfill.
- **Observed: two durable admitted events for the same invocation.** Expected: one, with pointer-only repair or an explicit fenced refusal before any publication.
- Any repair must have an authoritative \`(invocation_id, phase)\` index and durable cross-process admission ownership. A preflight aggregate scan without fencing is not sufficient.

### 2. Parent deletion commits before EventV2 removal

\`packages/core/test/oxp-history-delete-recovery-20261124.test.ts\`:

- \`OxpActivity.deleteHistory\` deletes parent/invocation/pointer rows in one transaction, then invokes \`events.remove(id)\` after COMMIT.
- Simulated crash after first commit; restart/retry sees parent missing and returns false.
- **Observed: one durable orphan event remains.** Expected: no orphan after crash/recovery.
- Required: shared atomic writer deletion including event sequence/payload refcount lifecycle, or durable tombstone intent and independently supervised retry/drainer. Do not simply delete any missing aggregate on an unauthorised retry.

### 3. Partial pointer + many unrelated same-parent settlements

\`packages/opencode/node_modules/.cache/openfork-performance/oxp-partial-pointer-cap-oracle.test.ts\`:

- Valid admitted pointer but no settled pointer; same activity has 4,097 unrelated settled events.
- The production read falls back to an activity-wide type scan and throws \`bounded candidate set\` instead of returning the known request.
- Need a per-invocation phase index or typed partial/gap semantics. Raising the aggregate cap or silently asserting settlement absence is not a proof of completeness.

### 4. Production graph, storage activation, and cross-host tool effects

- Projector is not registered across served host graphs. Register only after admission/pointer repair, old-writer barrier, and negative event/replay tests.
- Existing OXP history admission uses separate invocation and history writes, with a best-effort compensation retry. Atomic \`publishWithAdmission\` tests remain test-only.
- Two-WAL journal feasibility experiment is not production; cross-host exactly-once and filesystem rename durability were explicitly not claimed. Remote hosts need a true arbitration/fencing authority.
- Payload staging S1/S2 fence remains independently owned; no migration checksum rewrites or live activation without gates.

## Further correctness issues to audit

- Provenance fields \`request_provenance\`, \`outcome_provenance\`, \`migrated_from\`, and capture flags are stored but not fully exposed by the current detail API; inspect schema + app projection before changing the wire contract.
- The projector validates seq/aggregate but schema still lacks immutable pointer DB triggers or composite activity FK. Add a forward migration, not edits to historical migration checksums.
- In interrupted backfill, \`migrated_from\` is now atomic with admission, but settlement and source projection may still be incomplete. Verify and quarantine partial rows; never mark them complete solely because any pointer row exists.
- Concurrent process admission after pointer deletion can still duplicate external effects. A first-wins pointer CAS is not an execution arbitration lease.
- \`EventV2.remove\` also decrements staged payload reference counts; any atomic deletion redesign must preserve this same-transaction refcount effect.

## Execution and acceptance discipline

1. Keep all RED oracles in CI or an explicitly reviewed negative-test group; do not invert them to green without a real fix.
2. Demonstrate WAL process-restart and independent-process races, not merely one in-process Effect scheduler.
3. Require **exact** event identity/type/provenance and no duplicate external effects, not just matching invocation counts.
4. Validate 64KiB, 1MiB, 16MiB request/outcome content and staged/reference corruption/GC interactions.
5. Require controlled installed-runtime measurements and precise source/runtime version parity before performance claims.
6. Do not edit another peer's active staging/migration source or build an installer while P0 gates remain open.
7. Full Core/opencode typechecks can report unrelated concurrent fixture errors; state file/line provenance and rerun scoped native tests instead of rewriting unrelated work.

## Subsequent evidence: in-transaction guard, process races, and global identity gap

Backfill now calls EventV2.publish with an admit(seq, writer) predicate, executed inside the same BEGIN IMMEDIATE writer transaction as the event/sequence/projector. The guard checks bounded phase candidates for the current activity (including unversioned semantic type prefixes); it refuses >128 candidates or opaque/staged/unverifiable event identity rather than hydrating large payloads while holding SQLite's writer. This is scoped to publishers sharing one physical WAL, and is not global identity ownership.

Native GREEN:
- packages/core/test/oxp-history-backfill-interrupted-20261124.test.ts: 3 pass, 10 assertions, covering prior inline, 330KiB staged, and unversioned admission.
- packages/core/test/oxp-history-backfill-multiprocess-20261124.test.ts: 1 pass, 21 assertions; three distinct disposable SQLite/WAL races between two independent Bun OS processes each; exactly one admitted event and one settled event with matching pointers per race.
- Combined Core backfill fidelity, pagination, verification, and interrupted tests: 16 pass, 72 assertions.
- Full Core typecheck is blocked by three concurrent unrelated test/event-payload.test.ts fixture errors: missing deferred properties.

NEW P0 RED:
- packages/core/test/oxp-history-backfill-foreign-aggregate-20261124.test.ts: a pre-projector foreign event for invocation A published under activity B is invisible to the activity-A-scoped guard. Subsequent migration publishes another durable admission for the same invocation under A. Native failure: expected one global admitted event, received two. Without a globally indexed immutable invocation-phase claim, one-WAL per-activity arbitration is insufficient.
- Existing deleteHistory two-transaction crash orphan and partial-pointer >4096 unrelated settlements still remain unverified/RED. Production projector is not composed into served graph.

A dormant canonical identity structure ALREADY exists in packages/core/src/oxp-activity/sql.ts: OxpHistoryOutboxTable has unique (invocation_id,kind) and unique event_id. Its three 20261123 migration files are untracked and owned by the separate schema/S1 program; no runtime producer/drainer use of the table was found under packages/core/src or packages/opencode/src. Do not duplicate or seize schema ownership. To close P0, the schema owner must verify and enable global phase ownership with indexed historical reindex/quarantine, event identity/digest reconciliation, crash checkpoints, and cross-host arbitration when hosts do not share one WAL. Then integrate projector, pointer-only repair, bounded reader, and crash-safe deletion preserving staged payload refcounts. No live DB activation or installer before these gates.

## Reader and deletion RED controls refreshed

The independent partial-pointer oracle was promoted from ignored scratch to packages/opencode/test/server/oxp-partial-pointer-acceptance-20261124.test.ts. Under a disposable WAL with a correct admitted pointer plus 4,097 unrelated settled events, native acceptance expects the known request to remain readable. It is RED: the reader fails before returning the pointer-verified request because its aggregate-wide missing-phase candidate cap is exceeded. The existing reader suite intentionally supports discovering genuine settlement when a pointer is partial, so blindly skipping the missing-phase scan whenever operational status is running would violate a previously tested fidelity contract. Use a per-invocation indexed phase owner or a typed incomplete-history response, not a larger activity-global cap.

The existing packages/core/test/oxp-history-delete-recovery-20261124.test.ts remains RED after rerun: a simulated crash after the parent DELETE transaction and before EventV2.remove permanently strands one durable event. A successful fix must keep parent deletion, event sequence/event row removal, and staged event-payload reference decrement in one authoritative EventV2-owned transaction, or use an authorized durable tombstone with independently recoverable draining. The current API does not offer a callback to join OxpActivity deletion to EventV2.remove. Do not duplicate event lifecycle SQL in OxpActivity to bypass owner boundaries.

Quality snapshot: Git diff --check on tracked overlapping Core/OXP paths returned no whitespace errors; this does not inspect the newly created untracked files. The active changes and RED tests are intentionally left uncommitted and no production graph was activated.
