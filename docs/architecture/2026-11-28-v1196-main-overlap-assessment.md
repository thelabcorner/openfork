# V1.19.6 convergence: dirty-main reconciliation assessment (2026-11-28)

**Status: read-only snapshot, not permission to merge.** This assessment supplements [the convergence ledger](./2026-11-27-v1196-main-convergence.md) and the machine-readable [SHA-256 overlap receipt](./2026-11-28-v1196-main-overlap-report.json). It captures a bounded point in time while the primary checkout remains under concurrent ownership.

## Reconciliation baseline

| Item                                                     | Verified value                             |
| -------------------------------------------------------- | ------------------------------------------ |
| Candidate branch                                         | `merge/v1196-main-convergence-20261127`    |
| Candidate HEAD                                           | `f418cc8a09a7be89210b088e04c19882739f419e` |
| Protected primary HEAD / common base                     | `9fe569c0a70fa5abf2c858504e7109543b17d6a7` |
| Candidate paths changed since base                       | 132                                        |
| Dirty primary status records                             | 1,002 (snapshot only)                      |
| Direct overlapping paths                                 | 18                                         |
| Textually auto-mergeable / conflicting                   | **13 / 5**                                 |
| Distinct text conflict regions                           | **8**                                      |
| Primary-only relative dependencies                       | **5**                                      |
| Protected primary status stable across the guarded probe | Yes, **for that scan only**                |

This receipt was produced by the existing `script/fork-main-reconciliation-probe.ts`. It rechecks each overlapped primary source file's SHA-256 before/after comparison, checks the complete porcelain status and HEAD at the beginning/end, uses `git merge-file --diff3` in uniquely owned temporary files, and does not write to active main. Its CRLF-to-LF normalization is significant: an earlier unnormalized ad hoc comparison falsely classified `packages/opencode/src/account/repo.ts` as a whole-file textual conflict. The canonical result is **five** conflicting files, not six.

## Five files requiring explicit conflict resolution

| Path                                                    | Regions | Semantic decision / acceptance discriminator                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------- | ------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/app/src/hooks/use-workbuddy-usage.test.ts`    |       1 | Both sides replace a demonstrably invalid rounding assertion with a two-decimal precision check. Retain a meaningful value-specific precision assertion; do not revert the original assertion or silently skip this test                                                                                                                                |
| `packages/core/test/session-runner-tool-events.test.ts` |       1 | Preserve the required no-op/fail-closed event-publisher mock members, including the candidate's `removeWithDomain` and primary's explicit outbox/admission contract. Fail on unexpected durable publication rather than making a mock permit writes                                                                                                     |
| `packages/opencode/src/session/compaction.ts`           |       2 | Reconcile V1 durable subagent-handle snapshotting with primary's background summary candidate/reuse, checkpoint promotion, cancellation, and stale-candidate fences. The checkpoint boundary must not advance without a usable summary; child handles must survive authorized promotion without copying child messages, secrets, or tool output         |
| `packages/opencode/src/session/message-v2.ts`           |       1 | Both versions define `historyPage` with the same **30,000 ms** scan-pool admission and fallback to the injected DB. Preserve primary's additional worker-pool hydration, drain-residency, bounded recovery, and event-index improvements while retaining the public V1 history adapter; do not resolve by wholesale overwriting the primary module      |
| `packages/opencode/test/session/prompt.test.ts`         |       3 | Preserve **both** distinct scenarios: invalid agent selection and protected permission/ownership takeover fail closed before persistence; a legitimate human may select an authorized agent/model for one turn without changing the producer-owned child-session default. Preserve the new tool-mention and failed-stream regressions from both sources |

The conflict-region count is only a text diagnostic. For instance, `compaction.ts` has two text regions but hundreds of additional primary lines implementing background-compaction coordination. No merge-result correctness follows from a low hunk count.

## Thirteen textually mergeable paths still requiring semantic review

In particular, `packages/opencode/src/account/repo.ts` is textually auto-mergeable but **not semantically interchangeable**. The candidate updates a refreshed token and selected Console organization together in a guarded transaction; primary moves account lookups to the separate read-only WAL reader to avoid writer-queue contention. A safe reconciliation retains both contracts: atomic token/org association with a guard against inactive-account selection, and read behavior that does not sit behind heavy Session writes. Tests: `packages/opencode/test/account/repo.test.ts`, `packages/opencode/test/account/service.test.ts`, and `packages/opencode/test/quota/console-account.test.ts`.

Other textually mergeable runtime paths include `provider/provider.ts`, `provider/hosted-neutral-model.ts`, HTTP session routes/handlers, `session/prompt.ts`, and `session/session.ts`; their updated imports and shared contracts must be considered together with their tests. A successful text merge may introduce unresolved symbols or change model/auth authorization behavior.

## Import dependency barrier

The guarded probe found these files referenced from the uncommitted primary versions of directly overlapping modules, **absent from the candidate**:

| Owner in primary        | Missing relative dependency        |
| ----------------------- | ---------------------------------- |
| `provider/provider.ts`  | `provider/codex-models.ts`         |
| `session/message-v2.ts` | `session/recovery-budget.ts`       |
| `session/message-v2.ts` | `session/v1-drain-residency.ts`    |
| `session/prompt.ts`     | `session/title-base-model.ts`      |
| `session/prompt.ts`     | `session/task-foreground-group.ts` |

This is a conservative **relative-import-only** dependency probe, not a complete graph of alias imports, generated files, test fixtures, or transitive runtime services. Do not transplant a primary module in isolation. Capture the owners' intended source commits and dependency closure first.

## Required discriminating tests when an owner-approved committed primary is available

1. **Console refresh / account ownership.** Competing hypotheses: the merged repo simultaneously preserves primary's read-lane performance and candidate's transactionally bound token/org selection, versus split credential/organization state or an inactive refresh changing the active org. Use private SQLite and synthetic credentials, test active/inactive refresh and concurrent account/org switching; compare both source baselines. No live token or provider requests.
2. **Compaction and task lineage.** Competing hypotheses: a speculative background summary can be reused only when its session generation and checkpoint are current and still records the bounded child-handle snapshot, versus stale promotion, missing lineage, or unauthorized child-content leakage. Exercise fresh/reused/aborted compaction, cancellation, and checkpoint restore in `compaction.test.ts`, `compaction-checkpoint.test.ts`, and `compaction-subagents.test.ts`.
3. **V1 history, reader isolation, and event replay.** Competing hypotheses: `historyPage` preserves full part fidelity and a 30-second scan-pool lease while retaining primary's bounded hydration/recovery and stable stream ordering, versus a regression to writer-pinned large reads or dropped/reordered parts. Exercise concurrent interactive reads and long part histories under 1/3/6 session load, along with scoped HTTP session tests.
4. **Bidirectional human/worker promptability.** Competing hypotheses: an explicitly authorized human turn may choose a valid model/agent without rewriting the durable worker identity or permissions, while an invalid agent or permission takeover is rejected without a message write, versus silent identity mutation or blanket refusal of legitimate choices. Run `prompt.test.ts`, subagent supervision, and parent/child lineage regressions.
5. **Full post-reconcile acceptance.** Only after the current committed primary tip and all needed dependencies are integrated into a **new isolated candidate**, repeat focused account/compaction/history/prompt/provider gates, App acceptance, full HTTP-session tests, repository typechecks, canonical OXP parity, and private real-Electron/Windows development-build checks as affected. Keep V1 runtime and local API authoritative while V2 presentation progresses independently.

## Reproducibility and stop conditions

When `main` still points to the recorded base, the read-only probe can be rerun from the candidate:

```sh
bun script/fork-main-reconciliation-probe.ts ../opencode . 9fe569c0a7 docs/architecture/2026-11-28-v1196-main-overlap-report.json
```

The report's root paths are recorded relative to the candidate for portability; the original probe resolves absolute roots during execution. If `main` advances, supply its newly verified full SHA **after** reviewing ownership and the new committed base; this older report is immediately historical. A fresh snapshot is necessary even if the same path names overlap.

**Promotion is blocked** until primary owners settle/commit their work, all dependencies and semantics are reconciled against the then-current committed HEAD, and affected acceptance is rerun. Never reset, stash, clean, replace, stage, merge, fast-forward, or push the active primary checkout while another writer owns it. This assessment **does not** authorize release signing, real hosted authentication, installed Desktop replacement, or publication.
