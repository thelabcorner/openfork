# OpenFork backend latency: independently verified hot-path inventory

**Date:** November 22, 2026. **Scope:** V1-first OpenFork backend, local HTTP,
ACP, Session projection, Core SQLite/ChunkDB, and project-instance lifetime.
**Source of truth:** repository `AGENTS.md`, `FORK.md`,
`docs/map/architecture.md`, `docs/map/v1-v2.md`, and
`docs/handoff/ARCHITECTURE-OWNERSHIP-PLAYBOOK.md`.

This is a source-verified inventory, **not an installed-app latency closeout**.
All tests named below ran against disposable fixtures or source/runtime builds.
The installed Electron app, active Sessions, OXP host, and ~multi-GiB production
database were not restarted, written, compacted, migrated, or reset.
Concurrent dirty-tree changes were preserved. An absolute Message ID, Session
ID, and owner generation are not interchangeable with a timestamp, UI tab,
cached response, or latest-model selection.

## 1. Prioritization: remove the work, not merely throttle it

| Priority | Trigger/source and observed implementation | Scaling / shared resource | Correct producer-side direction | Proof before rollout |
| --- | --- | --- | --- | --- |
| P0 | ACP `prompt` awaits `sendUsageUpdate` after completion/commands/compaction: `packages/opencode/src/acp/service.ts:554-635,684-725`. The update calls `sdk.session.messages` without `limit` to obtain latest assistant and total cost. The alternate `src/acp/usage.ts:183-221` does the same. | O(all historical messages and Parts) per completed ACP command; payload hydration, JSON decode, SQLite scan, event-loop and GC; two implementations can diverge | One authoritative **Tier-1 V1 usage projection** (latest assistant provider/model/tokens and exact cumulative cost), served by a compact endpoint; both ACP adapters consume the same owner. Keep explicit initial ACP transcript replay unchanged. | Native V1 producer settlement, message edit/removal/rollback, compaction/replay, mixed-model, historical/OPCL, zero instances for usage; real ACP prompt p50/p95 under 1/3/6 sessions, 5k/20k messages, cost parity |
| P0 | SessionSummary `summarize` is forked at first prompt step (`prompt.ts:4590`), calls `sessions.messages` for **entire history** and filters by known user ID/assistant parent (`summary.ts:102-130`). | O(history/Parts) on background fiber concurrent with inference, SQLite scan and potentially large main-thread decode | Reuse the **canonical active raw V1 drain** if exact snapshot/state equivalence is proven, or use producer-indexed turn membership / snapshot boundaries. Do not reuse provider-transformed effective history as authoritative provenance. | Summary diff and snapshot identity parity with multiple assistants per user, host-owned synthetic, reversed/removed/compacted/reverted turns, concurrent writer, streaming; no additional full session read |
| P0 | ChunkDB `compressTextAsync`: full worker queue/byte budget → synchronous foreground compression; worker error → permanently disabled pool and synchronous compression for lifetime (`core/src/database/compress-pool.ts:185-292`). | Per payload CPU can block unrelated Node event-loop callbacks and SQLite worker acknowledgements; increases with write pressure and uptime after a failure | Preserve exact codec and admission semantics, **first attribute** inline fallback/disabled-pool time; then design bounded worker recovery or cooperative producer admission, never unbounded worker copies or lossy writes | Correlated Node loop delay, GC, SQLite native-vs-ack metrics and inline fallback max on a disposable realistic write workload |
| P0 | ChunkDB decompress worker returns raw bytes, but parent `JSON.parse` executes on main thread, one job per turn (`core/src/database/decompress-pool.ts:147-170`); capacity/error forces complete sync decompress+parse (`:244-303`). | Per jumbo Part body CPU, memory allocation and GC; one parser per event-loop turn does not bound a single costly parse | Profile parse and exceptional fallback scalars; consider worker-side parsed representation only after measuring structured-clone vs parse costs at realistic 64KiB–32MiB and preserving `raw`/OPCL semantics | 1/3/6 sessions × 5k/20k history, deterministic parse parity, memory budget, byte-identity & cancellation tests |
| P1 | `InstanceStore` keeps loaded projects until explicit disposal; per-service `InstanceState` uses unlimited per-directory ScopedCaches. 100 simulated opens retained 100 cached entries and 100 scoped service values until dispose. | O(distinct project directories × services) retained scoped values; LSP/MCP/watcher/provider graphs can be substantially larger than lightweight project Map | Introduce generation-fenced, **complete** demand/owner leases spanning HTTP/SSE, active Session, subagent, OXP/OFXP, ACP, background/scheduled jobs, watchers; only then authorize reclamation. No TTL/LRU guess | Cross-runtime lease/balance invariants, zero unintended disposed events, no abort of late/foreign owners, memory slope and idle convergence in 1/3/6+ directories |
| P1 | Core `SessionProjector.getCurrentShell(callID)` selects/decodes all shell SessionMessage rows inside writer transaction (`core/src/session/projector.ts:686-703`; `message-updater.ts:203-214`). | O(previous shells × message decode) per Shell.Ended; holds single WAL writer; **not shown to be active** in sampled long sessions (0 shells in prior sample) | Producer-owned indexed `callID → shellMessageID` pointer/column, CAS-backed and V1/current compatible, with historical fallback; never infer parent, limit N, or scan JSON blindly | 1k/10k shell-heavy fixture, writer-hold p95, legacy compatibility, collision, replay/CAS and OPCL historical case |
| P1 | OpenFork's tier-1 exact message inspection used a whole V1 timeline in `SessionSummary.diff` and `limit-recovery-retirement.ts`. | O(all messages × Parts) to resolve one known ID | **Implemented this investigation:** `Session.messageInfo` calls indexed `MessageV2.getInfo` (V1 producer `MessageTable.id` with Session guard), without Part hydration; diff and exact generation-scoped retirement adapted | 5k-message fixture with selected malformed Part JSON; missing and cross-Session failures; 17 combined regression tests pass |
| P2 | `subagent-delegation.ts:1073-1082` `childTail` loads all child messages just to find latest nonempty text during cancellation, with only one tail returned. | O(child history/Parts) on cancellation; prior synthetic 5k/20k fixture indicates 99%+ fewer hydrated messages with newest-first `findMessage` when text near head | Narrow newest-first owner search, preserving exact fallback/lastTextPart/order; don't assume newest message has content | Export/internal test seam; latest empty vs older text, multi-part, orphan/revert, no text anywhere, 5k/20k scan bounds |
| P2 | Manual `plan_exit` (`src/tool/plan.ts:49`) and explicit summarize route (`server/.../handlers/session.ts:451`) hydrate full history only to find latest worker prompt. | O(history) for infrequent user actions; no per-token effect, but poor long-history UX | Producer-owned latest **eligible** worker prompt ID/metadata or newest-first bounded search with authority-preserving predicate | Human approval/denial, synthetic Goal/host continuations, compaction, empty history, tool action parity |
| P2 | `ACP.loadSession` performs full transcript replay (`acp/service.ts:212-239`). `ShareNext.full` and restore/fork also load full history. | O(history), but **content is genuinely requested** | Preserve functional contract. Lazy paging only after formal protocol/view semantics, not by arbitrarily dropping old messages | Exact replay parity, missing history semantics, reconnect and external client behavior |
| P1, unmeasured | The composer agent picker uses the Tier-2 `/agent` list: `server/.../handlers/agent-catalog.ts:38-50` resolves a directory-scoped catalog (`core/src/agent/catalog.ts:23-68,88-103`, with 60-minute LayerMap idle TTL), then serializes full `Agent.Info`, including `prompt`, permissions and options for every agent, even though a chooser may need only name/mode/description/model. | One new project location can initialize Tier-2 config/agent overlays; repeated catalog requests can transfer full system prompts and large permissions. This can correlate with an agent-mode picker being blank while backend requests stall, but **no actual timing/bytes were captured**. | Retain the existing full V1 agent endpoint; add a separately narrow **producer-owned catalog-summary projection** for picker demand if payload profiling proves worthwhile, with exact directory/revision/model identity. Do not bootstrap execution Instance and do not remove full prompts from callers that require them. | Measure cold/warm `/agent` size and p95 for 1/3/6 project switches, verify no plugin executable load, no mismatch in hidden/primary/built-in exposure, test model/agent selection |
| P2, unmeasured | Renderer `server-session.ts:780-800` recomputes retained-byte sum over the entire `seen` cache on every `touch`, including stream events (`:2013-2028`) later discarded for suspended/unloaded Sessions. Protected entries can exceed the nominal 40-session/128-MiB target. | O(retained session cache entries × event rate) in renderer; potential LRU churn from invisible Sessions. **Not a backend latency cause by itself.** | Incrementally maintain a weighted cache-byte aggregate and skip pure discarded content-event LRU touches only if semantic tests prove eviction/seed correctness. Do not change existing protected Session behavior or first-message seed. | Benchmark 40/200/1000 cached Sessions at realistic stream rates with 1/3/6 active sessions; tests for eviction ordering, pinned/inflight preservation, suspended/unknown message races, 128-MiB threshold |
| P2, unmeasured | Renderer startup `layout.tsx:730-797` walks every saved project after the foreground one and calls `loadSessions` for all. Its optimized `server-sync.tsx:1037-1189` uses bootstrap-free Tier-1 `global.sessionRoots` with a bounded request scheduler, not a full Instance, so the expensive bootstrap bug has already been addressed. | O(saved project roots) bounded network/metadata requests during startup; could contend with foreground under many saved, collapsed projects but is expected to populate sidebar counts/rows. | Prove whether collapsed/offscreen project rows require eager full session lists or only a lightweight count and last session scalar; lazy hydrate visible/opened directories only **if** UI correctness permits. Keep Tier-1 route. | Compare project counts 1/10/100, collapse/expand, latest root identity, project move and session creation SSE; no missing sidebar rows or hidden instance bootstrap |

## 2. New implemented fixes and measurements this investigation

1. **Indexed V1 message Info:** added `MessageV2.getInfo` and
   `Session.messageInfo({sessionID,messageID})` in production V1, provider on
   the existing isolated read database. Updated `SessionSummary.diff` and
   exact `retireSpecificRecoveryContinuation` to avoid unbounded
   `Session.messages` for known IDs. No new schema or current/V2 migration.
   **RED-before-green:** old test failed on missing API and on unbounded read;
   changed fixture passes with 5,000 unrelated message rows, intentionally
   malformed target Part content, missing and cross-Session isolation, exact
   user/host provenance, lifetime and generation preservation.
2. **Compression fallback diagnostics:** added scalar `workerPoolDisabled`,
   `inlineFallbacks`, cumulative/max inline duration, measured only in
   exceptional synchronous fallback; existing bounded worker/admission and
   codec behaviors unchanged. Core test **3 pass, 21 assertions**.
3. **Decompression diagnostics:** added worker-result JSON parse count and
   cumulative/max duration, disabled-pool state, exceptional sync decode
   fallback count and durations. Deliberate small synchronous fast path is
   unchanged and not timed as an exceptional fallback. Core
   compression/decompression combined tests **12 pass, 52 assertions**.
4. **Opt-in sidecar scalar whitelist:** preserves secret/payload exclusion;
   exposes only these new four compression and four decompression fields in
   `sidecar-memory.ts`. Desktop diagnostic tests **8 pass, 43 assertions**.
5. **Combined V1 Session/ACP regression:** `bun test` of indexed metadata,
   generational retirement, V1 drain, history reader isolation, six Session
   residency and ACP usage: **17 pass, 148 assertions**. Core package
   typecheck passes. OpenFork package typecheck currently has the
   **pre-existing** `src/session/prompt.ts:3326 TS2719` and no new errors.
   `git diff --check` for changed tracked files exits 0. These are narrow
   gates, not proof of an installed app fix.
6. **Streaming Part identity optimization:** The V1 drain previously performed
   `findIndex` O(parts) on **every** streamed Part update, despite retaining
   canonical Part-ID sort order from the initial SQLite snapshot and subsequent
   insertions. A single binary search now determines either the existing
   replacement index or the insertion point; existing Part update is
   O(log parts) lookup, and only rare insertions shift array positions.
   Disposable Node24 benchmark of 10,000 same-Part updates: 256 Parts
   **9.435→0.609 ms** (15.5x), 1,024 Parts **71.702→0.703 ms** (102x),
   4,096 Parts **154.376→1.688 ms** (91.4x); microbenchmark, not end-to-end
   application latency. The 4 focused drain/reader/six-Session tests still
   pass (**120 assertions**). Existing snapshot stable-sort and event
   replay semantics remain unchanged.

## 3. What present evidence does and does not prove

- Live log pairs at 14:32:19 and :30 showed independent SQLite lanes taking
  effectively the same 2.1–2.4 seconds, while off-process indexed native SQL
  was microsecond-scale. This **elevates** JavaScript event loop, GC, worker
  acknowledgement and native writer contention; it does **not** discriminate
  them without synchronized sampler windows. SQLite WAL has one writer, so
  separating read lanes alone cannot eliminate writer lock contention.
- Source-completed SQLite worker timing separates worker queue, native SQL
  execution and host delivery; deterministic 150 ms event-loop block test
  established the measurement's ability to distinguish these delays. Node
  `monitorEventLoopDelay` and GC observer are already in the opt-in sidecar
  sampler, as documented by Node's official `perf_hooks`.
- An independently packaged Windows **unpacked** Dev sidecar was started in
  isolation with Node v24.21 x64, an effective **32,960 MiB** V8 heap, HTTP
  health 200, and clean shutdown. Byte-for-byte packaged stage verification
  covered 7 compiled chunks/entry files and 21 native PTY files. A higher V8
  ceiling proves *capacity*, not lower p95 latency or absence of memory leaks.
- The installed live sidecar remains unchanged. There is still **no
  before/after installed request p50/p95** attributable to these patches.

## 4. Next evidence-gated experiments

1. **Controlled end-to-end experiment:** build and launch a separate isolated
   Electron+Node sidecar, each of 4/8/16/32 GiB V8 ceilings where supported
   and appropriate, not against the production DB. Load 1, 3 and 6 parallel
   Sessions with 5k/20k synthetic V1 histories and real large tool/Part
   payloads. Exercise idle → switch project → open deep Session → ACP prompt
   completion → OXP tool observation → close/reopen. Record p50/p95/p99,
   request admission, GC pause, event-loop delay, SQLite native execution,
   permit wait, delivery lag and resident scoped services. Keep heap cap
   comparison apples-to-apples and preserve parent IPC/health tests.
2. **Eliminate ACP usage history hydration at its owner.** Prove the compact
   cost/session aggregate maintained by the V1 `PartUpdated` projector
   (`core/src/session/projector.ts:134-153,997+`) against
   `UsageService.totalSessionCost` across live updates, PartRemoved,
   MessageRemoved, retries, imported/opaque history and multi-model sessions.
   `SessionTelemetryTable` is **last-step** state, not cumulative cost. Add
   a producer-owned *canonical* exact latest-assistant usage projection,
   migrate neither local V1 API nor hosted provider behavior, and adapt both
   ACP usage implementations. No heuristic limit-20 API workaround.
   **Additional lifecycle subtlety:** `acp/service.ts:948-960` creates a new
   `makeUsageService(sdk)` for each update if no usage service was injected.
   That function's `limits = new Map()` at `:662-682` therefore normally
   cannot cache context sizes across turns, and `config.providers` can be
   fetched again after the full transcript. Do not replace this with an
   unversioned process-lifetime Map: model catalogs can change while ACP is
   connected. Reuse the owning Directory/Provider catalog's **revision-fenced**
   context-limit snapshot or invalidate precisely at its producer event.
3. **Remove redundant background summarization scan.** Test same-turn snapshot
   read against authoritative V1 drain or introduce an indexed owner turn
   relation. Retain no authority from transformed provider context; validate
   user ID + assistant parent + snapshot ancestry + compaction state.
4. **Prove project lease graph, then reclaim.** Add scalar ownership
   attribution first; no eviction until every runtime owner is counted.
5. **If shell-heavy reproduction indicates writer lock pressure,** profile the
   current whole-shell query and add producer-maintained callID index with
   legacy-safe backfill. Do not add a speculative migration.

## 5. Explicitly rejected shortcuts

- Arbitrarily raising the OXP history deadline or losing mandatory attribution.
- Changing global current/V2 paths because those models look newer than V1.
- Unbounded caches, TTL-only instance eviction, auto-GC, or a forced sidecar
  restart masking the initiating cause.
- Dropping old ACP messages or summing only the last 20 turns to report cost.
- Counting a synthetic microbenchmark speedup as installed prompt improvement.
- Parsing SQL JSON columns of opaque OPCL data without validated producer facts.
- Re-enabling the crash-prone native Windows Parcel watcher for speed.
- Changing native SQLite WAL pragmas or checkpointing a live multi-writer DB
  without physical checkpoint and reader-owner evidence.

**External references for measurement interpretation:** Node v24
`perf_hooks.monitorEventLoopDelay`, Node event-loop blocking guidance, and
SQLite's WAL/single-writer design. The codebase contract and real measured
runtime behavior take precedence over generic tuning folklore.

## 6. Independent OXP runtime tail-latency finding: mandatory activity admission

The connected OXP runtime's `openfork_info(diagnostics)` returned **cumulative
process-lifetime buckets**, not a matched new controlled benchmark. Across
**5,749** calls, `toolCall` mean was **2,139.994 ms**, p50 histogram upper
bound **91.004 ms**, p95 upper **15,001.587 ms**, p99 upper **31,107.29 ms**,
and max **68,996.037 ms**. The `dispatch` path had p50 upper **36.573 ms**,
p95 upper **15,001.587 ms**, max **65,419.963 ms**. `activityBegin` had
p50 upper **4.922 ms**, p95 upper **563.475 ms**, p99 upper **2,019.033 ms**,
max **14,579.52 ms**.

Recent retained incidents identify `OXP_ACTIVITY_TIMEOUT` paired with
`OXP_HISTORY_UNAVAILABLE` during both `process` and `patch` calls.
Source ownership confirms two different effects:

- `packages/opencode/src/oxp/server.ts:728-755` checks mandatory
  `activity.begin` **before dispatch** on all except the explicitly exempt
  info/diagnostic reads. The server deliberately fails closed on identity
  admission failure. This is not safe to bypass casually.
- `packages/opencode/src/oxp/activity-recorder.ts:158-175` bounds retry of
  BUSY for the atomic DB attempt at 450 ms and the whole Effect at 650 ms.
  `packages/core/src/database/database.ts:341-384` has a separate lazy
  activity writer with short native BUSY and 350ms BEGIN retry. However,
  SQLite WAL **still has one physical writer** across connections/processes.
  A JS event-loop stall may also delay the timer that enforces an Effect
  deadline, explaining how an apparent 650ms limit can have larger observed
  wall time without proving the particular incident's cause.
- These tail metrics **do not isolate** the source of the 15-second dispatch
  p95. A slow tool can be intrinsically long-running. Need stratification
  by tool/action and correctly matched event-loop delay/native worker/
  writer permit/host-ack metrics, not one global histogram verdict.

**P0 candidate follow-through:** build disposable 1/3/6 Session OXP trace
fixtures, separate mandatory identity admission from optional enrichment only
after explicit safety review, minimize transaction hold, retain unknown
mutation outcomes and no double-dispatch. Do not raise 650ms blindly,
disable attribution, retry a possibly admitted operation, or introduce
an unaudited in-memory success path.

External algorithm references: SQLite WAL permits readers with one writer
(`https://www.sqlite.org/wal.html`); Node v24 `perf_hooks` has
`monitorEventLoopDelay` and `eventLoopUtilization`
(`https://nodejs.org/docs/latest-v24.x/api/perf_hooks.html`).

## 7. Additional first-project/ACP startup runtime ownership defect

`packages/opencode/src/acp/service.ts:789-803` resolves **five different
workspace facts in parallel** to construct one `Directory.Snapshot`:
`sdk.config.providers`, `sdk.app.agents`, `sdk.command.list`,
`sdk.app.skills`, and `sdk.config.get`. Only the agent catalog currently
has the narrow Tier-2 location-owner path
(`src/server/routes/instance/httpapi/handlers/agent-catalog.ts:38-50`).

The `sdk.command.list` and `sdk.app.skills` routes belong to
`InstanceHttpApi` (`server/routes/instance/httpapi/handlers/instance.ts:55-61`);
their group applies `InstanceContextMiddleware` before
`WorkspaceRoutingMiddleware` (`groups/instance.ts:108-126,155-157`).
Thus an ACP **directory/agent selection metadata** request can bootstrap the
full execution Instance, including config/plugin/command/Skill owners, even
before an actual prompt has been admitted. The alternate
`src/acp/directory.ts:119-155` loader directly calls
`InstanceStore.load({directory})` for the same snapshot. The provider
`config.providers` handler is likewise in the mixed Instance HTTP group;
this should be measured separately from the existing light ProviderCatalog.

This is a **verified call graph**, not yet measured first-project p95.
It directly matches the architecture playbook's \"small response, huge owner\"
warning and is relevant to the reported missing composer agent choice and
slow new project Session tabs.

Candidate correct fix: derive separately owned Tier-2 directory metadata
(agent modes/permissions, configured model providers and revisions, command
and skill *picker summaries*) without initializing full execution services.
Execution-specific template expansion, actual MCP prompts, lazy executable
tool generation and permission checks must stay under the existing
Tier-3 execution owner. ACP Session initialization should reuse the same
authoritative read snapshot and avoid a 5-way redundant bootstrap.
Do **not** trim the old full API responses or remove real skill content where
ACP command execution requires it. Prove actual Tool-surface parity and
full/summary data equivalence, model/account/scope precedence, error and
change invalidation, and active Session teardown.

Acceptance benchmark: cold/warm 1/3/6 project switches with and without
workspace skill/MCP/plugin discovery, explicit `InstanceStore.load` counter
negative assertion for Tier-2-only reads, payload bytes/p50/p95/p99, and
bounded cache residency. This should be staged after the separate ACP-usage
and agent-catalog peers resolve overlap in `acp/service.ts`.