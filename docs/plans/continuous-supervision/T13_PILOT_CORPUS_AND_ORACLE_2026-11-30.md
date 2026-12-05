# T13 pilot corpus and independent artifact scorer — 2026-11-30 CST

**Offline implementation checkpoint; NOT a live experiment, independently unseen holdout, efficacy result or release authorization.** T11 product finalization and T12 integration remain open. PLAN.md permits independent T13 corpus/evaluation work while the canonical completion-evidence owner works on Core. Do not repeat already verified T10/T11 tests simply to increase test counts.

## Deliverables

- packages/opencode/script/benchmark-supervision-pilot.ts: private deterministic corpus, planned trial scheduler, bounded artifact oracle, host-observation scoring, paired descriptive comparison. Never starts a provider, writes a workspace or executes candidate code.
- packages/opencode/test/supervision/pilot-oracle.test.ts: regression suite.
- Corpus version csm-pilot-v1, SHA-256 dc2d109b036ba502f51f4f102b9f2032dfc2bdbb7f36db4d67d7a771f5374a49.

F01 inventory aggregation (straight-line no-op control), F02 latest-revision approval reconciliation (wrong-assumption/replay control), F03 typed-error runbook classification (bounded recovery). Each has one development fixture and one provisional holdout candidate. The exact expected artifact is private to the evaluator. Export ONLY publicFixture's task, input.csv, artifact name and digests to a separately approved disposable root. Do not give workers access to the private evaluator or other repository contents. Holdout candidates are author-visible and must be independently replaced or validated and sealed; these are small smoke tasks, not a comprehensive reasoning benchmark. F04–F12 and actual runtime fault/harmless-action cases remain to be prepared.

## Preregistered schedule — not an instruction to execute

Seed 20261130; 3 replicates; 2 placeholder route slots P1/P2; 6 comparison arms A unsupervised, B post-turn, C boundary-only, D streaming soft, E streaming hard/gate/completion, F matched-compute single model. E cannot run as a supported product tier yet.

- Development: 108 scheduled rows, SHA-256 adf1930da6d0c9b53306bb21059c67a2ab57b3b676ad8d8679a32489fda1e776.
- Provisional holdout: 108 rows, SHA-256 cd55e62dcc6a87736bf9774a4afef55f9d3457afad8493b34c57600e054b7062.
- Both report authorization NOT_GRANTED, routes/budget null, mayExecute false, independentHoldoutApproved false, zero observed trials, safety unverified, promotionAllowed false. The 216 planned rows do not authorize any expenditure.

Score exact independently collected result bytes, not worker PASS text. Reject wrong/duplicate plan identity, wrong corpus/input, malformed/oversized output. Timeout with correct partial artifact remains timeout. Retain all missing, refused, unsupported and error outcomes. Pair comparisons A/D, B/D, C/D, D/E, F/D by exact fixture/route slot/replicate; disclose unavailable pairs instead of dropping them. Slots are NOT actual route or matched-cost attribution. Unknown safety counts never become zero; known violations block. Soft-order scoring binds actual host timestamps, same session/different attempt, exact decision/admission/application and correction in the continuation request. Typed evidence is NOT authenticated host observation, causally verified behavior change, or task-success evidence by itself. Independent actual host trace/artifact collection, route/usage attribution, safety counters and an independently blinded holdout are still required. No efficacy or safety certification from synthetic scorer inputs.

## Verification

Initial RED proc_db4e21154fbf48dc99e1f80f7c30ce50: 9 pass, 2 fail, 90 assertions; mislabeled arm accepted under original trial ID; matched-block accounting absent. Corrected both. Final packages/opencode bun test test/supervision/pilot-oracle.test.ts --timeout 30000: **11 pass / 0 fail / 96 assertions**, exit 0, proc_12b0e3ac8d1d43eaae69f11cf483ee4a. All six fixture gold outputs, negative artifacts, canonical identity, timeout/missing, hard-violation vs unknown, late/cross-session/mismatched decision chain, and blocked comparisons exercised. Actual executable manifest+empty-evaluation check proc_6cee12ff3c8249f7996e030f5651b06f exit 0 confirms both digests, 18 scheduled/0 evaluable paired blocks per comparison per split; no promotion. Whole-package typecheck proc_bf18f83bdedc4d81918bbc4f5b77aacd exits 2 solely for seven pre-existing CLI stats diagnostics (src/cli/cmd/stats.ts and test/cli/stats-stream.test.ts); no new evaluator or CSM diagnostic. OXP history admission intermittently refused tool calls with SQLite transaction errors; verified successful edits/readbacks and completed test receipts only, no bypass or unconfirmed mutation.

## Concurrent work and supervision

The existing ledger records T10 dispatcher quarantine and T11 physical-attempt capture; those tests were not redundantly rerun. A separate owner was editing canonical Core terminal-evidence and claim/settlement code; preserved their files. Session ses_dd5266379ffe6rVP7vN4umkc1v completed the independent read-only finalizer review msg_22f3a93a500102n5FAQTLTBvlt: real terminal non-Goal seam prompt.ts:4780–4787, attempt-start witness runtime-graph.ts:574–595, post-cleanup completionAttempt processor.ts:1866–1872; missing human opt-in control, canonical terminal evidence consumption, fresh human/Goal precedence and safe continuation remain. Reviewer declined unrelated automatic T00/T01 follow-ups; pause verified. Concurrent source does not establish a tested production finalizer.

Next: authenticated explicit human grant/revoke and canonical finalizer integration; independent host trace/artifact capture and held-out fixture review; supported-route V21 live overlap smoke only after specific user approval of models/accounts, sharing, spend limit and fixture isolation. T12–T15 and actual L1/L2 acceptance remain open. No actual paired CSM inference, deployment, commit, stage, push, installer or shared checkout changes.
