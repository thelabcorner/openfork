# Independent CLI `stats` streaming aggregation — 2026-11-26

**Lane:** `stats-stream` (`obvious-round3` native Swarm round).
**Tree:** shared, dirty OpenFork worktree. Only owned source file:
`packages/opencode/src/cli/cmd/stats.ts` (clean, unclaimed per coordinator
`claim.list`). New test: `packages/opencode/test/cli/stats-stream.test.ts`.
No schema, migration, live-DB, runtime, Electron, or provider change.

## Trigger and real call graph

`openfork stats` (`packages/opencode/src/cli/cmd/stats.ts`) aggregated every
Session by calling `Session.Service.messages({ sessionID })` and iterating the
returned `SessionV1.WithParts[]` for:

- total message count,
- per-model assistant count/cost/tokens,
- per-tool Part counts,
- session-level cost/tokens (already producer-maintained on `session` rows).

`Session.Service.messages` (`packages/opencode/src/session/session.ts:2077-2100`)
pages `MessageV2.historyPage({ limit: 50, before })` **newest → oldest**, pushes
every hydrated `WithParts` (full Part JSON, including multi-MiB tool output
strings) into one array per Session, then `reverse()`s it to chronological order.
With `Effect.forEach(..., { concurrency: 20 })`, up to 20 whole transcripts were
retained simultaneously. `historyPage` itself is a canonical, scan-pool-admitted
reader (`withScanDb` on the ambient `Database.Service`), so OPCL/`$cdbRef`
handling and historical rows are whatever the canonical reader already resolves.

Cost dimensions: Sessions, messages, Part rows, decoded Part bytes (dominant),
and concurrent transcript retention (20 × session transcript size).

## Change

`stats.ts` now consumes the **same** `MessageV2.historyPage` pages but projects
each page immediately to a small `SessionMessageFact` (`role`, provider/model,
cost, tokens, tool names) and discards the hydrated `WithParts` before the next
page. `readSessionFacts` returns the per-page slim arrays; aggregation reduces
pages **oldest-page-first and chronological within each page**, which is the
same order the old `.reverse()` produced. That preserves:

- floating-point model-cost accumulation order (page boundaries never
  re-associate additions),
- model/tool object first-insertion order (observable in tie display order),
- `messageCount` (every message, including user-only and legacy rows),
- tool counts from Parts on any message role,
- `NotFoundError` collapse to zero via the same `catchIf(NotFoundError.isInstance)`,
- `--days`/`--project` filtering, date range, cost, tokens, median.

`aggregateSessionStats` is exported and no longer depends on `Session.Service`
for message hydration. The paging loop shape (50-row pages, `!more || !cursor`
termination, empty-page break) is unchanged.

Rejected alternatives (not shipped):

- Pure SQL over `message.data`/`part.data`: unsafe for OPCL `$cdbRef` history and
  changes decode semantics; no complete durable tool-name/model projection was
  proven for all historical rows.
- `session_tool_recall` / `part.context_*` projections: not certified complete
  for historical/OPCL rows and not identical to “every Part with type=tool”.
- Per-session `COUNT` + projection cutover: would silently change historical
  coverage; rejected rather than risk missing rows.

## Correctness parity test

Command (package `packages/opencode`):

```text
bun test test/cli/stats-stream.test.ts --timeout 120000
```

Result: **1 pass, 0 fail, 16 expect() calls.** (Independent coordinator rerun
also 1 PASS / 16.) The test seeds a disposable file-backed DB and compares full
`JSON.stringify` output of the patched `aggregateSessionStats` against a
reference implementation that uses the exact old full-hydration
`MessageV2.historyPage` accumulation and old loops. Cases:

- all projects / all time,
- `--days 5` (mixed in/out of window),
- `--days 1` (empty window; dateRange placeholders normalized and freshness
  asserted, no wall-clock exactness),
- `--project prj_a`, `--project prj_b`,
- empty `--project ""` resolved against the current project.

Fixture includes page-boundary crossings (120 messages), tied model/tool counts,
user-message tools, an assistant row with no `tokens`, and cost values chosen so
addition order is observable. `JSON.stringify` equality includes key order.

## Retained-heap benchmark (opt-in, deterministic)

The first harness used a 1 ms asynchronous Effect sampler of
`process.memoryUsage().heapUsed`. Its result was **not reliable** (observed
baseline/candidate peak ratio 0.918 and 0.793 in two runs) because the sampler
can be starved while SQLite scan/decode runs synchronously. That measurement is
discarded and **no peak-RSS claim is made**.

Replacement: an opt-in structural retained-heap test in the same test file.
Command:

```text
OPENFORK_STATS_MEMORY_BENCH=1 bun test test/cli/stats-stream.test.ts -t "memory bench" --timeout 300000
```

It seeds a disposable DB with **24 Sessions × 400 messages**, 8,640 tool Parts
of 8 KiB each = **70,778,880 bytes (~67.5 MiB) of tool payload** (under the
100 MiB cap). It then:

1. warms both readers once,
2. forces GC, measures heap,
3. strongly holds the full `readAllMessages` transcripts for all 24 Sessions,
   forces GC, measures retained heap,
4. drops those references, forces GC,
5. strongly holds the slim `readSessionFacts` arrays for the same Sessions,
   forces GC, measures retained heap.

Measured (two identical runs, second shown with the negative-GC-noise clamp):

```text
baseline retained full transcripts : 78,516,799 bytes (~74.9 MiB)
slim fact retained                 : 0 bytes (within <1 MiB forced-GC noise)
retention ratio                    : 0.00
```

The previous run reproduced ~78.5 MiB retained for full transcripts and a
negative (<1 MiB) slim delta, i.e. the slim retention is below measurement
noise. This is a **retained-heap / structural payload** result, **not** installed
application RSS and not a peak-RSS proof. It establishes that the old shape
retains the decoded transcript payload while the new shape retains only scalar
facts for the same canonical pages.

Wall times in the same two runs (alternating order, after warmup; no timing
assertion because CI timing is noisy):

```text
run 1: candidate 338.1 / 299.7 ms, baseline 282.2 / 317.0 ms
run 2: candidate 329.3 / 308.3 ms, baseline 310.9 / 310.6 ms
```

Medians are within ~3–6% with overlap between modes; no systematic regression
is shown, but this is a synthetic fixture, not installed-CLI proof.

## Commands and gates

```text
bun test test/cli/stats-stream.test.ts --timeout 120000        # 1 pass, 16 expects
OPENFORK_STATS_MEMORY_BENCH=1 bun test test/cli/stats-stream.test.ts -t "memory bench" --timeout 300000
bun run typecheck                                              # packages/opencode
git diff --check -- packages/opencode/src/cli/cmd/stats.ts packages/opencode/test/cli/stats-stream.test.ts
```

`git diff --check` exit 0.

Scoped typecheck of the two changed files (`typecheck mode=files` on
`src/cli/cmd/stats.ts` + `test/cli/stats-stream.test.ts`) reports **zero
diagnostics in either file**. The scoped tsconfig still surfaces pre-existing
unrelated resolution noise (`@silvia-odwyer/photon-node` `.wasm`, `seek-bzip`
types, `web-tree-sitter` `.wasm`).

Package `bun run typecheck` (`tsgo --noEmit`) is currently blocked by an
unrelated concurrently-dirty file, `src/session/context/compiler.ts`
(`denseSessions` / `MAX_LEGACY_OVERLAY_ROWS` errors from another worker). The
coordinator's earlier package run reported only the now-fixed test call
signature error. No error is attributed to `stats.ts` or the new test.

## Cross-surface consequences

- CLI-only; no HTTP/API/tool/schema surface changes.
- Same canonical history reader and scan-pool admission; no new SQL, index,
  migration, cache, or writer.
- `--models`/`--tools`/`--days`/`--project` behavior and displayed values are
  unchanged (parity test).
- Deleted/missing Session behavior unchanged (same NotFound catch around the
  whole per-session pagination).

## Unverified / limits

- Retained-heap is measured in a Bun test process with a synthetic fixture, not
  installed Electron/OXP RSS. Peak RSS is explicitly **not** claimed.
- No adversarial test forces a mid-pagination concurrent deletion; the
  NotFound path is identical code to the previous wrapper
  (`catchIf(NotFoundError.isInstance, () => [])`) and is reasoned, not
  independently fault-injected.
- Real-world benefit scales with decoded tool-payload size and concurrency; the
  fixture is bounded at ~67.5 MiB and 24 Sessions.
- Independent reviewer: native Swarm coordinator (parity test independently
  rerun, patch reviewed). No peer name beyond coordinator was supplied.
