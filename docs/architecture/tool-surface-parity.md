# Executable tool parity across OpenFork surfaces

## Status and authority

**Normative engineering contract for new or changed OpenFork tools.** Read the repository
`AGENTS.md`, package/subtree guides, and this contract before editing tool
registration, schemas, invocation, catalogs, lazy loading, protocol adapters,
or tool-bearing clients. This document defines the required architecture;
it is **not** a claim that every existing surface is already certified.
The OXP-specific [executable parity ledger](./oxp-native-tool-parity.md)
tracks the narrower verified OXP implementation and its exceptions.

## Invariant

**A tool is complete only when every supported OpenFork entry point capable of
invoking that class of tool has a real, authorized, semantically equivalent
execution path, or a narrow, reviewed, tested, documented exception.**

The contract applies to new and changed native and lazy tools, Code Mode
discovery/invocation, and relevant built-in capability extensions. Audited
entry points include:

| Entry point | Executable-parity responsibility |
| --- | --- |
| Normal OpenFork chat/worker Sessions | Provider-visible native tool, `@tool` / lazy activation, action schema and actual invocation using the real Session context. |
| Code tool / Code Mode | Search, describe, execute and, where genuinely supported, saved/replayed invocation through the host gateway, without cloning leaf policy into the sandbox. |
| OXP | Externally authorized direct tool, progressive capability broker, or explicit existing-Session supervision/delegation. |
| OFXP / OpenFork Network | Peer-discoverable and remotely invokable capability over verified peer authority; no implicit host credential or Session inheritance. |
| ACP | Editor/agent-client tool invocation routed to the owning native Session or supported adapter, with the same actual tool behavior and permissions. |
| MCP | OpenFork's **outbound** MCP/tool-discovery and invocation gateway, plus separately authorized **inbound** MCP-serving adapters where such an export is explicitly supported. An MCP client/tool registration is **not** automatic permission to re-export it externally. |
| Other supported routes | CLI/TUI (where retained), app/desktop/mobile tool callers, APIs, plugins, worker/swarm, scheduled execution, and future transports wherever the runtime intentionally permits that tool class. |

A product surface that is only a presentation client may invoke tools through
its existing Session gateway instead of advertising a new wire protocol.
A disabled, unimplemented, unsupported, or security-incompatible entry point
must be marked as such; do not invent an endpoint solely for symmetry.
**Never label catalog/registry/coverage-only presence as executable parity.**

## Single-owner design

1. **Inventory at the producer.** Derive native IDs, dynamic registrations,
   action sets, and lazy policy from the real registry/runtime. The V1
   `ToolRegistry` is the production native-builtin inventory; current/Core
   `ToolRegistry` is a separate lifecycle, not an alternate source to silently
   substitute. The shared external semantic mapping currently lives at
   `packages/opencode/src/exchange/tool-coverage.ts`.
2. **Implement once.** Put computation, validation, filesystem/process safety,
   state ownership, and deterministic projection in an authoritative domain
   service. Surface-specific adapters should only translate identities,
   authorization, transport shapes and presentation. Do not implement one
   algorithm per native/OXP/OFXP/ACP/MCP adapter or recursively wrap brokers.
3. **Use real ownership.** Session-owned actions require an existing authorized
   Session (or legitimate worker creation when delegation is the operation).
   Workspace actions require an approved root. Global/account actions need
   explicit independent authority. Never manufacture `Tool.Context`, Session
   IDs, principals, workspace roots, peer identity, or provider credentials.
4. **Enforce at execution.** Discoverability and schema visibility are not
   grants. Authorize each leaf, revalidate where required before side effects
   and egress, respect revocation, cancellation, timeouts, receipts, root
   confinement, redaction, and output bounds. Preserve privilege
   non-escalation between native and external principals.
5. **Preserve progressive discovery.** Permanent native/OXP/OFXP hot catalogs
   stay compact; long-tail tools remain lazy. Listing/description must not
   initialize workspaces, spawn processes or hydrate Sessions without a
   justified owner. Exposing a tool through Code Mode is not permission to
   eagerly expand the provider manifest.
6. **Compare operations, not names.** Verify all meaningful action aliases,
   input/output schemas, result/error shapes, side effects, streaming or job
   lifecycle, replay/idempotency, and permissions. A "same name" listing is
   not sufficient; a narrower external action needs an explicit documented
   boundary, not a claim of full parity.

## Proof and release gate

For each added, removed, or materially changed tool, record a **tool-by-surface
matrix** from the real executable dispatchers, not from hand-authored names:

- native tool ID and actions, lazy/eager visibility, and authoritative owner;
- every applicable entry point with its executable dispatch target and
  principal/Session/root requirements;
- status: `executable`, `not-supported`, `blocked`, or
  `reviewed-exception`; actionable reasons for non-executable cells;
- evidence: focused integration test or dispatch smoke test proving execution,
  denied/unauthorized calls, revocation, lazy discoverability, and negative
  cases; include the actual runtime/build/version being exercised.

**Fail the relevant CI/release gate** when a supported surface silently drops
a new tool/action, maps to a nonexistent handler, downgrades authority,
breaks lazy loading, or has only a catalog/coverage entry without an
executable test. Make exceptions explicit, narrow and reviewed, with a reason,
owner and regression test; review them whenever ownership or authorization
changes. An unimplemented surface cannot be quietly counted as passing.

For OXP, continue running
`bun packages/opencode/script/verify-oxp-native-parity.ts` and maintaining
`docs/architecture/oxp-native-tool-parity.md`. This verifier is **OXP-only
evidence**, not universal ACP/OFXP/MCP certification. Add surface-specific
dispatcher-backed checks as their relevant adapters and harnesses exist.
For OFXP, compare the semantic mapping with the actual peer dispatcher set;
for ACP/native/Code/MCP exercise their actual host invocation route.

## Change checklist

A tool feature is not done until its owner, registry and lazy policy,
surface adapters, permission model, parity evidence, exceptions, tests,
`AGENTS.md` guidance, architecture contract, and source-tree/map entries
have been reviewed together. A new transport inherits this invariant on
day one. Preserve existing dirty/unrelated worktree edits; do not use
broad reset, restore, stash, clean, or mass rewrites to satisfy parity.

## November 7, 2026 — page WebMCP parity entry

| Entry point | Executable path | Status and limitation |
| --- | --- | --- |
| Native V1 Sessions / workers / ACP via Session | `BrowserTool` → `browser_webmcp_list` / `browser_webmcp_call` → `BrowserHostBroker` | Implemented and typed; Session-owned tab, permission ask, host dispatch. ACP inherits Session tools rather than a parallel unguarded WebMCP connection. |
| Desktop Electron embedded browser | `BrowserOperations.webMcp` → MAIN-world CDP with main-frame loader ID | Implemented, dispatcher-backed test; available only when page exposes WebMCP. |
| Chrome extension bridge | authenticated native relay → Chrome MV3 MAIN-world `scripting.executeScript` | Implemented, service-worker integration tests. No debugger attachment/banner; Chrome main-frame document IDs are pinned for calls. Installed extension must reload before live certification. |
| OXP / Code Mode | `OxpBrowser` typed `webmcp_list`/`webmcp_call` capability through existing external principal | Implemented, in-memory broker dispatch and mutation semantics tested; OXP may not claim another principal's Chrome tab. |
| OFXP | `ExchangeBrowser` typed `webmcp_list`/`webmcp_call` and `isMutating` | Implemented, ambiguous-dispatch failure and no-retry classifier tested. Peer transport still requires explicit existing operator authorization. |
| General MCP tool gateway | No independent `mcp://webmcp` server; browser-native registered tools are exposed only via OpenFork's existing authorized browser tools | **Reviewed exception:** no implicit website tool re-export to arbitrary MCP clients, no credential/ownership bypass. |

See `extensions/chrome/INTEGRATION.md`, `packages/desktop/src/main/browser/browser-webmcp.ts`, and `packages/protocol/src/groups/browser.ts`. Source-level tests do not certify an unreloaded installed Chrome extension or sites without experimental `document.modelContext` support.

**WebMCP completion note (November 7):** The extension relay now propagates `dispatched_unconfirmed` on uncertain page-tool invocation and prevents automatic replay of a possibly committed call; Chrome uses `chrome.scripting` MAIN world with an exact main-frame document ID instead of `chrome.debugger` for these two operations. Latest focused test set: 144 passing, 0 failing across Chrome, Desktop, and OXP/OFXP, with Desktop typecheck and extension bundle check passing. No live-reloaded-extension certification. Chrome's separate declarative-form WebMCP API is an explicit out-of-scope experimental path, not silently represented as complete.


## November 13, 2026 — OXP-only batch orchestration disposition

The new direct `openfork_batch` is a compositional **external OXP** transport operation over existing read/find leaf executors, not a V1 native builtin. Its only supported entry point is OXP MCP; existing `read`/`find` continue to execute through their established native/Code/OXP/OFXP/ACP/MCP owners. Exporting the OXP external-principal batch into a genuine native Session, a peer, or a third-party inbound MCP server without independent owner/permission review is a **narrow security/lifecycle exception**, not an implicit parity claim. The OXP MCP call has a real dispatcher-backed test and cannot execute process, Git, writes, external MCP calls, browser automation or AI-worker creation under read-only annotations. See [OXP batch architecture](./oxp-autonomous-batching-2026-11-13.md) and the [OXP-specific parity ledger](./oxp-native-tool-parity.md). Actual deployed-host identity and autonomous agent selection remain independent release gates.

## November 30, 2026 - Goal step action retirement

Goal Mode no longer exposes a second writable task plan. The native `goal`
tool remains objective-only; legacy `claim_step`/`release_step`, step
create/update/amend fields, the HTTP `goal.step` endpoint, and OXP-advertised
step fields/actions are retired. Historical `goal_step` rows, `Goal.Evidence.stepID`,
and `step_updated` audit records remain readable archival data; they are not
executable dispatch, and retired-field payloads are rejected rather than
silently converted into Goal-level evidence. The Session-scoped native Todo
list (`todowrite`) is the only mutable execution plan, with real V1/Core adapter,
HTTP, OXP dispatcher, generated SDK/OpenAPI, and archived-row evidence tests.

## December 5, 2026 — native outbound MCP Code Mode identity

**Action:** one authorized outbound MCP tool invocation from the existing V1
`execute`/Code Mode tool; this is **not a new native or externally exported
tool**. `packages/opencode/src/mcp/index.ts` is the sole native MCP
catalog/transport authority. `src/tool/code-mode.ts` admits the discovered
tool's exact cached definition and passes it to the MCP owner after the
existing supervision, plugin and permission checks. The MCP per-server gate
checks that identity before sending any RPC. Public name or schema equality
alone is never proof that a newer physical server owns the old call.

| Surface / direction | Concrete execution path and authority | Disposition / executable evidence |
| --- | --- | --- |
| Native V1 chat/worker `execute` and confined Code Mode | Existing V1 `ToolRegistry` → `CodeModeTool` → per-child `ctx.ask`/supervision → `MCP.invokeTool(expectedDefinition)` → MCP SDK RPC | **Executable, scoped**: real Code Mode host integration 17/17 and Code Mode tool suite 41/41; old definition rejected before egress, fresh definition accepted |
| Outbound MCP connection / tool revision | `MCP.tools` and `MCP.exactTools` → exact cached definition; `MCP.invokeTool` validates inside per-server gate before dispatch | **Executable, scoped**: lifecycle 55/55 and full MCP 123/123, including replacement, `tools/list_changed`, no tool replay, cancellation and lease tests |
| Dropped-but-authorized outbound MCP server | Previously cached definition → existing gated one-call reconnect and fresh schema equality check; new catalog replaces old after reconnect | **Executable, scoped**: pinned offline definition still executes one permitted call; subsequent stale snapshots may require rediscovery |
| ACP / desktop clients invoking a real native Session | Existing ACP → native V1 Session / `execute` gateway, rather than separate MCP credentials or catalogs | **Shared native path; independent installed/ACP acceptance not claimed** |
| OXP external MCP server and separate transient OXP client pool | Dedicated `oxpCall`/`oxpActivate` and externally granted OXP action authority; neither imports the native cached-definition token nor inherits a Session | **Reviewed separation**: no new import/export route or privileges; OXP's selected parity verifier is a separate release gate, not proof of Code Mode |
| OFXP / peer and direct inbound MCP export | No automatic outbound-tool re-export, no inferred peer credential or Session authority | **Not supported by this action**; explicit future export requires independent principal/root authorization and dispatcher tests |

**Negative boundaries:** Same-name and same-schema transport replacement,
catalog invalidation, and denied permission must never reach an unapproved
remote MCP tool. This patch does not change discovery visibility, model
manifest, Session provenance, durable ledger, grants, OXP/OFXP transport
authority, or independently accepted ACP packaging.

## December 5, 2026 — clipboard V1 security gate (not yet activated)

The [clipboard V1 contract](./2026-12-05-lazy-clipboard-tool-spec.md) and its [source-evidence/action matrix](./2026-12-05-lazy-clipboard-v1-surface-matrix.md) are explicit limits on any clipboard tool implementation. A workspace root, a browser/renderer clipboard gesture, an ACP client, an OXP/OFXP grant or the model itself does **not** identify or authorize the actual Windows desktop clipboard. One lazy native V1 identity, one typed domain owner and one authenticated interactive desktop owner are required; the tool must not be added to the eager catalog or exported as a generic MCP capability.

Tool-call inputs/outputs cross ordinary V1 Session persistence (`session/processor.ts`), so raw `write_text.text` and `read_text` results **must not** enter durable ToolParts, recovery/recall, EventV2, activity, Code traces, ACP progress, errors or plugin hooks. Existing Electron `clipboard.writeText()` cannot satisfy revision-guarded atomic replacement or verified write receipts. Until those independent custody, approval, Windows adapter and dispatcher proofs pass, deny or omit clipboard execution on every unsupported surface. A catalog/checklist success alone does not authorize or certify clipboard.
