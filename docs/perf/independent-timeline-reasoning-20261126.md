# Independent timeline reasoning/projection measurement — 2026-11-26

Status: **NO-GO** (no production source change). This records a reproducible
measurement of the per-token streaming projection path, the one safe candidate
optimization that was tried, and why it did not clear the >=20% gate.

## Trigger and real call graph

Streaming Part delta -> app message store per-message part array
(`sync().data.part[messageID]`) -> `createTimelineProjection`:

- `packages/app/src/pages/session/timeline/projection.ts:377-381`
  `structuralParts` memo: `projectWorkingAssistantParts(input.parts(id))` +
  `workingAssistantPartsEqual`. Re-validates on every delta to prove row
  topology is unchanged.
- `projection.ts:401-439` active-turn `createEffect`: on every delta it rebuilds
  `reasoningTexts` by scanning **every Part of every assistant message in the
  active turn** (loop at `projection.ts:422-428`), then parses a heading only at
  a 200 ms cadence.
- `projection.ts:447-495` per-turn rows memo with `reuseTimelineRows`
  (content-only deltas keep row identity).
- `projection.ts:535-640` `rows` memo append/tail-only fast paths.

Projection/equality implementation ownership:
`packages/app/src/pages/session/timeline/working-part-structure.ts:15-58`.

## Harness validity blocker (important)

`bun test --conditions=solid` (the package default) resolves `solid-js` through
its `node` export condition to `dist/server.js` (SSR). In that build
`createEffect` is a no-op, so a projection fixture reports ~0.0001 ms/tick and
**does not exercise the active-turn scan at all**. An initial all-zero reading
was this invalid path, not a speedup.

A valid fixture requires the client build:

```sh
cd packages/app
bun test --conditions=browser --preload ../ui/test/solid-jsx.ts --preload ./happydom.ts \
  <fixture>
```

Under `--conditions=browser`, user effects flush synchronously
(set -> effect run observed), the active assistant part accessor is read
~2x/tick with heading enabled and ~1x/tick with it disabled, and text deltas
leave `rows()` identity and keys unchanged.

## Baseline and candidate A/B (client build)

Fixture: 40 historical turns, one active busy assistant turn with
50/200/500 parts, text-token deltas; 300 warmup + 800 measured ticks; primary
metric = per-tick projection path (set part signal + flush + read `rows`,
`messageRowIndex`, `rowIndexByKey`, `messageLastRowIndex`).

| parts | with heading p50 | without heading p50 | heading share | with heading p95 | without p95 |
| --- | --- | --- | --- | --- | --- |
| 50 | 7.1 us | 4.1 us | 42% | 12.2 us | 7.2 us |
| 200 | 9.3 us | 6.6 us | 29% | 12.5 us | 10.2 us |
| 500 | 18.5 us | 13.7 us | 26% | 28.2 us | 15.7 us |

Concurrent streams (P=200): p50 8.8 / 8.8 / 9.0 us for 1 / 3 / 6 streams
(linear round scaling, no cross-stream coupling).

Candidate A (safe, tried, then reverted): defer `reasoningTexts` collection to
the moment the bounded refresh actually parses; subscribe to part arrays without
scanning their contents. Result:

- p50: 6.3 / 7.8 / 16.4 us (50/200/500)
- p95: 9.6 / 10.1 / 24.4 us
- P=200 improvement: **16% p50, 19% p95** — below the preregistered 20% gate.

Semantics under candidate A were preserved: text deltas kept `rows()` identity
and key order, `phaseTrace` group-turns/session-structure scans and
full-index rebuilds stayed 0, `rowsBuilt` stayed 0, and a real message append
still produced new rows in order.

## Why no larger safe win

The dominant per-tick cost is `structuralParts` re-validation: one full
projection (P allocations) plus one full equality pass on every delta. A
reference-identity cache is **not safe**: `message.part.updated` applies via
`reconcile(part)` (`packages/app/src/context/global-sync/event-reducer.ts:336`,
`packages/app/src/context/server-session.ts:2356`) and `message.part.delta` via
`produce`, both of which mutate the existing Part object in place. A correct
fast path must compare fields in a single pass, which belongs in
`working-part-structure.ts` (the projection's authoritative owner), not in the
clean `projection.ts` candidate. That was outside this lane's edit scope, so it
was not attempted.

## Decision

- Revert the candidate edit. `packages/app/src/pages/session/timeline/projection.ts`
  matches HEAD.
- No production source changed; no test added (the browser-only fixture would be
  inert under the package's default `--conditions=solid` test invocation).
- These are isolated renderer projection-path measurements, **not** installed
  Electron end-to-end or multi-session application latency proof.

Scratch/evidence (Git-ignored): `packages/app/node_modules/.cache/openfork-performance/obvious-round3-20261126/reasoning-parts/`.
