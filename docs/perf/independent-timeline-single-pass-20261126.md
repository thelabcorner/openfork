# OpenFork Timeline: single-pass streaming structural projection (2026-11-26)

## Scope and evidence

- Producer: packages/app/src/pages/session/timeline/working-part-structure.ts.
- Consumer: packages/app/src/pages/session/timeline/projection.ts, structuralParts memo for assistant views.
- Tests: packages/app/src/pages/session/timeline/working-part-structure-performance-20261126.test.ts plus existing projection.test.ts and reasoning-placeholder.test.ts.
- Ownership: native Swarm claims held by member swm_df944071affeKvpdtYL2dx0lYS for these files. Pre-existing shared dirty files elsewhere were preserved. No schema, transport, API, auth, host, or live database mutations.
- Evidence class: **actual browser-side Solid createMemo hot path** driven by disposable synthetic Part arrays, not installed Electron/sidecar or full timeline-rendering end-to-end.
- Baseline accepted only under Bun --conditions=browser with app preloads. Bun's default Node/SSR Solid distribution makes createEffect inert and produces invalid per-token timing; the benchmark is default-skipped for that reason.

## H1 / H0 and frozen metric

**H1:** On text/reasoning/tool-output deltas that do not change row topology, the existing memo does an O(parts) clone/project (one array + one object per Part) and then another O(parts) structural comparison. Compare live source fields against the prior immutable projection in one pass, return the prior snapshot on equality, and allocate only when topology actually changes. At 200/500 Parts and 1/3/6 concurrent streaming sessions, median/p95 owner-memo update time should improve by >=20% without changing downstream row identity.

**H0/falsifiers:** Text/store updates may be cheap relative to Solid dispatch, source Part objects mutate in place (so an identity shortcut would be incorrect), or the new comparison may miss a hidden/visible transition. A mismatch with the canonical original projectWorkingAssistantParts + workingAssistantPartsEqual oracle or a material regression rejects the patch.

Primary metric: browser-side Solid **per combined tick** (signal notify + producer-memo work + downstream observation) p50/p95 microseconds, 300 warmups + 800 measured ticks per case, identical synthetic Part composition and in-place text update. Metrics are logged, not brittle CI assertions.

## Exact code change

- Extracted one shared text/reasoning visibility marker and one shared tool/question status marker inside working-part-structure.ts, so old canonical projection and new comparator use the same semantic rules.
- Added reuseWorkingAssistantPartsProjection(parts, previous): compare source Part id, type, text/reasoning marker, tool name, and normalized question visibility against the **previous immutable projected Part**. If all match, return previous array by identity, without allocating any projected Parts. If structure differs, rebuild using the unchanged canonical projectWorkingAssistantParts owner.
- Changed projection.ts structuralParts createMemo to the previous-value callback with default identity equality. It no longer creates a fresh projected array on content-only deltas and no longer needs a second equality scan.
- Did not change component Part rendering, message/turn grouping, timeline row reconciliation, reasoning heading parser/cadence, or any runtime/history producer.

Invariants: live source array and Part objects may retain their identities through in-place mutation; this algorithm never uses source identity as proof. Preserve reasoning sentinel exact matches and unfinished prefixes depending on time.end, whitespace-only vs visible text, ordinary tool status churn, question pending/running vs completed, other Part types, reorders, insert/remove and mutated IDs. Downstream row components still consume authoritative Part content.

## Before / after

Single-run before-production-edit baseline, same valid browser-side Solid fixture:

| Active Parts | Streams | Before p50 (us) | First patched p50 (us) |
|---:|---:|---:|---:|
| 50 | 1 | 4.7 | 3.1 |
| 50 | 3 | 6.2 | 6.0 |
| 50 | 6 | 10.9 | 9.2 |
| 200 | 1 | 5.4 | 3.2 |
| 200 | 3 | 15.7 | 9.7 |
| 200 | 6 | 30.6 | 20.0 |
| 500 | 1 | 11.8 | 7.4 |
| 500 | 3 | 35.5 | 22.7 |
| 500 | 6 | 71.6 | 47.2 |

A **paired A/B rerun in one process**, alternating arm order, measured the actual legacy Solid memo and the new single-pass memo against independently seeded equivalent streams (all p50/p95 microseconds):

| Parts | Streams | Legacy p50 / p95 | Single-pass p50 / p95 | p50 reduction |
|---:|---:|---:|---:|---:|
| 50 | 1 | 3.6 / 6.2 | 3.1 / 5.4 | 13.9% |
| 50 | 3 | 7.6 / 12.3 | 5.1 / 10.1 | 32.9% |
| 50 | 6 | 10.1 / 16.5 | 6.3 / 7.9 | 37.6% |
| 200 | 1 | 5.2 / 5.9 | 3.2 / 3.7 | 38.5% |
| 200 | 3 | 14.8 / 22.5 | 9.7 / 14.7 | 34.5% |
| 200 | 6 | 29.0 / 31.7 | 19.1 / 20.3 | 34.1% |
| 500 | 1 | 11.3 / 14.3 | 7.3 / 7.9 | 35.4% |
| 500 | 3 | 33.9 / 40.2 | 22.3 / 24.6 | 34.2% |
| 500 | 6 | 68.1 / 72.0 | 45.7 / 49.0 | 32.9% |

Deterministic allocation shape on **unchanged** topology: legacy constructs 1 array + N projected Part objects per stream per tick before a full equality walk; new path constructs **zero projected arrays/objects**, only compares fields against previously saved snapshots. This is a source-level allocation count, not a measured GC/heap or RSS statistic.

## Correctness gates

Browser-side command from packages/app:

    bun test --conditions=browser --preload ../ui/test/solid-jsx.ts --preload ./happydom.ts ./src/pages/session/timeline/projection.test.ts ./src/pages/session/timeline/reasoning-placeholder.test.ts ./src/pages/session/timeline/working-part-structure-performance-20261126.test.ts

Checks include canonical old structural oracle; precise in-place text and reasoning updates, sentinel/finished transitions, question status, ordinary tool state, order/append/remove/id changes, 1,000 deterministic randomized Part transitions, and real Solid effect subscriptions proving 1,101 structural producer recalculations but **one** downstream render notification for 1,100 nonstructural stream deltas. Existing row-identity/reasoning tests remain unchanged.

- Initial patched run (before paired A/B enhancement): 21 pass, 0 fail, 2,128 assertions.
- Final combined browser-side suite (three files): **21 pass / 0 fail / 2,188 expect() calls**; exact single-pass versus legacy structural oracle, including in-place Part changes and 1,000 deterministic randomized transitions, remained green.
- Repeated paired A/B in the final combined suite showed p50 reduction of **38.5%/39.0%/35.7%** for 200 Parts with 1/3/6 streams and **36.2%/38.4%/36.8%** for 500 Parts with 1/3/6 streams. The tiny 50-Part/one-stream case reduced 3.1 to 3.0 us p50 but p95 rose from 5.4 to 6.7 us; this noisy near-floor case does not clear the performance gate, unlike the preregistered 200/500-Part high-rate cases.
- The paired benchmark does not assert time ratios in CI; source behavior and identity are the immutable correctness oracle.
- Default Bun Node/SSR run intentionally skips only the browser-only effect benchmark: **3 pass / 1 skipped / 0 fail / 2,029 expect() calls**.
- `packages/app bun run typecheck` (`tsgo -b`): **exit 0** after the explicit previous-value callback annotation.
- `git diff --check -- packages/app/src/pages/session/timeline/projection.ts packages/app/src/pages/session/timeline/working-part-structure.ts`: **exit 0, no output**.
- Targeted `bun run lint` of both source files and new test: **exit 0** with nonfatal warnings about intentionally partial Part type assertions and other pre-existing explicit assertion style.
- Independent read-only peer review of the final diff: **PASS** (worker ses_de56a6132ffe2zArjiWHUPcQJC, third generation). The reviewer independently reran the browser-side suite (21 pass / 2,188 assertions) and app TypeScript build (exit 0), inspected source semantics, and confirmed exact in-place mutation, sentinel/time.end, question visibility, unknown/duplicate/type transitions, prior identity and Solid subscriptions. Nonblocking limitations: 50-Part one-stream near-floor timing, owner-memo rather than installed frame time, and no 39 historical turns modeled in this fixture.

## Limits and next work

This is a measured memo-level performance improvement, not installed-app frame time, TTFB, overall token throughput, or memory savings. The active-turn reasoning-heading effect still scans Parts to retain/parser-refresh reasoning text; its earlier isolated optimization failed a 20% full-timeline gate and was intentionally not mixed into this patch. Accurate installed Electron multi-session rendering traces and clean compaction producer-owner coordination remain separate gates. No restart, installer, publication, or commit was authorized or performed.
