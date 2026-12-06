# OXP native-tool exposure parity

This is the **OXP-specific implementation ledger and verifier contract**.
The October 9, 2026 [AX/CoS/Codex investigation](./ax-oxp-cos-codex-2026-10-09.md) records scoped skill/symbol workdirs, MCP initialization-instruction improvements, verified fixture evidence, and explicit source-versus-deployed-host caveats.
The governing invariant now covers *every* supported OpenFork tool-calling
entry point: normal chat/worker Sessions, lazy native tools, Code Mode,
OXP, OFXP, ACP, MCP and future interfaces. See
[universal executable tool-surface parity](./tool-surface-parity.md).
OXP's passing inventory/dispatcher checks must not be interpreted as
certification of the other surfaces.

Native Session accessibility is a distinct, independent supervision authority:
see the [October 2026 native Session visibility parity contract](./oxp-session-access-parity.md)
for the explicit `all-native` supervision scope, why project-root discovery
previously omitted real Sessions, the paged inventory contract, OFXP-backed
cross-runtime capability calls available through OXP (including bounded
remote Session list/get/messages/children/search under the peer's separate
Session-supervision grant, todo/checkpoint/Goal-status reads, lifecycle and
recursive deletion, prompt turns, model selection, and todo updates under the
additional default-off `sessionControl` grant where required, and
Permission/Question supervision under the peer's
separate request grant),
and the remaining cross-runtime Session-federation and live-deployment
boundaries.

### Native Task-lineage feedback — deliberate external-principal boundary (November 27, 2026)

The first-party `task_feedback` tool is callable only in a real OpenFork Task-child or parent Session via a trusted native `Tool.Context`. The domain owner binds the child to the protected Task capability and exact parent Session. OXP/OFXP connector principals have no such intrinsic Task-child caller identity; exporting a direct send/list/answer/replies operation by fabricating a Session or attaching to a root would be an authority violation.

The source parity ledger therefore records an **explicit OXP exception** and an OFXP `unsupported` disposition for this leaf. This is a scoped security/lifecycle exception, not a claim of an executable remote adapter. The native provider schema and real native leaf execution have focused tests. If a future OXP/OFXP Session-attached adapter is desired, it must obtain separately authorized caller Session and task-lineage scope, recheck grants at mutation and egress, and pass actual denied-principal tests before the exception can be retired. The API is *not* Swarm membership or Swarm peer mail.

## Architectural contract

**Every provider-visible OpenFork builtin MUST have a discoverable, executable,
semantically equivalent OXP surface or a documented and reviewed security/lifecycle
exception.** This is a capability *contract*, not a demand to export
`Tool.Def.execute` with an invented `Tool.Context`.

The authoritative inventory is the native V1 `ToolRegistry`; the
`exchange/tool-coverage.ts` ledger records transport semantics, and
`oxp/tool-coverage.ts` enforces explicit exceptions. The executable OXP target
set comes from `OxpCapability.list("all")`, the direct `OxpSurface.DEFINITIONS`,
and the specific supported Session actions in `OxpSession.executableTargets()`.
An entry in the ledger alone is not evidence that a tool runs.

CI gates:

1. `ToolRegistry` asserts that all native builtin IDs have a coverage entry.
2. OXP tests assert that every mapped OXP target really exists.
3. OXP tests reject any native entry lacking an OXP target unless it is on the
   **explicit exception list**; no new exception may be added implicitly.
4. Tests compare the native lazy-load policy with the actual OXP catalog.
5. Leaf authorization is independently tested; discoverability never authorizes
   execution. A revocation between admission and data egress must fail closed.

## Model discovery degradation (November 6, 2026)

The OXP `openfork_worker model_catalog` action normally uses the native
V1 `Provider.Service.list` catalog in the authorized workspace.
Provider initialization, account refresh, plugins, and storage can make this
catalog unavailable independently of OXP's own connection or
`agent_catalog`. The native list remains authoritative whenever it succeeds.

If native catalog **enumeration** fails for a non-cancellation reason and an
existing models.dev catalog snapshot can be read from the same V1 runtime,
OXP may return a `discovery.state = "degraded"` result sourced from
`models.dev-cache`. This is **metadata only**, not evidence that a model or
subscription is usable. It carries no secrets or account identifiers,
cannot advertise native-only reasoning variants, and excludes known
System One and non-text-output primitives. It must not invent account
eligibility or claim live availability.

A missing/empty snapshot and cancellation still fail closed. Most
importantly, worker `start`, `continue`, and `set_selection` continue to
resolve through the existing native worker/provider owner and authoritative
credential/route checks; the fallback cannot execute or admit a request.
The fallback is now **outside** the native V1 Instance entry: it uses the
already-owned Core `AppRuntime` to read the local models.dev snapshot without
bootstrapping another provider runtime or entering `InstanceStore`. It can
therefore degrade after V1 bootstrap failures as well as provider-list failures.
The cache response carries `discovery.failedStage` as either `runtime-entry` or
`provider-enumeration`, selected before the native provider call. These
two phases distinguish a failure to acquire the instance/provider service
from a provider-list operation that was actually entered; neither proves
the underlying provider's network or credential status.
If the global Core cache is unavailable, empty, or the caller is interrupted,
discovery still fails closed. The fallback never changes worker admission or
authorizes a model.

Source evidence: `test/oxp/model-catalog-v1.test.ts` and
`test/oxp/worker.test.ts`. Neither test certifies a deployed OXP host or
live provider account. The original live `OXP_DEPENDENCY_UNAVAILABLE`
requires separate root-cause diagnosis and deployment verification.

## Shared-core implementation rule

### Lazy read-only PDF evidence retrieval (October 31, 2026)

Native `pdf` is registered in the V1 `ToolRegistry` with the lazy
visibility policy. Five operations (`inspect`, `outline`, `search`,
`read`, `render`) all share `packages/opencode/src/pdf/reader.ts` and a pinned,
on-execution-only PDF.js import. It does not create, edit, save, convert or
execute PDF JavaScript. Results are page-grounded with a source fingerprint
and bounded, lossless continuation cursors; textless pages recommend rendering
instead of pretending OCR happened. `render` uses a lazy native-canvas backend
to rasterize PNG/JPEG page images and small page-point crops; it never writes
to or modifies the source PDF.

OXP's `pdf` capability independently checks an approved root and the read
grant, and revalidates before egress; OFXP's `pdf` capability separately
authorizes the authenticated peer, root and read grant and re-resolves the
path before egress. Source-level tests cover real PDF bytes, native Session
read permission, external approved-root retrieval, invalid editing actions,
path traversal and revoked reads. Native image attachments and actual OXP MCP
image content have dedicated executable source tests. OFXP transmits one
bounded inline image per call due to the existing two-megabyte remote frame
limit; the native/OXP receivers reconstitute it as model-facing image media,
not JSON/base64 text. This is a reviewed OFXP payload-limit exception, not a
missing render implementation. **These do not establish live ACP, MCP,
existing OXP runtime or OFXP remote-peer deployment parity.** See
[`pdf-readonly-agent-experience-2026-10-31.md`](./pdf-readonly-agent-experience-2026-10-31.md).

### Durable Memory reads, October 2026

OXP's `memory` capability authorizes an explicit approved root before entering
the Exchange adapter. Memory `map/search/open/get/timeline` now use the shared
Core Memory domain over a Tier-1 durable-reader graph, **not** V1
`InstanceStore`/config/plugin bootstrap. Writes (`remember/forget`) retain the
V1 runtime for verified evidence, commit revalidation and project migration.
Historical Session recall is separately authorized for `session.search`, bounded
and directory-prefixed; memory-read authority never implies Session supervision.
The OXP response carries timing fields for authorization, identity resolution,
domain execution and egress so host-versus-connector latency can be compared.
The Core domain now applies workspace **and** project filters to all reads,
including stable-key timeline traversal; map/open never mutate SQLite. Scoped
topic/suppression migration follows canonical project-ID changes atomically.

These are source and direct-domain regression results, not a claim that an
already-running OXP sidecar has loaded the new code, nor proof of OFXP/ACP/MCP
transport conformance. See `docs/perf/2026-10-09-oxp-memory-latency.md`.

**Recall fidelity invariant:** Core applies scope, status and kind eligibility
before FTS top-N, and never resurfaces forgotten memories through
`includeHistory`. Exchange performs bounded, explicitly labeled lexical
fallback and the Session adapter diversifies only among already-authorized,
indexed candidates. The output declares unique Session count and source-index
completeness rather than portraying five messages from one transcript as
five independent sources. Adapters must not perform automatic index repair or
silently infer missing evidence from incomplete coverage. Test fixtures and
measurements: `docs/perf/2026-10-09-oxp-memory-recall-fidelity.md`.

#### Memory recall relevance continuation

The shared Core memory domain now obtains exact-index candidates only for
high-information query anchors, in addition to the bounded FTS top-N, while
requiring the same project/workspace, status, kind and full-text predicates.
The Exchange query planner excludes date-only and generic version tokens from
single-token broadening and preserves trailing named identifiers in long
queries. These are shared semantics, not new privileged operations. Core and
Exchange regression fixtures demonstrate the ranked positives and forbidden
scope negatives; **live OXP and other transport dispatcher parity are still
unverified pending controlled rollout**, not certified by source tests.
Evidence: `docs/perf/2026-10-09-oxp-memory-recall-fidelity.md`.

Current follow-up strengthens the **shared domain semantics**, without
changing the advertised capability or authorizations: `SessionRecall` now
requires the current V2 historical text projection as well as its original
base cursor before claiming query-complete results. The existing
operator-only bounded repair was verified against in-memory and file-backed
temporary SQLite fixtures, including an independently opened low-priority
connection, V1/V2 recovery, scope denial, and idempotence. Exchange uses a
two-token qualified fallback for short brands/acronyms where the query has
a second distinctive term; no Session access was enabled implicitly.
The portable semantics have Core+Exchange tests, but this **does not**
constitute live OXP/OFXP/ACP/MCP executable-parity certification. Source:
`docs/perf/2026-10-09-oxp-memory-recall-fidelity.md`.

The operator-only maintenance executable itself additionally passes a
separate-child-process CLI integration fixture against a disposable file
database. This is a maintenance command, not a newly exposed provider tool;
it has no automatic startup, recall, or Session side effects. It is **not**
evidence that the active OXP sidecar has been restarted, that its currently
incomplete production index has been repaired, or that external transports
have executed the newly loaded implementation.

The separate `inspect-memory-session-index.ts` diagnostic is strictly
operator-initiated, read-only, and intentionally **not** an OXP provider
action. It reports five cursor states without acquiring an Exchange
principal or changing a Session, migration or repair schedule. The shared
Exchange planner's longer-prompt identifier prioritization and uppercase
imperative filtering affect callers of the existing memory search executor;
they do not introduce a new authorization or transport contract. The
source-level regression tests cannot replace live dispatcher parity.

### Dreamer background agent, October 2026

Native lazy `dream` launches `dreamer` through the host-owned special-agent
entry point (`special-agent/dreamer-runtime.ts` ->
`SubagentDelegation.executeSpecialAgent`) on the shared V1 `task`
BackgroundJob/child Session owner. `dreamer` is a schema-classified host-owned
special agent, not a `subagent_type` target: generic Task-style delegation of
`dreamer` - including OXP `openfork_worker` or OFXP worker requests that name
it - now fails closed at the special-agent class fence, and no Dreamer-aware
external dispatch is implemented. The native `dream` tool remains a
Session-bound capability, not an unauthenticated standalone inference
endpoint. No OXP/OFXP adapter is permitted to manufacture a native
Tool.Context or grant the parent Session's authority. The source-level
coverage entry is not evidence of a successful model-executed OXP/OFXP
Dreamer child: those transport integrations remain **unverified** until
exercised against rebuilt running hosts.
Native `dream.cancel` delegates to BackgroundJob's existing owned-child
cancellation mechanism; the external counterpart must use its worker's
authorized abort action, not invoke this Session-bound leaf with a fabricated
context. Executable cross-transport cancel equivalence remains unverified.
See [Dreamer architecture](./dreamer-background-agent.md).

One domain owner produces state, validates semantics, and shapes results. Native
Session tools and external OXP/OFXP surfaces are **adapters**, not independent
implementations of the same algorithm. An external transport must never pass a
synthetic `Tool.Context` or gain ambient parent credentials.

```mermaid
flowchart TD
  N["Native ToolRegistry / lazy @tool"] --> NA["Native adapter (real Tool.Context)"]
  O["OXP capability list / describe / call"] --> OA["OXP adapter (root + principal)"]
  F["OFXP peer catalog / call"] --> FA["Peer adapter (remote authority)"]
  NA --> S["Shared domain services and bounded projections"]
  OA --> G["OXP authorization + supervision"]
  G --> S
  FA --> P["Peer authority"]
  P --> S
  S --> D[("Authoritative durable / runtime state")]
```

For example, native `@usage` and OXP `usage` reuse the **same**
`projectSessionContext` bounded projection in `usage/inspection-contract.ts`,
backed by the same `Usage.Service`; native `runUsage` also delegates to that
projection. OXP performs Session admission and revalidates before egress; it
does not duplicate historical SQL aggregation or fake native Session tool
context. `@opencode-ai/schema/context-occupancy` owns only the browser-safe
data shapes; the pure **Core-owned** `@opencode-ai/core/session/context-occupancy`
projector is consumed by both the native Context pane and OXP to calculate the latest
provider-reported settled footprint, using `SessionTelemetry.snapshot` and a
bounded indexed historical fallback. File, process, Git, project, symbols,
archive and other tool families likewise retain their shared domain owners.

Native `@project.toolchain` and OXP `project(action="toolchain")` likewise
invoke `project/toolchain.ts` instead of running two sets of runtime probes.
This typed capability is gated by **both** the approved-root read grant and
the process grant; ordinary project summaries never require process
permission. Probes use a closed command list, bounded output, exact argv,
timeouts, and curated non-secret environment keys. The OXP projection also
redacts host-global executable paths and directory-bearing environment
variables that belong to the machine, not the approved workspace; native
Session diagnostics retain those paths.
The independent probes execute with a bounded **four-process concurrency**
limit instead of a serial startup waterfall, preserving declared runtime
order, per-attempt timeout, cancellation, and the same restricted argv.
An October 8 controlled eight-probe/75ms-delay fixture measured 612.86ms
serial versus 186.42ms with four-way concurrency (3.29x scheduling speedup).
This is a synthetic latency benchmark, not a promise of that ratio on every
real toolchain. Adversarial fixture coverage also rejects XML-forbidden
control characters and verifies machine-path redaction.

Native `@project` and OXP `project(action="snapshot")` now share the
`ProjectInspection` metadata producer across **all three snapshot tiers**:
`summary`, `structure`, and `full`. OXP's full tier exposes bounded
annotated scripts, tree, entry points, config/CI inventory, and file-type
counts/bytes without opening arbitrary source bodies; `summary` remains a
forced-lean alias even when `tier=full` is supplied. Native and OXP output
also share `ProjectInspection.escapeXml`: one XML-safe projection escapes
quotes, newlines and invalid scalars rather than allowing repository-controlled
manifest names/scripts to forge attributes or XML elements. OXP still does
**not** report native Git/worktree status or sampled LOC estimates through
this read-only projection; those facts require separate authority or an
explicit producer rather than invented substitutes. Full output stays inside
the existing 96KiB/500-line OXP projection budget.

Native `@read.grep` and OXP `read(action="grep", path, pattern)` use the
same `ReadFilesystem.grep` bounded search producer and native `renderGrep`
projection. OXP permits an exact approved-root file, rechecks its stat
fingerprint for concurrent modification and revalidates authority before
egress. Regex fallback, match count, 50-match limit, and read attribution
follow native behavior. Unlike a full-file read, search excerpts intentionally
**do not register an edit-grounding fingerprint**, preventing a grep-only
caller from bypassing prior-read checks for patch/edit.
Native `@read.outline` is also exposed directly as OXP
`read(action="outline",path)` via the one shared `Symbols.Service` AST/cache
domain; there is no Session fabrication or secondary parser implementation.
The file must resolve within the approved root and obey the shared 1 MiB
outline input cap. The output is root-virtualized, limited to 200 symbols and
bounded by the existing read output budget; neither this symbol outline nor
grep marks the file as fully read for edit grounding. Native `@read.around`
is exposed as OXP `read(action="around",path,symbol)` (or a bare `symbol`
parameter): the shared `Symbols.Service.locate` looks up an exact or
substring symbol with the same `aroundWindow` algorithm native uses, and
falls back to the shared per-file grep when necessary. The resulting window
is read through `ExchangeRead.execute`, preserving concurrent-file checks,
egress authority, cancellation and attribution while intentionally **not**
granting edit grounding. OXP caps these symbol windows at 80 lines and limits
symbol-indexed input to 1 MiB. The native `read` action family now has no
unmapped OXP actions.

**Coverage is not unrestricted scope.** A native tool may offer more actions
than its external adapter if the extra actions require host-private account
credentials, unapproved workspace access, or a real caller Session. Such a
difference is documented as a boundary, not presented as full action parity.

### OXP-only OFXP host setup

`ofxp_setup` is a separate, lazy brokered OXP capability because OFXP host
administration is not part of the native `@ofxp` peer-use tool or the OFXP
peer capability catalog. It has a dedicated default-off `ofxpManagement`
grant, independent of the general integrations grant. It appears in the lazy
capability catalog and its full schema is loaded only when described. It can enable the
dedicated listener on the current installed OpenFork host, list the bounded
discovery candidates, initiate pairing only with a currently discovered peer,
show pending SAS ceremonies, and cancel a local ceremony. It cannot install
OpenFork, use SSH, turn on OFXP on another machine, choose arbitrary hosts or
ports, confirm identity trust, approve roots, grant peer capabilities, or
revoke peers. An operator must compare and confirm the SAS in Settings on both
machines; a new peer starts with no roots or capabilities. This OXP-only
capability has no `@ofxp` or OFXP peer-dispatch equivalent by design.

## On-demand outbound MCP management

OXP MCP management is exposed through the brokered `mcp.manage` capability,
not a top-level tool. Its `status`/`list` actions return configured server
metadata plus separate sanitized OXP/native connection states only; they never return command args,
environment variables, HTTP headers, OAuth material, or credentials. `activate`
explicitly opens a transient OXP-owned connection and returns tool names and
bounded descriptions only. The existing `namespace=mcp` list/describe/call flow
then exposes the active schema lazily. `release` and `deactivate` close only
that OXP-owned connection. Every operation requires an approved root and the
independent integrations grant, with revalidation before activation, release,
and external tool invocation. Prompt text mentioning MCP is never an activation
signal; a user-directed request such as “use sidetap MCP” should lead the agent
to search for `mcp.manage` and activate that named server explicitly.

The authoritative MCP service owns a separate per-instance OXP client pool.
Transient OXP clients are excluded from native `clients()`, `tools()`,
`exactTools()`, `instructions()`, resources, prompts, and native Code discovery.
OXP pool transitions and calls use per-server gates: calls to distinct
servers can proceed concurrently while release waits for an in-flight call
to the same server. One instance-scoped sweep checks transient OXP clients
every 30 seconds and releases connections idle for at least five minutes;
read-only catalog polling never extends this deadline. Tools-list-changed
notifications refresh OXP-owned tool definitions without leaking them into
native inventories or renewing the idle lease. Instance disposal closes any
remaining clients. An explicit release closes the OXP-owned client only.
Configured `enabled` state is never rewritten.

Native OpenFork agents additionally discover `native:mcp.manage` lazily
through Code search/describe/call. `list` and `status` return sanitized
server names and states, while `activate` and `deactivate` use normal
native MCP connection management with a session-specific ownership pin and
native `mcp.manage` permission approval. Existing manual/config-enabled
connections are retained when a Code owner releases its pin. Unlike OXP
transient connections, a native Code activation deliberately makes the
server's tools visible to native Sessions through the ordinary native MCP
inventory. No MCP tool schema is added eagerly to the provider manifest.
Native agent-only pins expire after five minutes of inactivity and successful
or failed native tool calls refresh the lease. The same instance-scoped sweeper
reclaims those clients without closing manual/config-enabled connections. A
user-initiated Disconnect or disabling an MCP configuration immediately
invalidates all agent pins and wins over concurrent agent ownership. Explicit
agent release and instance disposal remain supported; expiry is based on
activity rather than requiring a durable Session-end event.

| Surface | MCP management/invocation | Status |
| --- | --- | --- |
| OXP `mcp.manage` | Root-scoped server catalog; separately owned transient activate/release, idle cleanup, and lazy `namespace=mcp` tool describe/call | Implemented and unit/integration-tested in the feature branch; live host deployment still requires a new build |
| Native OpenFork Session / Code | Lazy `native:mcp.manage` search/describe/call, permission-gated activation with session ownership, native catalog visibility and manual pin preservation | Implemented and tested in the feature branch; runtime rollout pending |

## Semantics and security

- Session-owned tools (question, task, todo, checkpoint, Goal, Swarm, session
  control) are projected as explicit Session supervision/delegation rather than
  creating a covert OpenFork Session for the caller.
- Filesystem/process/network tools retain approved-root path checks and the
  purpose-specific read/write/process/browser/integrations grants.
- Broker `capability` is lazy: list returns names and metadata; describe loads
  one schema; call validates the discovered contract and invokes an authorized
  leaf. OXP is not a blanket privilege amplification layer.
- Custom/plugin and MCP tool inventories are dynamic and workspace-dependent.
  They are not blindly promoted from local Session permission or credentials;
  OXP's `namespace=mcp` requires an explicit root and independent authorization.
- **Usage:** OXP `usage` is lazy and read-only. `action=context`
  and an explicit existing `sessionID`. `OxpSupervision.resolve` verifies
  Session ownership and approved-root admission before the authoritative
  `Usage.sessionContext` read; admission is revalidated before egress. The
  output is bounded, omits system prompts, account identifiers, and raw history,
  and identifies cumulative/durable accounting. When available, a single
  bootstrap-free telemetry snapshot provides the latest **settled** provider
  context footprint and percentage; old Sessions fall back to the indexed last
  settled generation, with explicit provenance. It intentionally does **not**
  guess an in-flight request's final context-window occupancy. Neither the
  cumulative Session token total nor an unrelated ChatGPT conversation can
  substitute for that measured provider footprint. Aggregate `totals`,
  `breakdown`, `timeline`, `maintenance`, and `profile` reuse
  `UsageInspectionContract` and `Usage.Service`; they require the independent
  `globalUsageAnalytics` grant, default false and configurable in Desktop OXP
  settings / `setGrant`. This grants aggregate settled usage only, not Session,
  filesystem or process access. Admission is revalidated at egress and range
  results use the existing bounded inspection contract. `workload` reuses
  `Usage.workload` for native tool outcomes, wall-time distributions, bounded
  tool/project leaderboards and generation latency; OXP caps rows at 20 and
  rejects ranges longer than 90 days. Tool wall-time totals may overlap and are
  not elapsed human time. Percentiles retain the owner's sample suppression and
  null semantics; recorded tool telemetry may omit historical calls.
  `summary` selects compact `activity`, `models`, `economics`, and/or `series`
  projections from `Usage.summary`, with bounded leaderboard/series rows.
  `oxpContext` reuses `OxpAttribution.snapshot` (including its optional bounded
  workload buckets), so estimated OXP/surrounding tokens, calibration,
  provenance, and coverage come from the same producer used by Desktop's OXP
  Context panel; its 90-day max applies. All three require the same independent
  global grant and revalidate before egress. Live in-flight context occupancy
  remains unavailable.
- **GitHub and quota:** ambient GitHub and model-provider credentials/accounts
  belong to the host principal. OXP must never silently inherit them. Dedicated
  external-principal integrations may be added with their own authentication
  and authorization, not by reusing the native `github` or `quota` Tool.Context.
- **Invalid tool:** transport schema rejection replaces native invalid-tool
  behavior. **Plan exit:** interactive local plan-mode exit has no remote
  Session transition and is currently an explicitly tracked gap.

### Calling lazy usage through OXP

An OXP caller needs an existing, supervised **OpenFork** Session. This does
not inspect the calling ChatGPT conversation or create a placeholder Session.

1. Use `openfork_info(action="status")` to identify enabled roots and grants.
2. Call `capability(action="list", namespace="openfork", query="usage", load="lazy")`.
3. Call `capability(action="describe", capability="usage")` and retain the
   returned broker contract; listing alone never grants execution authority.
4. Call `capability(action="call", capability="usage", contract=<exact descriptor
   contract>, rootID=<approved root ID>, args={action:"context",
   sessionID:<existing OpenFork Session ID>})`.

The structured response distinguishes cumulative durable usage
(`totals`), the latest **settled** model request footprint
(`settledContext`, `contextWindowUtilization`,
`contextWindowUtilizationSource`), and unavailable **live in-flight**
occupancy (`liveContextWindowUtilization:null`). A percentage is
`null` when its last known context limit or settled request is missing.
The catalog advertises `usage` as `lazy`; discovering it does not hydrate
the Session's full history or force a workspace execution Instance.

For new native tools, identify domain ownership, external-principal semantics,
authorization class, capability name and load policy *before* adding UI wrappers.
Update the coverage ledger, executor and parity tests in the same change.

The native `browser` tool is itself a `list/describe/call` broker, whereas
OXP exposes the concrete browser operation union directly. CI compares every
native browser operation ID with the actual OXP union (not merely the broker
name), so introducing a new browser operation without exposing it externally
is a test failure. Native `read` outline/grep/jump operations similarly retain
explicit equivalents in OXP `symbols`, `find`, and bounded `read`; these
are action aliases rather than fake same-schema wrappers.

## Native tool exposure matrix

This table is generated from the shared native/external transport ledger.
Do not hand-edit it. A regression test checks the exact generated rows.
Regenerate after changing the ledger with
`bun packages/opencode/script/generate-oxp-tool-parity.ts` from the repository
root, then run the OXP parity and capability tests.

<!-- OXP-NATIVE-PARITY-MATRIX:START -->
| Native tool | OXP equivalent | Semantic boundary | Load policy |
| --- | --- | --- | --- |
| `@apply_patch` | `patch` | augmentation | default |
| `@archive` | `archive` | augmentation | lazy |
| `@background` | `process` | augmentation | default |
| `@bash` | `process` | augmentation | default |
| `@browser` | `browser` | augmentation | default |
| `@checkpoint` | `openfork_session.checkpoint` | supervision | lazy |
| `@clipboard` | `clipboard` | augmentation | lazy |
| `@code` | `code` | augmentation | default |
| `@docker` | `docker` | augmentation | lazy |
| `@download` | `download` | augmentation | lazy |
| `@dream` | `openfork_worker` | delegation | lazy |
| `@edit` | `edit` | augmentation | default |
| `@find` | `find` | augmentation | default |
| `@git` | `git` | augmentation | default |
| `@github` | **Explicit exception** | parent-native | lazy |
| `@goal` | `openfork_session.goal` | supervision | default |
| `@invalid` | **Explicit exception** | transport | default |
| `@json` | `json` | augmentation | lazy |
| `@lsp` | `lsp` | augmentation | default |
| `@memory` | `memory` | augmentation | default |
| `@models` | `models` | augmentation | lazy |
| `@ofxp` | `ofxp` | augmentation | default |
| `@patch` | `patch` | augmentation | default |
| `@pdf` | `pdf` | augmentation | lazy |
| `@plan_exit` | **Explicit exception** | parent-native | default |
| `@project` | `project` | augmentation | default |
| `@question` | `openfork_request` | parent-native | default |
| `@quota` | **Explicit exception** | parent-native | lazy |
| `@read` | `read` | augmentation | default |
| `@refactor` | `refactor` | augmentation | lazy |
| `@runtime_refresh` | `runtime.refresh` | augmentation | default |
| `@scheduled_task` | `schedule` | augmentation | default |
| `@session` | `openfork_session` | supervision | default |
| `@skill` | `skill` | augmentation | default |
| `@sqlite` | `sqlite` | augmentation | lazy |
| `@swarm` | `openfork_swarm` | delegation | lazy |
| `@swarm_create` | `openfork_swarm` | delegation | default |
| `@swarm_member` | `openfork_swarm` | supervision | default |
| `@symbols` | `symbols` | augmentation | default |
| `@sympy` | `sympy` | augmentation | lazy |
| `@task` | `openfork_worker` | delegation | default |
| `@task_feedback` | **Explicit exception** | parent-native | default |
| `@test` | `test` | augmentation | lazy |
| `@todowrite` | `openfork_session.todo` | supervision | default |
| `@tool` | `capability` | augmentation | default |
| `@typecheck` | `typecheck` | augmentation | default |
| `@usage` | `usage` | supervision | lazy |
| `@web` | `web` | augmentation | default |
| `@write` | `write` | augmentation | default |
<!-- OXP-NATIVE-PARITY-MATRIX:END -->

## Exact-edit AX recovery (October 10, 2026)

The native Session `@edit` and OXP `edit` exact oldString/newString routes
now share an optional `selection` input through `tool/edit/match.ts`.
`mode:"one", atLine:N` targets exactly one verified exact match on that
source line; `mode:"selected", atLines:[N,M]` targets a verified subset in
a single atomic plan; and `mode:"all", expectedMatches:N` asserts the
complete exact-match count. Omitting `selection` preserves existing
uniqueness, match-tier, and replaceAll behavior. Explicit line-based targeting
never falls back to fuzzy/nearest matching. Both adapters retain their
own authority, prior-read grounding and commit-time source revalidation.

**Executable evidence:** `test/tool/edit.test.ts` (native Session tool
invocation), `test/tool/edit-selection.test.ts` (shared selector invariants),
and `test/oxp/edit.test.ts` (authorized OXP adapter execution). This
is **source-runtime evidence**, not proof that the currently connected OXP
host has hot-reloaded; the connected host reports runtime refresh unavailable.
OFXP, ACP and MCP must still be checked on their actual dispatch paths rather
than inferred from name/catalog/schema parity. Batch exact-op selectors and
patch-hunk identity tokens are not included in this slice.

## Explicit action-level boundaries

An executable capability **name** does not establish identical actions or
credential/Session lifetime semantics. The following intentionally narrower
adapters are checked against both native and OXP parameter schemas.

<!-- OXP-NATIVE-ACTION-SCOPES:START -->
| Native tool or OXP-only capability | OXP actions | Native-only actions or aliases | OXP-only actions | Boundary |
| --- | --- | --- | --- | --- |
| `@code` | `search`, `describe`, `run` | `save`, `call` | — | Native saved-run publication and invocation require the real Session capability inventory. |
| `@docker` | `status`, `discover`, `overview`, `containers`, `inspect`, `logs`, `topology`, `diagnose`, `plan` | — | — | One shared read-only Docker/Compose observation and single-container lifecycle preview contract across native, OXP and OFXP. Both read and process grants are required externally; lifecycle execution and arbitrary commands remain unavailable. |
| `@ofxp` | `status`, `peers`, `roots`, `list`, `describe`, `call`, `receipt` | — | — | OFXP is the peer broker and remains use-only; host setup is a separate OXP-only capability with independent authority. |
| OXP-only `ofxp_setup` | `enable`, `discover`, `pair`, `pairings`, `cancel_pairing` | — | `enable`, `discover`, `pair`, `pairings`, `cancel_pairing` | OXP setup manages only this installed host and initiates pairing with a currently discovered peer. Confirmation, roots and peer grants remain operator-owned; remote installation and remote host control are unsupported. |
| `@project` | `snapshot`, `summary`, `structure`, `recent`, `toolchain` | — | `structure` | Native/OXP snapshot supports summary, structure and full tiers through shared metadata inspection; OXP additionally requires process authority for toolchain. |
| `@read` | `read`, `tail`, `grep`, `outline`, `around` | — | — | Native/OXP grep shares bounded read/search; outline and around reuse shared Symbols AST/cache, with around snippets never granting edit grounding. |
| `@usage` | `context`, `totals`, `breakdown`, `timeline`, `maintenance`, `profile`, `workload`, `summary`, `oxpContext` | — | `workload`, `summary`, `oxpContext` | Native and OXP share durable usage inspection. Global/cross-project actions require the independent default-off globalUsageAnalytics grant; workload, summary and oxpContext are OXP-specific accounting projections, not native Session permissions. |
<!-- OXP-NATIVE-ACTION-SCOPES:END -->

## Deployment boundary

### Native Swarm staged-admission action (October 9, 2026)

The V1 native `swarm_create`, lazy `swarm` action `delegate`, and approved-root OXP `openfork_swarm` action `delegate` invoke the same `SwarmCommand.delegatePartial` host workflow. It filters independently invalid member profiles and rejects only invalid/dependency-unsafe initial task components; the surviving DAG still goes through the original strict `SwarmCommand.delegate` creating-to-active fence. Every rejection is included in the creation `admission.failures` receipt and the persisted Swarm ID is returned even if some entries are rejected. Durable `active` remains distinct from a partial *request outcome*.

The new lazy `swarm` action `member.batch` and OXP `openfork_swarm` action `member.batch` invoke the same `SwarmCommand.addMembersPartial` owner with independent `created|satisfied|failed` member receipts. Both authenticate their actual coordinator. Native requires a `swarm.member` leaf grant; native optional `force=true` also requires a separate scoped `swarm.force` grant, but **OXP never inherits native force** and uses a connector-owned coordinator plus approved-root `delegation=spawn` authority, revalidated before each write. Native also rechecks coordinator authority before every write. Begin with a small batch when failure risk is unknown; optimize later based on measured per-batch success, up to the eight-member ceiling. There is no universal two-agent rule. Eager creation uses a flat worker schema; lazy/OXP batch uses canonical nested `desiredProfile` / `workspacePolicy`.

Every rejection includes the zero-based original input index; staged retries distinguish existing active matching members (`satisfied`) from stopped members (`failed`). Initial dependency exclusion runs in O(V+E) via reverse adjacency propagation and Kahn traversal. The Core `addMember` insert transaction enforces an optional active/paused admission-status fence; strict bootstrap still permits its original `creating` state. Concurrent same-name writes are reconciled against the refreshed durable roster before returning a failure, and an inactive Swarm suppresses all remaining staged inserts.

### Patch-style staged task admission (October 9, 2026)

Native lazy `swarm(action="task.batch")` and OXP `openfork_swarm(action="task.batch")` now use one shared `SwarmTaskBatch.add` service. Both execute through their real authorized dispatchers; the native leaf requires `swarm.task` and its recorded Session coordinator (or separately approved `swarm.force`); OXP requires its connector-owned coordinator plus a delegation grant revalidated before every write. Neither surface manufactures a parent Session. The accepted wire shape is `tasks: [{key,title,dependsOn?,reservedMemberName?,...}]`, with 1–8 tasks accepted; batch sizing is driven by task dependencies, failure risk, and measured reliability rather than a fixed two-task limit.

Task keys are scoped to a Swarm and deterministically mapped to task IDs via `SwarmTaskKey.id` in both initial `delegate` and incremental `task.batch`, enabling references to initial and previously staged task keys. The batch uses O(V+E) topological traversal and preserves valid independent components. Core creates each task and its complete dependency edges **in the same transaction**, with a new optional transaction-time `active|paused` status fence on staged and ordinary `task.create`; original bootstrap in `creating` stays unchanged. Receipts are ordered by original input index and distinguish `created`, exact durable `satisfied`, and actionable `failed`; changed intent on an existing key is a conflict. Revalidation/cancellation is not converted to an ordinary validation receipt, and previously committed sibling tasks survive an interrupted call. **November 19 native-session extension:** staged tasks now accept explicit user-upload handles from the recorded native Session coordinator. The shared batch owner validates and snapshots the selection; the host checks origin, MIME, source principal, revocation and bounds before binding grants to the exact worker run. Unauthorized/missing selections fail by indexed receipt before task creation, and metadata-forged source Sessions fail closed. Large pasted Markdown is eligible and older handles can be recovered through native `session(action="attachments")`. OXP connector-owned Swarms intentionally do not inherit a native user Session or its private assets: selecting native upload handles from that external identity still fails with an actionable receipt (both initial `delegate` and staged `task.batch`). That is a reviewed authorization exception, not universal transport parity.

**Same-Session on-demand recovery (Nov 19):** native V1 `session(action="attachment.read",handle="upload-N")` reopens an original user upload from that **same caller Session** even after compaction; it does not copy bytes at compaction and does not create a delegation grant. The Core owner pages text using bounded SQL substring reads with UTF-8-aware continuation and returns images/PDF as native tool media parts. This is source-implemented and native-dispatch tested. The OXP connector-only principal cannot use this native self alias; no external cross-principal asset read is implied. Code/ACP/OFXP/inbound MCP media execution and real provider reception require independent certification.

Executable evidence: `packages/opencode/test/swarm/command.test.ts` tests partial DAG admission, replay, lifecycle race, authority revocation, initial-to-staged key dependencies, and invalid reservation isolation; `packages/opencode/test/oxp/swarm.test.ts` invokes `task.batch` through the real approved-root OXP dispatcher, verifies partial receipts, durable dependency readiness, and satisfied replay. `packages/opencode/test/tool/swarm.test.ts` invokes `task.batch` through the native V1 registry/Session-authorized tool dispatcher and confirms the `swarm.task` permission. `packages/opencode/test/tool/swarm-schema.test.ts` verifies action-specific required fields, bounded batching, and helpful errors. Independent Code/OFXP/ACP/MCP executable dispatcher certification for this new action has **not** been completed; successful native/OXP calls are not evidence of those distinct routes.

Evidence: `packages/opencode/test/swarm/command.test.ts` exercises both shared owner paths, including DAG filtering and idempotent satisfied retries; `packages/opencode/test/tool/swarm.test.ts` executes native lazy dispatch and denied noncoordinator; `packages/opencode/test/oxp/swarm.test.ts` executes the approved-root OXP adapter and verifies failed profiles do not create members. The host Code gateway reaches the V1 lazy registry, while ACP/editor and MCP-hosted Session callers use that same Session tool path when permitted; **this is not a claim of independent OFXP/ACP/MCP dispatcher certification**, which still requires dedicated action-level smoke evidence. The external connected OXP binary can remain stale until its host restarts or updates; source tests do not live-refresh an unrefreshable connector.

Limits: schema-invalid envelopes and whole-Swarm authority failures still fail closed, and a crash during original multi-step initial creation may require abandoned-`creating` recovery. `member.batch` is retry-idempotent for existing matching names, but separate identical `swarm_create` calls can create distinct Swarms; inspect the roster and Swarm list after a lost receipt rather than blindly replaying. Partial admission never overrides task authorization, model preflight or dependency closure.

### Swarm AX (Agent Experience) audit and worker continuation repairs (October 9, 2026)

See [source-backed AX-16 audit and test plan](./swarm-agent-experience-audit-2026-10-09.md). Native creation and lazy delegate now share a bounded, explicit `SwarmAX.creation` receipt instead of returning the full creation aggregate: persistence is **not** evidence that workers are running, and the result names verification and staged-add actions. The native `swarm_member` schema now rejects incomplete send/fail/shared.put/publish requests before any Session/permission/DB work. Keyless `shared.get` consumes Core `blackboardPage.nextKey` via `afterKey` and advertises completeness. The Core `memberInboxPage` and native worker `inboxCursor` support exact bounded keyset continuation, including equal timestamp ties.

In a live attached OXP broker audit, `openfork_swarm` described **33 actions, 53 fields, zero descriptions, an 8,878-character broker descriptor** with neither `member.batch` nor `task.batch`. Current checkout source projects **35 actions, 53 annotated fields, and a 13,613-character full input schema**. The source has now gained a strictly reviewed `focusAction` schema for `delegate` (6,089 chars), `member.batch` (4,451 chars), and `task.batch` (2,026 chars), with exact action-bound broker tokens and source-owned validation unchanged. Unreviewed actions continue using their full schema; the attached external binary does not yet expose these changes. Independent Code/OFXP/ACP/MCP parity remains unverified; the OXP-specific verifier cannot certify it.

The source tree and a running ChatGPT OXP connector are distinct deployments.
When a host reports `runtime.refreshable=false`, rebuilding source does not
alter the existing OXP connection. Verify the rebuilt host in a newly launched
runtime before asserting live availability.

### AX continuation: focused Swarm contract and at-most-once initial creation

The earlier October 9 three-action focus measurements are historical, not the
current checkout. `src/oxp/swarm-focus.ts` now supplies **31** explicitly
reviewed connector-side actions, all narrowed on demand to their action's
required fields and conditional constraints. Native-only `admin.*` and
`force/sourceSwarmId` are deliberately excluded. The broker's focused
contract remains action-bound; execution still enters the canonical OXP
decoder, approved-root grant, trusted coordinator authorization, and Core.
The common JSON Schema projection preserves executable input fields literally
named `description`, without mistaking them for drop-safe prose annotations.
Malformed arguments receive compact, action-scoped guidance without reflecting
untrusted peer message/task/profile content.

`src/swarm/creation-key.ts` and Core `Swarm.create` add caller-scoped
**optional** `requestKey` creation identity shared by eager native
`swarm_create`, lazy native `swarm(delegate)`, and OXP `delegate`.
A duplicate key fails closed as a conflict referencing the already-persisted
Swarm ID. This prevents duplicate initial Swarm *rows*, **not** a proof that
the first multi-step admission finished or that any worker ran. A duplicate
request with changed intent never receives an erroneous success receipt.
Callers should inspect durable Swarm state and reconcile failures; creating
an immutable intent/receipt journal remains an open design.

Existing code, namespace authority, and source tests are not evidence that
the attached unrefreshable OXP host has incorporated these changes, nor
independent OFXP/ACP/MCP execution parity. See the [updated AX audit](./swarm-agent-experience-audit-2026-10-09.md).

### AX continuation: deterministic creation-key inspection

The OXP `openfork_swarm` adapter now exposes **`creation.lookup` as a read-only
action**, along with native lazy `swarm`. Both delegate to the same
`SwarmCreationKey.lookup` source owner. It derives the durable Swarm ID from
the **trusted** caller principal, original project/workspace, directory and
requestKey; the model cannot supply a Session, connector owner tag or ID
to impersonate another coordinator. It returns `found=false` or a bounded
current snapshot and marks unfinished `creating` aggregates explicitly.
It does not infer worker Session execution from the fact that a task is
`ready`, nor treat a repeated key as a request for a new Swarm.

With this new action, the reviewed OXP focus catalog comprises **32 actions**
(still omitting four native-only `admin.*` operations), not the 31 covered in
the earlier historical source measurement. The initial `delegate` remains
mutating and checks the connector's commit grant; `creation.lookup` is
classed as read-only and enforces the connector's approved-root read grant.
This newly introduced OXP action has shared-domain, native V1, and OXP
dispatcher tests, but **not** independent ACP, OFXP, or MCP certification.

## Reproducible release gate

Run the first-party verification entry point from the OpenFork repository root:

```sh
bun packages/opencode/script/verify-oxp-native-parity.ts
```

It runs Core context-footprint projection tests, then OXP broker, native-parity,
usage, shared-domain, hostile-XML, per-file grep/outline/around, edit-grounding,
and stale-window regression tests; **native `tool.project` in a separate
process**; and the app's context-occupancy regression in its own package
process. On Windows, keep the
Effect test deadline explicit (`OPENCODE_EFFECT_TEST_TIMEOUT_MS=30000`) and
the Bun deadline at 45 seconds **per test**, not per suite. The verifier
sets both independently, invokes exact argv without a shell, stops on a failing
process exit, and does not treat a runner crash as a passing test.

Use `--quick` for the Core and OXP-focused regression, or `--with-typecheck`
to add strict independent Schema, Core, App, and OpenFork-host typechecks.
Unlike test failures, compiler errors are collected across all four
packages so concurrently responsible owners can see every blocker.
These options must not be
interpreted as a way to suppress or ignore TypeScript diagnostics.

On October 8, 2026, the full verifier rerun with direct OXP
`project.snapshot`, all five `read` actions, shared Symbols location,
stale-window protection, and adversarial XML projection passed all four
independent stages: **Core 4 tests (8 assertions), OXP 99 tests
(1,018 assertions), native project 19 tests (116 assertions), and App 10
tests (12 assertions)** — **132 tests, 1,154 assertions, zero failures**,
exit code zero. The native stage took 157.34 seconds on that run; results
are not a platform-wide runtime performance guarantee.
An earlier native process exited abnormally on Windows
(`0xC0000409`); that abnormal exit did **not** recur in the isolated
full-suite run. Do not infer a platform-level fix from one successful run.

The most recent October 8 OpenFork-host TypeScript check was blocked by
**16 diagnostics across eight modified or untracked files** involved in
simultaneous development. Those files
were `script/smoke-acp-sqlite-worker.ts`,
`src/cli/cmd/debug/support-bundle.ts`,
`src/server/routes/instance/httpapi/handlers/global.ts`,
`src/server/routes/instance/httpapi/handlers/session-read.ts`,
`src/tool/swarm.ts`, `test/cli/debug-support-bundle.test.ts`,
`test/compat/canonical-openfork-isolation.test.ts`, and
`test/compat/t3code-account-alias.test.ts`. None of these diagnostics
identified an OXP parity or shared toolchain source file. An intermediate
strict verifier run did catch two errors in parity-test helpers; both were
corrected and the **subsequent host typecheck confirmed zero diagnostics
in the OXP parity implementation or tests**. Concurrent work can change
the total at any time; use a fresh `--with-typecheck` run as the
authoritative release gate rather than treating any snapshot as permanent.

The Schema and Core package-wide checks separately report unrelated
failures in `test/v1-turn-provenance.test.ts`,
`script/everything-bench/*`, `test/search-everything.test.ts`, and
`test/session-attachment.test.ts`. The App strict TypeScript check is
green. All of these package-wide failures remain release blockers; do not
interpret passing focused tests as global TypeScript success.


## November 13, 2026 — first-class external OXP batching (source implementation)

`openfork_batch` is a directly advertised **OXP-specific orchestration tool**, not a new native V1 builtin identity. It has no implicit V1/ACP/OFXP/peer/mutating-MCP export. It dispatches only reviewed plain `read` and `find` child operations through the existing `OxpCapability.call` leaf owners. The direct batch parent carries one OXP activity admission/settlement; child receipts and `batchLeafExecutions` metrics do not fabricate independent external tool invocations or native Sessions. It is statically annotated read-only/non-destructive/idempotent; the runtime's closed child allowlist and canonical leaf decoders enforce this classification.

| Entry point | Actual path / scope | Verification or exception |
| --- | --- | --- |
| External ChatGPT OXP direct MCP | `OxpSurface.DEFINITIONS.openfork_batch` → `OxpServer.dispatch` → `OxpBatch.execute` → `OxpCapability.call(read/find)` | Modern real-MCP dispatch test, legacy/modern manifest parity, per-child root/denial and receipt tests |
| Existing OXP direct read/find | Original `OxpRead` / `OxpFind`; `read.reads` now bounded concurrent with three slots | Existing full read/attribution tests; no leaf replacement |
| OXP Code Mode | Existing brokered `capability(code)` remains executable but **not required or recommended** for ordinary batching | Reviewed user-experience policy; independent Code Mode capability tests |
| Native V1 Sessions and ACP | Existing genuine Session tools unchanged; no native `openfork_batch` registration | **Reviewed lifecycle exception:** OXP's external-principal batch should not impersonate `Tool.Context` |
| OFXP peer / imported general MCP | No implicit peer or external MCP rebroadcast of the new batch | **Reviewed security exception:** peer/import authority is separate and requires a dedicated adapter/test |
| Durable OpenFork workers | `openfork_worker.batch_start` still creates AI workers and is not used by `openfork_batch` | Existing delegation semantics preserved |

The implementation contract, results/limits, test commands, status and deferred model-adoption proof are documented in [OXP autonomous batching](./oxp-autonomous-batching-2026-11-13.md). Source-only tests **do not** establish live connected-host availability; inspect both the generated schema fingerprint and `implementation.ax.autonomousBatching` after a separately approved deployment. No mutation/DAG capability is claimed.

**November 28 AX recovery extension:** `OxpRead.reads` and `OxpBatch` now share a projection-aware window-recovery policy, preserving effective offsets, distinguishing leaf and batch clipping from normal pagination, and returning direct read/find retry guidance instead of an unsafe `nextOffset`. Minimum-size leaf clipping reports recovery unavailable rather than prescribing futile replay. Existing direct read/find authority and egress checks are unchanged. Actual MCP listener test in `test/oxp/server.test.ts` dispatches a mixed read batch, preserves success/error siblings, and executes its returned direct read arguments against the original source. Together with `read`, `batch`, and `read-attribution` tests: 66 passed. This changes OXP-specific orchestration receipts, not native/ACP/OFXP/Code leaf behavior or the static tool manifest. Check source AX revision `direct-read-find-bounded-global-six-recovery-v2` after authorized deployment; installed host not verified. See [AX audit baseline and continuation](./agent-experience-audit-2026-11-28.md).


## November 17, 2026 - session context/recall/read recovery actions (source implementation)

`openfork_session` gains read-only recovery actions `context`, `recall`, `read` (also mirrored as OFXP `session.context` / `session.recall` / `session.read` through `OfxpSessionSupervision.execute`). Mandatory explicit `sessionID` on every external surface (no OXP/OFXP self alias); `OxpSupervision.resolve` / peer root admission before any history read; egress revalidation before output. Semantics mirror the native `session` tool family: compaction-aware context snapshot with distinct cumulative/settled/in-flight usage fields, fidelity-labeled scoped recall with deterministic cursors, and bounded original-source reads ($cdbRef values resolve only under a 1 MiB cap; oversized ref-backed parts fail closed as unavailable). Source fingerprint after regeneration: `dc9f298a6576cb0eaf4d80694f41e53a81d71f286d95284889773de229f564cd`.

| Entry point | Actual path / scope | Verification or exception |
| --- | --- | --- |
| External ChatGPT OXP direct MCP | `OxpSurface` openfork_session context/recall/read -> `OxpServer.dispatch` -> `OxpSession` adapter -> Core `SessionRecall`/`SessionSourceRead`/`SessionContextView` | Flipped M0 reds + recall/read parity tests + supervision denial guards in `test/session/context-recovery/m0-characterization.test.ts`; manifest drift gate PASS at `dc9f298a...` |
| Native V1 Sessions and ACP | `SessionTool` context/recall/read with self resolution from the real `Tool.Context.sessionID`; ACP routes to the same owning Session runtime | `test/tool/session-context-recovery.test.ts` (28 assertions) + `test/tool/session-surface-parity.test.ts` (Code/lazy + ACP cells) |
| Code Mode / lazy broker | `Capability` registration `native:session` is code-callable; `invokeSemantic` dispatches the real SessionTool leaf | `test/tool/session-surface-parity.test.ts` registry-inventory dispatch |
| OFXP peer | `session.context`/`session.recall`/`session.read` via `OfxpSessionSupervision.execute`; approved-root admission per peer grant; settled-usage telemetry remains host-side | `test/ofxp/session-recovery.test.ts` (approved-root execution + out-of-root denial + no-self-alias) |
| Inbound MCP export | No inbound native-tool export surface exists; the outbound MCP catalog never re-exports native tools | Negative boundary test in `test/tool/session-surface-parity.test.ts` |

Source-only tests do **not** establish live connected-host availability; the running host must be rebuilt/restarted and `openfork_info` must report schema fingerprint `dc9f298a...` before live invocation is claimed.

**November 28, 2026 - historical-recovery budget AX repair:** the earlier source implementation had a cross-principal accounting defect: OXP/OFXP `context`/`recall`/`read` used the inspected Session's native durable caller epoch. These external adapters now use bounded per-invocation admission (48 KiB serialized UTF-8) instead and never debit the inspected Session, while retaining real supervision grants, root/peer checks and egress revalidation. Native `session.search`/`session.recall` and `memory.search` now share per-invocation indexed-navigation semantics; native `context`/`messages`/`read` still consume a real caller Session's durable original-history allowance. If SQLite reservation fails, original bytes are refused instead of regranted via process-local fallback. Executable tests: `test/oxp/session.test.ts` (actual OXP dispatcher and MCP text/structured egress), `test/ofxp/session-recovery.test.ts` (real peer adapter and exhausted-target isolation), `test/tool/session-surface-parity.test.ts` (native/Code dispatch of exhausted original bytes plus live indexed navigation), `test/session/recovery-budget{,-durable}.test.ts` (accounting, restart, failure), and `test/exchange/memory-recall.test.ts` (index evidence). The implementation is source-verified, **not deployed into the connected host**. Its schema fingerprint is unchanged; an existing fingerprint alone cannot prove new executable behavior. Detailed contract: [AX Session/Memory recovery budget](./ax-session-memory-recovery-budget-2026-11-28.md).

**November 28, 2026 - cross-surface indexed-search output completeness:** the shared `ExchangeSessionSearch` owner now enforces the same 48 KiB per-invocation UTF-8 bound for native, OXP and OFXP search projections. Oversize responses retain the largest fitting top-ranked prefix across all materialized evidence channels, with exact `projection.available` / `projection.delivered` counts, a `byte-capped` status, `metadata.truncated`, and a warning that ranked search has no continuation cursor. If even one result cannot fit, a shared typed invocation-scope refusal carries no source payload. This does **not** consume the native original-source caller epoch or weaken authorized-root, peer grant/revision, post-query revalidation, or virtual-directory protections. Proof: 100 real SQLite title hits per surface in `test/exchange/session-search.test.ts`, native/peer policy and UTF-8 source-locator helper cases in `test/exchange/session-search-output-budget.test.ts`, oversized real OXP `session.search` and disallowed-root negatives in `test/oxp/session.test.ts`, and oversized real OFXP peer search with path virtualization and grant-revision assertions in `test/ofxp/session-search.test.ts`. **Source-only:** no live installed-host behavioral verification or new ranked pagination contract. [Design and comparative research](./ax-search-projection-comparative-2026-11-28.md).


## November 25, 2026 — terminal history after optional activity failure

The OXP activity recorder treats optional activity metadata settlement and canonical
outcome history as separate stages. A non-interruption failure or the existing
650 ms deadline in the optional `OxpActivity.settle` attempt is diagnosed without
preventing the following `OxpHistoryRecorder.settle` attempt. This applies to both
known success and known failure outcomes. Interruption-containing causes retain
their existing route out of the recording flow; no new uninterruptible region,
background task, or retry is introduced.

The actual tool result remains authoritative. The recorder does not redispatch
the leaf or replay the optional activity transaction. Its existing
`settleFailure` counter still records the optional failure once per execution,
including when canonical publication also fails. The new failure state is local
to each execution of a returned Effect. This does not change the pre-existing
construction-time `settleCalls` counting policy or the counter policy for
canonical-only failures caught by the payload fallback.

If canonical full-payload publication fails, the existing fallback still records
`outcome: {}` with `payloadState: "unavailable"`. It now carries the same known
`mutationAttempted` and `mutationCommitted` facts as the primary call, including
committed success and cancellation after commit. Payload availability and known
mutation outcome are separate facts.

Executable evidence is `test/oxp/settlement-history-independence.test.ts`: the real
OXP dispatcher, recorder, Core activity service, EventV2 publisher and history
projector run against disposable SQLite fixtures. An instrumented capability leaf
provides a controlled known outcome and counts actual dispatcher entry. Faults
cover typed failure, defect, the real optional deadline, known tool failure,
cancellation before/after commit, canonical fallback, total canonical failure,
and reused recording Effects. Separate healthy-optional cases prove fallback
mutation preservation independently of optional-stage isolation.

| Surface | Scope of this evidence |
| --- | --- |
| External OXP common dispatch/recording boundary | Real dispatcher with a controlled capability leaf; durable canonical events and pointers, original caller result, and one leaf execution are asserted. |
| Other OXP leaves | They retain the common recorder; this suite does not certify every leaf's own side effects. |
| Native Sessions, OFXP, ACP, other MCP adapters | No independent execution certification is implied by this OXP-specific change. |

Mandatory admission still fails closed before dispatch when history cannot be
admitted. This repair does not remove `OXP_HISTORY_UNAVAILABLE` under admission
contention and does not change the admission deadline. If the optional metadata
write failed, its legacy invocation row can remain `running` even when the
canonical history has a terminal event; this patch does not reconcile those rows.
It does not repair historical missing payloads or establish that the connected
host has loaded the source changes. Installed-runtime validation remains separate.


## November 25, 2026 — begin notification ownership and canonical admission

The Core OXP activity owner now returns an actual committed begin handle without
joining asynchronous transient Created/Updated, InvocationStarted, and initial
LinkAdded subscribers. This applies to `begin`, its atomic `beginWithLinks`
alias, and `beginUnattributed`. The recorder still requires successful canonical
history admission before dispatching the business leaf. Its 650 ms optional
admission deadline is unchanged.

The independently frozen dispatcher-backed regression first ran against the
unchanged Core implementation: both healthy and both mandatory-history controls
passed, while the two primary held-listener cases independently observed a
committed invocation and successful transaction but no returned handle, canonical
admission attempt, or business execution. Their caller-visible deadlines fired
at about 664 and 656 ms. This establishes a controlled source mechanism; it does
not identify the cause of a historical connected-host incident.

One additional service-scoped worker owns ordered begin notification batches.
Capacity is at most 64 pending/reserved batches plus one active batch, each with
at most three identifier-only events. Reservation happens inside the existing
interruptible writer FIFO, before the begin transaction. A full or closed owner
rejects before entering that transaction. Failed or cancelled producers promptly
release pending capacity, including while another notification is held. Actual
SQL work retains its existing interruptibility and acknowledgment semantics;
only reservation/handoff/release bookkeeping is masked. No transaction retry,
per-call fiber, business replay, additional timeout, or public schema is added.

Attribution revision/cache updates precede handoff. The worker retains each
producer's routing context with the request Scope replaced by the service Scope;
Core does not import V1 reference services or acquire a Location runtime. The
context count is bounded, not the arbitrary byte size of each context. The
installed Effect 4.0.0-beta.83 Deferred behavior resumes the single waiting worker
through synchronous callbacks until suspension, retaining the existing healthy
Core notification-order and 100-concurrent-admission contracts.

Service shutdown closes admission before interrupting the worker and retiring
pending transient batches. An unexpected worker exit, including a subscriber's
explicit self-interruption, also closes admission before logging the actual
Cause. Subsequent begins fail before mutation; the worker is not restarted.
Already known committed results remain authoritative. Pending batches retired
at shutdown or abnormal owner failure were not delivered; neither boundary is a
claim of durable rollback or successful notification delivery.

Shared non-begin publication remains unchanged, including Removed. Synchronous
settle/rename/archive/delete notifications may overtake a held begin batch; global
ordering across those methods is not promised. Consumers of late begin invalidations must reread authoritative state. The
frozen late-delete case verifies that queued Started delivery does not recreate
authoritative rows or repeat business execution. A permanently held subscriber can exhaust finite
capacity. Blocking synchronous JavaScript or deliberately uninterruptible
subscribers are not made preemptible by this worker.

| Surface / owner | Executable evidence and scope |
| --- | --- |
| External OXP common dispatcher and recorder | `test/oxp/admission-notification-independence.test.ts` uses real dispatcher, Core activity owner, EventV2, canonical history projector, and disposable SQLite. The controlled leaf verifies canonical admission at entry and counts actual execution. |
| Core attributed and unattributed begin owners | The same 15 frozen cases cover held observers, actual writer contention, mandatory-history gating, capacity overflow/recovery, failed/cancelled reservations, producer context and scope, shutdown, immediate/queued interruption, and late invalidation after deletion. |
| Existing Core and recorder behavior | Untouched Core initial-link, lifecycle order, concurrency, link recovery, and atomic-delete assertions pass; the earlier 13-case settlement-independence oracle and 28 recorder cases remain green. |
| Other OXP leaves and native/OFXP/ACP/MCP adapters | Existing owners and dispatch paths remain unchanged; these mechanism tests do not independently certify every leaf or another transport. |

The exact frozen admission suite changed from 4 pass / 11 fail on baseline to
15 pass / 0 fail (6,713 assertions) with this source repair. The two held-listener
caller samples completed in approximately 13 and 11 ms while the listener still
had no Exit, with one leaf execution and original admitted/settled history each.
Those are controlled samples, not a production latency percentile guarantee.

This does not reconcile every late native COMMIT acknowledgment, historical
missing payload, or legacy orphan. No installed history database is changed by
these tests. Source validation does not establish that the running connected
host has loaded the repair. The preceding terminal-settlement section's
no-new-background-task statement describes that earlier recorder-only change;
this begin repair explicitly adds the single scoped notification worker above.

### Read evidence continuation (November 28, 2026)

Native plain Read, OXP Read and OFXP Read share the filesystem window owner.
Clipped lines return a same-line column continuation with the observed stat
fingerprint instead of a skipping line offset. Outer projection must not
advertise an advance cursor over evidence it omitted. OXP read/batch preserve
usable continuations only for complete producer pages; native provider metadata
defers them until page recovery. UTF-16 column positions are not byte offsets.
This is not full-file or edit-range grounding; mtime:size is an observation
fingerprint, not a cryptographic content digest.

| Entry point | Executable evidence |
| --- | --- |
| Native V1 | Long-line regression in test/tool/read.test.ts; shared provider metadata projection in test/tool/truncation.test.ts. |
| OXP | Long-line Unicode replay and stale continuation rejection in test/oxp/read.test.ts; mixed-batch continuation preservation in test/oxp/batch.test.ts; constrained schema test. |
| OFXP | Actual TLS-authenticated capability call and successor call in test/ofxp/capability.test.ts passed isolated rerun. |
| Code Mode, ACP and independently installed MCP hosts | Shared source owner or adapter where applicable; independently exercised continuation routes remain to be certified. |

Source generation is not deployment evidence. The installed connector's
previous schema cannot accept a new field solely because source tests pass.

### Goal step retirement (November 30, 2026)

`openfork_session.goal` no longer advertises `claim_step`, `release_step`,
`stepID`, `stepStatus`, or step draft arrays. The canonical transport manifest
was regenerated from the cleaned `GoalAgent.Input` owner and verified against
the actual MCP dispatcher: retired shapes fail `OXP_INVALID_ARGUMENT`; objective
and criterion/Goal-level evidence still reach the Session boundary. Historical
`goal_step` rows and `Goal.Evidence.stepID` remain readable archival data and
are not executable OXP actions. Static manifest presence alone remains
insufficient; the dispatcher-backed regression and manifest assert are the
release evidence.
