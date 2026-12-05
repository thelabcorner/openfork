# OpenFork OXP permanent history — decision ledger (2026-11-25 UTC)

This is a verification ledger, NOT a release certificate or authorization to activate migrations. The canonical previous source audit is docs/architecture/oxp-history-p0-integrity-audit-20261124.md. All experiments listed here used disposable repository-local SQLite/WAL files, no installed database, app, or migration.

## Anchor and risk boundary

Original objective: preserve exact OXP admitted/settled history without duplicating phases or losing stored payloads, with correct concurrent writers, partial history reads and secure user-requested deletion. Invariants: (i) no confirmed durable event phase duplicates for one invocation, (ii) a foreign/deleted invocation cannot publish into another activity, (iii) parent + EventV2 data/refcount deletion is transactional, (iv) deletions cannot silently leave sensitive capture files; cleanup semantics must survive retries/crashes, (v) no false-green counts from tests that assert the current defect, (vi) share one physical WAL is not cross-host distributed ownership.

Safety gate: no installed runtime/database changes; no activating untracked 20261123 outbox migrations; no installer, restart, reset, stash, staging another worker's files. Broad TypeScript-Go runs have caused resource/compiler crashes; run isolated native tests sequentially, preserve status and exit codes.

## Evidence registry — observed, inferred, decision, separately

### P0-CAP-01: pre-delete enumeration races with SQL parent deletion
- Signature: capture.snapshot-before-delete / activity.begin-late / no-durable-reverse-map.
- OBSERVED: packages/opencode/test/server/oxp-delete-capture-race-20261124.test.ts (SHA256 19345E221DD31C6B75ACABF2A02CBF5A340B238C7F7EF1840FC962B34CAD6D5A): native bun test exit 1, 0 pass / 2 fail / 12 assertions; first branch makes a correct legacy gzip through the actual test-only writeTranscript API, injects a real OxpActivity.begin after the helper's invocation enumeration but before the real domain deletion, then confirms readTranscript of the late ID still returns captured-request/v1 after successful SQL deletion.
- EVIDENCE GRADE: REPRODUCED CONTROLLED INTERLEAVING, not independently reproduced concurrent OS-process race. A competing OS writer plus deterministic barrier is an unexecuted discriminator.
- CONFOUNDER / SCOPE: packages/opencode/src/oxp/tool-transcript.ts:325–328 marks writeTranscript deprecated and unreachable from contemporary production recorder. Repo rg under packages/opencode/src and packages/core/src found no runtime call sites. The late gzip writer is a legacy compatibility scenario, not demonstrated in current deployed producer. A legacy binary sharing the capture directory remains a hypothesis, not observed.
- H1: old writer still writes a legacy capture between list and SQL writer. H0: only the current ChunkDB event recorder runs, so no late gzip is produced. DISCRIMINATOR: two OS processes with exact barrier and genuine legacy write, plus verify real deployment supports the legacy writer.
- DECISION: PARK further duplicate synthetic races; prioritize a durable recovery design that also handles already-existing gzip files. Revisit H1 if multiversion shared-state compatibility is supported/observed.

### P0-CAP-02: postcommit cleanup failure makes retries unable to find legacy filenames
- Signature: database-cascade-commit / unlink-fails-or-crashes / invocation-ID-loss.
- OBSERVED: same stronger 20261124 test (second case) produces a valid gzip before deleting the activity, injects a failing filesystem cleanup after a successful SQL delete, then repeats deletion. Parent gone; retry returns deleted:false and cannot enumerate the old invocation; readTranscript still returns the legacy captured request. Native outcome 0 pass / 2 fail, 12 asserts across both cases.
- INDEPENDENT DUPLICATE CONTROL: packages/opencode/test/server/oxp-delete-capture-retry-oracle-20261125.test.ts (SHA256 8B50EAEE05CAE72DA6A41675424C58803755E18DD1339F24FBE8C97BAD57EFFA) also reproduces the same mechanism with a hand-written filename; lower-fidelity fixture, do not count as a second novel mechanism. Do not keep rerunning two equivalent branches except deliberate replication.
- EVIDENCE GRADE: REPRODUCED under injected postcommit filesystem error, NOT a real child-process kill. The cause (loss of invocation mapping after cascade) is clear in src/server/routes/instance/httpapi/handlers/global.ts: collect before delete, then only deleteCaptured for precommitted ID pages; no durable recovery manifest.
- H1: a durable same-transaction cleanup intent would preserve IDs after parent cascade. H0: no such intent, so retry is insufficient. Primary metric: owned legacy .request.json.gz file existence after retry.
- DECISION: REFINE durable recovery intent; never claim complete privacy-preserving deletion based solely on SQL atomicity and best-effort unlink.

### P0-CORE-01: native atomic Core history delete and live same-file phase identity
- OBSERVED: Core EventV2 removeWithDomain joins the parent and EventSequence, EventTable and staged payload refs in one BEGIN IMMEDIATE transaction. packages/core/test/oxp-history-delete-atomic-20261124.test.ts 2 pass / 18 assertions (including injected DELETE trigger, two parent domains and refcounts). Existing OxpActivity 21/21 and EventV2 removal tests pass.
- OBSERVED: live two-OS-process same-WAL identity and delete/settle races: packages/core/test/oxp-history-live-multiprocess-20261124.test.ts 2 pass / 36 assertions across 8 races. SHA256 deterministic phase IDs shared by live producer and backfill; no projector graph needed for owner checks.
- CAVEAT: old random-ID events remain outside deterministic ID uniqueness, separate host DBs are not fenced. A previously proved foreign-aggregate backfill case remains RED. No current installed-runtime verification.
- DECISION: KEEP Core invariants and do not broaden scope for this capture-specific gate.

### P0-HTTP-01: coordinator pagination and postcommit result contract
- OBSERVED: packages/opencode/test/server/oxp-delete-capture-order-20261124.test.ts (SHA256 DEEC4D45E52B900AB72B856519463C1E7247864E0D5DDDB73E66EF8C554EF17F): 6 pass / 14 assertions; fake-sourced pages and effects confirm 201 entries, rollback does not unlink, malformed/oversize enumeration refuses before deletion, postcommit failure returns captureCleanup:failed. These are UNIT behavioral checks, not real writer races or crash tests.
- MECHANISM: pre-delete pagination caps manifest at 10,000 IDs and calls the heavyweight inspection pathway that joins links, adding work. This is bounded but also refuses legitimate deletion over cap and does not make the snapshot atomic. The generated SDK files are concurrently owned; no direct edits to those files in this workstream.
- DECISION: Preserve explicit error reporting, but HOLD production release pending a durable intent/ID index and exact API parity.

### P0-READ-01 and P0-LEGACY-01 retained release gates
- OBSERVED (earlier native RED): packages/opencode/test/server/oxp-partial-pointer-acceptance-20261124.test.ts valid admitted pointer + 4,097 unrelated settlements can exceed global missing-phase scan cap, rendering valid request unreadable.
- OBSERVED (earlier native RED): packages/core/test/oxp-history-backfill-foreign-aggregate-20261124.test.ts old random-ID admission under foreign activity plus backfill admitted phase creates two historical admissions for same invocation.
- INFERRED: need global per-invocation/phase historical index plus pointer-only replay/quarantine, not an unbounded scan or user-visible invented history.
- DECISION: neither fixed by capture cleanup work.

## SHA256 source snapshot (read-only hash; not a commit)

- packages/core/src/event.ts A269EE539816BC67A163EB471E8244608C11DC701143344EEFDBF5C15746730A
- packages/core/src/oxp-activity/activity.ts 6C7C6F56B1D59A2FD631D37E2FF415C33E6EFED9C927E20B36464E32AB5E829A
- packages/core/src/oxp-activity/history-recorder.ts 2F2B5535688B48DA636D9FB0723199204D797D6B40102860098BA31BEA384083
- packages/core/src/oxp-activity/history-event-id.ts 89C53DC9FB41ACF17896D76173F9755F9DD505ACF8E4589D22FEF22CD2A6C50E
- packages/opencode/src/server/routes/instance/httpapi/handlers/global.ts 27FC1683293F924ED22F6EC05C43D25271047DCF69DA090C526A799056AF8A26

## Independent work allocation and hypothesis firewall

OXP batch grp_defef74d7ffeLNmOcbGDDMHj7i launched distinct READ-ONLY roles: baseline/source hash ledger, Proposer A durable same-transaction deletion intent, Proposer B filesystem reverse-ID alternative, adversarial scorer, and independent native verifier. No proposer may change frozen tests or schema; the adversarial reviewer independently returned NEEDS_BOUNDED_TEST for true competing OS process and noticed an earlier lower-fidelity 20261125 fixture. Test author and evaluator are separate. Record each worker result only after checking its own raw artifacts; agent agreement without independent execution is not a verification grade.

## Current checkpoint

Research disposition: REFINE. Trigger to VERIFY: A and B first independent mechanism submissions, plus verifier's raw exits and immutable file hashes. Avoid repeating existing injected-failure oracles merely to increase test counts.
Risk/execution disposition: TEST within disposable WAL/temporary gzip only. New schema, persistent drainer, installed migration, existing user capture purge, and installer are NOT authorized by this checkpoint. On the real-data deletion risk, maintain the release gate CLOSED pending same-transaction cleanup intent and recoverable drain OR a source-backed proof that an alternative provides equivalent guarantees.

## Research delta: real child-process exit and native SQLite feasibility

### EXP-CAP-HARDEXIT-20261125-v1 (REPRODUCED failure; actual cross-process recovery)

Fixed test: packages/opencode/test/server/oxp-delete-capture-hard-exit-20261125.test.ts SHA256 FBAA2413F7F0A79BBAFFA84E86A9A34AB1B904F51794B58D446C998033D78EA6
Child script: packages/opencode/test/fixtures/oxp-delete-capture-kill-child.ts SHA256 DAA6A0D48920A650ABAA5D17264C458DA4E06AF00418A1CA506452E6C25D9DD9
- H1: SQL COMMIT before unlink with no durable ID manifest leaves valid legacy captured gzip forever after a fresh-process deletion retry. H0: retry can infer deleted invocation filenames from persistent state.
- Predeclared primary metric: valid targeted legacy readTranscript returns undefined after a fresh process retries delete. Secondary controls: child abrupt exit code 83; parent and invocation SQL rows absent on restart; target previously readable.
- Native command: from packages/opencode, bun test test/server/oxp-delete-capture-hard-exit-20261125.test.ts --timeout 120000.
- Actual: exit 1, 0 pass / 1 fail / 9 expect calls. The child exited exactly 83 after Core committed, a fresh process opened the same disposable WAL, both parent and invocation were absent, delete retry returned deleted:false, and readTranscript still yielded captured-request/v1. The failure is the intended primary assertion.
- Claim grade: REPRODUCED process-exit/reopen failure, NOT simulated power loss or real production incidence. No installed databases or capture directories touched.
- Research decision: CONCLUDE this specific missing-manifest mechanism is established; stop duplicate injected-rejection repetitions. Execution: TEST of repair only in isolated state, AWAIT_AUTHORIZATION for new persistent migration/served drainer.

### EXP-CAP-MANIFEST-POC-20261125-v1 (INTERNALLY SUPPORTED feasibility; ignored scratch)

Scratch test: packages/opencode/node_modules/.cache/openfork-performance/oxp-capture-manifest-poc.test.ts SHA256 3E6D523900FF18CEAFCBA13202EFC111ADDE65E51D87CEAFFF09C26266B88B59
Child: packages/opencode/node_modules/.cache/openfork-performance/oxp-capture-manifest-commit-child.ts SHA256 E3A71954187B3D22DCCD01966C744D9536DACF944884E7F8F371BD61EB6F0079
- H1: an invocation-ID manifest written in the same BEGIN IMMEDIATE as parent deletion, without FK to rows being removed, survives process exit and enables idempotent cleanup of an invocation committed after an old external listing. H0: FK CASCADE/RESTRICT or pre-delete-only snapshot provides equivalent recovery.
- Native bun:sqlite command: from packages/opencode, bun test ./node_modules/.cache/openfork-performance/oxp-capture-manifest-poc.test.ts --timeout 120000.
- Actual: exit 0, 3 pass / 0 fail / 21 assertions. After a separate child committed and exited 83, manifest contained both original and late IDs; parent/invocation absent; PRAGMA foreign_key_check empty; drainer removed exactly those two capture files, retained unrelated file, second drain did nothing. FK-CASCADE negative control removed manifest intent; FK-RESTRICT negative control prevented parent delete; transaction rollback left parent and no intent.
- Grade: INTERNALLY SUPPORTED STORAGE FEASIBILITY. These are custom SQLite tables in ignored scratch, NOT Core/Drizzle schema integration, outbox interoperation, startup drainer, real host arbitration, power-loss durability, or a release-ready migration.
- Source/ownership implication: existing dormant oxp_history_outbox references parent/invocation ON DELETE RESTRICT and is S1-owned. A separate capture cleanup manifest cannot inherit those FKs or be inserted into that history outbox without changing deletion semantics.
- Research decision: VERIFY the proposed design with adversarial inspection and a Core-owned same-writer transaction holdout before activating. Execution: TEST only. No activation/installer.

### Independent evaluation boundary

- Adversarial reviewer returned NEEDS_BOUNDED_TEST on the prior controlled interleaving; no real OS concurrency was executed for that late-gzip case. A true two-writer barrier is required if mixed-version shared-state legacy capture is an applicable deployment scenario.
- Independent verifier scored the fixed order test 6 pass/14 assertions (raw exit 0) and the lower-fidelity controlled race 0 pass/1 fail/6 assertions (raw exit 1) with matching before/after SHA256. Its Core atomic test was NOT executed in that generation; no false claim of independent verification.
- Baseline analyst returned source-level DONE, no test execution. Proposer A returned READY_WITH_RESIDUAL_RISK (read-only; durable no-FK intent, bounded drainer, FK/outbox conflict). Proposer B was interrupted by an OXP tool failure and has NO final executed verdict; source-only reasoning indicates legacy capture names contain invocation ID only and a global directory purge would delete unrelated files.
- This checkpoint does NOT convert agent agreement into empirical evidence. The SQLITE proof and actual process-exit observation are the stronger causal evidence; independent Core and prototype review remain distinct tasks.
