# V1 live drain ownership and isolated runtime acceptance — 2026-11-30

Continuation of openfork-v1-summary-envelope-2026-11-30.md. Original incident: multi-second live sidecar stalls during tab navigation; production process not restarted or mutated.

## Patches

- Corrected the prior summary-envelope regression's SqlError handling and narrowed the canonical target to user Info. The original runtime assertions remain.
- v1-drain-residency.ts and message-v2.ts: maintain scalar counts of raw resident messages/parts, known direct payload string UTF-16 code units (text/reasoning, file URL, subtask prompt/description, tool raw/output/error and attachment URLs), memoized compacted-view messages, buffered and pending events, stale/loading drains. Existing hydration counters remain distinct. Incremental updates follow insertion, replacement, removal and reload, without reserializing content or retaining another object graph. Counts represent observed owned projection transitions, not all retained V8 objects, unique backing strings, metadata/structured objects, or actual heap bytes. The compacted view shares raw objects and must not be added to raw resident counts. Event queues are counted, not byte-bounded by this change.
- Closed drain explicitly drops raw and compacted histories, ID index and event buffers, fences already-dispatched events and late hydration completion, and rejects subsequent history access. This releases the drain's own references, not references held by other consumers or proof of GC collection. Existing unsubscribe remains the listener-owner cleanup.
- Desktop memory sampler whitelist exposes the new scalar fields only; no IDs, paths, content, raw process environment, or snapshots.
- Runtime harness adds per-window drain owner observations, separate rotating 50-message V1 timeline family (legacy whole-history family retained), bounded optional hold with repeated navigation, admission/release gates, and sampled run-wide memory budget gates. Excludes non-200 request timings and reports status counts. The initial 500-message smoke passed old phase gates but sampled RSS exceeded the 2 GiB configured budget; hence the corrected whole-run gate. A sample is not true instantaneous peak memory.
- The first 1/3/6 x 5,000 matrix exposed all initial timeline requests failing. Independent HTTP pagination regression failed; two other recovery tests passed. A direct two-message disposable database oracle identified invalid generated SQL: inArray with raw SQL emitted IN SELECT without parentheses. Corrected raw subquery parentheses in MessageV2.timelinePage; expanded HTTP test to require 200, correct message/part IDs and continuation page. No new index or migration.

## Corrected matched matrix

Reproduce from packages/opencode:
bun script/bench-runtime-latency.ts --sessions 1,3,6 --history 5000 --requests 6 --hold-ms 15000 --skip-acp --skip-component --memory-budget-mib 4096 --prompt-timeout-ms 90000 --child-timeout-ms 180000

Bun 1.4.4, production local HTTP stack, disposable SQLite, loopback fake provider, three 5-second held-owner observations per scenario. Six idle + six initial working + nine sustained timeline requests per scenario, all HTTP 200 after patch; 88 gates per scenario, 264/264 total. Both full-history and timeline reads remain represented. ACP and worker component phases deliberately skipped to isolate this slice.

| Sessions | Active raw resident messages | Known payload code units | Idle timeline p95 ms | Working timeline p95 ms | Sustained timeline p95 ms | Full-history working p95 ms | Sampled peak RSS bytes | Sampled peak heap bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 5002 | 738178 | 7.289 | 6.895 | 10.121 | 470.426 | 2394603520 | 813824082 |
| 3 | 15006 | 2214534 | 8.646 | 13.216 | 5.681 | 497.464 | 2448109568 | 830503753 |
| 6 | 30012 | 4429068 | 8.308 | 6.587 | 5.526 | 553.153 | 2362695680 | 936306640 |

Working bounded timeline response 29,992 bytes; full-history 3,544,262 bytes. Different content contracts, not before/after speedup. All active drain and payload ownership gauges returned to baseline zero after completion and teardown. For six-session hold sampled heap 936306640 -> 849550177 -> 849566965, event-loop p99 4.116 -> 4.727 -> 1.620 ms; short fixture only. GC observation unsupported on Bun. No causal attribution to V8 GC, no long-duration memory stability claim, no installed Electron comparison. Failed pre-correction timeline response timings invalid (121-byte error response). All failed-run drain owner release gates passed.

## Verification

- Focused opencode suites: 23 pass, 235 expectations (drain event projection and close during suspended reload; six-session ownership; diagnostic scalar fields and length-only measurement; summary-turn regression; benchmark statistics and telemetry).
- Desktop sampler: 10 pass, 58 expectations.
- Actual V1 HTTP session tests: 3 pass, 1,560 expectations after fixing invalid raw SQL; prior pagination regression red. Combined 36 tests, 1,853 expectations.
- Opencode typecheck: no diagnostics in changed files; fails only on unrelated test/scheduled-task/executor.test.ts:316 Goal steps fixture mismatch. Preserve concurrent Goal work.
- Scoped raw git diff --check flags CRLF endings on 12 newly inserted lines in existing CRLF HTTP test file. The git connector refused the -c whitespace configuration override; no broad line-ending normalization attempted.
- OXP continued intermittent history-admission failures; no admission bypass. Nine source/test/benchmark files touched including prior summary typing correction; no commits or live restart, installer or production DB changes.

## Next gates

Do not equate owner counters with retained heap. Extend fixture payload diversity and compaction/recovery stress; measure real supported Node v24 sidecar and Electron utility hosts with matched workload and GC/worker correlation (including 20k histories and longer hold/soak), and establish native HTTP disconnect propagation. Review bounded raw drain history retention across compaction with correctness-first parity; no arbitrary eviction or transcript truncation. User-visible installed sidecar acceptance remains outstanding.
