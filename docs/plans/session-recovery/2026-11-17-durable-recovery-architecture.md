# OpenFork: Durable Session Recovery and Transcript Proof

Status: implementation in progress; NOT approved for deployment
Incident: ANVIL `ses_e1ca17767ffe9yG7ZVXr5IpIvr`
Date: 2026-11-17

## Confirmed evidence

- The active user-facing error is HTTP `400 Bad Request` from `session.resume`, which converts the detailed error thrown by `requireResumeReady` into an empty `HttpApiError.BadRequest`. It is **not evidence** of an upstream model-provider 400.
- `openfork.log` (2026-11-17 19:53–19:57 UTC) reports `too many V1 messages in interrupted generation`, followed by `Dead Session transcript cannot be proven sealed; execution remains fenced` and `Resume has not started execution`.
- The authoritative V1 database for this session is `~/.local/share/openfork/openfork.db`, **not** `openfork-main.db`. Generation 4 is held by a departed execution runtime; a later recovery owner is recorded. The session is paused, and the final `continue` input remains durable.
- Read-only query of the interrupted generation: **1,189** V1 messages, **1,133** assistants (1,132 completed, 1 unfinished), **56** users, with **0** records lacking a V1 role. A subsequent Bun/Effect read-only schema audit decoded **all 1,133 assistants** against the production V1 Assistant schema without errors (0 invalid roles, 0 invalid assistant records); this was not a recovery or mutation attempt. The hard ceiling was 512 **total rows** rather than unfinished steps.
- The screenshot's lifetime token total and 77% context display are not an explanation for this HTTP failure. Session model selection returned `xai/grok-build-0.1` while the screenshot's historical usage panel mentions Muse Spark; selection/usage needs a separate audit, not attribution as this failure's cause.
- Preserve unrelated live Sessions. An OpenFork process still owns work elsewhere.

## Root fault

`SessionRecoveryTurn.sealInterruptedGeneration` uses the durable owner's acquisition timestamp to bound a scan of all V1 message JSON. The previous `MAX_GENERATION_MESSAGES_TO_REPAIR = 512` check counted completed messages and user inputs as recovery liabilities. A legitimate long-running execution generation crosses this threshold naturally.

The real failure chain:

1. Execution runtime terminated while its exact Session generation remained recorded.
2. New process proved prior owner death and claimed generation-specific recovery.
3. Transcript settlement aborted before inspecting all candidates because the raw candidate count exceeded 512.
4. `SessionContainment` and `SessionRecovery` correctly refused to release ownership without proof.
5. `requireResumeReady` rejected the wake, while the HTTP layer collapsed the detail into `BadRequest`.
6. Repeating Resume cannot fix a deterministic verification failure.

The fence itself is essential. **Never clear the owner_id, recovery_owner_id, or interrupt state manually to unblock the Session.** Never assume a provider or tool effect was rolled back.

## Authority boundaries (do not conflate)

1. **Execution ownership:** exact `session_id, owner_id, generation, recovery_owner_id` and runtime-incarnation death proof. Only an authorized owner+generation CAS may release it.
2. **Logical assistant state:** an assistant can span several provider steps, and a generation can span hundreds of assistants. Only unfinished steps require settlement. A completed assistant is not an abandoned execution.
3. **External-effect state:** pending/running ToolParts and current overlays have independent uncertainty. A provider stream is not proof that subprocesses, file edits, or network effects have ceased.
4. **Transcript projection:** canonical events, V1 rows, current/V2 rows, and OPCL/ChunkDB can have different representations. Missing/corrupt projection state must remain unknown.
5. **Human intent:** Pause/Resume changes a durable gate; the queued input is preserved. Resume must not duplicate or silently replay a failed tool or invent a new user prompt.

## Landed source work (requires deployment verification)

### Phase A: correct lifecycle semantics

- Use a bounded keyset scan to inspect uncertified V1 records and open assistants.
- Maintain the 512 cap on **unfinished** assistant steps, not all completed history.
- Validate every legacy candidate before any new settlement events. Ambiguous/corrupt rows retain the fence.
- Producer-written `message.recovery_state`: `user`, `assistant_open`, `assistant_closed`; historical rows are NULL (unknown). This scalar is written by the canonical MessageUpdated projector, not inferred from silence.
- Partial index on `(session_id,time_created,id)` restricted to NULL/open rows. Tested EXPLAIN uses the intended index; completed history does not dominate recovery reads.
- A second partial index on `(session_id,time_updated,id)` detects older unfinished V1 assistants modified after the lease began. Such messages are ambiguous without exact generation lineage: fail closed rather than silently releasing a ghost assistant. Read-only ANVIL evidence shows zero such older-open updated messages.
- Restartable, opt-in historical lifecycle backfill, bounded to 128 rowids and 1 MiB decoded content per row, with exact source-JSON CAS. Opaque source is resolved only if verifiable; unprovable rows stay NULL. A backfill cursor is progress metadata, **not** a negative proof.
- Resume maps blocked ownership to typed HTTP 409 `ConflictError` codes (`SESSION_RECOVERY_UNCONTAINED`, `SESSION_RECOVERY_RACE`, `SESSION_RECOVERY_OWNED_ELSEWHERE`, plus generic fallback) rather than an empty 400. The app's central resume helper parses the structured error and surfaces a specific, pause-safe message.

### Phase B: explicit generation provenance (in progress; positive proof implemented)

**Implemented (B1):** V1 MessageUpdated now has an optional exact execution envelope
(`ownerID`, `generation`) emitted by the production assistant-start paths. The
EventV2 projector verifies the currently held owner+generation and records a
`session_v1_generation_step` row with the assistant ID, start event sequence,
optional finish event sequence, and terminal state in the same transaction as
the authoritative message update. It rejects mismatched/stale ownership and
rolls the source event back. Canonical assistant completions update the
previously recorded step; an untagged historical step never acquires a
manufactured generation identity.

**Implemented (B1+):** automatic and explicit recovery now pass their exact
`RecoveryToken` into transcript settlement. A step created before the stored
acquisition clock may be sealed only if its ledger source links that exact
owner/generation, the claimant still owns the matching recovery fence, and the
message is still a valid unfinished assistant. A mismatched claim fails closed
before any message mutation. Absence of a ledger record provides **zero**
negative proof: original legacy indexed scans and tool-hazard gates remain.

**Implemented (B1 protocol barrier):** a separate
`session_execution_generation_protocol` row is inserted in the SAME
`BEGIN IMMEDIATE` transaction as generation acquisition. It records
`(session_id, generation, owner_id, writer_protocol, acquired_at)` with an
exact generation primary key. A legacy process can acquire a later generation,
but it cannot inherit the previous generation's protocol claim. For a live
protocol-v1 execution the canonical V1 MessageUpdated projector refuses any
new unfinished, non-summary assistant missing exact source provenance; updates
to an already-proven existing assistant remain legal. Stale completed-to-open
rewrites are rejected instead of regressing the canonical message and
contradicting its generation ledger.

**Still not certified (B2):** the per-generation marker is a *positive writer
version*, not yet an authoritative census of every producer/projector in a
mixed binary deployment. It must never enable negative proof from absence of a
step row. Specialized V1 producers, compaction promotion, older binaries, and
cross-process projector ownership still require complete lineage/coverage
verification before B2 can replace legacy scans.

A timestamp is still not an exact execution lineage certificate. Introduce a generation-scoped assistant-step ledger, with writer-owned identity and strictly monotonic settlement:

```
(session_id, generation, assistant_message_id) UNIQUE
owner_incarnation, start_event_seq, finished_event_seq NULL
state: started | completed | interrupted_unknown
projection_version
```

The execution runner now publishes the exact generation token at the three primary V1 assistant-start sites, and the projector settles the exact recorded step via canonical event projection. Further integration coverage must verify all remaining specialized assistant producer paths before treating any generation's ledger coverage as complete. Recover positive-provenance steps only from the claimed generation. Capture any assistant created before owner acquisition via a canonical transition event; do not silently reassign it by timestamp.

This ledger cannot be populated by guessing generation IDs for historical messages. Use the conservative legacy time-based fallback, and separately detect ambiguous pre-acquisition writes before releasing. Where source event lineage cannot prove scope, report an actionable `unverifiable` state and retain the fence.

Generation marker updates must be transactionally tied to source event projection; no window is permitted in which a row appears settled when its canonical event is uncommitted. An auxiliary table or scalar is only a reliable negative proof when its coverage is demonstrably complete for the exact generation.

### Phase C: resumable containment, observability, and bounded work

- Maintain exact claim ownership across every read and write. Re-read the exact token and hazards immediately before release; use CAS for the final transition.
- **Implemented final atomic containment:** `SessionExecutionOwner.completeRecovery` verifies the exact claimed owner/generation and queries both current unsettled overlays and legacy V1 indexed/fallback tool hazards inside the very same SQLite `BEGIN IMMEDIATE` transaction as its owner CAS. A late hazard returns `effect-unknown` without releasing the generation or its recovery-owner heartbeat; a subsequent verified settlement can complete the original claim. A focused regression test inserts an unsettled tool after the claim and proves both the denied release and the successful eventual exact CAS.
- A proof scan must never buffer entire histories. Use index seek pages, constrained memory and explicit yield points. Do not substitute an arbitrary wall-clock timeout for negative proof; an interrupted scan leaves the fence intact.
- Persist resumable proof progress only alongside a snapshot watermark and a revalidation contract; no cursor is authoritative by itself.
- Publish reason codes: `UNFINISHED_STEP_OVERFLOW`, `LEGACY_OPAQUE`, `MISSING_ACQUISITION`, `EFFECT_UNKNOWN`, `OWNER_STILL_LIVE`, `RECOVERY_RACE`, `PROJECTION_MISMATCH`. API and UI should distinguish retryable contention from operator-required resolution.
- Emit counters for certified/unknown/open scanned rows, read bytes, elapsed scan duration, generation, exact release result, and fallbacks used. Bound logs so history is not dumped.
- Keep long-running maintenance on the opt-in backfill connection, not the UI's request-critical writer/reader lanes.

## Required tests and acceptance

1. **Long generation:** 10,000+ completed assistants + one unfinished; recover the exact one; no completed-history decoding on producer-certified paths.
2. **Truly abnormal generation:** 513 unfinished assistants; no transcript mutation, no owner release.
3. **Legacy fallback:** 640+ historical NULL rows, mixed timestamps, tied keyset ordering, and one unfinished assistant; no skips.
4. **Corruption:** opaque/dangling OPCL ref, invalid V1 data, contradictory scalar, and a bad row after 512 good rows all retain authority fencing.
5. **Generation lineage:** assistant created before acquisition and updated afterward, clock skew, message timestamps equal to boundary, and continuous prompts in a single durable generation.
6. **External effects:** V1 pending ToolPart, current overlay, dead process with live external child, interrupted settlement, and repeated operator acknowledgement never falsely mark an effect as successful.
7. **Concurrency:** multiple app/ACP processes recover simultaneously; only exact winning recovery owner releases; fresh Session acquisition cannot overlap old effects.
8. **Crash injection:** process exits after each persistence boundary: event append, projector update, cursor advance, proof completion, and owner CAS.
9. **Database contention:** SQLITE_BUSY and slow WAL writer cannot result in unsafe release or UI-indefinite silent errors.
10. **API/UX:** Resume returns stable actionable 409 reason for containment blocks and succeeds when ownership truly recovers; no generic `BadRequest`.
11. **Migration:** fresh-schema and upgrade-schema parity; NULL legacy rows remain unknown; index planner uses the partial index; restart and reapply leave cursor and canonical rows consistent.
12. **Resource behavior:** memory and latency bounded by unresolved/unknown rows, not global history size. Record p50/p95 and DB bytes on a representative cold legacy dataset.

## ANVIL recovery runbook (not yet executed)

1. Preserve and export the exact Session metadata and queued input; record all native child sessions and current ANVIL git/worktree status.
2. Obtain a WAL-consistent backup **without saturating the active UI/OXP SQLite lanes**. A live Python `sqlite3.backup` attempt was stopped after OXP activity-recording `SQLITE_BUSY`/timeout incidents appeared during a multi-GiB copy. It had copied ~4.5 GB; the copy process was terminated, and the disposable DB+journal were removed. Causality is not proved, but the timing and impact prohibit reattempting the unthrottled full clone during active sessions. Schedule an isolated, resource-bounded backup after active writers quiesce, or use an OS/database snapshot method with measured contention. Never copy the bare live `.db` without its WAL-consistent snapshot protocol.
3. Deploy only a build whose migration upgrade, recovery proof, and API contract tests pass. Respect other active sessions; never blindly kill the common application runtime.
4. Let the patched runtime use canonical recovery and exact generation CAS. Confirm generation 4 is sealed/released, the Session remains paused until explicit resume, and unknown tool effects are reported rather than replayed.
5. Resume once. Confirm queued work is delivered exactly once and no duplicate GitHub Actions jobs or local heavy ANVIL computations were started. ANVIL's heavy CPU tests stay on manual-only GitHub Actions, per the project goal.
6. If containment stays blocked, inspect and report precise uncertainty, retain ownership fencing, and construct a supported operator path. Never directly mutate the ownership table.

## Verified source gates (2026-11-17)

- Latest core owner/recovery/ledger/migration suite: **54 pass, 0 fail, 181 assertions**. Independently, the real two-process SQLite owner/maintenance admission test passed (111 assertions) including the new per-generation protocol record. New exact final-CAS test proves late pending tool evidence fences recovery until settlement.
- Core typecheck (`tsgo --noEmit`), app typecheck (`tsgo -b`), and generated migration consistency (`bun script/migration.ts --check`): **passed**.
- Real V1 Prompt/LLM integration (`loop calls LLM and returns assistant message`): **passed**; asserts the assistant's exact generation, terminal event sequence, and its own writer-protocol acquisition record. This is not a fabricated event-only test.
- UI Resume helper tests: **5 pass**; server Resume policy tests: **3 pass**.
- The full `packages/opencode` typecheck still reports pre-existing/concurrent work errors unrelated to generation proof: confirmed `src/session/prompt.ts:3326` `agentGoalInstruction` Effect error/requirements incompatibility. A previous run also observed branded message IDs in `test/session/message-v2-six-session-residency.test.ts`, but the most recent run was terminated after an extended period and therefore is not an exhaustive current diagnostic. Neither may be silently cast away; isolate these with their respective owners before release.
- **Production-data sample migration rehearsal:** a read-only extraction of **1,352 actual ANVIL messages** into an ephemeral in-memory DB successfully executed all **8 generated SQL statements across 5 additive migrations**. All sampled messages retained their original created/updated ranges and NULL lifecycle, no ledger/protocol data was forged, and SQLite used the intended partial recovery index. This is a genuine historical-data compatibility check, not a completed full 5+ GB migration benchmark.
- A live full-database WAL-consistent backup attempt reported concurrent OXP SQLite contention, was canceled, and its ~4.5 GB temporary clone removed. Remaining temp clone directories: 0; the temporary audit scripts were also removed. Do not treat this stress attempt as a passed full-migration benchmark.
- **Additional live read-only tool-hazard census:** ANVIL currently has **5,201 V1 parts, zero version-0/unindexed V1 parts, and zero indexed pending/running V1 tools**. This supports the current indexed hazard path's expected boundedness for ANVIL specifically; it does not certify that a detached external process cannot write later.
- The shared OpenFork tree has numerous unrelated uncommitted edits. Do not stage, revert or commit the entire worktree.
- ANVIL itself is still paused on the installed runtime, and the target's generation has **not** been manually released. Source tests, even these extensive tests, are not proof of a live fix.

## Release gates / remaining work

- **Implemented and tested:** Phase A source; Phase B1 canonical generation-step evidence, generation-scoped writer-protocol marker and missing-origin enforcement, monotonic assistant lifecycle, final atomic tool-hazard/owner CAS; five generated migrations (producer state, backfill cursor, legacy updated-state probe, exact generation ledger, generation writer protocol); opt-in historical backfill; typed 409 and UI Resume messages. Tests now include 10,240 completed messages, pre-acquisition/updated ambiguity, clock-skewed positive provenance, stale recovery claims, rollback on invalid event provenance, two indexed EXPLAIN probes, fresh in-memory schema, and a legacy-schema upgrade rehearsal. Production V1 prompt/LLM execution test confirms the ledger receives a real generation and terminal event.
- **Not complete:** Phase B2 *generation-wide coverage certification* (absence of a provenance row is not authoritative); cross-process fault-injection for the new ledger; live multi-GiB database migration rehearsal and independent backup; full app/host build and controlled deployment. The UI structured error helper is tested, but full server-route e2e 409 propagation has not been executed.
- **Mixed-version rollout risk:** Old and new desktop, ACP, OXP and Bun server processes can coexist on one SQLite store. The writer-version admission barrier is now transactionally stamped per generation and enforces provenance in the upgraded projector. It is intentionally not a complete census of older publishers/projectors. Before marking a generation's lineage complete, verify actual writer and projector coverage and fail closed for any unsupported event source. Never promote ledger absence to safety in a rolling upgrade.
- **No claim of live repair:** the installed OpenFork runtime still uses its previous build, and ANVIL generation 4 remains fenced.
- Core package tests and typecheck were green in the current working tree. Broader `packages/opencode` typecheck is currently blocked by a separate `src/session/prompt.ts` Effect type incompatibility; isolate its baseline before treating full build readiness as achieved.
