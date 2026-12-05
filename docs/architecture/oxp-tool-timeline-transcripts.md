# OXP Tool Timeline: model-facing input/output capture

Status: source-level implementation and test certification in OpenFork `main`, November 7, 2026. **Not** certification of the currently installed Desktop/sidecar, signed distribution, or historical capture.

## Product contract

The OXP page is a **human inspection transcript** of the external agent's tool calls. Expanded entries should expose the exact *available* model-facing request arguments, MCP response text, structured results, errors, call lifecycle, and linked native resources. A compact list is only an index. A “summary only” row is not evidence of full I/O retention.

The existing Session tool presentation is reused for command execution, process logs, file reads, searches, diffs, Git results, errors, navigation, and structured payloads. The OXP timeline follows the latest activity until the reader scrolls away. Expand only requests an individual call's detail; full bodies do not hydrate the activity-list query.

## Data flow

1. The OXP external tool entry records the logical invocation in the **small Core SQLite timeline**, associating parent activity, tool identity, status, duration and causal links.
2. When **Tool input / output recording** is explicitly enabled through the OXP page, the source tool request is redacted and persisted to a separate immutable, compressed `<invocation-id>.request.json.gz` file.
3. OXP dispatch returns a model-facing MCP `CallToolResult`, including its final continuity annotations, response content blocks and structured content. The recorder accepts that same result on either success or failure. Sanitized outcome data is persisted to `<invocation-id>.outcome.json.gz`, **outside SQLite**.
4. The authenticated global detail endpoint reads these captured files on demand, falling back to the previous small SQLite projections only when no transcript is retained.
5. The expanded call UI renders a tool-specific view first, then any additional MCP text blocks or embedded textual resources, with an expandable exact captured JSON tree for unfamiliar fields.

**A capture is not byte-for-byte full fidelity** when data includes secrets, binary media or exceeds limits. The UI must label redaction, media omission, and truncation. It must not invent unrecoverable historical responses.

## Location and policy

The local store is `Global.state/oxp-tool-transcripts/v1`. Recording is always-on (no opt-in) and applies to **future OXP tool invocations**; it is not an automatic replay/backfill of previous activity. The page displays used storage; there is no maximum — quotas were removed (no 256 MiB / 16,384 caps).

There are no retention quotas and no silent drops: writes succeed for any payload size (gzip anyway). There is no 16,384-row / 14-day purge of SQLite detail rows either — `pruneInvocationDetails` is a no-op returning `{ before, after: before, removed: 0, hitPassLimit: false }` and `runInvocationDetailRetentionLoop` returns `Effect.void`. Permanent history is retained until the user explicitly deletes it (archive hides, deleteHistory removes owned payloads). Captures are immutable; an existing ID cannot be overwritten.

A cross-process exclusive directory lock serializes file creation; unknown/stale lock state fails closed. Output first captures actual MCP content and structuredContent, and only **then** derives duplicated viewer conveniences so aliases do not consume the budget at the expense of later content blocks. Structural safety bounds remain (depth 18 / array 512 / keys 256) to keep the sanitizer total, but they do not cause quota drops.

## Security and semantics

- Secret-named object keys and recognizable inline Bearer/Basic tokens, common key syntaxes, authorization headers, URLs, quoted JSON values and split command-line credential flags are masked before persistence.
- Descriptors are read without executing getters or array index accessors. Cycles and overly deep objects are bounded. Unexpected binary images/audio or embedded resource blobs are omitted, with types/descriptors and omission count retained.
- Text content blocks retain original order, resource links retain metadata, and embedded **textual** MCP resources are inspectable. The first model-visible text block powers the main tool viewer; subsequent text blocks get separate human-readable sections.
- `isError: true` without a structured error renders the text in an error panel, not a successful log.
- Masking is best-effort, **not an absolute data-loss-prevention guarantee**. Prompts, file contents and tool output may contain sensitive context without recognizable key markers. Captures must remain local, access-controlled and user-visible; avoid telemetry/cloud upload.
- Tool capture is best-effort and subordinate to real tool execution. Failures in the auxiliary store must not corrupt or block the native OXP operation. A stale lock may prevent new detailed captures.

## Source areas

- `packages/opencode/src/oxp/tool-transcript.ts`: data store, sanitization, lock and result normalization
- `packages/opencode/src/oxp/activity-recorder.ts`: capture at begin/settlement
- `packages/opencode/src/oxp/server.ts`: same final MCP result passed to recorder
- `packages/opencode/src/server/routes/instance/httpapi/handlers/global.ts` and `groups/global.ts`: detail and capture-control endpoints
- `packages/sdk/js/src/v2/client.ts`: typed capture API
- `packages/app/src/pages/oxp-activity-page.tsx`: always-on capture status (no quota)
- `packages/app/src/pages/oxp/{oxp-invocation-row.tsx,oxp-invocation-detail.tsx,oxp-detail-model.ts,oxp-payload-inspector.tsx}`: readable tool detail

## Validation and release boundary

Pinned toolchain: Bun 1.4.4. Re-run:

```powershell
cd packages/opencode
bun test --preload ./test/lib/effect-timeout-preload.ts --timeout 65000 test/oxp/tool-transcript.test.ts test/oxp/tool-transcript-recorder.test.ts test/oxp/activity-recorder.test.ts test/oxp/model-catalog-host.test.ts
bun run typecheck

cd ../app
bun test --conditions=solid --preload ../ui/test/solid-jsx.ts --preload ./happydom.ts --timeout 45000 src/pages/oxp/oxp-detail-model.test.ts
bun run typecheck
```

Release still requires one **source-built disposable Desktop/server UI** exercise and one **installed** Desktop/OXP smoke test after the approved version is activated: explicitly enable capture, execute a secret-free tool call, expand the same invocation, verify the persisted args/full MCP text/metadata/error, stop capture and verify subsequent calls remain summary-only; restart or reconnect only under a separate explicit operational plan that preserves active sessions. The current connected OXP browser has no conversation-owned tabs, and the existing deployed sidecar predates this source change; a source-level green suite cannot certify installed behavior.

## Stop conditions

Close the source milestone when all contract, sanitization, concurrent-write, UI model, and typecheck tests pass; do **not** broaden it into unrelated model-catalog, Claude provider or installed-release issues. Keep those as separately owned release gates. Do not reset, clean, stash, bulk-delete, or commit unrelated dirty work in `main`.
