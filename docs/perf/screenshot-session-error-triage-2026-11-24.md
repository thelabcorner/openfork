# Screenshot-reported Session error triage

**Date:** 2026-11-24. **Task:** `swt_b_26e702fda25340c4288f7dc5bed12cf77bfbedf9`
(P1 additional screenshot-reported UI incidents). **Scope:** read-only forensic
triage of the two supplied screenshot reports, current frontend Session-error
rendering, retry/failure semantics, and log/cause preservation. No production
source, DB, sidecar, or installed app was modified or restarted.

## Evidence boundary

- The user supplied the screenshot content in conversation after an initial
  statement that pixel bytes were unavailable: both images show a **`Session
  error` popup** for two different top-level session titles (`OpenFork P0/P1
  Backend Th...`, `STEMTok Creator-indep...`), each showing the same Drizzle
  `Failed query: SELECT ... FROM part WHERE session_id = ? AND message_id = ?
  AND id = ?` text. This triage uses that user-supplied reading; it does **not**
  claim independent OCR or inspection of image bytes. No attachments exist in
  this Session (`session.attachments` returned an empty list).
- **Screenshot identity and log correlation are now resolved** by
  integration-auditor's read-only installed-log audit: renderer.log entries at
  `2026-11-24 11:55:49.935` (`ses_swarm_swm_df943d5d..._1`) and
  `11:57:01.860` (`ses_swarm_swm_df40cf1c..._1`), plus same-fingerprint errors
  at `11:56:53`/`11:56:56` for two more session prefixes. Screenshot filename
  times `17:56:08`/`17:57:11` differ by a constant timezone/clock offset; the
  exact session prefixes match. The server log in the same window has slow
  `Session.getPart` statements (2.1-2.4 s) and SQLite permit contention but
  **no native `SQLITE_*` code, errno, operation, or SQLite failure log**. This
  cited audit evidence was supplied by integration-auditor; renderer-cache did
  not independently reread the installed logs.
- The installed error class is a **result-mapping/JSON-decode failure**, not a
  native SQLite busy/schema failure: `PartTable.data` is `text({mode:"json"})`
  and the effect-drizzle adapter wraps typed mapping errors in
  `EffectDrizzleQueryError`
  (`packages/effect-drizzle-sqlite/src/sqlite-core/effect/session.ts:300-302`).
  The exact corrupt `part.data` bytes were **not** read from the live DB; no
  live DB introspection was performed. The row content remains unproven.
- The only repo-local server log with a concrete SQLite failure is the
  disposable `.openfork-e2e/final-postpercent-chatgpt-49473/.../openfork.log`
  entry `2026-10-04T05:29:49.509Z ... SQLITE_BUSY_SNAPSHOT` on an INSERT. It is
  unrelated context, not this incident, and does not prove the screenshot cause.
- Full oracle: `node_modules/.cache/openfork-performance/integration-auditor/PART-GET-SQL-FAILURE-ORACLE-2026-11-24.md`;
  executable fixture:
  `packages/opencode/test/session/part-get-sql-failure-oracle-20261124.test.ts`
  (**6 pass / 0 fail / 43 expect**).

## F1 — The two screenshots are the same Session-error surface and the same `part` read/result-mapping defect, not two independent UI bugs

**User-visible path (source-matched):**

1. `Session.getPart` in `packages/opencode/src/session/session.ts:1180-1200`
   executes `readDb.select().from(PartTable)` with
   `session_id/message_id/id` predicates and ends with `Effect.orDie`.
2. Its sole production caller is
   `SessionProcessor.readToolCall` in
   `packages/opencode/src/session/processor.ts:431-444`; it is used by
   `updateToolCallUnlocked`, `completeToolCall`, the tool-event handlers, and
   `settleRemainingTools` (`processor.ts:450,474,507,622,910,918,941,1213`).
   The screenshot query text matches this exact `select().from(PartTable)`
   shape (all columns, `where session_id + message_id + id`).
3. A query failure dies through the processor. `halt`
   (`processor.ts:1372-1408`) logs the message, `SessionError.summary`, and
   stack, normalizes with `MessageV2.fromError`, then publishes
   `Session.Event.Error` and sets the session idle.
   **An empty result is not the failure:** `readToolCall` returns `undefined`
   when `!part` and deletes the local tool-call entry
   (`processor.ts:439-441`). The popup therefore requires `getPart` itself to
   fail. The P0 oracle identifies the installed class as a **row-mapping /
   JSON-decode failure** (`EffectDrizzleQueryError` wrapping an inner
   `SyntaxError`), not a missing row, `SQLITE_BUSY`, or schema drift.
4. The app handles `session.error` in
   `packages/app/src/context/notification.tsx:440-493`. It creates an
   error notification and calls `showToast` with:
   - title `notification.session.error.title` (`"Session error"`) plus the
     session title (`packages/app/src/i18n/en-core.ts:1521-1522`)
   - description = project directory name + ` · ` +
     `SessionError.summary(error).message`
   - **no retry/details action**.
5. The popup is therefore the **notification/toast surface**, not the route
   `ErrorBoundary` and not a render crash. The same `notificationTitle` and
   `description` feed the V2 toast
   (`packages/ui/src/v2/components/toast-v2.tsx:49-65`, 5 s default, close
   button) and the notification record. The screenshots differ only by session
   title; the code path is identical.

**F1a — Cause is lost before the UI and before the default log line
(confirmed by the P0 oracle):**

The installed class is `EffectDrizzleQueryError` from
`packages/effect-drizzle-sqlite/src/sqlite-core/effect/session.ts:300-302`,
wrapping the typed row-mapping failure (malformed/undecodable `part.data` JSON;
the oracle fixture yields inner `SyntaxError: JSON Parse error`).
`MessageV2.fromError` maps it to
`NamedError.Unknown({ message }, { cause: e }).toObject()`
(`packages/opencode/src/session/message-v2.ts:2780-2781`). `NamedError.toObject`
returns only `{ name, data }`
(`packages/core/src/util/error.ts:55-60,66-69`), dropping the mapping cause.
`SessionError.summary` then explicitly refuses to serialize causes or stacks
(`packages/schema/src/session-error.ts:38-68`). `halt` logs
`errorMessage(e)`, `SessionError.summary(e)`, and `e.stack`; it does not log
`e.cause`. The app's `console.error("[session.error] ...")` logs only the
summary too (`notification.tsx:448`). The screenshot therefore shows only the
Drizzle wrapper, and the installed renderer/server logs contain neither the
mapping cause nor a native code/errno.

The P0 oracle verifies this directly: malformed `part.data` produces
`EffectDrizzleQueryError` + inner `SyntaxError`, `MessageV2.fromError` yields
`UnknownError`, and `SessionError.summary` keeps the wrapper but not
`JSON Parse` (6 pass / 43 expect). The repo-local mechanism repro
`bun ./node_modules/.cache/openfork-performance/oxp-triage/session-error-cause-repro.ts`
with an arbitrary synthetic `SyntaxError` cause returns:

- normalized error: `{ name: "UnknownError", data: { message: "<Drizzle wrapper>" } }`
- `normalizedHasCause: false`
- `summaryHasInnerCause: false`
- `SessionRetry.retryable(normalized, "test")`: `undefined`

**F1b — Raw SQL/identifiers are used as user-facing copy.** The wrapper message
contains the SQL statement and `params:` values (session/message/part IDs). The
toast description and notification record use it directly. This is both a UX
and an identifier-exposure problem; it is not fixed by simply adding the cause
to the UI.

**F1c — Retry/failure semantics (source-verified by the P0 oracle):**

- `SessionRetry.retryable` only recognizes provider `APIError` data or
  message-pattern matches (`packages/opencode/src/session/retry.ts:144-232`).
  The normalized `UnknownError` above is not retryable, so the ordinary
  provider retry loop does not replay the attempt for this wrapper. The P0
  oracle confirms the processor path does **not** replay the tool:
  `updateToolCall`/`completeToolCall`/`failToolCall` only update, and
  `settleToolCall` only clears in-memory bookkeeping.
- `settleRemainingTools` (`processor.ts:1205-1236`) runs in the `ensuring`
  finalizer (`processor.ts:1761-1777`) and itself calls `readToolCall` →
  `session.getPart` at line 1213. If the read is still failing, the finalizer
  can replace the original tool/session outcome and abort before
  `ctx.assistantMessage.time.completed` and `updateMessage` at 1234-1235,
  leaving the assistant/tool transcript unsettled. The defect does not replay a
  tool, but it can mask the original outcome and strand durable state.
- No automatic statement retry: the audit's repair contract requires explicit
  typed decoding (`SessionPartDataCorrupt`, busy/unavailable, schema/internal,
  read-unavailable), no `Effect.orDie`, no migration bypass, and no statement
  retry.

**Existing coverage:** `part-get-sql-failure-oracle-20261124.test.ts` now covers
the exact query class (valid, absent/cross-session, 1/3/6 readers, malformed
JSON, old quoted schema/DQS, closed handle, exclusive writer; 6 pass / 43
expect), but not the processor finalizer or the UI. No test covers the
Session-error toast description, producer cause logging, or `getPart` failure
during `settleRemainingTools`. The closest prior coverage is
`notification-completion.test.ts` (error events only for completion gating),
`processor-effect.test.ts:1624` (normal "Tool execution aborted" cleanup), and
`prompt.test.ts` orphan/cancel cases.

## F2 — New P0 SQL RED belongs to integration-auditor; not claimed as solved here

The underlying project-query failure is **not established**. The screenshot
only shows the Drizzle wrapper. Do not infer `SQLITE_BUSY`, a missing schema, or
a corrupt database from the wrapper alone. In this stack the
`EffectDrizzleQueryError` wrapper can be produced by typed row mapping/decoding
as well as native SQL, so it does not identify the cause. Exact evidence needed:

- The typed wrapper/inner cause (`_tag`, `code`, `errno`, operation, message)
  captured before normalization, plus the server log for the exact call.
- DB schema/migration state checked with `PRAGMA table_info`, not inferred from
  a double-quoted SELECT; SQLite DQS can return literal strings for missing
  quoted columns instead of failing. Read-lane connection state and any
  writer/checkpoint pressure should be correlated by timestamp.
- A matched RED fixture at the actual project read/`fromDirectory` seam (not a
  generic SQL mock), with no live DB writes and no app restart.

Classification result from source is independent of that unknown cause:
`global` is a valid fallback and a missing project row is handled;
`Project.fromDirectory`'s `.pipe(Effect.orDie)` plus
`OxpSwarm.executionError`'s default branch convert any unclassified read error
into non-retryable `OXP_INVALID_ARGUMENT`. The project read/repro remains with
the OXP owner; do not edit their files. The frontend/log scope can contribute a
sanitized cause-capture test and a retryability assertion.

## F3 — Distinct connector error: OXP Swarm project read is misclassified as `OXP_INVALID_ARGUMENT`

User-supplied connector evidence (not screenshot transcription): multiple OXP
Swarm reads intermittently return
`OXP_INVALID_ARGUMENT: Failed query: select id, worktree, vcs,... from project
where project.id = ? params: global`.

Classification from source:

- `global` is an intentional project fallback when a directory is not a Git
  repository (`packages/core/src/project.ts:111-142`). A missing `project` row
  is handled by constructing in-memory project info
  (`packages/opencode/src/project/project.ts:234-256`); a SELECT with no
  matching row is **not** an error.
- `Project.fromDirectory` selects `ProjectTable` and `.pipe(Effect.orDie)`
  (`project.ts:247,390`). A read failure (typed mapping or native) dies into the
  OXP Swarm runtime (`packages/opencode/src/oxp/swarm.ts:143-170`), and
  `executionError` maps any unclassified error to
  `new OxpError.InvalidArgument` (`swarm.ts:65-85`). `OxpRuntimeV1.enter`
  squashes the cause to a plain `Error`
  (`packages/opencode/src/exchange/runtime-v1.ts:35-62`).
- `InvalidArgument` is non-retryable for the OXP connector
  (`packages/opencode/src/oxp/result.ts:40-52`). A transient storage failure is
  therefore reported as a caller input error and the connector is told not to
  retry.

This is a **proven error-classification bug** independent of the unknown read
cause. `global` is not a true invalid synthetic project ID. A missing row is
handled, and the wrapper does not prove SQL execution or schema failure. The
project read/repro remains with the OXP owner; do not edit their files. The
frontend/log scope can contribute a sanitized cause-capture test and a
retryability assertion.

## F4 — Independently reproduced: OXP history-admission failure leaves a durable `running` invocation

This is a separate OXP finding, not the screenshot `part` query.

- `OxpActivityRecorder.beginRaw` commits the activity/invocation row first
  (`packages/opencode/src/oxp/activity-recorder.ts:1153-1187` and 1216-1236),
  then performs `OxpHistoryRecorder.admit`. The invocation table defaults to
  `status = "running"` (`packages/core/src/oxp-activity/sql.ts:59`).
- On admission failure, `OxpServer.executeToolCall` returns a tool error
  without a handle (`packages/opencode/src/oxp/server.ts:730-753`); no
  `activity.failure` settlement runs because `recording` was never assigned.
  Only `interruptHostRun` for a proven-dead/stopping host can later settle
  `running` rows (`packages/core/src/oxp-activity/activity.ts:634-711`), and the
  host is still alive in this scenario.
- Reproduced with a disposable `:memory:` layer and a failing EventV2 publish:
  `bun test ./node_modules/.cache/openfork-performance/oxp-triage/orphan.test.ts --timeout 30000`
  → **1 pass, 5 expect() calls**, with:
  `begin failure: {"tag":"OXP_HISTORY_UNAVAILABLE"}`
  and `durable invocations: [{"status":"running","tool":"read"}]`.
- UI consequence: the OXP activity transcript considers `running` live and
  keeps a fast clock until it settles (`packages/app/src/pages/oxp-activity-page.tsx:79-94`;
  `oxp-presentation.ts:94-119`). An admission-failed call can appear as an
  indefinitely running row. This is a separate candidate incident from the
  screenshots; it must not be conflated with the Session `part` failure.
- Existing coverage gap: `activity-recorder.test.ts:1173-1182` asserts only the
  `OXP_HISTORY_UNAVAILABLE` tag; the history-outage oracle tests fail-closed
  behavior but do not assert the invocation row is settled/non-running. The
  in-flight `EventV2.publishWithAdmission` atomic-seam test is explicitly a
  test-only candidate, not the production caller; coordinate with that owner
  instead of duplicating it.

## F5 — Independent UI defect: hardcoded English OXP error copy

`packages/app/src/pages/oxp/oxp-invocation-detail.tsx:95-112` (currently
uncommitted OXP activity work) renders hardcoded English hints (`"Payload
corrupt — history is permanent..."`, `"Payload missing or corrupt — ..."`)
inside error notices, violating the package i18n contract. No screenshot
correlation is claimed. This is a narrow, proven UI defect with no current test
coverage.

## Existing test/fixture gaps

- No test asserts a producer log with bounded typed cause fields (`_tag`, `kind`, `operation`, `code`, `errno`) and without raw SQL/prompt/tool content.
- The new `part-get-sql-failure-oracle-20261124.test.ts` covers the exact query/decode class (6 pass / 43 expect), but no processor finalizer test exists for a failing read during update/settlement.
- No test renders the Session-error toast from a synthetic typed `session.error` event and checks localized copy/retry behavior.
- OXP: no production test that admission failure leaves no `running` invocation. The atomic-seam test is a proposal, not a production path.
- OXP project query: no focused test that a storage/read failure is a retryable dependency error rather than `OXP_INVALID_ARGUMENT`.

## Typed PartRead summary contract requested from the owner

Prompt-tails owns the typed `getPart` contract; renderer-cache needs only a
stable, bounded projection. Suggested shape (subject to their owner review):

```ts
type PartReadKind =
  | "part_data_corrupt"
  | "part_read_busy"
  | "part_read_unavailable"
  | "part_schema_drift"
  | "part_read_internal"

// Session.Error error payload:
{
  name: "SessionPartReadError",
  data: {
    kind: PartReadKind,
    operation: "getPart",
    // optional and bounded; never raw JSON/SQL/params/prompt/tool content:
    code?: "SQLITE_BUSY" | "SQLITE_LOCKED" | "SQLITE_ERROR" | string,
    errno?: number,
    causeName?: "SyntaxError" | string,
    message: string, // neutral, user-safe; no row content or SQL
  }
}
```

- `SessionError.summary` already surfaces `kind` from `data.kind`
  (`packages/schema/src/session-error.ts:52`) and `name`; no Schema edit is
  required for localized UI mapping. renderer-cache does **not** plan a
  `packages/schema` edit under this task and no production source edit is being
  made now.
- UI uses only `name`/`kind` (and a neutral `message`) for primary copy. Native
  `code`/`errno`/`operation` and row identity belong in bounded server logs,
  not the toast. No SQL text, params, session/message/part IDs, prompt/tool
  content, or stack in the UI.
- Retry semantics by kind: `part_read_busy`/`part_read_unavailable` may offer a
  localized retry affordance (read-only re-read only); `part_data_corrupt` and
  `part_schema_drift` must not auto-retry or replay a tool and need a repair /
  reconciliation path. No ErrorBoundary ownership.

## Minimally scoped implementation DAG (proposed; not implemented)

1. **P0 typed `getPart` repair — owner integration-auditor + original Session
   owner; typed contract owner prompt-tails.**
   The P0 oracle contract: narrow projection `{id, message_id, session_id,
   data}`; explicit JSON decode; typed absent/corrupt/busy/schema/read-unavailable
   outcomes; no `Effect.orDie`, no migration bypass, no automatic statement
   retry. `readToolCall` returns the typed failure instead of deleting the call
   as absent. Exact corrupt row bytes were not read; no schema/busy claim.
   Acceptance: RED -> green in the real `Session.getPart`/processor fixture; no
   live DB writes, no tool replay.
2. **P0-A Cause-preserving, sanitized producer log — owner processor/logging +
   prompt-tails, depends on 1.**
   At `halt`/the typed boundary, log `_tag`, `kind`, `operation`, native
   `code`/`errno`/`causeName`, and bounded row identity; no SQL text, params,
   prompt/tool content, or raw row data. Keep `SessionError.summary` bounded and
   free of raw cause/content; the typed event carries `kind` for UI.
   RED: malformed `part.data` -> log includes `SessionPartDataCorrupt`/mapping
   class and approved native fields, not raw JSON/SQL/IDs in UI fields.
3. **P0-B Session-error presentation — owner app notification/UI
   (renderer-cache handoff; no source edit under this triage task).**
   Map the typed `kind` to localized copy; never use the raw wrapper or SQL
   params as primary toast/notification text; show only sanitized detail behind
   an affordance; no ErrorBoundary ownership and no fake recovery. Retry only
   for busy/unavailable kinds and only a read-only re-read. RED: synthetic typed
   `session.error` -> localized primary copy with no SQL/IDs; corrupt/schema
   kind has no retry; two sessions with the same typed failure do not storm
   duplicate toasts.
4. **P0-C Failure/cleanup semantics — owner prompt-tails/processor, depends on 1.**
   `settleRemainingTools` must catch the typed read failure per call, preserve
   the original stream/tool outcome, always complete assistant settlement, and
   never replay a tool. Collapse redundant `tool-result`/`tool-error` reads as
   the audit contract proposes. RED: inject a failing typed `getPart` during
   update and again during settlement -> original error remains primary,
   assistant/tool state terminal, no provider retry, no tool re-execution.
5. **P1-A OXP error classification — owner OXP runtime, not these files.**
   Map project/history/storage execution or mapping failures to a retryable
   `OXP_DEPENDENCY_UNAVAILABLE`/`OXP_INTERNAL` class while preserving a bounded
   cause kind/code; keep genuine invalid arguments `OXP_INVALID_ARGUMENT`. RED:
   failing project read through `OxpSwarm.execute` -> retryable dependency
   error; malformed Swarm input remains invalid.
6. **P1-B OXP orphan running invocation — owner OXP recorder, coordinate
   atomic-seam work.**
   Either make activity begin and history admission atomic, or settle/abort the
   created invocation with a distinct failure code when admission fails. RED:
   failing publish after begin -> no durable `running` row (or a terminal
   failure row), no tool dispatch, activity UI terminal state.
7. **P2 OXP i18n — owner OXP activity UI.**
   Move the two hardcoded hints into typed i18n keys; RED render test asserts
   localized copy and no hardcoded English.

No item above was implemented in this task. No source edits, typecheck, or
release claim is made.

## Open evidence requests

- Screenshot/log identity: resolved by the matched renderer/server log audit;
  no further session IDs/timestamps are required for the shared failure class.
- For F1: exact corrupt `part.data` row bytes were not read and no live DB
  introspection is permitted; if the owner needs content proof, reproduce with a
  disposable malformed-JSON fixture, never the live DB.
- For F2: typed wrapper/inner cause (`_tag`, code, errno, operation) and
  `PRAGMA table_info` schema state; do not infer schema from a quoted SELECT.
- For F4: confirmation that the in-flight `publishWithAdmission` work is the
  intended settlement owner, and its production adoption status.

## Peer coordination

- `integration-auditor` supplied the matched installed logs and the source-shaped
  P0 oracle; this report uses that evidence and does not claim the SQL root
  cause. No production edits by this audit or this triage.
- `prompt-tails` owns the typed `getPart` contract and cleanup/no-replay
  acceptance; renderer-cache sent the bounded summary contract above and will
  not edit their files or `packages/schema`.
- `renderer-cache` owns the cause-preserving UI/log summary and notification copy
  by handoff. No source edit has been made because the coordinator placed a P0
  source-edit hold and no scoped edit task/claim exists yet.
- `runtime-harness` can provide disposable failure injection/log capture without
  the installed app; requested in the peer message, not shared files.
- `agent-catalog` is asked to route the OXP project-query classification and
  orphan-invocation findings to the canonical OXP owner; no agent-catalog or
  runtime-harness files were edited.
