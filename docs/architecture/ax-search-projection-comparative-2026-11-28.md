# AX recovery continuation: bounded, navigable search egress (November 28, 2026)

## Scope and observed baseline

Follow-on to [historical-recovery budget semantics](./ax-session-memory-recovery-budget-2026-11-28.md), triggered by the Dreamer session `ses_ddeb177c3ffefAhlZVshSU2A2z`.

The first repair separates **bounded indexed discovery** from **durably metered original-source reads**, and stops OXP/OFXP external supervisors from debiting the inspected Session. That repair is in the source checkout, **not confirmed in the connected desktop host**: the installed OXP host reports `runtime.refreshable=false` and the original Session still returned caller-epoch `budget-exhausted`. Do not confuse source test results, the 15-tool manifest, or the `implementation.ax` version strings with a deployed behavior test.

A further source inspection found that `native:session(action=search)` enforced the 48 KiB per-invocation ceiling *after* `ExchangeSessionSearch.execute`, while OXP's `session.search` and OFXP's supervision search returned `ExchangeSessionSearch`'s raw `output` and `structured` directly. Five parallel channels of indexed results (`sessions`, titles, content, parts, exact tool calls) could exceed the contract. The native adapter's all-or-nothing refusal discarded otherwise useful top-ranked locators. This is an AX and cross-transport contract defect, not a reason to increase the original-source allowance.

## Source-derived comparison: principles, not compatibility

Primary public sources inspected as of November 28, 2026:

| System and source | Verified behavior relevant to AX | Adopt / avoid |
| --- | --- | --- |
| [OpenChamber message-search documentation](https://github.com/openchamber/openchamber/blob/main/packages/web/server/lib/message-search/DOCUMENTATION.md) and [backend indexer](https://github.com/openchamber/openchamber/blob/main/packages/web/server/lib/message-search/indexer.ts) | Standalone SQLite/FTS5 search index, incremental backfill, explicit status and progress, per-message cursors, deletion/revert reconciliation, deterministic newest-first paging. Tool-output indexing is excluded for documented disk-cost reasons; reasoning indexing is opt-in. | Adopt bounded, separately discoverable indexing, truthful coverage/freshness, trustworthy continuation semantics. **Do not** drop OpenFork's producer-owned exact tool evidence: our tool witnesses are a deliberate product feature. |
| [T3 Code failed ACP compaction end-to-end regression](https://github.com/pingdotgg/t3code/blob/main/scripts/scenarios/acp-failed-compaction-drops-cleared-summary.e2e.ts), [Pi compaction protocol fixture](https://github.com/pingdotgg/t3code/blob/main/apps/server/src/orchestration-v2/testkit/fixtures/pi_compaction/output.ts) | Failed compaction does not promote discarded draft summary; protocol replay covers failed-then-successful compaction and exact marker recall. | Separate **checkpoint admission** from visual/draft summaries; compare real agent trajectories under failure. No new compaction generation may be fabricated merely to regrant recovery bytes. |
| [Upstream OpenCode compaction owner](https://github.com/anomalyco/opencode/blob/dev/packages/core/src/session/compaction.ts) | Context-window-aware trigger, explicit retained recent text, separated background summary and provider overflow handling, structured handoff of objectives and work state. | Use as a reference for context economics and coherent resumability. OpenFork's production V1 registry and local tool semantics are fork-owned; do not import upstream V2 APIs or declare interoperability merely because the implementations share ancestry. |

## Owner-level implementation

- New `packages/opencode/src/exchange/session-search-output-budget.ts` is the **single** projection owner. Every `ExchangeSessionSearch.execute` result passes through it; OXP/OFXP identify their external surface via a caller-supplied policy label without synthesizing a native Session.
- Ordinary results preserve exact output bytes and result shape. Oversized results keep the largest fitting **ranked prefix of each materialized channel and Session summary** under the shared serialized UTF-8 `INVOCATION_LIMIT_BYTES=48*1024` ceiling. Binary search over a maximum 100 candidate positions prevents extra database queries.
- Response `projection.status="byte-capped"` carries its limit, exact per-channel `available` (rows materialized in the original bounded SQL result) and `delivered` counts, effective prefix, and an explicit no-cursor / incomplete-evidence warning. `metadata.byteCapped`, `metadata.truncated`, `metadata.effectiveLimit`, and delivered `metadata.count` are tied to that same projection. Existing `coverage.complete` continues to describe the *index*, not a complete search.
- If **not even one ranked candidate** can fit, the existing typed `budget-exhausted` invocation refusal is returned in **both** structured and text output, with no original source bytes, without debiting a native caller epoch. Do not turn an empty admitted hit list into a false claim of no evidence.
- Root/peer authorization, scope pushed into SQL before ranking, virtual path projection, revalidation before egress, and source `sessionId/messageId/partId` locators remain owned by existing leaves. The new projector does not parse raw historical messages or broaden the grant.

**Intentional limitation:** ranked cross-channel `session.search` has no snapshot-consistent continuation cursor; a client cannot safely invent offsets after data changes or after the producer has selected its top N. Refine the query or scope, or use supported chronology pagination where appropriate. This patch provides truthful **partial success** rather than falsely advertising exhaustive search. A future stable multi-channel cursor would require a versioned query digest, authorized-root/grant revision, index projection generation, rank+tie-break anchors, and mutable-index snapshot behavior, with decoder-backed negative tests. An output-size reducer alone is NOT a solution for exhaustive corpus traversal.

## Regression and executable evidence

All commands run from `packages/opencode`:

```sh
bun test test/exchange/session-search-output-budget.test.ts test/exchange/session-search.test.ts
bun test test/oxp/session.test.ts
bun test test/ofxp/session-search.test.ts
bun x tsgo --noEmit
```

New proof cases include: ordinary output preservation; a 100-session/400-hit synthetic UTF-8 result; no-leak typed refusal when one result is itself too large; multi-byte Unicode accounting; 100 large SQL title matches through the **real Exchange query** for native, OXP and OFXP surface identities; 100 oversized granted-root titles through the **real OXP Session dispatcher** excluding an unauthorized Session; and 10 oversized selected peer-root titles through the **real OFXP supervision dispatcher** with grant revision and virtual path assertions. Existing earlier OXP/OFXP scope and revocation integration cases continue to run.

Run the broader AX release/parity gate and typecheck after finishing all changes. As for any connector-bound source mutation, preserve existing dirty/concurrent checkout edits: this work does not stage, commit, push, rebuild, restart the runtime, alter security grants, or steer/abort the original Dreamer session.

## Open questions and next discriminating tests

1. **Deployed runtime**: restart/rebuild only through the appropriate owner, fingerprint executable behavior (not static MCP schema). Reproduce exhausted caller-epoch original read, then prove the *same real native caller* can `session.search`/`session.recall` with exact indexed evidence and cannot read over its durable original-source allowance. Confirm an external supervisor cannot debit that caller's ledger.
2. **Trajectory economics**: replay the same actual Dreamer task and provider/context under pre-fix vs candidate, compare success, provenance fidelity, zero-progress loops, retries, latency, model context usage and avoided token costs. Static test counts alone are not AX efficacy.
3. **Search pagination and coverage**: rank-stable cursor/snapshot semantics are still unimplemented. Test index rebuild/revert/revocation between pages before any new continuation contract. Distinguish project-scoped index gaps from true no-hit results.
4. **Other bounded discovery adapters**: evaluate `session.recall` and `memory.search` oversize behavior under real tasks. They currently have per-invocation ceilings but may still return all-or-nothing refusals, unlike the new Session search projection. Do not expand scope without independent surface-parity tests.
5. **Tool surfaces**: local native lazy, Code Mode, MCP and ACP high-output end-to-end traces remain separate proof obligations. Small ordinary Exchange/adapter tests do not certify every transport size or model completion path.

Above all, an agent-friendly result gives the caller truthful evidence, exact locators, and a valid next action while obeying actual source and authorization limits. It neither loops on impossible original reads nor invents completeness.
