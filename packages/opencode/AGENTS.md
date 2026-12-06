# opencode package guide

Before changing the local host, V1/current seams, or fork/upstream integration,
read `../../docs/map/architecture.md`, `../../docs/map/v1-v2.md`, and
`../../docs/map/upstream-fork.md`. For external compatibility, also read
`../../docs/architecture/compatibility-boundary.md`.

## V1/current lifecycle

OpenFork's V1 session/tool runtime is an active production target. Current/V2 is
a semantic/reference architecture and backport source, not a mandate to retire
V1. Put cross-generation behavior at the lowest correct shared owner, adapt it
into V1 narrowly, and do not remove or bypass a V1 path merely because upstream
migrated the equivalent behavior to current/V2.

That rule includes the local HTTP/client layer: current Protocol/`/api/*` support
is not an OpenFork parity goal. Keep already-used current routes where necessary,
but do not add migrations merely to follow upstream's V1 -> current client API
direction. The hosted Zen/Go provider API is orthogonal and remains a provider
compatibility boundary.

The local host itself is **OpenFork-owned**. Do not retain a local route, plugin
hook, CLI shape, or generated-client behavior solely for generic OpenCode
compatibility. OpenCode plugins and local clients are unsupported unless an exact
compatibility exception is explicitly documented and tested.

By contrast, upstream-operated remote OpenCode services consumed by this package
are strict external contracts. Keep their wire/auth/stream/error/model/quota
behavior compatible even when the local implementation diverges completely.

## Executable tool parity across every supported entry point

Before adding or modifying `src/tool/*`, `src/exchange/*`, `src/oxp/*`,
`src/ofxp/*`, `src/acp/*`, `src/mcp/*`, the Code invocation gateway,
or another tool-capable route, read
`../../docs/architecture/tool-surface-parity.md` and root `AGENTS.md`.
Normal chat/worker Session, lazy `@tool`, Code Mode, OXP, OFXP, ACP, MCP,
and other supported entry points require **real executable semantic parity**,
not matching catalog names or a transport coverage entry.

- V1 `ToolRegistry` is the production native-builtin inventory;
  `src/exchange/tool-coverage.ts` records external semantic dispositions,
  not proof that a handler can execute. Keep one shared domain owner and
  thin authorized adapters for each genuinely supported entry point.
- Check per-action schemas, lazy exposure, caller/root/Session authority,
  denial/revocation, side effects, cancellation, output and error behavior.
  Never invent a `Tool.Context` or implicitly inherit local credentials.
  - `clipboard` is a lazy V1 identity with separately consented desktop authority: a Session/workspace root, ordinary plugin hook or remote peer grant is never a clipboard grant. The source-wired Windows owner requires exact desktop/OS user/session/generation plus visible one-use action approval; when unpaired or unapproved it fails closed. Source tests do not certify an installed desktop.
  MCP import and MCP export are different trust boundaries.
- Update executable dispatch tests, action-level matrix, reviewed exceptions,
  parity ledger, and `docs/map` together. OXP-only verification does not
  establish OFXP/ACP/MCP parity. A transport that lacks a supported execution
  entry point must be marked unsupported, not represented as passing.

## Server ownership and instance bootstrap — architecture before endpoint reuse

Read the repository-root `AGENTS.md` architecture rules before changing server
routes, workspace routing, instance services, or any client-facing read path.

- Classify every endpoint as Tier 0/1/2/3 before choosing middleware. Tier 0
  global reads must never enter `InstanceStore`; Tier 1 durable-location reads
  must not bootstrap the execution graph just because they have a directory.
- Treat `InstanceContextMiddleware` as an expensive ownership boundary, not a
  harmless way to obtain a directory. Today an instance load gates on config,
  plugin initialization, and tool-reload state and can warm LSP/format/VCS/
  snapshot/project services. An endpoint that does not require that graph must
  not cross this boundary.
- Never use a missing-directory `process.cwd()` fallback as server semantics.
  Require an explicit location for workspace-owned operations or expose a
  deliberately bootstrap-free global/durable endpoint.
- Resource-named API groups are not sacred ownership boundaries. If a group
  contains both cheap durable reads and runtime operations, split the group or
  move the cheap read rather than forcing every sibling through instance
  middleware.
- Before adding a new UI workaround, inspect durable Session/Project rows and
  existing execution events. Prefer one upstream materialized/incremental
  projection over repeated client reconstruction from message history.
- Server tests for Tier 0/1 reads should prove that the request creates **zero**
  instances. Tier 2/3 tests should prove missing location does not silently
  target cwd.

### Incident-specific server lessons

- `InstanceStore.load(...)` is not a directory lookup. It resolves project
  identity and pays the instance bootstrap gate: config, plugin init, and
  ToolReload start. Warmup may then materialize LSP, ShareNext, format, VCS,
  snapshot, and project services. Do not cross this boundary for auth probes,
  health checks, startup catalogs, durable session indexes, preferences,
  pricing/usage metadata, or live sidebar telemetry.
- The right fix for an accidental instance route is usually a different owner or
  endpoint, not a frontend delay, a lower query priority, or a faster bootstrap.
- Provider/model/catalog reads are Tier 2 only when they truly depend on an
  explicit workspace config. Global pricing, usage, token validation, and durable
  session telemetry belong on bootstrap-free Tier 0/1 services.
- Validate deterministic session configuration at admission. Do not persist an
  unrunnable session and rely on asynchronous prompt execution to discover it;
  that is how a failed worker can become a retry storm.
- Add attribution when creating full instances. Logs/tests should answer which
  request created the instance, which explicit location it supplied, whether any
  fallback was used, and which runtime service justified the load.

### Swarm runtime owner parity

An HTTP or direct-runtime host that admits durable Swarm creation MUST also
install the worker reconciliation, Session admission, dispatch and deadline
owners. Compose `src/swarm/runtime-graph.ts` in both host graphs; never expose
only `SwarmV2` and `SwarmMemberSessionWake`. That combination creates active
Swarms whose managed members remain unbound, with no task runs and
`recover.members.requested=false`. Keep runtime owners process-global and
coalesced. The negative gate is `test/swarm/runtime-graph.test.ts`; preserve
existing member binding, per-project authority and lease fences. See
`../../docs/architecture/swarm-runtime-ownership.md`.

## Session turn provenance — semantic ownership before provider role

V1 `role: "user"` is a provider/conversation role, not proof that the human owns
the turn. Goal continuations, recovery/compaction followups, host prompts, and
other runtime-authored context may intentionally lower to provider role `user`.

- New durable V1 user-role messages must stamp message-level provenance at the
  trusted producer/admission path. Public prompt input must not be allowed to
  spoof host/user ownership.
- Semantic consumers must use the centralized Core V1 turn-provenance classifier
  and purpose-specific selectors. Do not reconstruct ownership from
  `TextPart.synthetic`, text contents, or feature-specific metadata.
- Keep provider lowering and structural model-message grouping role-based where
  required. Provenance metadata itself must not be serialized into the LLM prompt
  merely to explain ownership to the model.
- Treat authority as a separate dimension from provenance. Host-authored
  `Synthetic` input is not automatically privileged: Goal continuations,
  scheduled/peer/recovery input, and similar host turns normally occupy the
  conversational lane and may lower to provider `user`.
- Do not solve provider/runtime limitations by weakening genuine System
  authority. Privileged OpenFork policy must be projected through the selected
  provider/model/runtime's proven capability, conservatively at the privileged
  head when necessary. Never wrap required System policy as ordinary user text
  merely to preserve chronology or cache reuse.
- The adapter/compiler owns the final provider role. Session/Goal producers own
  semantic kind, provenance, causal lineage, and intended authority; they must
  not encode SDK-specific role guesses into durable state.
- Treat current/V2 `User`, `Synthetic`, `Shell`, and `Compaction` message kinds as
  the behavioral reference for V1 compatibility. A V1 host-owned message may be
  semantically synthetic while still lowering as provider `user`.
- Before changing a `role === "user"` predicate, state which question it answers.
  User-intent/authorization/title/checkpoint/replay/UI attribution predicates are
  semantic; provider protocol alternation/lowering predicates are structural.
- Goal/auditor continuations must be durable host-owned turns, never changing
  entries in the worker system prompt. Tests should assert both the durable
  provenance and absence from worker system-role provider messages.

## HttpApi Surfaces and Client Generation — read before editing routes

This package defines the **unified** `OpenCodeHttpApi` (`packages/opencode/src/server/routes/instance/httpapi/api.ts` = `ServerApi` from `@opencode-ai/protocol` + `InstanceHttpApi` + `RootHttpApi` + `EventApi` + `PtyConnect`). That is what the desktop/app actually calls.

This is a description of the hybrid implementation, not a mandate to complete
upstream's current-client migration. Prefer V1/fork local API semantics for new
OpenFork product work unless a retained current route is clearly the correct
existing owner.

- **Protocol-only** (`packages/protocol` → `packages/client`): `ServerApi` alone (health/session/message/model/provider/etc.). Run `bun run generate` from `packages/client` after changing `packages/protocol`. Do not edit `src/generated`.
- **Unified** (`packages/opencode` → `packages/sdk/js`): the full `OpenCodeHttpApi`. This is the **only** client that has `experimental/*`, `instance/*`, `control/*`, `workspace/*`, `pty/*`, `quota/*`, `sync/*`, `tool/*` (e.g. `experimental.openrouterEndpoints`, `experimental.openrouterTelemetry`). After changing ANY `packages/opencode/src/server/routes/**`, run `bun run build` from `packages/sdk/js` (which runs `bun dev generate > openapi.json` + hey-api codegen). Do not edit `src/v2/gen`.

If you touched both layers, run BOTH generators. To verify, grep the generated output: `rg -n "openrouterTelemetry" packages/sdk/js/src/v2/gen/sdk.gen.ts` (unified) vs `rg -n "health" packages/client/src/generated/client.ts` (protocol). `experimental.*` will **never** appear in `packages/client` — that is expected, not a generation failure.

See root `AGENTS.md` § API Surfaces for the hybrid decision tree and verification steps.

## Database

- **Schema**: Drizzle schema lives in `packages/core/src/**/*.sql.ts`.
- **Migrations**: database migrations live in `packages/core` and are applied by core.

## Development server

- Running `bun dev` from `packages/opencode` starts the live interactive TUI. Do not run it as a blocking foreground command when you need to inspect the result.
- Start it in `tmux` instead: `tmux new-session -d -s opencode-dev 'bun dev'`.
- Capture the current TUI output with: `tmux capture-pane -pt opencode-dev`.
- Stop the session explicitly when done: `tmux kill-session -t opencode-dev`.

# Module shape

Do not use `export namespace Foo { ... }` for module organization. It is not
standard ESM, it prevents tree-shaking, and it breaks Node's native TypeScript
runner. Use flat top-level exports combined with a self-reexport at the bottom
of the file:

```ts
// src/foo/foo.ts
export interface Interface { ... }
export class Service extends Context.Service<Service, Interface>()("@opencode/Foo") {}
export const layer = Layer.effect(Service, ...)
export const defaultLayer = layer.pipe(...)

export * as Foo from "./foo"
```

Consumers import the namespace projection:

```ts
import { Foo } from "@/foo/foo"

yield * Foo.Service
Foo.layer
Foo.defaultLayer
```

Namespace-private helpers stay as non-exported top-level declarations in the
same file — they remain inaccessible to consumers (they are not projected by
`export * as`) but are usable by the file's own code.

## When the file is an `index.ts`

If the module is `foo/index.ts` (single-namespace directory), use `"."` for
the self-reexport source rather than `"./index"`:

```ts
// src/foo/index.ts
export const thing = ...

export * as Foo from "."
```

## Multi-sibling directories

For directories with several independent modules (e.g. `src/session/`,
`src/config/`), keep each sibling as its own file with its own self-reexport,
and do not add a barrel `index.ts`. Consumers import the specific sibling:

```ts
import { SessionRetry } from "@/session/retry"
import { SessionStatus } from "@/session/status"
```

Barrels in multi-sibling directories force every import through the barrel to
evaluate every sibling, which defeats tree-shaking and slows module load.

# opencode Effect rules

Use these rules when writing or migrating Effect code.

See `specs/effect/migration.md` for the compact pattern reference and examples.

## Core

- Use `Effect.gen(function* () { ... })` for composition.
- Use `Effect.fn("Domain.method")` for named/traced effects and `Effect.fnUntraced` for internal helpers.
- `Effect.fn` / `Effect.fnUntraced` accept pipeable operators as extra arguments, so avoid unnecessary outer `.pipe()` wrappers.
- Use `Effect.callback` for callback-based APIs.
- Use `Effect.void` instead of `Effect.succeed(undefined)` or `Effect.succeed(void 0)`.
- Prefer `DateTime.nowAsDate` over `new Date(yield* Clock.currentTimeMillis)` when you need a `Date`.

## Module conventions

- In `src/config`, follow the existing self-export pattern at the top of the file (for example `export * as ConfigAgent from "./agent"`) when adding a new config module.

## Schemas and errors

- Use `Schema.Class` for multi-field data.
- Use branded schemas (`Schema.brand`) for single-value types.
- Use `Schema.TaggedErrorClass` for typed errors.
- Use `Schema.Defect` instead of `unknown` for defect-like causes.
- In `Effect.gen` / `Effect.fn`, prefer `yield* new MyError(...)` over `yield* Effect.fail(new MyError(...))` for direct early-failure branches.

## Runtime vs InstanceState

- Use `makeRuntime` (from `src/effect/run-service.ts`) for all services. It returns `{ runPromise, runFork, runCallback }` backed by a shared `memoMap` that deduplicates layers.
- Use `InstanceState` (from `src/effect/instance-state.ts`) for per-directory or per-project state that needs per-instance cleanup. It uses `ScopedCache` keyed by directory — each open project gets its own state, automatically cleaned up on disposal.
- If two open directories should not share one copy of the service, it needs `InstanceState`.
- Do the work directly in the `InstanceState.make` closure — `ScopedCache` handles run-once semantics. Don't add fibers, `ensure()` callbacks, or `started` flags on top.
- Use `Effect.addFinalizer` or `Effect.acquireRelease` inside the `InstanceState.make` closure for cleanup (subscriptions, process teardown, etc.).
- Use `Effect.forkScoped` inside the closure for background stream consumers — the fiber is interrupted when the instance is disposed.
- To make a service's `init()` non-blocking, fork `InstanceState.get(state)` at the `init()` call site (e.g. `Effect.forkIn(scope)`), not by forking work inside the `InstanceState.make` closure. Forking inside the closure leaves state incomplete for other methods that read it.
- `src/project/bootstrap.ts` already wraps every service `init()` in `Effect.forkDetach`, so `init()` is fire-and-forget in production. Keep `init()` methods synchronous internally; the caller controls concurrency.

## Effect v4 beta API

- `Effect.fork` and `Effect.forkDaemon` do not exist. Use `Effect.forkIn(scope)` to fork a fiber into a specific scope.

## Preferred Effect services

- In effectified services, prefer yielding existing Effect services over dropping down to ad hoc platform APIs.
- Prefer `FileSystem.FileSystem` instead of raw `fs/promises` for effectful file I/O.
- Prefer `ChildProcessSpawner.ChildProcessSpawner` with `ChildProcess.make(...)` instead of custom process wrappers.
- Prefer `HttpClient.HttpClient` instead of raw `fetch`.
- Prefer `Path.Path`, `Config`, `Clock`, and `DateTime` when those concerns are already inside Effect code.
- For background loops or scheduled tasks, use `Effect.repeat` or `Effect.schedule` with `Effect.forkScoped` in the layer definition.

## Effect.cached for deduplication

Use `Effect.cached` when multiple concurrent callers should share a single in-flight computation rather than storing `Fiber | undefined` or `Promise | undefined` manually. See `specs/effect/migration.md` for the full pattern.

## Callback boundaries

Use `EffectBridge` for native or external callbacks (`@parcel/watcher`, `node-pty`, native `fs.watch`, plugin callbacks, etc.) that need to re-enter Effect services with instance/workspace context.

Plain async code should pass explicit context or stay inside an Effect fiber; do not add ambient instance context shims.
