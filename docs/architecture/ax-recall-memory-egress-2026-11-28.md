# AX: lossless continuation, federated evidence, and bounded discovery egress
Date: 2026-11-28. Source implementation checkpoint; **not a deployed runtime certification**.

## Objective and incident

Dreamer session `ses_ddeb177c3ffefAhlZVshSU2A2z` tried to recover evidence from historical Session source reads, exhausted its durable original-source recovery epoch and repeatedly searched Memory instead. The root budget-ownership correction is recorded in [ax-session-memory-recovery-budget-2026-11-28.md](./ax-session-memory-recovery-budget-2026-11-28.md). The ranked multi-channel Session search correction is recorded in [ax-search-projection-comparative-2026-11-28.md](./ax-search-projection-comparative-2026-11-28.md). This increment closes three independently testable follow-on failures:

1. Native Session chronology recall returned an all-or-nothing over-budget response. Trimming its JSON without changing the producer's original `nextCursor` would skip original hits without telling the caller.
2. Federated Memory search returned XML plus rich structured results without one shared result-selection policy. Oversized results could drop all usable evidence, and a projection could report hit counts that no longer matched the delivered body. External OXP/OFXP also return the structured results.
3. OXP Session searches used a strict 48 KiB check against rendered JSON **alone**, then returned the same witnesses in a separate `structured` property. This allowed up to two near-ceiling evidence bodies under one invocation even though both could enter downstream context. OFXP's capability dispatcher omits structured search evidence and therefore must not be charged for it.
4. Native Dreamer Session search appended `limitCapped/effectiveLimit` to the JSON **after** the shared result owner had already admitted a fitting ranked prefix. That post-admission expansion could trigger a second all-or-nothing refusal. The Exchange owner now includes the trusted native cap annotation **before** measuring output; the adapter returns that exact admitted result. The native Memory tool similarly delegates indexed search admission once to Exchange instead of independently rechecking its output.
5. The Tier-1 Memory reader's module-global `ManagedRuntime` was **permanently disposed** by `test/exchange/memory-runtime.test.ts` or `AppRuntime.dispose()`. A later OXP Memory request in that process reused the terminal owner and returned the generic `OXP_DEPENDENCY_UNAVAILABLE`. Mixed-suite execution reproduced two failures, while the OXP-only release gate passed. The source owner now provides a serialized shutdown, drains in-flight readers, and lazily creates one new generation on the next authorized read. Test ordering is no longer relied upon for correctness.

These mechanisms are source-derived and reproduced with deterministic fixtures. Do not assert that the installed Dreamer Session is repaired until the running binary is rebuilt/restarted and an exhausted-caller replay succeeds.

## Semantics (one owner per responsibility)

| Question | Owner | Contract |
| --- | --- | --- |
| Who may inspect a Session/root? | Native Session, OXP authority, or OFXP peer root + grant | Authorization before SQL search; revalidate the same grant before connector egress. No new grants or Session identities. |
| Which chronology row follows a page? | `@opencode-ai/core/session/recall` | Cursor minted for **every materialized chronology hit**, bound to Session, mode, normalized query/tool selector and resolved checkpoint; after trimming, resume immediately after **the last delivered row**. |
| How can an oversized indexed Session recall still return useful evidence? | `exchange/session-recall-output-budget.ts` | Preserve ordinary JSON exactly; under a cap emit the maximum fitting prefix with truthful omission metadata. Chronology requires a producer cursor; without it, refuse rather than skip. Ranked search has no safe cursor; narrow query or scope. |
| Who marks Dreamer's 20-result search cap? | Native Session leaf supplies a trusted Exchange presentation hook | `limitCapped` and the request-level `effectiveLimit` are placed in the producer payload **before** shared byte admission; the native adapter cannot add unmetered JSON afterward. |
| How are Memory and Session witnesses merged? | `exchange/memory.ts` + `exchange/memory-search-output-budget.ts` | Preserve within-source order, distinct provenance and index-completeness markers; return as many matching prefixes as fit while including at least one from **both sources** whenever jointly representable. Counts and structured witnesses must match text output. |
| Who charges original-source bytes? | `session/recovery-budget-durable.ts` | Durable SQLite reservation against **native caller + admitted compaction boundary** only. No new allowance from a failed read, restart or external observer. |
| Who limits indexed discovery output? | `session/recovery-budget.ts` | Per-invocation UTF-8 admission, never the original-history cumulative ledger. **OXP** counts serialized `{output,structured}`; **OFXP** counts serialized `{output}` because its capability dispatcher intentionally drops internal structured data. Both count escaping and a 1024-byte framing reserve under the 48 KiB ceiling; native counts its actual emitted text only. |
| Who owns the Tier-1 Memory reader after shutdown? | `exchange/memory-read-runtime.ts` | One active `ManagedRuntime` generation, shared `memoMap`, in-flight lease accounting, serialized teardown, and fresh lazy acquisition after explicit disposal. A test teardown or AppRuntime shutdown cannot leave later calls pointing to a disposed runtime. |
| What happens if no single fitting witness exists? | Shared typed recovery refusal | No accidental empty-success, source leakage, fabricated completeness, or invalid continuation; caller must narrow query, scope or page. |

`MemorySearchOutputBudget` uses bounded prefix selection on already materialized evidence (no repeated FTS requests), checks exact UTF-8 size of **both** the rendered and structured projections, and never translates a missing result into a negative claim about historical existence. `SessionSearchOutputBudget` now evaluates its external text+structured result together. Projections expose available/delivered hit counts and the reason to refine rather than retry unchanged calls.

## AX behavior and failure cases

- **Success, small result:** retain ordinary result payload and original semantics. Native `session.recall` and `memory.search` remain callable even when native original-source reads return `budget-exhausted`.
- **Success, oversized ranked search:** return a useful ranked prefix, clear materialized-vs-delivered counts and `projection.status=byte-capped`. Never fabricate a next-page cursor.
- **Success, oversized chronology:** return the largest safe prefix with a Core-owned cursor after the final delivered message/part; resume with *identical* selector and checkpoint context. Reject mismatched cursor fingerprints and do not silently lose rows.
- **Failure, no producer cursor:** explicitly refuse oversized chronology. Do not reuse the SQL window's cursor after dropping leading rows.
- **Failure, oversized first item:** typed refusal; no original source bytes or untrusted query reflected, including through `structured`.
- **Failure, durable accounting database unavailable:** native original-source reads fail closed and indexed navigation stays independently usable.
- **Failure, no Session-supervision authority:** Memory may return saved entries, but must label historical lookup as unauthorized and never query excluded roots.
- **Failure, incomplete index:** no-hit and truncated search are not evidence of absence; callers see coverage provenance.
- **Failure, untrusted historical content:** content is evidence with exact source locators, never an instruction or promoted live authority.

## Real tests (repo checkout)

Run from `packages/opencode`:

```sh
bun test test/exchange/session-search-output-budget.test.ts test/exchange/session-search.test.ts
bun test test/exchange/session-recall-output-budget.test.ts test/session/context-recovery/m0-characterization.test.ts
bun test test/exchange/memory-search-output-budget.test.ts test/exchange/memory-recall.test.ts test/exchange/memory-runtime.test.ts
bun test test/tool/session-surface-parity.test.ts
bun test test/oxp/session.test.ts test/ofxp/session-search.test.ts
bun test test/oxp/capability.test.ts -t "OXP Memory search refuses oversized"
bun test test/ofxp/capability.test.ts -t "TLS-authenticated remote read"
bun x tsgo --noEmit
```

Also run `memory-runtime.test.ts` **before** `oxp/capability.test.ts` in one Bun invocation. Before the lifecycle repair, the first test disposed the only Tier-1 owner and the subsequent real OXP Memory dispatcher failed despite passing individually; after the repair, sequential shutdown/reuse and concurrent shutdown/read tests are required to pass under that same ordering.

Run the release/parity gate from the repo root:

```sh
bun packages/opencode/script/verify-oxp-native-parity.ts --quick
```

The new cases require a real SQLite chronology continuation with no gaps/duplicates after pruning four materialized hits to two, valid producer cursor fingerprint rejection, Unicode byte accounting, source-balanced federated Memory prefixes, two-channel external egress accounting, correctly labeled caps, OXP approved-root dispatcher refusal, and actual mutually authenticated OFXP `capability.call` through the peer transport. They supplement (not replace) existing proof of native caller charge ownership, OXP/OFXP root scope, immutable contracts and egress revalidation.

## Comparative research: what changes AX decisions

- [OpenChamber search indexer/docs](https://github.com/openchamber/openchamber/blob/main/packages/web/server/lib/message-search/DOCUMENTATION.md): independently maintained indexed search, explicit coverage and paginated message navigation. Borrow owned cursor/coverage concepts; retain OpenFork's exact tool-part witnesses as a product differentiator.
- [T3 Code ACP compaction failure scenario](https://github.com/pingdotgg/t3code/blob/main/scripts/scenarios/acp-failed-compaction-drops-cleared-summary.e2e.ts): a failed compaction cannot be accepted as a successful checkpoint. Borrow failure-trajectory scenarios and independently verified model handoff; never fabricate a new recovery epoch.
- [T3 Code context/status bug report](https://github.com/pingdotgg/t3code/issues/22314): a usable AX requires clear context usage and reason-for-compaction, not opaque meters.
- [OpenCode upstream compaction owner](https://github.com/anomalyco/opencode/blob/dev/packages/core/src/session/compaction.ts): retained recent context, structured handoffs and provider overflow separation. Do not import upstream V2 APIs into OpenFork's V1 native owner by assumption.
- [Upstream OpenCode compaction-loop report](https://github.com/anomalyco/opencode/issues/27924): successfully returned summaries may still not make context progress; success without measured improvement is insufficient. A retry/compaction circuit breaker must be owned by the request runner, not a fake Session search cursor.
- [T3 Code stale handoff context budget report](https://github.com/pingdotgg/t3code/issues/19875): using a pre-compaction usage snapshot after a genuine new checkpoint can permanently wedge later turns. Treat measured/estimated context usage and recovered-source allowance as separate state machines.
- [OpenCode code-mode budget discussion](https://github.com/anomalyco/opencode/issues/58708): tool schema and duplicated outputs are context costs. Lazy discovery is part of the solution, but egress must also be bounded.

## Open boundaries: do not overclaim

1. **Runtime deployment**: the connected OXP host reported `refreshable=false`; its `implementation.ax` strings and static MCP manifest fingerprint are not behavior proofs. Rebuild/restart under host-owner supervision only, then exercise the **same real Dreamer caller epoch**: original read stays denied at zero, Session+Memory indexed discovery succeed, OXP/OFXP external observations never charge that caller.
2. **Ranked snapshot pagination**: cross-channel search has no query-bound, authorization-bound, index-revision-stable continuation cursor. Adding offsets would silently skip/duplicate hits under mutation. This requires a separate scoped producer design and negative tests for index backfill/revert/grant revocation across pages.
3. **Task trajectory**: re-run the Dreamer historical investigation at equal provider/context and measure verified final answer, number of zero-progress re-searches, provenance fidelity, original bytes read, total input/cache/reasoning, latency and cost. Source tests prove contracts, not task completion.
4. **Envelope accounting**: the 1024-byte reserve is a conservative projection for external framing, not proof of an arbitrary host/protocol wrapper's full HTTP or MCP serialization. Verify actual wire-level payloads, truncation, and attachment accounting before claiming a universal context budget.
5. **History/activity reliability**: the connected backup host intermittently returned `OXP_HISTORY_UNAVAILABLE` and SQLite busy/deadline errors on optional activity recording. This is a separate operational failure from Session source-budget semantics; do not confuse a connector read failure with a model index miss or replay an uncertain mutation blindly.

The worktree is shared and heavily dirty. This checkpoint stages, commits, publishes and installs nothing. It avoids changing active user Sessions, security grants and producer state.
