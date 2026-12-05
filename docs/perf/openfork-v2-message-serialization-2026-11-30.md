# V2 lossless message response serialization — 2026-11-30

Continuation of openfork-timeline-recovery-ownership-2026-11-30.md. Scope: eliminate a demonstrated redundant full-page serialization without reintroducing transcript truncation or bypassing protocol validation.

## Architecture

- Core message-window.ts now computes the legacy runtime JSON byte metric lazily, at most once per projection. Normal HTTP reads do not access it. Regression was red before the change: projection alone invoked the witness toJSON once; after, zero until explicit access and exactly once thereafter.
- Protocol exports the existing SessionMessagesResponse schema as a single authority; the route's success shape is unchanged. Operation documentation explicitly states lossless message-count pagination and that bytes measures the UTF-8 JSON data array excluding the envelope.
- Server session-message-response.ts explicitly encodes that exact schema once, serializes the encoded data array once, computes its UTF-8 length, and writes the prefix, data and encoded scalar envelope directly into one final Buffer. This avoids a second full JSON string and avoids concatenating large UTF-8 buffers. The MessageHandler returns the validated HttpServerResponse through the declared HttpApi endpoint. No partial success is emitted on encode/serialization error.
- Compatibility decision: HTTP bytes now describes the actual encoded array rather than the previous pre-schema runtime JSON estimate. The field's name/type and all message, metadata, window and cursor contents are preserved. DateTime ISO-vs-epoch representation makes the numeric metric intentionally differ. Core legacy accessor retains the old metric on demand. External clients that relied on the old undocumented metric have not been independently tested. This is a retained experimental V2 seam, not a migration of V1 to V2.

## Native benchmark

Reproducible script: packages/server/script/bench-session-message-response.ts. Bundled for Node using Bun into an isolated temporary .mjs file, executed on the workstation's W:\\Toolchains\\JS\\Node\\default\\node.exe (v24.21.0) with --expose-gc and removed the temporary bundle afterward. Actual authoritative response schema, former runtime JSON size calculation + schema encoding + buffered HTTP body, versus production helper. Both paths warmed, five alternating-order repetitions per variant, explicit GC before each. SHA-256 of parsed response content excluding bytes was identical across all repetitions; new bytes equals actual JSON data array byte length. No DB, external provider, or live instance. Results are synthetic encode/serialize/body construction timing, not full HTTP round trip or measured tab-switch latency.

| Workload | Data bytes | Old median ms | Patched median ms | Old / patched median post-encode heap delta bytes |
|---|---:|---:|---:|---:|
| 20 messages, 10 parts each | 65,191 | 2.3942 | 1.9968 | 1,544,616 / 1,453,216 |
| 50 messages, 48 parts each | 9,969,661 | 81.2132 | 48.4601 | 47,672,048 / 27,881,176 |
| 1 message, 10,000 parts | 10,799,055 | 117.3747 | 70.2312 | 69,651,176 / 48,097,752 |
| 1 message, 16 MiB string | 16,777,434 | 104.4686 | 70.8976 | 33,588,480 / 33,594,552 |

Heap delta is sampled after encoding, not peak heap or retained allocation. Native memory and GC vary across samples. Do not infer full sidecar heap recovery from this fixture.

## Verification and blockers

- Core projection + session-history suites: 10 pass, 0 fail, 44 expectations. Includes 80,000-part complete history and workload classification.
- Server serializer suite: 6 pass, 0 fail, 34 expectations, including exact schema-encoded byte-for-byte body parity, nested tool result, UTF-8 and lone surrogate, large content, empty response, cursor optionality, invalid schema and cyclic metadata rejection. Isolated declared HttpApi web handler delivered the pre-encoded JSON body, exact Content-Length, invalid query 400, and the OpenAPI operation description. This verifies transport builder integration but uses an isolated fixture handler, not the full production session service.
- Protocol typecheck passed; server-wide typecheck passed immediately after implementation, then failed on rerun due to concurrent Goal agent/schema changes (missing GoalModel.StepStatus, removed step lifecycle service methods, mismatched create/amend/evidence contracts). No reported diagnostics in changed serializer code.
- Added production-route HTTP acceptance test at packages/opencode/test/server/httpapi-v2-message-response.test.ts. Full app test could not initialize: GoalModel.StepStatus is undefined in packages/core/src/goal/agent.ts:44. Existing unrelated native SSE HTTP test independently reproduces the same pre-test startup error. Both Goal schema/agent are concurrently modified outside this slice. Preserve those changes; do not patch unrelated Goal design. Full route acceptance remains pending.
- Canonical packages/client bun run generate succeeded with no generated-file changes. Do not hand-edit generated SDK. Full unified SDK regeneration not performed (unrelated dirty generated files and app startup blocker); generated operation descriptions may be stale.
- Scoped tracked git diff --check exited 0. OXP history admission intermittently refused reads/waits before dispatch; no bypass.
- Eight source/test/benchmark files plus this evidence record changed or added. No commits, deployment, live database mutations or restarts.

## Next dependency-ready work

Reassess full route acceptance once concurrent Goal work is coherent. The optimization still builds a full validated page and performs synchronous serialization; it is not a comprehensive solution for huge page allocation or GC pauses. V1-first product navigation and sidecar owner attribution remain the primary incident focus: real HTTP disconnect propagation, bounded history work across active/background sessions, and workload-matched instrumented acceptance across runtime hosts. Do not claim that synthetic V2 serialization gains resolve the live tab switching incident.
