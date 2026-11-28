# Upstream OpenCode vs OpenFork

## Product-scope rule

OpenFork is an **independent product surface** implemented as a source-level branch
fork of OpenCode. It does not promise local client/runtime/plugin compatibility with
OpenCode, and it does not carry upstream's hosted backend implementation on this
branch.

This is the central fork rule:

```text
upstream local runtime/client substrate
  -> source donor/reference; take, adapt, backport, or reject

OpenFork local runtime/client/plugin/API surface
  -> fork-owned independent product; no implicit OpenCode compatibility

upstream-operated remote OpenCode services consumed by OpenFork
  -> strict external compatibility; OpenFork must adapt to their contracts

upstream hosted backend implementation source
  -> prune from OpenFork main
```

The fork therefore owns a substantial **local server/runtime** while depending on
selected remote services that OpenCode operates. Not carrying their backend source
does not remove the need to remain wire-compatible with the deployed endpoints
OpenFork uses.

## Upstream concerns deliberately absent

`keep-manifest.json` prunes upstream packages/concerns including:

- `packages/console`;
- `packages/enterprise`;
- `packages/function`;
- `packages/slack`;
- `packages/stats`;
- `packages/storybook`;
- `packages/web`;
- standalone `packages/cli`;
- `packages/sdk-next`;
- `packages/docs`, `packages/identity`, `packages/containers`;
- `infra/`, SST root deployment config, upstream deployment `github/` and
  `sdks/` concerns, and Nix/install artifacts listed by the prune manifest.

These paths are not “missing implementations” to restore during an upstream merge.
Their reappearance on `main` is a sync/prune failure unless the fork architecture is
deliberately changed.

## Local source ancestry intentionally retained

OpenFork retains substantial upstream-derived packages because they are useful source
and remain part of the fork's implementation:

- app/UI contracts and generated clients;
- Schema/Protocol;
- Core;
- local server helpers;
- OpenCode sidecar/runtime;
- LLM/provider protocol support;
- desktop;
- plugin infrastructure;
- persistence/runtime support packages.

Retention does **not** imply drop-in OpenCode compatibility. These packages are
OpenFork code once they are in this branch and may diverge.

`packages/tui` is a special case. It remains because embedded CLI code under
`packages/opencode` still depends on it; the manifest explicitly marks it as a
deferred coupled leaf. It is not an OpenFork product commitment or compatibility
promise.

## Fork-only product packages

The current OpenFork workspace also contains client-side packages not present in the
upstream package tree:

- `packages/mobile` — separate mobile PWA;
- `packages/browser-visual` — browser visual/runtime support.

These are OpenFork product additions, not upstream hosted infrastructure.

## V1/current lifecycle is an intentional fork divergence

Upstream's architectural direction is replacement-oriented: current/V2 is the
successor architecture and V1 is progressively migrated away from. OpenFork does
**not** treat that lifecycle policy as part of the compatibility contract.

For OpenFork:

- V1 remains an active, mature production runtime that should be repaired rather
  than allowed to decay;
- current/V2 is a high-value source of corrected semantics, cleaner ownership,
  and new capabilities;
- suitable current/V2 improvements should be moved to the lowest shared owner and
  backported into V1 rather than forcing a caller migration merely for version
  convergence;
- upstream changes that delete or bypass V1 require deliberate fork review when
  OpenFork still depends on that path;
- deleting V1 in OpenFork requires an explicit architecture decision backed by
  proven parity and a product reason. It is not implied by upstream deprecation.

This distinction is independent of remote compatibility. OpenFork does not target
fidelity with upstream local behavior. It targets the best OpenFork V1 architecture
while borrowing useful current/V2 semantics.

The same principle applies to upstream's **current local client API**. OpenFork
does not need to finish the upstream migration from V1 local APIs onto
`packages/protocol` / `packages/client` / current `/api/*` merely to stay
architecturally “current.” Those surfaces may remain where the existing hybrid tree
uses them, but they are not a fork compatibility target. The fork's target is V1
local behavior plus selectively backported current/V2 improvements.

Do not confuse that with the OpenCode-hosted Zen/Go provider gateway or other
upstream-operated remote services OpenFork actually calls. Those external contracts
are the compatibility-critical boundary because OpenFork cannot change the server
implementation.

## OpenFork is not an OpenCode-compatible distribution

OpenFork and OpenCode are separate product surfaces.

- OpenCode plugins may not work in OpenFork.
- OpenCode local API clients may not work in OpenFork.
- OpenCode extensions, scripts, configuration assumptions, and UI integrations may
  not work in OpenFork.
- OpenFork-specific integrations may not work in OpenCode.

Shared package names, source ancestry, or successful operation today do not create a
support promise. A local compatibility guarantee exists only when OpenFork explicitly
names, tests, and documents that exact integration.

This differs from an OpenChamber-style wrapper/distribution, where preserving the
underlying OpenCode runtime surface is part of the architecture. OpenFork changes
the underlying runtime and contracts themselves.

## Major fork-owned areas

`FORK.md` is the canonical ownership list. Major fork-owned or fork-expanded areas
include:

- desktop tab chrome and project explorer;
- model/usage/quota UX and provider-account behavior;
- built-in hosted-browser/client browser subsystem;
- session groups and subagent grouping;
- pause/resume/regenerate-title behavior;
- SPAD degeneration detection/recovery;
- fork credentials and quota integrations;
- expanded agent toolset;
- checkpointing;
- JetBrains ACP integration;
- conversation control/context overlays;
- throughput instrumentation/projection;
- Goal Mode and Goal Auditor behavior;
- first-party OXP / ChatGPT external-agent integration, including the dedicated
  Secure-MCP endpoint, supervision/delegation surfaces, and parent-tool-epoch
  durable-continuation contract;
- related server routes, schemas, migrations, tests, and GUI surfaces.

Newer active campaigns such as provenance, scheduled tasks, shell reliability, and
first-party swarm/session control may be present in the worktree before they are fully
folded into `FORK.md`; the canonical ownership file should be updated when those
features converge.

## Union seams

Some files are neither “take ours” nor “take upstream”. They are deliberate unions.
Examples called out in `FORK.md` include:

- tool registry: fork tools **plus** new upstream tools;
- agent behavior: upstream fixes plus fork-native policies;
- shell: upstream parser/runtime fixes plus fork safety/hardening;
- plugin/provider hooks: union both sides;
- session prompt loop: upstream fixes plus fork Goal/SPAD/quota/control hooks;
- server API composition: re-register fork groups after upstream changes;
- package manifests: upstream versions plus curated fork workspace/dependency union;
- generated clients: regenerate rather than hand-merge.

This union model is a **source-sync strategy**, not a compatibility strategy. It
lets OpenFork harvest useful upstream work without surrendering ownership of its
local architecture.

## Sync model

OpenFork's documented sync policy is **merge upstream release tags**, not continuously
merge `upstream/dev`.

`script/fork-sync.ts` owns mechanical conflict handling and verification.
`script/fork-prune.ts` enforces the hosted-infrastructure prune manifest.

At the time this map was created, the local `upstream/dev` reference was also checked
to validate the package-level comparison, but it is not the fork's merge policy.

## Fidelity principle

“Fidelity with upstream” is reserved for **remote upstream-operated contracts that
OpenFork consumes**:

1. preserve the request/response/auth/streaming/error semantics required by those
   deployed services;
2. track upstream changes to those remote contracts and adapt OpenFork promptly;
3. isolate remote-service compatibility in provider/backend adapters rather than
   forcing upstream local architecture into the fork;
4. do not treat upstream local APIs, plugin APIs, CLI behavior, UI behavior, or
   current/V2 migration as compatibility requirements;
5. treat upstream source as a donor for fixes/features and current/V2 as a donor for
   semantics to backport into V1;
6. preserve stronger OpenFork local behavior through future tag merges.

## November 27, 2026 integration checkpoint

The isolated v1.19.6 campaign retains genuine upstream tag ancestry and
selectively adapts V2/dev fixes without switching the production runtime.
See [the v1.19.6 handoff](../architecture/2026-11-27-upstream-v1.19.6-integration-handoff.md)
for exact baselines, dispositions, evidence, and unresolved gates. This is
not a main promotion or an installed-build certification. Release ancestry
and static hosted identity do not establish successful hosted inference.

The official upstream release feed was checked on November 27 and still
identified `v1.19.6` (tag
`f4e363c8295fa90a03dddc451882fffe8fbce357`) as the latest published
stable release. Upstream V2/dev remains a **selective fix donor**, not the
release branch to merge or a new OpenFork local compatibility target.

Read-only external-donor review also inspected
[`openchamber/openchamber`](https://github.com/openchamber/openchamber)
(main at `dd70d9fc848b9b9b84b027bde0cedb562e9226f4`),
especially `packages/web/server/lib/quota/providers/opencode-go.ts` and
its quota documentation. OpenChamber's Console Go-status microcent meters,
API-key usage fallback, and Console billing balance are useful *remote-wire
references*, but its OpenCode-wrapper credential precedence and local API
assumptions do **not** transfer into OpenFork. Keep Go usage isolation,
account ownership, remote-meter admission and provider credential routing
within the fork-owned V1 boundaries and require real authorized acceptance
before changing which hosted endpoints a credential is sent to.

## V2.4.2 selective source-resynchronization pass

The November 27 `v2.4.0..v2.4.2` donor inventory examined all **204
non-merge commit paths** and reviewed the highest-impact local runtime changes.
Do **not** equate the V2 tag list with the official V1 release-tag merge
policy; `v2.4.2` remains a current/V2 **donor**. The category counts,
reviewed upstream hashes, exact local adaptations, security exclusions,
pending hypotheses and verification gaps are documented in
[the V2.4.2 donor audit](../architecture/2026-11-27-upstream-v2.4.2-donor-audit.md).

Four V2 mechanisms were adapted to the fork's owners, rather than merged as
V2 package implementations: verified compaction checkpoints now retain only
bounded direct subagent IDs; a moved parent propagates its location to still
co-located descendants under the fork project/workspace constraints; and
successful **human HTTP input** reopens archived sessions while rejected and
synthetic input do not. V2's archived-search affordance also now dims
archived result titles in OpenFork's **Home and Chat-sidebar search** without
replacing its V1-backed search service. Refer to source/test commits
`2737826b5d`, `d6cac8f134`, `cd7bc167a9`, `f872970ae9`, and
`da5e8fd0d3`.

### Continuation: destination, account and catalog semantics

Three subsequent source-level corrections belong to three **different fork
owners**, not one upstream architectural transplant:

- `638ae14e50`: before moving a V1-backed Session, the Core control plane
  verifies an **existing absolute directory**; typed branded strings alone
  are not filesystem proof. Invalid relative/missing/file targets are refused
  before any durable relocation. A real isolated authenticated V1 HTTP
  regression passed 400/unchanged owner for three invalid paths and 204 for
  an existing destination. User `~\\` expansion is not silently added to
  this lower-level typed API.
- `a940e5d9c1`: a human follow-up on a delegated worker that **repeats**
  its assigned provider/model without specifying an account retains its
  protected account and hard route **on that one user-owned turn**.
  Explicitly chosen different model, account or route remains a per-turn
  override, not a worker-aggregate mutation. HTTP concurrent 1/3/6 worker
  and local provider-route regressions passed.
- `796f5d9d7a`: adapt V2 Code Mode exact-search indexing to the fork's
  separate confined interpreter, preserving path/expression collisions,
  namespace filters, and original first-match precedence. A deterministic
  2,048-tool test failed with 4,097 path reads before the fix, then passed;
  all 292 Code Mode tests and its typecheck pass.

HTTP fixture timeouts were narrowed: `bun --timeout` does not override
the nested five-second Effect test harness default. With the harness's
`OPENCODE_EFFECT_TEST_TIMEOUT_MS=30000`, the isolated read-route test
passed, but the larger HTTP and prompt suites still have independent
failing assertions (including offline Goal Auditor and malformed delegated
worker test cases). `365619da4b` reconciles stale Stop tests **without**
weakening live generation ownership or producer-session metadata fences.
V1 typechecking retains the seven historical `MessageV2.historyPage`
errors. None of these test passes certifies a merge, installed app,
successful hosted OAuth/inference, or a production release.

### V1 prompt ownership regression acceptance

Follow-up commit `6cb5617a88` resolved the full V1 prompt test-file
blocker through **test-contract reconciliation, not widened runtime
authority**. Under the correct `OPENCODE_EFFECT_TEST_TIMEOUT_MS=30000`
fixture override, the same 132-case file moved from **110 passed,
14 skipped, 8 failed** to **118 passed, 14 skipped, zero failures (649
assertions)**. The eight failures involved live owner vs dead orphan,
SPAD's three deliberately observe-only heuristic lanes, pause vs cancel
recovery cursor semantics, missing provider stream finish evidence,
and the causal parent-selected subtask model. Two additional previously
failing prompt cases verified human per-turn delegated-worker agent
selection and independent Goal Auditor retry on failed worker completion.

The current implementation and tests must retain those fail-closed
contracts through any future V2 donor integration. See the verified
case breakdown in
[the V1.19.6 integration handoff](../architecture/2026-11-27-upstream-v1.19.6-integration-handoff.md).
The complete HTTP-session file was subsequently verified green in
normal file order: **63 passed, zero failed, 2,132 assertions**.
The historical HTTP-suite blocker above is now closed. Hosted free
inference, the seven existing `historyPage` type errors, and installed
desktop/distribution remain **independent release gates**.

### OpenChamber Console Go quota compatibility (selective V1 backport)

`08855630d6` fixes a Go quota cache corruption: HTTP 200 with no valid
rolling/weekly/monthly meter no longer replaces a last-good allowance.
`e242ce6f29` selectively adapts OpenChamber's
`/console/api/go/status` and `access.meters.fiveHour/week/month` to
OpenFork's account and quota services without importing its wrapper.

A selected canonical Console OAuth account must pass
`Account.activeOrg()` membership verification and a second
post-token-refresh account/org selection check before a status request.
Bearer tokens are not sent to custom Console servers or to the legacy
Go API-key endpoint; redirects, invalid entitlements and corrupt meters
are refused. Console and Go API-key snapshots remain separate by
source, bearer and organization under the existing five-minute gate.
BigInt microcent math preserves large integer meter precision. Direct
Go keys, the pool and vault retain their existing priority, and provider
listing does not perform remote membership requests.

**Acceptance:** 65 unit tests (287 assertions) and five quota HTTP
tests (23 assertions), all passed. No live Console OAuth/entitlement
or hosted free request was attempted. The separate
`forkUsageSnapshot` reset agenda is not yet certified to attribute
selected Console OAuth organization allowances; do not assume parity.

Security follow-up `f9ccfc3162` also closes a distinct legacy path:
`forkUsageSnapshot`, which feeds the reset agenda and local capacity
projections, previously accepted a Go `auth.json` OAuth access token
as if it were a Go API key. It now refuses that credential class for
`/zen/go/v1/usage`, leaving genuine direct keys and independent
vault/pool bearer use intact. Red-to-green OAuth-only and vault
isolation tests pass; six related usage/quota/reset files passed
**72 tests, 315 assertions**. No real Console request was performed.
