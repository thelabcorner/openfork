# ChunkDB decompression / JSON parse event-loop design

**Date:** 2026-11-22 (component measurement completed 2026-11-23).
**Owner:** `decompression` native Swarm peer.
**Scope:** `packages/core/src/database/decompress-pool.ts`,
`decompress-worker.ts`, the narrow decompression error/admission boundaries in
`json-codec.ts` and `event.ts`, and focused Core tests/benchmarks.
**Evidence class:** source-level implementation + disposable component
benchmarks. **No installed Electron/OXP sidecar p95 is claimed.** No live
database, Session, sidecar, or Electron process was restarted or mutated.

## 1. Executive summary

The read path already moves frame decompression to workers and keeps
`JSON.parse` on the main thread. This investigation measured that design at
64 KiB–32 MiB under 1/3/6 concurrent decode loads, then repaired five concrete
defects without changing the canonical decoded shape or raw bytes:

1. **Admission used stored frame bytes, not decoded bytes.** A highly
   compressible 32 MiB JSON value stored as a 4,847-byte frame bypassed the
   worker pool and decompressed + parsed synchronously on the main thread
   (92.1 ms, zero worker jobs). Realistic 65,669 B raw / 24,013 B stored also
   bypassed. Admission is now based on `decodedValueByteLength(bytes)`, with the
   two `event.ts` pre-gate call sites updated.
2. **Capacity overflow fell back to synchronous decode immediately.** Under
   six 16/32 MiB loads, 10/11 jobs took the main-thread fallback and produced
   0.7–1.6 s event-loop gaps. The pool now has a bounded FIFO capacity wait
   (64 waiters, 10 s safety deadline). Waiters retain only the caller-owned
   input reference; no second copy is made. Oversized jobs reject immediately.
3. **One corrupt legacy v1/v2 frame permanently disabled the pool.** v1/v2
   verify CRC after decompression, so zlib/brotli/zstd errors escaped as raw
   codec errors and were classified as worker-infrastructure failure. Codec
   data errors are now normalized to `OCDBFrameError`; only genuine
   infrastructure failure retires the pool.
4. **A data error killed the worker.** The worker now reports
   `{id,error:{name,message}}` instead of throwing. The pool rejects only that
   job, keeps the worker idle, and preserves `instanceof OCDBFrameError` for
   callers. Malformed JSON remains a data error and also keeps the pool.
5. **v4 segmented decode held every segment plus the assembled output.** It
   now decodes one segment at a time into a preallocated output, so the
   pool's input + decoded charge is a real peak bound for the worker path.

The one-parse-per-event-loop-turn scheduler remains. **Worker-side
`JSON.parse` + structured clone was measured and rejected for production:**
at 32 MiB the clone costs 141 ms (Bun) / 165 ms (Node) versus 29/51 ms for
main-thread parse, and it raises event-loop/GC stalls under load.

Final component gates: **0 inline fallbacks, 0 disabled-pool events, 0
capacity timeouts** in the realistic 1/3/6 × 64 KiB–32 MiB run; retained bytes
return to 0; raw bytes are SHA-256 identical to the sync decoder; canonical
JSON output is identical.

## 2. Real trigger and call graph

Cold/jumbo rehydration of a `$cdbRef` projection:

```text
EventV2.resolveCdbRef / rehydrateEvents (event.ts)
  -> shouldUseDecompressPool(bytes)          admission decision
  -> decompressValueAsync(bytes)             async worker admission
     -> DecompressPool.submit(bytes)
        -> worker decompress-worker.ts
           -> decodeValueBytesRaw(frame)     frame/CRC/v4/v5 decode, raw transfer
        -> main-thread parseQueue             one JSON.parse per scheduler turn
        -> { value, raw }                     raw bytes retained for sha256/cache
  -> sha256(raw) == event_value.sha256
  -> RehydrateCache.set(value, rawLen, refs)
```

`chunk-semantic.ts` calls `decompressValueAsync` directly and is covered by the
pool's internal decoded-length check. `event.ts` previously pre-gated on
`bytes.length` (stored bytes), which is the defect fixed here.

Cost dimensions that actually scale: decoded bytes per value, number of
concurrent values, worker round-trips, main-thread parse queue depth, retained
input+output bytes, and GC of the parsed object/raw pair. Worker count is
bounded (default 2–4); the pool budget is 64 MiB; capacity waiters are bounded.

## 3. Baseline defects reproduced

| Defect | Reproduction | Baseline result |
|---|---|---|
| Stored-vs-decoded admission | 32 MiB repeated-text JSON → 4,847 B v4 frame | `decompressValueAsync` 92.1 ms synchronously, `parsedJobs=0`, `inlineFallbacks=0` (small-frame fast path, not counted) |
| Same at realistic size | 65,669 B raw mixed JSON → 24,013 B stored | worker jobs 0; sync parse on main |
| Capacity overflow | 6 concurrent 16/32 MiB values, 64 MiB budget | 10/11 synchronous fallbacks; timer gap p95 0.7–1.6 s |
| Legacy v1/v2 corruption | v2 + deflate + garbage payload | raw `Z_BUF_ERROR`; `workerInfrastructureErrors+1`, `poolDisabled=1`; next healthy frame served inline |
| Data error kills worker | corrupt frame through real worker | uncaught worker error; pool rejected and retired |
| v4 double allocation | v4 segmented decode | `parts[]` + assembled `out` ≈ input + 2× decoded peak |
| Oversized waiter (found in review) | `maxRetainedBytes=8`, submit 100 B | waited the full capacity deadline before rejecting; fixed to immediate reject |

## 4. Source changes

### 4.1 Decoded-length admission

`decompress-pool.ts`:

```ts
export function shouldUseDecompressPool(bytes: number | Uint8Array): boolean {
  if (typeof bytes === "number") return bytes >= DECOMPRESS_POOL_MIN_BYTES
  try {
    return decodedValueByteLength(bytes) >= DECOMPRESS_POOL_MIN_BYTES
  } catch {
    return true // corrupt frame: let the decoder fail closed
  }
}
```

`decompressValueAsync` calls `shouldUseDecompressPool(bytes)`.
`event.ts` lines 391 and 674 now pass `bytes` instead of `bytes.length`.
`chunk-semantic.ts` needs no edit because it calls `decompressValueAsync`
directly. The helper treats a `number` as a known decoded length for legacy
callers/tests.

### 4.2 Bounded capacity wait

`DecompressPool` now tracks FIFO waiters with:

- `maxWaitingJobs = 64`; `capacityWaitMs = 10_000` (safety valve, not a
  throughput policy).
- Waiters retain the caller's `Uint8Array` reference only; no copy, no second
  retained buffer. The caller already owns the frame.
- A job whose charge exceeds the whole budget rejects immediately.
- `drainWaiters()` skips impossible waiters defensively and admits in FIFO
  order when `retainedBytes + charge <= maxRetainedBytes`.
- `close()` clears waiter timers and rejects waiters; `settle()` releases
  retained bytes and drains waiters.
- Stats are additive: `waitingJobs`, `maxWaitingJobs`, `capacityWaits`,
  `capacityWaitTimeouts`.

The 10 s deadline only prevents a permanently stuck worker from holding a read
forever. The measured worst case (Node 24, 12 × 32 MiB, six loads) settles in
about 2.4 s; no final run timed out.

### 4.3 Data error vs infrastructure error

`decompress-worker.ts` wraps decode in `try/catch` and posts
`{id,error:{name,message}}`; it stays alive for data errors.
`DecompressPool.onMessage` rejects only that job, pushes the worker back to
idle, and keeps the pool usable.

`decompressValueAsync` rethrows `OCDBFrameError`/`SyntaxError` (including the
reconstructed worker class) as data errors and increments
`workerDataErrors`. Genuine worker spawn/exit/transport failure retires the
pool once, increments `workerInfrastructureErrors`, and uses the inline
fallback. There is no unbounded retry.

`json-codec.ts` normalizes known zlib/brotli/zstd data failures to
`OCDBFrameError` in `decompressWith` (`Z_*`, `ZSTD*`, `ERR_ZLIB*`,
`ERR_BROTLI*`, `ERR_PADDING*`, or matching messages). `RangeError` and
unrecognized errors remain infrastructure-class. This makes the same corrupt
v1/v2 frame a data error in both sync and worker paths.

### 4.4 v4 single-allocation decode

`decompressSegmented` allocates the final `Uint8Array(totalRawLen)` once and
decodes one segment at a time into it, checking per-segment overflow and the
final total. The worker path now peaks at approximately output + one segment,
matching the pool's input + decoded charge. `event.ts`'s inline streaming path
still collects segments; it is a separate non-worker fallback and is recorded
as a residual below.

### 4.5 What was deliberately not changed

- **Main-thread `JSON.parse` stays.** Worker-parsed clone measurements are in
  §6.3; clone cost and loop/GC stalls are worse than main parse.
- **One parse per scheduler turn stays.** It bounds a burst to the cost of one
  parse, not the sum of N parses.
- **64 MiB retained budget stays.** It bounds input+decoded retention; 32 MiB
  values therefore queue under six loads rather than admitting six copies.
- **64 KiB worker admission boundary stays.** See §7 residual: Node worker
  overhead dominates below ~1 MiB; changing the boundary is a separate policy
  decision with an event-loop tradeoff.

## 5. Tests and verification

Commands (run from `packages/core`):

```powershell
bun test test/database/decompress-pool.test.ts
bun test test/database/decompress-event-admission.test.ts
bun test test/database/chunkdb.test.ts test/database/json-codec-delta.test.ts
```

Results:

- `decompress-pool.test.ts`: **23 pass, 81 expect**.
  Covers decoded-length admission, one-parse-per-turn scheduling, real
  production worker byte identity, real v4 segmented byte identity, real worker
  data error keeps worker, real worker exit replacement, real worker close,
  global pool survives v2/v5 data errors, FIFO capacity wait, timeout,
  close-with-waiters, impossible-waiter immediate rejection, retained-budget
  accounting.
- `decompress-event-admission.test.ts`: **1 pass, 5 expect**. Corrupt jumbo
  `$cdbRef` through `rehydrateEvents` fails closed with `OCDBFrameError` and the
  pool remains enabled; the next healthy jumbo ref decodes through the worker.
- Combined `chunkdb.test.ts` + `json-codec-delta.test.ts` + decompression
  suites: **48 pass, 130 expect**.
- Scoped `tsgo --noEmit` for the changed source/test files: **0 errors**.
- `git diff --check` for the changed files: exit 0 (CRLF normalization warnings
  only; no whitespace errors).

Full `bun run typecheck` in `packages/core` is **0 errors** at this snapshot
(2026-11-23 05:34); the earlier unrelated `compress-pool` red was fixed by the
compression peer. The decompression files are also independently scoped-clean.

## 6. Component measurements

### 6.1 Method

- Real production `decompress-worker.ts` and real `DecompressPool` for the
  worker-raw mode; benchmark-only worker
  `test/fixtures/decompress-parse-worker.ts` imports the same
  `decodeValueBytesRaw` for the worker-parsed/clone modes.
- Payloads are structurally realistic mixed JSON (text, nested item arrays, a
  high-entropy base64-like region) and a separate highly compressible
  repeated-text shape.
- Sizes: 64 KiB, 256 KiB, 1 MiB, 4 MiB, 16 MiB, 32 MiB decoded.
- Loads: 1/3/6 concurrent decode jobs. This is a **component** load model, not
  a full Session/HTTP load; runtime-harness owns the session-level matrix.
- Metrics: per-job latency, timer gap, `monitorEventLoopDelay`, Node GC
  observer, RSS/heap/external/arrayBuffers, pool retained/peak/wait counters.
- Bun 1.4.4 and Node 24.21.0, Windows x64. Bun does not emit GC performance
  entries; the JSONL omits `gc` for Bun rather than claiming zero. Node runs
  with `--expose-gc` and reports GC counts/max pauses.

Repro:

```powershell
bun run packages/core/test/bench-decompress-clone-parse.ts
# env: BENCH_SIZES=64,256,1024,4096,16384,32768
#      BENCH_LOADS=1,3,6
#      BENCH_SHAPE=realistic|compressible
#      BENCH_OUT=<repo-relative jsonl path>
```

The script writes runtime-harness-compatible JSONL (`kind`, `component`,
`runId`, `phaseId`, `mode`, `payloadBytes`, `loadUnits`, `iterations`,
`latency`, `timerGap`, `eventLoopDelay`, `gc`, `memory`, `decompressPool`,
`negative`). It defaults to a repo-local scratch path under
`node_modules/.cache/openfork-performance/decompression/`; no external path is
required.

### 6.2 Bun 1.4.4, realistic payload

Selected final rows (`total / p50 / p95 ms`, `loop95` = event-loop delay p95,
`gap95` = timer-gap p95; worker-raw = production pool):

| raw | load | worker-raw total/p50/p95 | sync total/p50/p95 | worker-raw loop95 / gap95 | sync gap95 |
|---:|---:|---|---|---|---:|
| 64 KiB | 6 | 69.4 / 36.2 / 65.4 | 15.5 / 0.25 / 0.31 | 1.27 / 2.04 | 15.5 |
| 1 MiB | 6 | 91.1 / 53.6 / 86.5 | 124.5 / 3.6 / 5.8 | 1.94 / 4.55 | 124.5 |
| 4 MiB | 6 | 141.0 / 93.0 / 134.7 | 272.0 / 14.8 / 16.8 | 6.90 / 9.73 | 272.0 |
| 16 MiB | 6 | 459.4 / 261.4 / 426.0 | 810.4 / 65.0 / 78.0 | 26.36 / 19.89 | 810.4 |
| 32 MiB | 6 | 1699.7 / 853.0 / 1556.6 | 1570.3 / 130.9 / 155.3 | 40.67 / 1.54 | 1570.3 |

At 32 MiB, six loads: worker-raw had 11 capacity waits and **0 inline
fallbacks/timeouts**; sync produced a 1.57 s timer gap. The worker path is not
lower total latency at this size (the budget admits one 32 MiB value at a
time), but it keeps the main thread responsive instead of blocking it for the
whole batch.

### 6.3 Node 24.21, realistic payload, GC and loop

| raw | load | worker-raw total/p50/p95 | worker-raw loop95/gap95 | worker-raw GC count/max | sync gap95 | sync GC count/max |
|---:|---:|---|---|---|---:|---|
| 4 MiB | 6 | 253.6 / 118.0 / 233.3 | 21.1 / 20.0 | 4 / 5.9 ms | 330.7 | 8 / 5.3 ms |
| 16 MiB | 6 | 571.2 / 337.9 / 536.1 | 57.1 / 50.7 | 10 / 11.2 ms | 862.3 | 22 / 12.5 ms |
| 32 MiB | 6 | 2373.9 / 1215.9 / 2174.8 | 82.3 / 85.0 | 24 / 11.6 ms | 1870.0 | 26 / 10.9 ms |

At 32 MiB/six loads, worker-parsed (clone candidate) was 1579.8 / 952.5 /
1445.1 ms with **loop95 147.3 ms**, **gap95 141.5 ms**, **GC 10 / 27.5 ms**.
Worker-raw had lower loop/GC stalls (82.3/85.0 ms; 24/11.6 ms) at higher total
latency. The clone candidate is worse for the event loop.

Microbench at 32 MiB (same process, real worker):

| mode | Bun p50 | Node p50 | Node GC count/max |
|---|---:|---:|---|
| decompress-only (worker) | 99.4 ms | 73.9 ms | 2 / 0.7 ms |
| parse-only (main: TextDecoder + JSON.parse) | 32.7 ms | 56.6 ms | 4 / 7.4 ms |
| clone-only (worker→main structured clone) | 141.0 ms | 165.2 ms | 2 / 6.5 ms |

Clone is 1.6–3.2× the main parse cost and adds a large main-thread
deserialization/GC burden. **Decision: keep main-thread `JSON.parse`.**

### 6.4 Capacity fallback vs bounded wait

- Before the wait queue: six 16 MiB loads produced 10 synchronous fallbacks;
  six 32 MiB loads produced 11; sync fallback gap was 0.7–1.6 s.
- After: 10/11 waiters, **0 fallbacks/timeouts** in Bun and Node final runs;
  event-loop gap p95 fell to 1.5–85 ms depending on engine/size.
- The explicit worst-case `capacity-fallback` benchmark mode disables waiting
  (`maxWaitingJobs=0`) to measure the legacy immediate-fallback stall; it is
  retained as the negative control.

### 6.5 Highly compressible adversarial shape

A 32 MiB repeated-text JSON value stored as a 5,001-byte v4 frame now enters
the pool (decoded-length admission). Bun six-load worker-raw: 599.6 ms total,
315.6/550.1 ms p50/p95, 11 waits, 0 inline. Before the fix the same value took
the synchronous path (~92 ms single-job, more under load) and never used a
worker. This is the adversarial case that motivated the admission change.

## 7. Residuals and unverified gates

1. **Node worker overhead below ~1 MiB.** Node 24 worker-raw at 64 KiB/six
   loads was 571.7 ms total / 261.7 ms p50 versus 14.3 ms sync, and at 256 KiB
   516.6 ms / 182.8 ms versus 64.4 ms sync. The 64 KiB admission boundary is a
   policy choice; raising it to ~1 MiB is a candidate, but it moves a
   64–150 ms sync parse onto the event loop at six loads. This needs an owner
   decision and a separate benchmark, not an unreviewed constant change here.
2. **`event.ts` inline v4 streaming path** (`decodeValueBytesObjectStreaming`)
   still collects segment outputs before assembling; the worker-path v4 fix
   does not cover that non-worker fallback. It is a residual, not a pool
   retention issue.
3. **Retained bytes are pool accounting, not measured worker RSS.** The v4
   single-allocation fix removes the known 2× transient in the worker path;
   the budget remains a logical byte fence, not an RSS ceiling.
4. **No installed Electron/OXP p95.** The installed sidecar was not restarted
   or mutated. Runtime-harness's isolated session matrix is the session-level
   correlation; this document is component-level.
5. **Bun GC entries unsupported.** Node 24 GC numbers are reported above; Bun
   runs omit the field rather than claim zero.
6. **Raw BLOB views.** If a caller ever passes a `Uint8Array` view into a
   larger backing buffer, the worker's transferred `raw.buffer` is the cloned
   whole buffer. Current callers use frame/BLOB views owned by the SQLite row;
   no view-slice change was made without evidence that a subarray reaches
   `submit`.

## 8. Peer review and evidence

- **compression:** no objection to the decoded-length admission and event.ts
  two-line change; no shared `json-codec`/worker protocol change. Compression
  is independently replacing its permanent-disable policy with bounded worker
  recovery; decompression intentionally keeps permanent disable only for
  genuine infrastructure failure and treats data errors as per-row failures.
- **storage-auditor:** adversarial review found two blocking defects: (a)
  corrupt legacy v1/v2 frames classified as infrastructure and (c) oversized
  waiters waiting the full deadline. Both were accepted and fixed; v2/v5 tests
  and the immediate-oversize test were added. Re-review requested against the
  fix hashes below.
- **integration-auditor:** no objection to the two-line `event.ts` change with
  conditions: preserve event-path failure shape (corrupt-frame test added),
  touch only lines 391/674, prove both admission directions, report
  source-harness numbers only, and keep decompression scoped-typecheck-clean.
- **runtime-harness:** component baseline (Bun, production defaults) reported
  decompression `poolDisabled=0`, `inlineFallbacks=0`, parsed jobs 6/18/36,
  parse max 3–12 ms, peak retained 7.3/22/44 MB of 64 MiB. That is the
  happy-path correlation; this benchmark supplies the worker-error, capacity,
  and jumbo evidence the harness does not cover.

Evidence artifacts (gitignored, repo-local):

- `node_modules/.cache/openfork-performance/decompression/realistic-final2.jsonl`
- `node_modules/.cache/openfork-performance/decompression/compressible-final2.jsonl`
- `node_modules/.cache/openfork-performance/decompression/node-realistic-final.jsonl`
- `node_modules/.cache/openfork-performance/decompression/node-32m-6.jsonl`

Fix hashes (SHA-256 prefix, current worktree):

| File | Hash |
|---|---|
| `decompress-pool.ts` | `2C10B3AC5E57963C` |
| `decompress-worker.ts` | `24591BAB3EA22EF6` |
| `json-codec.ts` | `54156425CA3F3669` |
| `event.ts` | `C414CB9C5F3D18F2` |
| `decompress-pool.test.ts` | `9A6DEAD85F36A76C` |
| `decompress-event-admission.test.ts` | `ED61AF212D72C899` |
| `bench-decompress-clone-parse.ts` | `1473A61C14C83510` |
| `fixtures/decompress-parse-worker.ts` | `9A04E215AEFD3737` |

## 9. Rejected alternatives

- **Worker-side parse + structured clone as the default.** Clone cost is
  1.6–3.2× main parse and increases loop/GC stalls; total latency improves only
  in some 32 MiB/6-load cases while single-job latency is worse.
- **Immediate synchronous capacity fallback.** Measured 0.7–1.6 s event-loop
  gaps under six 16/32 MiB loads.
- **Unbounded capacity wait.** Bounded by 64 waiters, 10 s safety deadline,
  immediate reject for oversized jobs, and close rejection.
- **Permanent pool disable on any worker error.** A single corrupt row must not
  force every later jumbo read onto the main thread; data errors are now
  per-row and infrastructure failure still retires the pool once.
- **Raising the 64 MiB budget to admit more 32 MiB values.** Would increase
  peak retained raw bytes; the bounded wait already removes the main-thread
  stall without a larger memory fence.
- **Changing the 64 KiB admission boundary in this lane.** The Node data above
  makes it a candidate, but it is a separate event-loop policy tradeoff and
  needs owner review.

## 10. Process audit

The original defect was not "JSON.parse is slow"; it was an admission proxy
(stored bytes) that did not match the actual cost dimension (decoded bytes).
The same class of error appeared in the review as an oversized waiter that
could never be admitted. The negative tests now assert decoded-length
admission in both directions, bounded waiter behavior, data-vs-infrastructure
error classification, and byte identity through the real worker. The benchmark
records pool counters and loop/GC scalars so a future change that reintroduces
synchronous fallback or stored-byte admission fails visibly.
