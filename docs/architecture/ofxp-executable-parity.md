# OFXP executable plane parity

This ledger records what a paired OFXP runtime actually dispatches and what is
still only specified by the OpenFork Network plans. It is maintained from the
server dispatcher and outbound client, not from grants, catalogs, or the plan's
target model.

## OXP single-entry route

ChatGPT reaches the OpenFork host through its configured OXP connection. The
OXP `ofxp` tool uses that host's OFXP client to address an explicitly trusted
peer. The remote host authenticates the OFXP peer certificate and independently
checks its peer grant, approved roots, exact capability contract, and current
grant revision. The OXP connector is carried as an external invocation
principal; it is never converted into a fabricated Session ID. Pairing
establishes peer identity only. It does not grant OXP local OFXP management,
remote roots, or remote capabilities.

## Executable application surface

| Plane / operation | Remote dispatcher target | Authority enforced at target | OXP route | Status |
| --- | --- | --- | --- | --- |
| Peer roots | `root.list` | Paired peer access | `ofxp(action=roots)` | Executable |
| Capability discovery | `capability.list` | Per-capability grant visibility | `ofxp(action=list)` | Executable |
| Capability contract | `capability.describe` | Per-capability grant visibility | `ofxp(action=describe)` | Executable |
| Capability invocation | `capability.call` | Capability-specific grant; plane must match capability; operation-specific root and leaf checks | `ofxp(action=call)` | Executable |
| Mutation reconciliation | `receipt.get` | Paired peer access and receipt ownership | `ofxp(action=receipt)` | Executable |
| Augmentation capabilities | `OfxpCapability.EXECUTABLE_CAPABILITY_IDS` in `src/ofxp/capability.ts` | Read/write/Git/process/integration/browser/etc. grant plus applicable root/leaf checks | Same `list → describe → call` route | Executable per capability; see dispatcher-backed OFXP tests |
| `session.list` | `OfxpSessionSupervision.execute` | `sessionSupervision=approved-roots`; bounded scan; each returned directory must map into a verified root; revalidation before egress | Same `list → describe → call` route; `session.*` selects supervision plane | Executable |
| `session.get` | `OfxpSessionSupervision.execute` | Existing durable Session row must map into a verified root; otherwise not found | Same route | Executable |
| `session.selection` | `OfxpSessionSupervision.execute` + `SessionInspection` projection | Same Session/root grant; returns only selected agent and credential-free provider/model/variant metadata; revalidates before egress | Same route | Executable |
| `session.messages` | `OfxpSessionSupervision.execute` + `SessionInspection.messages` | Same Session/root admission; bounded page and bounded message text | Same route | Executable |
| `session.children` | `OfxpSessionSupervision.execute` + `SessionInspection.children` | Parent and every returned child must map into a verified root | Same route | Executable |
| `session.search` | `OfxpSessionSearch.execute` + `ExchangeSessionSearch` | Separate Session-supervision grant; root filter before recall ranking; revalidation before egress | Same route | Executable |
| `session.context` | `OfxpSessionSupervision.execute` + `SessionContextView` | Same Session/root admission; session-scoped usage fields only (settled-usage telemetry stays host-side per the usage disposition); revalidation before egress | Same route | Executable |
| `session.recall` | `OfxpSessionSupervision.execute` + `SessionInspection.recall` | Same Session/root admission; fidelity-labeled hits with deterministic cursors; retained-refinement via the production compaction selector | Same route | Executable |
| `session.read` | `OfxpSessionSupervision.execute` + `SessionInspection.read` | Same Session/root admission; bounded original-source read (32 KiB cap) with explicit fidelity/unavailable reasons; no tool inputs or reasoning | Same route | Executable |
| `request.list` | `OfxpRequestSupervision.execute` + native Permission/Question services | Separate `requestSupervision` and `sessionSupervision=approved-roots` grants; one verified root; existing target Session; bounded sanitized output | Same route; `request.*` selects supervision plane | Executable |
| `request.permission.reply` | `OfxpRequestSupervision.execute` + native Permission service | Same request and Session grants; request must still belong to target Session; `external_directory` can only be rejected; authority revalidated before settlement | Same route | Executable |
| `request.question.answer` / `request.question.reject` | `OfxpRequestSupervision.execute` + native Question service | Same request and Session grants; request must still belong to target Session; authority revalidated before settlement | Same route | Executable |
| `session.pause` / `session.resume` / `session.abort` / `session.archive` / `session.unarchive` | `OfxpSessionControl.execute` + native `OxpSessionControl` / V1 Session owner | Existing target Session under one approved root; peer/session grant revalidated at native commit boundary; durable receipt for non-idempotent control | Same route | Executable |
| `session.steer` / `session.send` / `session.turn` | `OfxpSessionControl.execute` + native `OxpSessionControl` / V1 prompt owner | Existing target Session under one approved root; separate deny-by-default `sessionControl` grant; peer/root revalidated at prompt commit; durable receipt | Same route; source OXP connector remains external | Executable |
| `session.select` | `OfxpSessionControl.execute` + native `OxpSessionControl.setSelection` / V1 provider/model owner | Existing target Session under one approved root; separate deny-by-default `sessionControl` grant; target resolves provider/account/model; durable receipt at native switch guard | Same route; source OXP connector remains external | Executable |
| `session.todo.get` | `OfxpSessionControl.execute` + native V1 `Todo.Service` through `OxpSessionControl.todoGet` | Existing target Session under one approved root; Session-supervision grant; revalidate before egress; result envelope bound | Same route; source OXP connector remains external | Executable |
| `session.todo.set` | `OfxpSessionControl.execute` + native V1 `Todo.Service` through `OxpSessionControl.todoSet` | Existing target Session under one approved root; separate deny-by-default `sessionControl` grant; bounded input; durable receipt at native update guard | Same route; source OXP connector remains external | Executable |
| `session.delete` | `OfxpSessionControl.execute` + native V1 Session lifecycle owner | Separate `sessionControl` grant; bounded complete descendant preflight; every child must resolve under the same approved root; preflight repeats at the native commit guard; durable receipt | Same route; source OXP connector remains external | Executable |
| `session.goal.status` | `OfxpSessionControl.execute` + native `GoalAgent.status` through `OxpSessionControl.goal` | Existing target Session under one approved root; Session-supervision grant; current focused Goal only | Same route; source OXP connector remains external | Executable |
| `session.background_subagents` | `OfxpSessionControl.execute` + native `BackgroundJob.Service` promotion through `OxpSessionControl.backgroundSubagents` | Existing target Session under one approved root; separate `sessionControl` grant; native owner identifies matching live subagent jobs and fences each promotion; one durable receipt across the operation | Same route; source OXP connector remains external | Executable |
| `session.checkpoint` | `OfxpSessionControl.execute` + native `CheckpointTool` through `OxpSessionControl.checkpoint` | Existing target Session under one approved root; Session-supervision grant; `from` is forced to that Session and `across` to `session`; bounded output; restore omitted | Same route; source OXP connector remains external | Executable for bounded reads |
| Session checkpoint restore | No OFXP target dispatcher | Current restore can mutate worktree paths beyond the selected OFXP root; no root-scoped restore preflight is implemented | No remote route | Reviewed security boundary; restore is rejected by schema |
| Goal mutations (`progress`, evidence, block, step claims, verification) | No OFXP target dispatcher | Native Goal writes currently attribute actor as local `agent`; verification belongs to the independent auditor; create/update require trusted originating human-turn provenance | No remote route | Reviewed attribution/authority boundary; read-only status is executable |
| Peer messaging | No OFXP message store, delivery owner, or dispatcher | The `messaging` grant field does not itself execute an operation. There is no durable peer-message identity/deduplication owner, Session admission provenance, or visible queue/wake policy to authorize and revalidate. | No remote route; settings show the plane as unavailable and do not offer a grant toggle or preset | Explicit lifecycle boundary: no message action is advertised or executed until durable message identity, delivery, deduplication, provenance, and wake policy have an owning implementation |
| Durable worker delegation | No OFXP worker dispatcher | The `delegation` grant field does not itself execute an operation. Existing OXP workers are connector-owned; reusing them for OFXP would conflate principals and would not establish peer/root-scoped worker ownership, continuation, cancellation, and result lifecycle. | No remote route; settings show the plane as unavailable and do not offer a grant toggle or preset | Explicit authority/lifecycle boundary: OXP connector workers are not remote OFXP workers; delegation remains unavailable until the native worker owner accepts a distinct peer principal and enforces peer/root grants through durable start and continuation boundaries |
| Nested delegation | No dispatcher; denied by absence | `nestedDelegation` defaults false and has no reachable worker action to authorize | No remote route; settings show the plane as unavailable | Default deny remains; no transitive peer authority is created |

The capability list is generated from `DEFINITIONS`, but only IDs with a real
branch in `OfxpCapability.dispatch` count as executable. A grant field or
planned capability name does not change this table. Client plane selection is
centralized by capability namespace (`session.*` and `request.*` supervision,
`message.*` messaging, `worker.*` delegation, otherwise augmentation); the
server independently rejects a plane/capability mismatch.

## Evidence and negative invariants

- `test/oxp/ofxp-gateway.test.ts` composes OXP `list/describe/call`, the actual
  OFXP client, authenticated TLS transport, and remote capability dispatcher.
  It exercises augmentation read and remote Session list/get/messages/children/search,
  checks external OXP provenance and supervision plane, denies a Session
  with a mismatched plane, hides a Session outside the approved root, and
  verifies a supervision-grant downgrade blocks all Session-read calls. It
  also proves request capabilities stay hidden without the independent request
  grant, appear when granted, preserve the OXP connector principal, and hide a
  request target outside the approved root. It also discovers Session lifecycle
  controls through the gateway and denies an out-of-root control target before
  entering the native runtime.
- `test/ofxp/request-supervision.test.ts` exercises the real request adapter's
  approved-root admission, virtual location, target runtime selection,
  unrelated-Session denial, grant-revision revocation fence, native Permission
  settlement path, and external OFXP actor attribution. The native
  Permission/Question service remains the settlement owner.
- The same adapter test exercises native Session lifecycle-owner routing,
  `ofxp.supervisor` provenance, one receipt start across repeated commit guards,
  and grant revocation between receipt admission and the native side effect.
- The Session control adapter test verifies the adapter calls the existing
  native Session control port with `ofxp.supervisor` attribution, claims one
  receipt at its commit guard, maps a cancelled `turn` waiter to ambiguous
  commit, and denies calls after the separate `sessionControl` grant is
  revoked. The OXP-to-OFXP gateway test traverses authenticated TLS and the
  real remote dispatcher, reaches an injected Session-control port for a valid
  prompt, verifies committed receipt replay does not execute twice, and denies
  an out-of-root prompt before entering that port. The production native V1
  Session control implementation is exercised separately by
  `test/oxp/session-control-v1.test.ts`.
- The same real OXP-to-OFXP gateway test describes and invokes `session.select`
  through authenticated TLS and the remote dispatcher; the target control port
  receives only the requested model selection and external OFXP actor reference,
  and the response includes its committed durable receipt.
- The authenticated OXP-to-OFXP gateway test reads and updates the target
  Session's todos through its native todo service. Todo reads require Session
  supervision; updates additionally require `sessionControl`, use bounded
  schemas, claim a durable receipt at the native update guard, and replay a
  committed invocation without applying the update twice.
- The authenticated gateway test invokes bounded checkpoint reads through the
  target Session's native checkpoint tool and asserts the adapter pins both
  `from` and `across` to the selected Session. `restore` is rejected by the
  schema because native restore is worktree-scoped and has no approved-root
  write preflight.
- The authenticated gateway test proves recursive deletion is hidden without
  `sessionControl`, a Session tree with an out-of-root child is rejected before
  entering the native control owner, and an in-root leaf delete reaches that
  owner with a committed receipt.
- The gateway test reads Goal status only through the native Session control
  port. Goal mutations remain unavailable because the current Goal event owner
  would attribute an external peer mutation as a local agent action, and the
  independent verifier's terminal action cannot be delegated to a peer.
- The authenticated gateway test promotes already-running target-session
  subagent jobs through the native control owner under `sessionControl`; it
  verifies the returned promotion count and committed receipt.
- `test/oxp/ofxp-gateway.test.ts` verifies that the authenticated target advertises
  `Hello.features.messaging=false` and `Hello.features.delegation=false`, and
  that its live capability catalog contains no `message.*` or `worker.*` action.
  The OFXP settings architecture test verifies these unavailable planes have no
  enabled grant toggles or messaging/collaboration presets. Their grant fields
  remain schema compatibility fields only; neither toggling nor setting one
  makes an undispatched capability executable.
- Permission/Question mutations claim a durable invocation receipt directly
  before native settlement. Same-ID committed retries return the receipt
  without duplicate settlement; cancellation before that boundary settles as
  cancelled, while cancellation after it remains started/ambiguous for explicit
  reconciliation. Grant and root authority are checked before replay responses
  and again around the native settlement boundary.
- `test/ofxp/session-search.test.ts` proves search filtering precedes ranking,
  virtual path projection, grant-revision fencing, and denial when no
  approved supervision root exists.
- `OfxpSessionSupervision.execute` rechecks all admitted root grants and root
  identities after reading and before returning data. Listing is capped at
  1,000 scanned rows and 40 returned rows; child lists are capped at 40, and
  message reads at 10 rows with the Core `SessionInspection` text bound. These
  paths do not hydrate an unbounded transcript. List continuation uses a
  short-lived bounded server-side cursor bound to the peer, grant revision, and
  query scope. It never reveals the ID/time of a scanned, hidden row, and scan
  counts stay internal.
- Historical Session FTS uses the database's dedicated scan lease where
  available, keeping analytical recall off the primary writer and the
  latency-sensitive Session reader.
- All capability outputs pass through the OFXP 128 KiB result-envelope bound;
  oversized outputs become an explicit truncation summary rather than an
  invalid wire response.
- `Hello.features.supervision` is true because the target runtime dispatches
  Session read supervision. Messaging and delegation remain false.

## Remaining implementation work

Implement remote Session actions only through the owning Session runtime and
independently revalidated supervision/action grants. Build peer messaging
with durable identity/correlation and explicit wake policy. Build remote worker
delegation with durable worker ownership, result/cancel lifecycle, receipts, and
no transitive authority by default. Each addition needs a real remote dispatcher
test reached through the OXP gateway, negative grant/revocation tests, and an
updated row in this ledger and the plan at
[`ofxp-network-exchange.md`](../plans/ofxp-network-exchange.md).
