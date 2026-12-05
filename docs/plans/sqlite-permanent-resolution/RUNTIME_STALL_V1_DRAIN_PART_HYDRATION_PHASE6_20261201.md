# OpenFork runtime stalls — Phase 6: bounded V1 drain Part hydration

**Date:** 2026-12-01  
**Status:** SOURCE-ONLY; no deployment, OXP cutover, user database access, session cancellation or installed-process restart.

## Motivating evidence

After the user restarted multiple sessions on the already installed opt-in profiling build, the Node 24 sidecar recorded event-loop delays up to **2,900 ms** while GC pauses were at most tens of milliseconds. Between five and eight legacy V1 history drain *owners* collectively retained ~8,100–10,370 messages and tens of thousands of Parts, with observed JS heap peaking at about **5.94 GiB** before reclamation. The retained owner counter does not mean all drains were executing simultaneously, and these scalar measurements **do not prove** the V1 loader caused any particular stall.

Source review established a separate, concrete allocation-amplification mechanism. `packages/opencode/src/session/message-v2.ts:hydrateSession` previously read **every Part in one session** with one `db.select().from(PartTable).where(session_id)...all()` call. The worker transferred every PartTable column (including potentially large `search_text` and context projection fields). Only after the entire response was materialized did JS construct a second Map and Part objects. Several concurrently loaded sessions can multiply the temporary data and synchronous work.

## Implementation

Changed only the **initial/reloaded V1 prompt drain Part hydration** path. Other V1 one-turn readers, canonical EventV2, compaction semantics and Session writers remain untouched.

- The full V1 Message rows and the durable event frontier are still obtained in **one consistent read transaction on the scan lane**. There is no separate snapshot per page; listener replay and fail-closed stale detection remain as before.
- For each group of at most **128 selected message IDs**, fetch at most **512 Parts** in ascending `(message_id, id)` order, using monotone cursor pagination when a single message has more than 512 Parts. IDs and Part pages are bounded even for long transcripts; never use growing OFFSET pages.
- Explicitly use the **existing** `part_message_id_id_idx` index by SQLite `INDEXED BY` and keep `session_id = ?` as a required SQL predicate. This does **not** add an index/migration or read another Session's Part data. The query fetches **only** `id, message_id, session_id, data` and never transfers Part search text/context columns, which the V1 materializer does not use.
- Raw SQLite `data` text is JSON-parsed **inside each bounded page** and passed through the same existing `part(row)` construction, preserving Part identity/content. Invalid JSON is not silently skipped; the read fails, preserving the existing fatal infrastructure boundary.
- Materialization appends rows into their selected original messages, retaining the same `(message_id,id)` ordering and compaction selection. No future or missing events are replayed, and no user data is modified.

## Planner discriminating test

An initial paginated ORM query used `WHERE session_id=? AND message_id IN (...)`; on disposable SQLite its plan was:
`SEARCH part USING INDEX part_session_idx (session_id=?)` plus `USE TEMP B-TREE FOR ORDER BY`. With many message batches this risks **repeated full-Session scans**, defeating the optimization. That first version was not retained.

The final pinned-index query was independently executed on an in-memory SQLite fixture with **1,500 messages**, **700 extra Parts attached to one message**, and **one deliberately cross-session row**. The old one-shot query and the final query returned **the same 2,200 rows, byte-for-byte for their four selected columns**, with **2,200 distinct IDs, 13 Part pages, maximum 512 rows/page**, and no foreign row. Its actual SQLite `EXPLAIN QUERY PLAN` was:
`SEARCH part USING INDEX part_message_id_id_idx (message_id=?)`.

This verifies page bounds, index selection, stable ordering and inclusion in disposable SQL. It is **not** a live sidecar performance measurement and does not prove a percentage change in production heap or event-loop delay. Multi-query transaction overhead and reader lifetime must be evaluated after a coordinated diagnostic install.

## Test evidence

- `bun test test/session/message-v2-drain-irrelevant-events.test.ts test/session/message-v2-drain-streamed-parts-cache.test.ts test/session/message-v2-drain-history.test.ts test/session/message-v2-six-session-residency.test.ts test/session/compaction-checkpoint.test.ts --timeout 30000`: **15 pass, 0 fail, 638 assertions**. Fixture runners now reject the former unbounded PartTable ORM query; the long-session regression uses the real SQLite SQL dialect to verify parameters and cursor semantics.
- `bun test test/session/summary-turn.test.ts --timeout 30000`: **9 pass, 0 fail, 48 assertions**, verifying unrelated summary/tail readers and compaction boundaries.
- `git diff --check` scoped to changed source and tests: **exit 0**.
- `bun run typecheck` from `packages/opencode`: **exit 0**.
- The page loader is integrated through the existing `MessageV2.makeDrainHistory` entry, and the 6-concurrent-drain regression keeps exact text, parts, listener cleanup and residency accounting.

## Independently verified candidate installer (not deployed)

- `bun run installer:dev:rapid --no-downloads` from `packages/desktop`: **exit 0**. CLI smoke (version `0.0.0-dev-202612012113`) and ChunkDB capability smoke passed. The OXP transport manifest verified all **15 tools**; the packaged native tunnel-client **0.0.21** and external-Node staging (7 compiled, 21 native files) passed.
- Disposable packaged runtime: HTTP `/global/health` **200**, Node 24 effective heap limit **32,960 MiB**. This is package health only, not a reproduction of live stalls.
- Installer: `W:\Dev\OpenForkBuilds\installers\209cf4c985e92604ed00\OpenFork-Dev-Rapid-win-x64-209cf4c985e92604ed00.exe`. File length **1,002,417,876 bytes**. Streamed SHA-256 independently recomputed as **`3a1517a289261cf3d70100ce7c71d8134c7e686f73ba54a4a3a947a9d8984225`**, exactly matching the packager record. Build provenance and checksum manifest exist next to the EXE.
- Independently checked compiled artifacts for the exact `FROM part INDEXED BY part_message_id_id_idx` SQL, the bounded delayed-arm CPU-profiling setting, and the narrow native Git resolver. They are all present in the compiled outputs.
- This installer contains the current **shared, dirty** development checkout, not an isolated Phase 6 branch. No files were staged/committed; no installed executable or production database was changed. The dev updater remains disabled.

## Operational boundary

The current installed OpenFork still has the old single-response V1 Part query. The new Phase 6 candidate (`209cf4c985e92604ed00`) contains the improved query and replaces the **older uninstalled candidate** (`517fa0a627cf9c1b2458`) as the diagnostic build, but **neither candidate has been installed during this work**. Do **not** claim a live fix. Do not install/restart, drop user data, change OXP Session WAL fail-closed history admission, or activate the separate ledger without all-surface migration/ownership proof.

**Additional independent live evidence after packaging:** The running external Node sidecar is still active (observed PID **77260**), and its latest `20261201T204112` scalar log contained 189 sampled windows and **no** CPU-profile events. The worst window at **21:02:20 UTC** measured **3,414.163 ms** event-loop delay, **59.507 ms** GC pause, approximately **1.96 GiB** used heap and three retained V1 drain owners (6,680 messages, 33,336 Parts), but **zero V1 loading, stale, buffered, or pending drains**. Other windows at 21:07–21:16 UTC still exceeded 2 seconds with these V1 loading counters at zero. Thus the new hydration cap **cannot be claimed to fix those particular in-flight stalls**; this phase mitigates proven *initial/reload materialization amplification*, not every source of Node-isolate blocking. Live post-startup CPU-stack evidence remains essential.

The artifact step is complete. The next live causal step is a coordinated diagnostic install/launch with post-startup CPU sampling and genuine session restart workload, not speculative changes to the running process.
