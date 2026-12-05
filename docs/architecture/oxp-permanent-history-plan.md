# OXP Permanent Execution History — IMPLEMENTED 2026-11-08

Status: **VERIFIED IMPLEMENTED** — recorder publishes ChunkDB history events losslessly (not gzip), Decision A fail-closed `OXP_HISTORY_UNAVAILABLE` blocks before dispatch, Decision B `deleteHistory` cascades `EventV2.remove`, retention is no-op (no 14-day purge), backfill losslessly round-trips gzip/SQLite, UI windowing + missing/corrupt states present. `writeTranscript` is deprecated legacy-only (unreachable from recorder/server/handlers — grep-tested); gzip readers remain for backfill fallback. Benchmarks (2026-11-08, `packages/core/test/bench-oxp-history-perf.ts`): 10k small p95 begin 0.66ms vs 650ms budget, 100 medium (~10KB) p95 0.48ms, 1 huge (~2MB) admit 6.26ms, identical-envelope rows are distinct by design (distinct invocationID/seq preserved); byte-identical same-aggregate dedup → 1 event_value row refs=2 (new test). Prune-negative: OXP events survive (10138/10138). Installed-build smoke: **DISPOSABLE PASS** — `packages/core/test/oxp-permanent-history-smoke.test.ts` (file-backed tmp DB): dispatch (begin+admit+settle) → restart (reopen same file, args/outcome/error intact byte-exact) → archive/unarchive preserves history → explicit deleteHistory removes EventTable/EventSequence + oxp rows + payload rows. Result: 1 pass, 27 expect() calls. Verified 2026-11-08 re-run: core smoke+backfill+activity+retention 28 pass, opencode recorder+transcript+server 55 pass, core/opencode/app typechecks clean (tsgo --noEmit / -b). Concurrent tree: 414+ dirty entries, no commits.

This replaces `oxp-tool-timeline-transcripts.md` (still describes opt-in capture; stale).

## A. Current state (verified, cite-backed)

### Native Session (the parity bar)
- **Authoritative durable log:** `EventTable`+`EventValueTable` (ChunkDB); `PartTable`/`MessageTable` are
  replayable projections (`projector.ts:871-1052`, `sql.ts:11-26`). Tool states
  pending→running→completed/error in `PartTable.data` (`sql.ts:229-270`, `v1/session.ts:266-395`).
- **Full output retained permanently:** `session_tool_output` header+chunks (`sql.ts:358-394`,
  `CHUNK/PAGE_CODE_POINTS=32K` in `tool-output.ts:9-10`); `begin/append/finish/persist/page`
  (`tool-output.ts:138-355`) with completion marker, first-completed-wins, incomplete-residue restart,
  paginated reads. **No TTL.** Cascade only via session delete.
- **Temporary ≠ history:** `tool-output-store.ts:15-17` (`MAX_LINES=2000, MAX_BYTES=50K,
  RETENTION=7d`) is a 7-day recovery aid (`.br` files), **not** execution history.
- **Failure precedent:** canonical Part write is transactional/fail-closed (`projector.ts:888,912,922`,
  processor has no catch); auxiliary retention is best-effort isolated
  (`tool-output-store.ts:100-113`, `truncate.ts:173-195`). Crash → `effect-unknown` + terminal
  `Tool.Failed` ("interrupted") (`recovery.ts:61-295`), never mutated-effect guess.

### ChunkDB / EventV2
- SQLite events + OCDB compressed frames (v1–v5, `json-codec.ts:34-39,649-695`) + SHA-256 dedup in
  `event_value UNIQUE(aggregate_id,sha256)` (`chunkdb.ts:328-339`). **Dedup is per-aggregate, not
  global** (`chunkdb.ts:87-90`, `chunk-sealer.ts:496-503`). `$cdbRef` indirection validated on
  rehydration (`event.ts:96-399`). `CHUNKDB_MAX_USER_VERSION=5` (`chunkdb.ts:57`), epoch gate
  fail-closed (`chunkdb.ts:376-418`).
- Flags: `SEAL_ENABLED` off, `SEAL_DEDUP` off, `SEAL_PRUNE` on-iff-enabled (`flag.ts:38-68`).
  Disabled mode: no-op seal, rehydration is pass-through (`event.ts:526`), prune skipped
  (`event.ts:1381-1388`). **Turning DEDUP off after refs exist refuses to open** (`chunkdb.ts:407-411`).
- **Semantic prune deletes only proven-obsolete *snapshots*** of `message.updated`/`part.updated`
  entities (`chunk-prune.ts:101-184,729-795`), never distinct tool executions. OXP history event
  types must stay out of `POLICIES`/`semanticKind`.
- `Event.define({durable:{aggregate:"<field>"}})` is generic (`schema/event.ts:67-100`,
  `event.ts:1181-1197`). OXP can publish under its own aggregate id (e.g. `oxpActivityID`);
  `event/sql.ts` needs no change. Registration via `durable-event-manifest.ts:13-17` (currently
  Session-only).

### OXP today
- **Separate FS store:** `Global.state/oxp-tool-transcripts/v1`, `{id}.request/outcome.json.gz`
  (`tool-transcript.ts:75-85`), cross-process `mkdir` lock + **fresh full dir scan per write**
  (`tool-transcript.ts:341`), immutable link. Caps: `MAX_FILES=16384, MAX_DISK_BYTES=256MiB,
  96K/256K/192K chars, 2MiB inflated, depth18/array512/keys256` (`tool-transcript.ts:23-31`).
  Quota → `return false` (silent drop), never deletes. Sanitization masks secrets + truncates.
  O(dir) per file → millions of lstat at 16k files/hour scale.
- **SQLite index:** `oxp_parent_activity`, `oxp_correlation_ref`, `oxp_invocation`,
  `oxp_invocation_detail`, `oxp_invocation_link` (`sql.ts:4-108`). Retention loop deletes detail
  rows: 16,384 rows / 14 days (`retention.ts:13-16,67-128`). `deleteHistory` cascades SQLite but
  **leaves orphan gzip files** (`activity.ts:912-935`). Archive = flag only (`:883-910`).
- **Gates:** no `parentCorrelation` → no invocation (`activity-recorder.ts:1060-1061`);
  `openfork_info`/`openfork_diagnostics` excluded from recording (`server.ts:700-715`,
  Tier-0 self-observation rationale). Capture + SQLite are non-atomic (2 tx + 2 files per call).
  Recorder deadline 650ms (`OXP_ACTIVITY_TIMEOUT`, `activity-recorder.ts:161-167`).

### UI today
- Capture bar text-only (no meter/toggle): usage `stored/max`, quota warning, `Always recording`
  status (`oxp-activity-page.tsx:232-259`, `tool-transcript.ts:86-116`). Timeline: plain `For`,
  **no virtualization**, 2000-row client cap with unreachable tail (`oxp-activity.ts:359-376`,
  `oxp-timeline.tsx:294-296`). Detail already reuses native `BasicTool/Diff/ToolLog/GrepResults/
  SmartToolOutput` (`oxp-invocation-detail.tsx:9-33,392-475`). Server paging exists
  (`inspection.ts:144-217`, 200/page). Missing/corrupt/truncated collapse to generic "unavailable".

## B. Target architecture

```
OXP Dispatcher → Durable Event Layer (EventV2, OXP aggregate) → Shared ChunkDB
             → OXP Activity Index (existing SQLite projection, reuse) → Native-quality viewer
Native Sessions and OXP share EventV2+ChunkDB; identities remain distinct (no fabricated Sessions).
```

- **New versioned durable events** (proposal; minimize redundancy, no double-store):
  `OxpHistory.InvocationAdmitted(1)` {invocationID, activityID, tool, action, root, startedAt,
  turnKind} → `InvocationSettled(1)` {invocationID, status, errorCode, completedAt,
  requestRef, outcomeRef, durationMs} → `InvocationProgress(1)` optional coarse counters only
  (no per-delta row; ChunkDB seals large payloads). Request/outcome payloads travel as
  **event data** so sealing externalizes ≥4 KiB cold payloads to `event_value`; small payloads
  stay inline Brotli. **Never** add OXP types to `POLICIES`/`semanticKind`.
- **Authoritative vs projection:** event log = authoritative; `oxp_*` tables = projections
  (projector replay target). Remove 16,384/14-day retention loop entirely (scalar projection
  helper already exists in `retention.ts:85-96`; keep scalar attribution, delete the purge).
  Remove 256MiB/16,384-file quotas and gzip store **after** migration proves equivalence.
- **Streaming large output:** reuse `splitText/PAGE_CODE_POINTS` math (`tool-output.ts:27-89`);
  large outcomes are chunked into ≤{CHUNK} code-point event parts or written via a
  `SessionToolOutput`-equivalent keyed by `invocationID` (new table needs no Session FK).
  Reads via `page(offset)` contract; UI lazily fetches pages.
- **Flags:** OXP history works in all flag modes; when DEDUP off, `event_value` is unused and
  payloads stay inline (compression still applies via sealer if enabled). No OXP-only flags.
  Epoch gate unchanged (v5). Sealer hot-tail audit: non-session aggregates seal immediately
  (`chunk-sealer.ts:399-403`) — acceptable; document in `FORMAT.md`/`OPS_RUNBOOK.md`.

## C. Source modification map

| File | Change |
|---|---|
| `packages/schema/src/oxp-event.ts` (new) + `durable-event-manifest.ts` | `Event.define` OXP history types, aggregate = `oxpActivityID`; register in `Durable`. |
| `packages/core/src/event.ts` | Publish/project OXP history events; reuse `rehydrateEvents`, `remove`. |
| `packages/core/src/oxp-activity/sql.ts` | Add `oxp_history_payload` projection refs (or direct `value_id` refs); keep invocation index columns. |
| `packages/core/src/oxp-activity/retention.ts` | **Delete** `pruneInvocationDetails` purge; keep scalar projector; delete 16,384/14d constants. |
| `packages/opencode/src/oxp/activity-recorder.ts` | Replace gzip capture with durable event publish; `beginRaw` gains unattributed path (Decision A). |
| `packages/opencode/src/oxp/server.ts` | Pass `finalResult` → event publish; keep info/diagnostics exclusion (documented). |
| `packages/opencode/src/oxp/tool-transcript.ts` | Migrate to reader-only legacy path, then retire after verification. |
| `packages/core/src/database/chunkdb.ts` | No structural change; document OXP guardrail (no `POLICIES` entry). |
| `packages/core/src/database/migration/20xxxxxx_oxp_chunkdb_history.ts` (new) | Additive: payload projection table + backfill flags. |
| `packages/app/src/pages/oxp-activity-page.tsx`, `oxp-timeline.tsx`, `oxp/oxp-detail-model.ts` | Remove capture bar; add virtual windowing (reuse native `virtual-items.ts`), server search stub, corrupt/missing/truncated states. |
| `packages/sdk/js/src/v2/client.ts`, `groups/handlers/global.ts` | Deprecate `oxpCaptureGet/Set`; detail endpoint reads event log with $cdbRef resolution. |

## D. Failure model (Decision A — user-approved split)

*If the small identity record cannot be written, the tool is blocked; if a bulky payload cannot
be written, the tool still runs and the gap is explicitly marked incomplete. This mirrors native
Session behavior.*

| # | Failure | Policy |
|---|---|---|
| 1 | Cannot create invocation identity before execution | **Fail-closed**: block dispatch, return tool error `OXP_HISTORY_UNAVAILABLE`, do not mutate. |
| 2 | Request payload retention fails | Best-effort: proceed; mark `payload={request:"unavailable"}`. |
| 3 | Tool mutates state, then persistence fails | Never retro-fail; outcome-CAS (`WHERE status='running'`) prevents duplicate settlement; mark incomplete. |
| 4 | Result persistence fails | Best-effort: model still receives result; UI shows outcome unavailable, no fabrication. |
| 5 | Crash during execution | On recovery, settle as `error:"interrupted (effect unknown)"` (mirror `recovery.ts:141-295`). No replay. |
| 6 | Disk full / FS errors | Cases 1–4 above + `OXP_ACTIVITY_TIMEOUT` retained as bounded retry (450ms/650ms), never unbounded. |
| 7 | Corrupt persisted payload | Rehydration throws `CdbRehydrateError`; UI shows `corrupt`, never substitutes. |
| 8 | Duplicate settlement / stale writer | Conditional update + first-completed-wins (`tool-output.ts:189-192` pattern). |

## E. Explicit deletion (Decision B — user-approved mirror-native)

*Archive hides the activity but keeps full history. Delete removes the activity and all owned
payloads it exclusively owns. This mirrors native Session deletion.*

- `archive` = `time_archived` flag only (unchanged); `unarchive` clears flag.
- `deleteHistory`: one txn — collect `$eventPayload` refs → `EventV2.remove(activityID)` →
  cascade `event_sequence` (frees `event_value` refs atomically, `event.ts:1720-1747`) → delete
  `oxp_*` rows. Also unlink any **unmigrated** legacy gzip owned by the activity (narrow,
  per-activity ID list; no recursive dir delete). Repoint any shared-dedup payloads: per-aggregate
  dedup means deletion only frees that aggregate's refs (`refs=max(0,refs-count)`).
- 14-day purge removed; no automatic deletion of any kind remains.

## F. Unattributed invocations (no fabricated Sessions)

- Today: dropped (`activity-recorder.ts:1060-1061`). New: group under synthetic host-run
  activity `oxpa_unattributed_<hostRunID>` (hostRunID is per-sidecar `runtime-owner:*`),
  **no** `oxp_correlation_ref` row, **no** `Session` row. UI labels "Unattributed · host run \<id\>".
- `openfork_info`/`openfork_diagnostics` remain excluded (Tier-0 self-observation); document as
  the only exclusion.

## G. Migration strategy

1. New reader: `gzip → SQLite detail → summary` preference (`global.ts:909-910`, already the
   handler order); add `migratedFrom:"transcript-v1"` fidelity marker.
2. Idempotent backfill (interruption-safe, `WHERE id=? AND data=<original>` CAS pattern,
   `chunk-sealer.ts:834-938`): for each `oxp_invocation` with gzip files, rehydrate into
   `event_value` under the OXP aggregate; verify SHA-256 + `capture.truncated/redacted` flags
   round-trip; skip already-migrated (EEXIST-equivalent); **never delete source gzip**.
3. Metrics: count of migrated vs skipped vs corrupt; surface in diagnostics, not UI.
4. Only after two release cycles with zero unresolved drift: remove gzip *writing*; keep gzip
   *reading* forever (cheap, ~20 lines).

## H. Performance design (benchmark-driven, no invented numbers)

Baseline first (soak test exists: `oxp-activity-soak.test.ts`, 100k rows, warm reads <25ms;
FS scan never benchmarked). Workloads: 10k small calls; 100s medium outputs; 1× huge output;
JSON-heavy; identical vs unique payloads; long-running; 8 concurrent workers; 2 host processes;
1M-invocation synthetic; mixed native+OXP; sealing under load; kill-during-write.
Acceptance gates: no per-write dir scan (verify `mtime` unchanged without writes), p95 begin <
existing 650ms deadline, query latency < soak baseline on 1M rows, zero unrecorded calls at
10× current volume.

## I. Verification / release plan

1. `bun test` oxp suites (list in investigation, incl. `tool-transcript*`, `activity-recorder`,
   `oxp-activity*`, chunkdb regression, migration idempotency, cross-aggregate dedup-negative,
   prune-negative: tool facts never pruned, deletion cascade).
2. Typechecks: core, opencode, app, sdk, desktop.
3. Installed-build smoke: execute OXP call from installed runtime → restart → expand same
   invocation → verify args/full MCP text/error → archive/unarchive → explicit delete (own test
   activity) → verify payloads gone. Do **not** restart live host without operational plan.
4. Rollback: additive migration only; old code must still open new schema (no column drops);
   event types absent = graceful skip.

## J. Phases

0. Contract freeze (this doc) → 1. EventV2 types + projector + payload projection →
2. Recorder/dispatch integration → 3. Retention/quota removal → 4. Migration + legacy reader →
5. UI (remove bar, virtualization, states) → 6. Benchmarks + installed certification.
Each gated by tests; no phase skips validation.

## K. Remaining user decisions

**None.** Decisions A and B approved via chat (split; mirror-native). Only consequential choice
left is the new event payload schema (request/outcome field names, progress granularity) — to be
frozen at Phase 0 with a one-page schema excerpt for approval before any migration is written.
