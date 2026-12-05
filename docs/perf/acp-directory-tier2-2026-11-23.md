# ACP directory snapshot: Tier-2 metadata without execution-instance bootstrap

**Date:** 2026-11-23
**Repo:** `/webstormprojects/opencode` (Windows host, Bun 1.4.4, Effect 4.0.0-beta.83)
**Task:** P0 lightweight ACP directory snapshot, `swt_b_5500f4ab...`
**Status:** Tier-2 producer, Tier-2 HTTP route, SDK method, and ACP
loader integration implemented and tested. The production ACP directory path
now makes one `sdk.directory.metadata` call; the old five-way SDK fanout remains
only as a compatibility fallback for fake/older clients. Installed Electron/OXP
sidecar verification is still not claimed.

## 1. Verified demand path

ACP `newSession`, `loadSession`, `resumeSession`, `forkSession` and
`setSessionConfigOption` need one directory snapshot:

- `packages/opencode/src/acp/service.ts:789-803` originally fanned out in
  parallel to `sdk.config.providers`, `sdk.app.agents`, `sdk.command.list`,
  `sdk.app.skills`, and `sdk.config.get`. It now calls one Tier-2
  `sdk.directory.metadata` route and retains the five-call path only as a
  compatibility fallback; see Ãƒâ€šÃ‚Â§2 and Ãƒâ€šÃ‚Â§6.
- `packages/opencode/src/acp/directory.ts:119-155` (the in-process default
  loader) called `InstanceStore.load({directory})` before resolving the same
  facts.
- `config.get` is already served by the Tier-2 `ConfigReadApi`; `/agent` is
  already served by the Tier-2 agent catalog route. `/config/providers`,
  `/command`, and `/skill` are served by `InstanceApi` with
  `InstanceContextMiddleware` -> `InstanceStore.load`.

Measured route classes (isolated fake-LLM test app, real `InstanceStore` +
`InstanceBootstrap`, disposable git project, one project per fresh instance):

| Route | Tier | Cold ms | Warm ms | Payload bytes | InstanceStore creates |
|---|---|---:|---:|---:|---:|
| `GET /config/providers` | Tier 2 fact, Tier 3 route | 472.3 | 35.2 | 314,743 | 1 |
| `GET /command` | Tier 2 picker fact, Tier 3 route | 88.2 | 11.6 | 438,876 | 1 |
| `GET /skill` | Tier 2 picker fact, Tier 3 route | 78.9 | 11.1 | 417,137 | 1 |
| `GET /agent` | Tier 2 | 20.2 | 2.6 | 18,040 | 0 |
| `GET /config` | Tier 2 | 13.8 | 2.1 | 189 | 0 |

The five-call ACP snapshot measured as one parallel fanout:

| Projects | Cold wall ms | Warm wall ms | Cold InstanceStore creates |
|---|---:|---:|---:|
| 1 | 525.5 | 47.0 | 1 |
| 3 | 531.7 | 154.9 | 3 |
| 6 | 812.4 | 286.0 | 6 |

`instanceStateResidencyStats().residentDirectoryValues` grew from 0 to 15
after one project, 45 after three, and 90 after six: the instance-scoped
command/skill/MCP/provider/agent caches remain resident per opened project even
after the snapshot response. The old snapshot also duplicates full skill content
into both `/skill` and `/command` (skill `template`) and includes full execution
provider metadata (`api`, `headers`, `options`, `cost`, `limit`).

## 2. Implemented Tier-2 path

New canonical producer:

- `packages/opencode/src/directory/catalog.ts` ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â `DirectoryCatalog.Service`.
  Composes only narrow owners:
  - `Config.getForLocation` (effective location config, Tier 2);
  - `ProviderCatalog.Service.list` (provider/model picker catalog, Tier 2);
  - core `AgentCatalog` location map (`contextEffect` + `list`; built-in +
    config agent plugins, Tier 2). The producer consumes the host-provided
    `AgentCatalog.MapService` and its node depends on `AgentCatalog.mapNode`;
    `server.ts` supplies the shared `agentCatalogMap`, so `/agent`, durable
    Session admission, and `/directory/metadata` use one catalog and one
    process-global config revision fence. A real `Server.listen` probe measured
    `directoryMetadataExtraBuilds=0` and `buildsFromSessionAdmission=0`.
  - `SkillCatalog.Service` (new local/config skill summary discovery, Tier 2).
  It returns providers, modes/default mode, command summaries, skill summaries,
  default model, deterministic revision, and `mcpPrompts: "tier3"`. It never
  uses `InstanceStore`, `WorkspaceRoutingMiddleware`, plugin runtime, tools,
  LSP, formatters, VCS, snapshots, PTY, or MCP connections.
  Providers are restricted to `ProviderCatalog.connected`, workspace-configured
  provider IDs, previously materialized `ProviderCatalogContributions`, and the
  built-in `opencode` provider. Plugin-only providers therefore appear only
  after Tier-3 materialization. Contributions are a 32-location LRU: after 33
  distinct directories, a plugin provider for an untouched directory is omitted
  until that directory's Tier-3 owner republishes; the 33-directory
  eviction/republish test records this bounded-visibility boundary. The ACP
  `Directory.Service` snapshot cache retains a previously built snapshot; a new
  ACP connection or explicit refresh re-resolves it.

- `packages/opencode/src/skill/catalog.ts` ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â `SkillCatalog.Service`. Local and
  config-directory skill discovery with the same parse/frontmatter semantics and
  discovery order as `Skill.Service`, including the built-in
  `customize-opencode` entry. It returns only name/description/location; skill
  content stays Tier 3. Remote URL skill indexes are explicitly reported as
  `remoteSkills: "tier3"` and are not fetched by the picker path.

Updated `packages/opencode/src/acp/directory.ts`:

- `Loader` now consumes `DirectoryCatalog.Service`, not `InstanceStore`.
- `Snapshot.providers` is a compact picker projection (`id`, `name`, model
  `id/providerID/name/family/primitive/limit/variants`), not full execution
  provider metadata. `limit.context` is retained for the ACP usage context-limit
  consumer; `Snapshot.revision` is the revision-fenced accessor for that
  consumer.
- `Snapshot.availableCommands` is a command summary (`name`, `description`,
  `source`, `agent`, `model`, `subtask`, `hints`); executable templates remain
  on the existing Tier-3 command route and `session.command` execution.
- Cache generation/refresh behavior is unchanged. `Snapshot.revision` exposes
  the producer revision for invalidation tests and diagnostics.

New Tier-2 HTTP route and client integration:

- `packages/opencode/src/server/routes/instance/httpapi/groups/directory-metadata.ts`
  and `handlers/directory-metadata.ts` expose `GET /directory/metadata` with
  `WorkspaceRoutingMiddleware` + `Authorization` only; no
  `InstanceContextMiddleware` and no `InstanceStore`.
- `api.ts` adds the group to `OpenCodeHttpApi` (SDK-visible); `server.ts` mounts
  the route and adds `SkillCatalog.node` + `DirectoryCatalog.node` to the served
  app graph.
- Generated unified SDK now exposes `sdk.directory.metadata({ directory })` and
  `DirectoryMetadata`/`DirectoryMetadataResponses` types. Regenerated with
  `bun run build` from `packages/sdk/js`; generated files were not hand-edited.
- `packages/opencode/src/acp/service.ts` `loadDirectorySnapshot` now calls the
  single Tier-2 route and maps it through `Directory.fromSnapshot` (runtime
  `PickerSnapshotSchema` decode). The old five-call function remains only as
  `legacyLoadDirectorySnapshot` for fake clients without
  `sdk.directory.metadata`, and a real 404 from an old server falls back to it.
- `makeUsageService` consumers can use
  `snapshot.providers[providerID]?.models[modelID]?.limit?.context` and
  `snapshot.revision` from the same revision-fenced snapshot; no separate
  `sdk.config.providers` call is required.

New tests:

- `packages/opencode/test/acp/directory-metadata.test.ts` (9 tests)
  - provider/model/mode/command/skill metadata without templates or execution
    provider internals;
  - configured + custom/plugin + connected + built-in provider filter with a
    disconnected Models.dev counterexample;
  - account-qualified default model and deterministic missing-default fallback;
  - relative directory and malformed config fail closed with zero instance
    cache entries;
  - provider catalog revision and config invalidation through explicit
    `Directory.refresh`;
  - compact provider serialization contract plus runtime `PickerSnapshotSchema`
    decode of limit/variants and malformed-payload rejection;
  - 33-directory contribution-eviction/republish filter boundary;
  - adversarial fixture with hidden primary/subagent agents, plugin and
    disconnected providers, and a missing default (exact provider/mode set);
  - command picker summaries equal execution `Command.list` for the same
    disposable project, and the execution owner retains the project skill's
    full `template` content while the summary omits it.
- `packages/opencode/test/acp/directory-contributions.test.ts`
  - real `ProviderCatalogContributions` 33-location LRU eviction and republish
    visibility through `DirectoryCatalog.selectProviders`.
- `packages/opencode/test/acp/directory-real-host.test.ts`
  - real `Server.listen` child: `/agent` builds once, `/session` admission +0,
    `/directory/metadata` +0, `catalogBuilds=6` exactly.
- `packages/opencode/test/acp/directory-http-real.test.ts`
  - real `Server.listen` child + generated unified SDK + `ACPService.newSession`:
    records `/directory/metadata` and zero legacy five-call request paths.
- `packages/opencode/test/server/httpapi-directory-metadata-auth.test.ts`
  - explicit 401 without credentials and 200 with authorization.
- `packages/opencode/test/skill/catalog.test.ts`
  - exact name/description/location parity with `Skill.Service.all()` across
    built-in, local, config-directory, external `.claude`, configured path,
    duplicate-name override, and invalid-frontmatter cases.
- `packages/opencode/test/acp/directory-sdk.test.ts`
  - proves `ACPService.newSession` uses one `sdk.directory.metadata` call and
    never invokes the five-way legacy calls when the route exists.
- `packages/opencode/test/server/httpapi-directory-metadata.test.ts`
  - serves the route with zero `InstanceStore` cache growth, fails closed on
    missing/relative locations, and maps adverse config to an explicit 500
    `DirectoryMetadataError`.
- Existing `packages/opencode/test/acp/directory.test.ts` still passes (10/10)
  including loader generation/refresh semantics.
- Existing ACP service suite passes 45/45, including slash-command dispatch.

Commands run from `packages/opencode`:

```text
bun test test/acp/directory.test.ts test/acp/directory-metadata.test.ts test/acp/directory-sdk.test.ts test/acp/directory-contributions.test.ts test/acp/directory-real-host.test.ts test/skill/catalog.test.ts test/server/httpapi-directory-metadata.test.ts test/server/httpapi-directory-metadata-auth.test.ts
bun test test/acp/service-session.test.ts test/acp/usage.test.ts
bun run typecheck   # packages/sdk/js after regeneration
```

## 3. New-path measurements

Real graph (`DirectoryCatalog.node` + `Directory.node`, real Config,
ProviderCatalog, canonical AgentCatalog map, SkillCatalog; no InstanceStore
service in the graph), disposable git projects with one generated skill and one
config command each:

| Projects | Cold per project ms | Warm per project ms | Cold wall ms | Snapshot bytes | InstanceStore creates |
|---|---:|---:|---:|---:|---:|
| 1 | 994 | 0.1 | 994 | ~99 KB | 0 |
| 3 | 0.1, 817, 870 | 0.1, 0, 0 | 1,687 | ~99 KB each | 0 |
| 6 | 0.1, 0.1, 0.1, 810, 916, 890 | 0.1 each | 2,616 | ~99 KB each | 0 |

Phase timing for a fresh project (same graph, sequential warm-up of each owner
before the combined call): effective config 264ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Å“325 ms, provider catalog
213ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Å“324 ms, canonical agent catalog 307ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Å“313 ms, skill discovery 262ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Å“287 ms,
combined `DirectoryCatalog.get` 503ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Å“515 ms. The combined path is cold-slower
than the old raw fanout in this fixture, but it eliminates the execution
Instance, detached warmup, and 11ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Å“15 resident InstanceState values per opened
project, and reduces the snapshot from roughly 800 KB (full providers + command
templates + duplicated skill content) to ~99 KB. Warm snapshots are cached per
directory at ~0.1 ms.

The Tier-2 HTTP wire snapshot (`GET /directory/metadata`) was 97,760 bytes in
the isolated route test with 2 picker providers / 191 models, versus the earlier
full metadata shape at 2.6ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Å“4.5 MB and the old five-route payloads
(314,743 + 438,876 + 417,137 + 18,040 + 189 bytes). The response carries compact
provider identity + `limit` + variants, model options, modes, command summaries,
default model, and revision; it carries no command templates or skill content.

Real HTTP route benchmark (isolated test server, disposable git projects, one
skill + one config command each), measured with 8 warm requests per project:

| Projects | Cold p50/p95 ms | Warm p50/p95 ms | InstanceStore creates |
|---|---:|---:|---:|
| 1 | 990 / 990 | 253 / 264 | 0 |
| 3 | 872 / 915 | 199 / 213 | 0 |
| 6 | 1,002 / 1,185 | 233 / 284 | 0 |

Warm attribution for the route: `ProviderCatalog.list` 184 ms, effective config
0.8 ms, shared AgentCatalog 0.9 ms, SkillCatalog cache 0.5 ms, combined
DirectoryCatalog 179.5 ms; the HTTP response adds serialization/transport. The
ACP `Directory.Service` caches the snapshot per directory, so the repeated ACP
snapshot path is ~0.1 ms after the first request; the HTTP route is the
first-request transport, not a per-prompt path.

These are source/test-harness measurements, not installed Electron/OXP sidecar
p95. No live database, installed sidecar, or user process was touched.

## 4. Execution parity retained

`available_commands_update` is an informational picker projection, not the
command-execution contract. Slash commands execute through
`sdk.session.command` / the Tier-3 `Command` owner. The command parity test
asserts that a project skill's full template content is still present in the
execution owner while the Tier-2 summary omits it.

- Slash commands still execute through `sdk.session.command` / the Tier-3
  `Command` owner, which resolves full templates and MCP prompts. The picker
  summary is used only for `available_commands_update` name/description and for
  the name-existence check.
- Full `/command` still returns executable templates; full `/skill` still
  returns skill content; MCP prompt content remains owned by `MCP.Service`.
- Agent catalog full-detail `/agent` is unchanged (agent-catalog owner acked
  this and canonicalized `contextEffect` directory spelling; no revision/event
  added).
- Project skills are still executable; command summary tests compare against the
  real `Command.list` owner.
- URL-backed skills are a documented Tier-3-only picker contribution for now;
  they are not silently dropped from execution, only from the bootstrap-free
  picker summary (`remoteSkills: "tier3"`).

## 5. Independent review response

Integration-auditor review at 2026-11-23 04:47 raised four points; all are
addressed in this revision:

1. **Test typecheck TS2769** at `test/acp/directory-metadata.test.ts`
   lines 141/168/196: fixed by using branded `ProviderV2.ID.make(...)` /
   `ModelV2.ID.make(...)` values in expected default models. Scoped tsgo for
   this test now reports no diagnostics for it. The remaining P1 diagnostics
   in the package typecheck are in `packages/core/src/oxp-activity/activity.ts`
   (oxp-admission peer), not in this task's files.
2. **Provider-set regression:** added a differential fixture with a built-in
   provider, a configured-but-unconnected provider, a `custom` plugin provider,
   and a disconnected Models.dev provider. Exact provider set is asserted, and
   the Tier-2 boundary is documented above. Plugin-only providers that do not
   exist in the light catalog until Tier-3 materialization cannot be advertised
   before that owner runs; once materialized with a custom source they are
   included.
3. **MCP prompt omission:** `available_commands_update` is documented as
   informational; executable dispatch remains the Tier-3 command path. The
   command parity test now asserts execution-owner skill template content is
   retained while the summary omits it.
4. **Revision/invalidation:** the revision test now changes the provider catalog
   revision, refreshes, then changes config + `Config.invalidate` and refreshes
   again, asserting a new revision each time. A new ACP connection constructs a
   fresh `Directory` service (empty generation cache), and explicit
   `Directory.refresh` re-resolves without an Instance. No event subscription is
   claimed; reconnect/refresh are the supported invalidation points.

Independent re-check at 2026-11-23 04:59 accepted this lane with no remaining
blocking counterexample: `bun test test/acp/directory-metadata.test.ts
test/skill/catalog.test.ts test/acp/directory.test.ts` = 19 pass / 0 fail /
67 expect; no ACP-directory, skill-catalog, or directory-catalog typecheck
errors. Full `packages/core` typecheck was 0 errors; full `packages/opencode`
typecheck had 5 remaining errors, all outside this lane (`src/session/prompt.ts:3326`
baseline plus 4 in the oxp-admission probe test). The auditor accepted the
differential provider fixture, the Tier-3 boundary for plugin-only/URL skills,
the informational MCP picker with retained executable-template proof, and the
explicit refresh/config invalidation model. The production fanout integration was
subsequently completed under a separate `acp-usage` GO; installed-app
verification remains unclaimed until a real sidecar/Electron run is performed.

## 6. Cross-owner integration status

`acp-usage` granted a conditional GO for the exact
`makeDirectoryService`/`loadDirectorySnapshot` regions while retaining
`makeUsageService`/`sendUsageUpdate` and their imports. The integration is now
implemented as the HTTP option:

- A Tier-2 `GET /directory/metadata` route is mounted with
  `WorkspaceRoutingMiddleware` + `Authorization` only; no
  `InstanceContextMiddleware`/`InstanceStore`.
- The unified SDK exposes `sdk.directory.metadata({ directory })` after
  regeneration.
- `loadDirectorySnapshot` calls that single route and maps through
  `Directory.fromSnapshot`; the five-call function remains only as
  `legacyLoadDirectorySnapshot` for fake clients without the method. A real 404
  from an old server also falls back to that legacy path.
- Shared agent catalog: `DirectoryCatalog.agentsLayer` consumes
  `AgentCatalog.MapService` and `agentsNode` depends on `AgentCatalog.mapNode`;
  `server.ts` supplies the shared `agentCatalogMap`. Real `Server.listen` probe:
  `directoryMetadataExtraBuilds=0`, `buildsFromSessionAdmission=0`,
  `catalogBuilds=6`.
- Typed error contract: endpoint declares `[DirectoryMetadataError,
  HttpApiError.BadRequest]`; generated SDK now has explicit 400 and 500 keys.
  Auth is executed in a focused 401/200 test, not only declared.

Residual: the `acp-usage` usage service may still keep its bounded
`sdk.config.providers` fallback for context limits; the preferred accessor from
the same snapshot is
`snapshot.providers[providerID]?.models[modelID]?.limit?.context` plus
`snapshot.revision`. Verification: lane 29/29 (directory, metadata, SDK,
contributions, real-host, real HTTP, skill, route, auth), ACP service 45/45,
ACP usage 9/9, generated SDK typecheck clean. Installed Electron/OXP sidecar verification
is still not claimed; only source/test-server execution is verified.
Integration-auditor granted NO OBJECTION after independently verifying the real
`Server.listen` + generated-SDK + `ACPService.newSession` test, the exact
shared-catalog zero-build assertions, the 33rd-contribution eviction/republish
test, and the 400/500/404 contract. This lane is accepted scoped; the final
all-peer verdict remains OPEN for unrelated P0 tracks.

## 7. Negative invariants

- `Directory.node` builds and serves snapshots in a graph with no
  `InstanceStore.Service`; `instanceStoreResidencyStats().cachedProjects` is
  unchanged after catalog/snapshot reads.
- Relative directory and malformed `openfork.json` fail closed rather than
  falling back to cwd or an instance.
- Snapshot JSON contains no `template`, `headers`, `cost`, `options` secrets, or
  skill body content.
- Skill summary parity is executable and compares against the real
  `Skill.Service.all()`, so discovery drift fails the test.
- Command summary parity compares against the real `Command.list` owner, so a
  future command-source change fails the test.
