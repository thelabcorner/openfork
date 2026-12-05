# OpenFork runtime stalls — Phase 7: search-index reconciliation allocations and read fairness

**Date:** December 1, 2026. **Scope:** Shared development checkout only; no installed process restart, production SQLite mutation, OXP history cutover, or session execution.

## Evidence and rationale

Two startup-window CPU samples from the user's installed external Node 24 sidecar captured `ChunkStore.decodeRowRaw -> verifyChunk -> decodeValueBytesRaw -> decompressFrameRaw`, including native decompression and the JavaScript CRC loop fixed separately in Phase 4. Those CPU samples were taken at startup and DO NOT prove that search-index work caused the multi-second *steady-state* session stalls.

Code review of `packages/core/src/search/index-service.ts` identified repeated work during large project cold seeds, reconciliation and file watcher metadata updates:

1. `ancestors(entryPath)` performed `split("/")`, then a `slice/join` of an ever-longer prefix for every ancestor of every file. For high-depth repositories, this creates O(depth²) temporary segment traversal/array work, even though the output is just the prefixes.
2. The metadata hydrator read up to 512 KiB of each eligible changed source file and used `text.split("\\n").length` to count newlines, temporarily allocating an array of substrings that is immediately discarded.
3. Bulk chunk seals and compaction constructed `new TextEncoder()` for every path.
4. `ChunkStore.readRaw` and `readAll` ran `rows.map(decodeRowRaw)` or `rows.map(decodeRow)` synchronously over their entire SQLite result, offering no event-loop turn between independent zstd chunks. This matters when multiple projects reconcile while Session/OXP handlers share the same Node isolate.

## Changes

- New pure module `packages/core/src/search/index-hot-path.ts` provides `ancestorPaths` and `lineCountWithoutSplit`. The former uses indexOf/slash substring scans instead of split/slice/join and preserves the legacy prefix values even for unusual path separators. The latter counts LF separators with indexOf, matching `split("\\n").length` for empty strings, trailing newlines, CRLF, Unicode and large strings.
- `packages/core/src/search/index-service.ts` uses the helpers in seed/reconcile/watch and reuses one module-local `TextEncoder` across chunk seals and compaction. No watcher, file metadata, index format, or persisted row schema changed.
- `packages/core/src/search/chunk-store.ts` retains the **same single SELECT** for each `readAll`/`readRaw` (therefore one consistent result set), verifies and decodes each chunk with the original fail-closed decoder, but yields a **1ms real timer** after at most eight chunks or about 8ms accumulated decoding work. Decoder errors continue to abort without returning a partial successful result. Important: a single large zstd native decode, and the initial synchronous `node:sqlite` SELECT, may each still block until they finish. This cannot replace a worker-based design for individual large blobs.
- A first implementation tried `Effect.sleep(0)`; a regression demonstrated that it DID NOT run pending timers between chunks under Bun 1.4.4. The final code uses a strictly positive 1ms timeout, which passed the same discriminating test. This is an important distinction between Effect VM yielding and actual Node/event-loop fairness.

## Disposable Node 24.21.0 CPU microbenchmark

Synthetic 120,000-file, nine-component paths:
- Original ancestor split/slice/join: **185.07 ms**; new prefix scanner: **23.14 ms**; both produced **960,000 identical output ancestors**.
- Eight line counts over a 500,000-character text containing 100,000 LF separators: old `split`: **27.45 ms**; new indexOf count: **7.29 ms**; both yielded **800,008 total lines**. An independent adversarial equivalence test covers additional inputs.
- These are operation-level speedups, approximately **8x** and **3.8x** under these synthetic workloads, NOT application-wide performance measurements.

## Validation

- `bun test test/search-index-hot-path.test.ts test/search-index-service.test.ts test/search-chunk-store.test.ts --timeout 30000` from `packages/core`: **19 tests passed, 0 failed, 3,440 assertions**.
- The new hot-path tests check thousands of generated unusual/unicode paths and LF/CRLF/empty/terminal newline behaviors against the exact old expressions.
- Search-index service integration covers seed, first-class directories, stale reconciliation, cross-host seed election, compaction, persistence across reopen, listener cancellations, bulk metadata and actual async watcher lineCount=3 propagation.
- Chunk-store regressions prove `readRaw` and `readAll` yield to a pending timer during a 24-chunk read, preserve exact ordering/data, and fail closed on CRC corruption. Previous decode/clear/reopen suites remain green.
- `bun run typecheck` from `packages/opencode` passed after the initial index-helper changes; the complete final compilation must be rechecked after the chunk-yield patch.
- Final `bun run typecheck` from `packages/opencode` **passed (exit 0)** after all Phase 7 changes and expanded integration tests.
- Combined `bun test test/search-index-hot-path.test.ts test/search-index-service.test.ts test/search-chunk-store.test.ts test/effect/windows-git-native-executable.test.ts test/database/json-codec-native-crc-20261201.test.ts test/database/json-codec-delta.test.ts test/search-front-code.test.ts --timeout 30000` from `packages/core`: **43 pass, 0 fail, 3,566 assertions**, covering both Phase 7 and earlier CRC/native Git regressions.
- Scoped `git diff --check` returned **exit 0**, with only Git's pre-existing CRLF normalization warnings on Windows.
- Core-wide `bun x tsgo --noEmit` has an unrelated, pre-existing `test/migration-checksum.test.ts:17` TS2769 generated checksum contract mismatch. No errors in the changed search modules have been reported.

## Boundaries and next action

## New Phase 7 installer — built, independently verified, not installed

- `bun run installer:dev:rapid --no-downloads` from `packages/desktop`: **exit 0**. CLI smoke reported `0.0.0-dev-202612012130`, ChunkDB capability probe reported user version 5, and the full OXP transport manifest verified **15 tools**. Packaged OpenAI tunnel-client **0.0.21** was verified.
- External Node package check: **7 compiled files and 21 native files**, disposable `/global/health` returned **HTTP 200** with effective heap limit **32,960 MiB**.
- Installer path: `W:\Dev\OpenForkBuilds\installers\16a1975ac99fab565e05\OpenFork-Dev-Rapid-win-x64-16a1975ac99fab565e05.exe`. Size **1,002,420,285 bytes**.
- Builder checksum independently reproduced by streaming the exact EXE through .NET SHA-256: **`6a54baaa4ecb45d26288ce36aa3fa112775bfce2c9ab88395e6a6f4fe22a478d`**, exact match. `BUILD_PROVENANCE.json` and `SHA256SUMS.txt` exist.
- Independently checked compiled backend includes `ancestorPaths`, `lineCountWithoutSplit`, `decodeRowsCooperatively`, the Phase 6 pinned `part_message_id_id_idx` SQL and the native Git resolver. Compiled Electron sidecar contains the bounded delayed-arm profiling setting.
- No installer was executed, no active OpenFork session restarted, and no production SQLite database was changed. The NSIS builder packages the **shared, dirty worktree**, not a hotfix-isolated branch; the managed `worktree-store` binary was unavailable and the installer therefore has **no separately pinned managed worktree-store sidecar**. The Dev updater remains disabled.

This Phase 7 build **supersedes** the previously verified, also uninstalled Phase 6 build `209cf4c985e92604ed00` as the current diagnostic candidate. It does **not** prove live stalls are fixed.

The source shows another candidate hot path: `metadataPending` waves persist `JSON.stringify([...fileMeta])` for the entire project metadata map; a correct incremental durable representation would require schema/reader compatibility and race/rollback proof. No speculative format migration was made. The native Session WAL's mandatory OXP admission bottleneck and the recurring >2-second steady-state stalls remain separately unresolved pending post-startup CPU capture and an authorized all-surface ledger migration.
