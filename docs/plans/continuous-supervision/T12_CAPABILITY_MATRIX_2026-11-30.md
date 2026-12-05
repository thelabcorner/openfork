# T12 capability matrix — supported routes vs explicit refusals (LAB L0, 2026-11-30)

Source-verified, no production behavior change. Matrix states what is proven
vs explicitly unsupported as of base `9fe569c0a7` + CSM worktree.

## Proven (mock-barrier / disposable-SQLite receipts)

| Capability | Evidence | Receipt |
|---|---|---|
| Partial-prefix concurrent audit, verdict-while-busy | `concurrent-review.test.ts` | 1/0/6, worker `busy` at verdict join |
| Soft steer into next worker request | `soft-steering.test.ts` | 4/4 style suites in T02/T05 GREEN 41-42/875-881 |
| Interrupt/Stop durable CAS + honesty projection | `hard-interrupt-durable-admission`, `repository.test.ts` | 22/22 Core owner/Stop CAS |
| Exact-action claim + no-op refusal | `host-action-native-write`, `host-action-final-hook-windows` | 7/7 native host lab, 3/3 final-hook suite, focused 44/44/155 in `T10_NOOP_EXACT_RECEIPT_2026-11-30.md` |
| Guarded native no-op, host-identified no-op receipt | `WriteTool` rejects no-op with host final hook; `applyHostActionGate` settles identified no-op `issued→rejected` without physical claim; failed claimed leaf settles `issued→unknown` | Three source-level RED→GREEN proof points; reserved claim retained, later direct settlement refused; ordinary ungated no-op remains successful |
| Final-hook abort + live revocation probes | `write.ts:128-151`, RED1/RED3 | GREEN, bytes absent |
| Completion candidate + amend-supersedes | `completion-objection.test.ts` | 3/0/6 |
| HTTP supervision API + UI | `httpapi-supervision*.test.ts`, app 36 pass | 5/0/10 API, 1/0/4 live-projection |

## Explicitly unsupported (refused, not silently unproven)

| Route / claim | Owner seam | Status |
|---|---|---|
| Production `enable(enforced)` | Core `enable` refuses non-lab tier | refused |
| `hardSteer` / `enforce` capabilities | status projection | `false` |
| Production dispatcher hook install | `session/tools.ts` `context()` (`:356`) installs **neither** `authorizeBeforeWriteMutation` nor `recheckBeforeWriteMutation` | not installed — LAB only |
| Nested `code.*` gateway | `invokeCapability` → `CapabilityInvocationGateway.invokeSemantic` | not intercepted |
| MCP / custom / provider-executed native tools | separate effect boundaries | not intercepted |
| Post-hook permission flip without abort | closed only via `recheckBeforeWriteMutation` when host supplies it | closed in LAB; production has no supplier |
| CSM-gated native `write` formatter | `write.ts` suppresses `Format.file` when either host mutation hook exists | explicit executable formatter marker RED→GREEN; normal ungated formatting preserved (`T10_POST_WRITE_EXECUTION_FENCE_2026-11-30.md`) |
| CSM-gated native `write` inline typecheck | `write.ts` refuses `runTypecheck: true` with either host mutation hook | RED→GREEN before any file effect; separately authorized typecheck leaf remains unsupported |
| Other tools and their formatter/process egress | not all leaves share the `write` final hook | unverified/unsupported for CSM enforcement |
| Live two-model L1 smoke | needs user model/route/budget/privacy auth | no independently verified run |
| `no-op` detection in production | `isNoop` LAB-adapter input only | no production supplier |

## T13/T14/T15 scoping

- T13 live run: blocked on explicit user authorization (worker/auditor model+route/account, data-sharing, spend cap, privacy). Corpus/design may proceed read-only.
- T14 independent review: can precede the live gate (read-only, needs SPEC + diff + evidence).
- T15 closeout: needs T14 + live gates; drafts `docs/architecture/continuous-supervision.md` only after proof.
