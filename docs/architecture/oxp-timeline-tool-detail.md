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
