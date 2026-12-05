# Peer engineering review — bounded recovery and context economics

Date: 2026-11-18. Scope: peer review and independent regression evidence for Session `ses_e14c90591ffeK530juGD9NYLob`. **This is not certification or a source of deployment authority.**

## Central invariant

A durable Session may contain billions of historical tokens. Recovery must identify and selectively return the *few relevant spans* without replaying history or inducing a new compaction. Historical storage capacity is not inference-context capacity.

The current surface has good per-call caps and bounded source pages, but those do not imply cumulative model-context safety. Likewise, a 6-statement query can still scan every part if its boundary predicate is not selective; assess rows examined, not statement count alone.

## Independently executed regression receipts

Separate peer tests, written without modifying the worker's production files:

- `packages/core/test/session-compaction-admission-mixed-coverage-peer.test.ts`: initial **1 pass / 2 fail** (newer valid legacy checkpoint lost to older indexed checkpoint; corrupt projected flag admitted a non-compaction part). Repaired by the worker: rerun **3 pass / 0 fail**. A fourth case remains a known failing test at this review: valid JSON `{"type":"\\u0063ompaction"}` parses to `compaction` via SQLite `json_extract` but raw `instr(data,'"compaction"')` prefilter excludes it. Executed **3 pass / 1 fail**. This is a source-encoding equivalence error in historical fallback, not an invalid JSON fixture.
- `packages/opencode/test/session/context-recovery/section18-tail-order-peer.test.ts`: **0 pass / 2 fail**. The exact V1 selector `compactionCollector.finish()` returns `[marker..promotedSummary, retainedPreMarker, postSummary]`, not chronological order. `readEffectiveTail` presently returns wrong order on a short tail and, with 560 abandoned summary candidates, returns a partial one-message tail after 64 pages without labeling it incomplete.

Tests use in-memory databases; no production Session data modified. Exact outcomes should be rerun after each worker repair, since the checkout is live and concurrent.

## Budget architecture acceptance questions

1. **Who owns the budget?** The inference *caller* must own recovery egress accounting, not the target Session being inspected. An OXP supervisor must not exhaust the worker's budget. OXP cannot fabricate a native OpenFork Session for its enclosing ChatGPT conversation.
2. **What is the epoch?** A per-tool-call or per-turn reset is insufficient: tool outputs can persist across many turns until the **admitted compaction/context boundary**. Dedupe and budget state must be keyed to a proven context generation, not a wall-clock bucket or model-authored reset token. On compaction, prior evidence might be evicted and require re-delivery.
3. **What consumes budget?** The *entire provider-visible serialized tool response* (JSON, IDs, snippets, cursor, metadata, errors and warnings), plus any automatic recovery hint. Do not budget just the source text or divide bytes by four and call it safe. Prefer model-tokenizer estimates when sound; otherwise conservative upper bounds and explicit uncertainty.
4. **What is the native limit?** `lastSettledContext` is only an estimate; `activeContext` is unavailable. Tool-level budgets cannot guarantee zero induced compactions unless the host can also account for the actual current provider-visible prompt and reserve context headroom before appending tool results. Clearly distinguish a *risk reduction* from a hard guarantee.
5. **Which actions are covered?** Cover any historical egress agents can use to bypass a recovery cap: `context`, `recall`, `read`, legacy `search/messages` where applicable, and OXP/OFXP adapters. Otherwise a caller can continue flooding via the uncapped alternative.
6. **How is state made safe?** Concurrent reads and retries need atomic reservations or conservative accounting, stable owner-held invocation identifiers, and a transport-outcome rule. A timeout is not proof of non-delivery; don't refund on an unknown delivery outcome.
7. **How does dedup work?** Key by authorized source IDs + byte/line range + immutable digest + proven context generation; repeat requests return compact references if known still available. Every page must reauthorize. Cache or dedup does not bypass deletion/revocation.
8. **What happens when exhausted?** Return a small decoder-valid `budget-exhausted` or `partial` result with truthful fidelity, requested/allowed size, references and narrower query/retry options. Never silently return an empty success, invent recovered text, auto-page indefinitely or create a compaction loop.
9. **What is the database cost?** Benchmark `context-view` `count(*)`, history coverage, admitted-boundary resolution (including legacy fallback), effective-tail ID lookup, source-read JSON probe and usage snapshot separately. Demonstrate row-count slope and cold/warm behavior. No claim that a large token-equivalent string fixture establishes realistic billions of rows.
10. **What proves AX efficacy?** Identical-model baseline/existing/candidate runs on authentic post-compaction tasks, independently graded factual recall, cumulative tokens delivered, unexpected recompaction, tool calls, latency, CPU/heap and total cost. Include malformed historical metadata, mixed coverage and multiple compactions.

## Immediate engineering order

First eliminate source-fidelity regressions in the shared boundary owner (mixed projected/legacy ordering, escaped JSON, wrong type). Second prove selector-exact bounded context-tail ordering *and completeness* with the independent tests. Third measure whether boundary history fallback still creates unacceptable O(parts) work and define a truthful completeness/backfill strategy. Only then introduce cumulative budget/decoder changes. Preserve completed M0–M7 and AX §16–§18; no claim of live OXP activation (connected host fingerprint `dc9f298a...`, `refreshable:false`) until actual tool dispatch succeeds.

**Do not optimize away evidence that determines whether a recovery answer is correct.**
