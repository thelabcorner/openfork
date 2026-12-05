# OXP activity timeline: tool input/output provenance

## Ownership

The OXP tool dispatcher in `packages/opencode/src/oxp/server.ts` produces
actual tool arguments and `OxpResult.CapabilityResult`. The authoritative
recorder in `packages/opencode/src/oxp/activity-recorder.ts` records two
different layers:

1. A small, indexable `safe_summary` on the invocation row.
2. Separate, lazily loaded `oxp_invocation_detail` JSON columns for captured
   request fields and outcome receipts.

Core owns SQLite writes, retention and lookup; the authenticated local
`/global/oxp/invocation/:invocationID/detail` API exposes recorded facts.
The Solid OXP activity timeline is a consumer, not a recording owner.

## Fidelity and honest labels

Request captures are tagged `projection: "safe-request/v1"`. The UI calls
them **Request fields**: they are **not complete raw arguments**. The
recorder selectively projects arguments and sanitizes credentials. A
`process.argv` array keeps token boundaries, but secret-bearing options are
redacted, including a sensitive flag followed by a separate token.

Supported successful calls may have an outcome tagged
`projection: "safe-receipt/v1"`. The UI calls these **Outcome receipt**.
Receipts are **not original tool output**; they retain non-content metadata:

| Tool family | Recorded outcome receipt | Explicitly excluded |
| --- | --- | --- |
| process | handle, workdir, mode, exit code, bytes, duration timestamps, running state, bounded process roster | stdout/stderr, command echo, environment, entire process output |
| find / read | action, result count, paths/line or directory counts, truncation/attachment flags | match text, full file contents, attachments |
| edit / write / patch | path, application state, format, diff truncation, bounded changed-file inventory | original/new text and patch/diff bodies |
| git | mode, branch/ref, root/workdir, exit code, change counts | arbitrary CLI output |
| openfork_worker | bounded worker IDs, titles, agents, execution ownership/running state, group size | prompts, session messages, worker history |
| openfork_session / openfork_request | single structural IDs/model/status when supplied | native Session transcript and request content |
| capability | verified canonical namespace/selector | arbitrary MCP arguments or results |
| openai_files | action/bytes when supplied | transferred file content |
| unknown | no automatic outcome detail | unreviewed arbitrary tool output |

`projection` markers are part of stored JSON; the API remains backward
compatible with older detail rows. Older invocations with only `safe_summary`
show an explicitly labeled *Result summary*. When the full result was never
recorded, no page may invent it or silently re-run a historical mutation.

## Bounds and lifetime

- Each request detail and each outcome detail is limited by Core to 4 KiB.
  Recorder sanitization uses a smaller 3 KiB target.
- Details are evictable after 14 days or when the global 16,384-row cap is
  exceeded; larger successful results never go to SQLite as raw payloads.
- Loading is per expanded tool call, with a bounded client cache. Collapsed
  rows do not fetch or construct individual payload trees.
- Outcome receipts are computed from vetted scalar/structural fields, not by
  parsing full text output. A tool succeeding never depends on optional
  observability succeeding.
- Authorized original resources and session links use the existing
  provenance/navigation surfaces instead of copying content into activity
  records.

## Full-content inspection: separate explicit feature

The current receipts improve diagnostics, **but do not implement a raw
input/output transcript**. Completing that would require an independent,
**user-controlled** local capture policy and a data-plane separate from the
compact activity database. It should address:

- Scope and consent: explicit setting, capture by session/root if useful,
  immediate stop/clear, and verification of local principal authority.
- Sensitive fields and transport: allowlisted source classes or an explicit
  sensitive-content mode; redact secrets before persistence; prevent output
  from crossing an external MCP or telemetry boundary merely because it was
  captured.
- Scalability: bounded per-call capture, chunked output with offset/range
  retrieval, finite storage quotas, age-based purge, and cancellation.
- Accuracy: immutable invocation-relative snapshots, never content inferred
  from current filesystem state or a replayed non-idempotent tool call.
- UI: native code/diff/log viewers, search, copy, truncation and gap markers,
  lazy pagination, source/provenance labels and keyboard-accessible expansion.
- Verification: auth isolation, retention/purge, large stdout/stderr, large
  image/binary results, Unicode, redaction adversaries, burst/concurrent
  calls, cold-vs-expanded timeline performance, light and dark presentation.

Do not respond to the missing-data problem by automatically dumping prompts,
credentials, full file bodies, or arbitrary MCP return objects into SQLite.

## Test evidence

- `packages/opencode/test/oxp/activity-recorder.test.ts` verifies bounded
  captures, durable redaction, worker lists, and recorder timing.
- `packages/app/src/pages/oxp/oxp-detail-model.test.ts` verifies presentation
  truthfulness, specialized sections, worker row links, and safe receipts.
- Existing formatter/timeline tests ensure metadata, sorting, filtering,
  and density do not change.
- Baseline warm recorder timings before this continuation were approximately
  0.408 ms (begin) / 0.226 ms (settle). The new recorder suite measured
  0.391 ms / 0.225 ms in one run; these small differences are measurement
  noise, not a claim of a speed improvement.

## 2026-11-07: Human-inspectable OXP tool input/output (implemented in source)

The historical policy above continues to govern **Core's compact SQLite
history**. It is not the entire OXP timeline implementation anymore. The
separate local capture system is available in the merged `main` working source:

- **Actual source boundary:** `oxp/server.ts` passes the final MCP
  `CallToolResult` (including text content and structured fields) to the
  recorder alongside the original invocation args. This is the result sent to
  the parent model, **not a response reconstructed from the current workspace**.
  The recorder still writes its small structural receipt to Core SQLite.
- **Separate content store:** `oxp/tool-transcript.ts` persists opt-in
  request and outcome snapshots under the configured local
  `Global.Path.state/oxp-tool-transcripts/v1` directory, as immutable
  individually gzip-compressed invocation files. One cross-process writer lock
  serializes quota checks and creation. No giant BLOBs are inserted into the
  activity database and no unrelated files are evicted.
- **User control and quotas:** capture is **off by default** and the OXP
  activity page offers a recording toggle and a visible storage meter.
  A settings file propagates the opt-in between the native API and OXP sidecar.
  Each captured request is limited to approximately 96 Ki characters; each
  captured outcome to approximately 256 Ki characters; decompressed snapshots
  are capped at 2 MiB, total owned content at **256 MiB or 16,384 files**.
  Capture stops on quota and never silently prunes evidence.
- **Masking and disclosure:** likely secret-bearing object keys, inline API
  tokens, headers, URLs, environment assignments and split command-line flags
  are masked **before** disk. This is **best effort**, not a guarantee that
  novel private strings are recognized. Binary/embedded media bytes are
  omitted and explicitly indicated; ordinary textual MCP content blocks,
  structured content and uncommon fields remain inspectable within bounds.
  Do not expose this local content through OFXP, OXP MCP or telemetry.
- **Local read API:** authenticated `GET /global/oxp/invocation/:id/detail`
  now prefers actual opt-in snapshots for an invocation known to Core; without
  a captured file it retains the truthful compact legacy detail.
  `GET/PATCH /global/oxp/tool-capture` expose the recording policy and
  bounded storage statistics. First-party V2 SDK methods reuse the local
  authenticated transport without rewriting unrelated generated API files.
- **Human UI:** the OXP activity transcript continues to use the same
  `BasicTool` rows and `@opencode-ai/session-ui` tool content viewers as
  native Sessions. Expanded rows display real commands, process logs,
  diff/read/search/worker views when captured; a collapsible complete sanitized
  request and response tree exposes the remaining fields and supports copy.
  Old summary-only rows remain labelled honestly. Redaction and truncation are
  visible warnings. When an expanded running tool settles, only its cached
  detail is invalidated and refetched; the timeline remains stable.

**Limitations and release boundary:** old full results cannot be recovered.
This is not a byte-for-byte archive when masking, size limits or binary media
omission apply. Recording starts only for **new** tool calls after opting in
and after loading/deploying source that contains the recorder; changing the
source checkout does not hot-upgrade an older running OXP host or installed
Desktop. This work does not automatically delete recorded files when the
compact activity row is removed, does not provide bulk export or rotation,
and does not implement a signed/installed release upgrade. Explicitly
bounded, owner-approved cleanup semantics remain a follow-up; do not introduce
automatic recursive deletion.

Verification source:
`test/oxp/tool-transcript.test.ts` (opt-in/stop, exact text/structured round
trip, secret-masking, limits, immutability and path safety),
`test/oxp/tool-transcript-recorder.test.ts` (native recorder → SQLite compact
receipt **and** local full MCP snapshot), and
`packages/app/src/pages/oxp/oxp-detail-model.test.ts` (rich tool views,
retained-vs-legacy labels, truncation and redaction).

## 2026-11-07: Always-on local capture revision

The opt-in/off-by-default policy above describes the initial implementation,
not the current default. Full OXP tool input/output capture now starts
automatically with the recorder, without requiring any activity-page action.
It ignores legacy disabled settings without deleting or rewriting them.
The local status API returns enabled=true; the activity page shows a static
"Always recording" state rather than a Start/Stop switch. A legacy PATCH
request can explicitly confirm enablement but cannot disable recording.

The original cross-process writer lock, immutable gzip files, local-only
access boundary, best-effort secret redaction, per-call bounds, and 256 MiB /
16,384-file quota remain in force. Storage exhaustion or recording errors
still produce incomplete history; the recorder does not automatically delete
previous evidence. Historical calls are not backfilled, and deployed
processes must load this source before the change takes effect.
