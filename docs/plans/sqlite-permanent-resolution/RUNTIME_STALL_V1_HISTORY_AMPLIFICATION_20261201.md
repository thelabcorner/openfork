# OpenFork common-runtime stalls — Phase 3: V1 transcript invalidation amplification

**Date:** 2026-12-01  
**Repository:** `C:\Users\slooshied\WebstormProjects\opencode`  
**Scope:** V1 drain cache invalidation in `packages/opencode/src/session/message-v2.ts` and new focused regression tests. Source-only; no installed runtime changes.

## Root cause found in code

The active V1 prompt drain retains a full `WithParts[]` transcript projection and memoizes its `filterCompacted` result. `filterCompacted` traverses the message set, constructs a result array, scans eligible checkpoint summaries/markers and may reorder retained-tail segments. In a long session it is O(number of messages and selected Parts), with meaningful allocation.

In the pre-Phase-3 `applyOne` implementation, **every durable same-session event** advanced `historyRevision` and set `compactedHistory = undefined` *before* a switch that acted only on four V1 message/part events and three projector-backed events. Events like `SessionEvent.Step.Started/Ended` are recorded in the session's durable event sequence but do not write legacy `MessageTable` or `PartTable`: the canonical projector in `packages/core/src/session/projector.ts:1895-1912` simply routes them to `run(db,event)`. Nevertheless each could trigger a fresh full-history selection on the next `drain.history()` call.

The same unconditional invalidation affected **every ordinary assistant PartUpdated or PartRemoved**, even though `compactedHistory` is an array of references to mutable `WithParts` objects. Those Part events mutate the existing `message.parts` array on the object already referenced by the cached selection. Ordinary (non-summary) assistant Parts cannot affect compaction membership: `hasUsableCompactionCheckpoint` requires `info.summary === true`, and marker boundaries come from user message `compaction` Parts. Invalidating for every streamed tool/text update imposed repeated O(history-size) work without changing selection membership.

This is a **source-confirmed CPU/work amplification mechanism**, not a source profile proving its fraction of the multi-second live event-loop stalls. The installed external Node sidecar has not been restarted with this patch.

## Change

- Unrelated same-session durable events still advance `frontier` and participate in out-of-order event reconciliation. They no longer invalidate V1 compaction selection.
- MessageUpdated and MessageRemoved continue to invalidate, including changed order and metadata. Prompted, SyntheticPromoted and RevertEvent.Committed still mark the drain stale and trigger a consistent database reload, because their projectors can mutate legacy rows without equivalent V1 events.
- Ordinary assistant PartUpdated and PartRemoved update the same message object directly **without invalidating** selection. Cached `WithParts[]` entries see the new content. `residentParts` and `residentPayloadCodeUnits` accounting remains unchanged.
- User message Part updates/removals and summary-assistant Part updates/removals continue to invalidate, since compaction markers and summary admissibility depend on their Parts.
- The existing `filterCompacted` implementation and durable Session history selection semantics are unchanged. No production database writes, migrations, background timers or event content logging were added.

## Validation

- `bun test test/session/message-v2-drain-irrelevant-events.test.ts test/session/message-v2-drain-streamed-parts-cache.test.ts test/session/message-v2-drain-history.test.ts test/session/message-v2-six-session-residency.test.ts test/session/compaction-checkpoint.test.ts --timeout 30000` from `packages/opencode`: **15 tests passed, zero failures, 619 assertions**.
- New unrelated-event regression sends 128 Step.Started events, tests out-of-order Step.Ended/Started events, checks that the **same selected array** survives, verifies unchanged database query counts and residency, then proves subsequent actual V1 PartUpdated and SyntheticPromoted still update/reload correctly.
- New ordinary-streaming regression sends 128 PartUpdated events on the same non-summary assistant message; each updated text is present in the cached object and the selected array identity stays stable. PartRemoved is also reflected without rebuilding. Promoting the assistant metadata to `summary: true` and then changing its Part text forces the required new selection.
- Existing compaction admissibility tests cover ignored/partial/mismatched/failed summaries and checkpoint promotion.
- `git diff --check` on the touched source/test paths passed; package TypeScript check should be recorded when the running process reports its exit.

## Invariants and caution

This is not blanket event suppression: causal sequences remain complete, and a skipped event is only nonmaterializing with respect to *legacy V1 message/part rows*. The code was cross-checked against `SessionProjector` producers rather than assuming all `SessionEvent` messages were harmless.

A cached selection is not an immutable snapshot of Part content, because the existing design mutates `WithParts` objects in place. The optimization relies on that pre-existing contract. Changes to `filterCompacted`, V1 projector writers or summary-admission semantics must update the selective invalidation rule and regressions together.

## Larger unresolved fault tree

- The original production Node sidecar showed event-loop delays well exceeding GC pauses **before** investigative swarm activity. No causal CPU profile is yet available.
- Mandatory OXP durable admission still shares the primary Session WAL writer. A separate physical OXP ledger source candidate exists but lacks full cutover/migration/ownership proof.
- Project lifetime/service cache accumulation, transcript *full reload* on projector-backed events, unbounded history payload sizes and SQLite permit starvation are still unresolved contributors.
- Phase 1 instrumentation and Phase 2 Git stage-failure backoff remain source-only until a new installer is built and deployed.

**No restart, installer build, production history mutation, or speculative data migration was performed in this phase.**
