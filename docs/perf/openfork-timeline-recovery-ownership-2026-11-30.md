# Timeline recovery ownership and serialization investigation — 2026-11-30

## Scope

Continuation of openfork-navigation-reader-isolation-2026-11-30.md. The live desktop was not restarted and its production data was not mutated. The goal is preventing avoidable sidecar request/decode work without truncating transcripts or weakening event reconciliation.

## Proven defects and patches

- The application request scheduler promoted queued progressive timeline recovery with the same session key as navigation-critical hydration. A deterministic held-background-slot test reproduced the erroneous promotion before the patch. Recovery now remains in the background class without a promotable navigation key.
- Release previously removed activation but left recovery requests queued/admitted; fast reactivation could accept an old response because the session generation did not change on release. Each recovery owns an AbortController, propagates its signal through queue, SDK transport and retry, and fences every response by the original activation lifetime. A replacement waits for the existing owner's settlement; eviction aborts and removes the old owner, with identity-fenced finalization. Cancellation is not recorded as a content error. An obsolete owner set whose bootstrap windows were replaced is not paged further. No change to lossless recovery or live event merge rules.
- Core retry accepts an optional AbortSignal, checks it before each attempt and before delivering any result, and removes the retry timer/listener on cancellation. Existing transient retry policy remains unchanged. A task that ignores cancellation is awaited before releasing its owner; cancellation is not a claim of native SQL preemption.

Files: packages/app/src/context/server-session.ts, packages/app/src/context/server-session.test.ts, packages/core/src/util/retry.ts, packages/core/test/retry-cancellation.test.ts. Preserve unrelated concurrent dirty modifications in app files.

## Evidence

Both primary new app regressions were red on the original implementation. Final app session + request scheduler suites: 135 pass, 0 fail, 1,250 expectations. Includes 450-owner bounded recovery, stable multi-page merge, SSE update/removal authority, obsolete cursor suppression, queued cancellation/nonpromotion, release-reactivate with an abort-ignoring transport, and cache parity. Core retry suite: 4 pass, 0 fail, 7 expectations (pre-abort, interrupt backoff, late result, ordinary transient retry). The first backoff test formulation awaited Bun's rejection matcher before delivering its abort; fixed the test ordering, then all four passed. Core and app typechecks exited 0; scoped diff check exited 0 before the final test-only changes.

## V2 serialization evidence and decision gate

The actual V2 service eagerly calls Buffer.byteLength(JSON.stringify(data)) before the HttpApiBuilder performs schema encoding and JSON.stringify again. A real schema probe confirmed the runtime metric differs from the encoded wire metric: a synthetic system message was 118 runtime bytes vs 105 encoded bytes, because DateTime is ISO text in runtime JSON and milliseconds on the wire. Repository search found page.bytes consumed only by the server handler and core tests; external consumers were not verified.

Two attempts to run a native Node v24 serialization benchmark on the Windows host were explicitly rejected before dispatch by OXP_HISTORY_UNAVAILABLE. A separate local Node v22.16 synthetic microbenchmark (five alternating repetitions per variant, explicit GC before each, simulated timestamp transformation, no real schema encode or HTTP) compared existing double stringify/TextEncoder against one stringify of the encoded data and direct Buffer envelope assembly. Median ms old -> candidate: small 0.612 -> 0.360; wide (~26.5 MB) 222.23 -> 127.87; giant (~44.7 MB) 444.65 -> 231.27; single large string (~33.6 MB) 461.65 -> 237.31. Sampled heap high-water delta for large cases was approximately unchanged (~50.54, 84.82, 64.00 MiB respectively); this is CPU evidence, not GC/peak-memory evidence and not installed-runtime verification.

Candidate architecture: keep lossless schema validation at the authoritative HTTP serialization boundary, compute byte metadata from the same encoded data representation used in the body, avoid a redundant whole-page runtime JSON string. This would correct/change the legacy byte metric for transformed fields; explicitly document and verify the compatibility decision. A red-test patch attempt for lazy projection was rejected before dispatch; no V2 serialization source or test change made in this slice. Do not ship an unverified custom encoder, silent truncation, or assume sampled synthetic heap equals actual GC pressure.

## Remaining gates

- Verify SDK abort propagation through real HTTP disconnect to the server-side read owner; current tests prove request-queue cancellation and stale response fencing, not interruption of native SQLite work.
- Benchmark actual schema + response encode on the supported Node v24 sidecar, establish exact wire parity and error behavior, then decide single-encoding architecture against compatibility and memory evidence.
- Correlate installed workload stalls with memory/GC/event-loop/worker timing and end-to-end navigation spans. Reader isolation and request cancellation are independently reproduced fixes, not proof of incident resolution.
- OXP mandatory history admission repeatedly failed during the investigation. Successful later calls verified tests and typechecks; do not bypass fail-closed admission. No installer, live restart, production database mutation, or commit performed.
