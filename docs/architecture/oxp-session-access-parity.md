# OXP native Session visibility parity — 2026-10-21 (cross-runtime update 2026-10-26)

## Incident and reproduced counterexample

A user-visible OpenFork freeze-dryer firmware research Session,
`ses_ea48f5469ffeIsALV669AIYaza`, existed in the currently running host's
native `openfork-dev-fresh.db` Session table, with directory
`W:/Dev/freezedryer-firmwares`. OXP's existing `sessionSupervision =
"approved-roots"` grant was enabled, but the current approved-root catalog did
not include that directory. Therefore native OpenFork displayed the Session
while `openfork_session get/search/list` could not address it.

The root cause was **authority conflation**: Session control was authorized
through `SessionRow.directory` as an approved filesystem path. The frontend's
automatic project-root synchronization cannot recover an unselected, global,
detached, or otherwise historical Session directory.

This is distinct from earlier OXP session incidents:

- Project-root synchronization and path-namespace mismatches (especially
  local Windows vs WSL/SSH/remote paths) made discoverability depend on a
  renderer-owned project list.
- Separate session-control/host-owned delegated-worker ownership used the
  wrong continuation/control surface; an actual worker has to be continued
  through its owning worker contract, not a synthetic native Session turn.
- Runtime generation and stale sidecar/transport schemas produced situations
  where current source code was correct but the connected host still served an
  older capability contract.
- An external parent tool epoch or tunnel outage can prevent tool delivery even
  when a native Session is healthy; this is a transport/liveness issue, not
  evidence the Session is absent.

None of these permits fabrication of Session IDs, implicit ChatGPT-native
Session ownership, borrowed provider credentials, or expanding arbitrary
filesystem access.

## Implemented authority contract

`Grant.sessionSupervision` now accepts:

| Mode | Native Session access | Filesystem tool access |
| --- | --- | --- |
| `none` | No Session supervision | Unchanged independent grants |
| `approved-roots` | Existing Sessions whose native directory resolves inside approved OXP roots | Unchanged approved-root requirements |
| `all-native` | Every existing Session in the **same native runtime's authoritative Session database**, including global/detached/outside-project-root Sessions | **Still** requires independently granted root-scoped read/write/process/git/etc. |

`all-native` is explicitly selected in OpenFork Settings → OXP → Agent
Support → Session access, after enabling Session supervision. Existing
`approved-roots` settings remain unchanged; enabling supervision from off
starts in the restricted scope. The `all-native` grant is not inferred from
`read`, `code`, `process`, project-list visibility, an OXP connection, or
the presence of a Session ID.

- `OxpSupervision.authorizeRow` resolves the *real durable Session row*.
  For `all-native` with no explicit root filter, admission is Session-class,
  without invented `rootID`, approved filesystem path, or workspace.
- Explicit `rootID` filters continue to enforce root containment, even in
  all-native mode.
- `OxpSession` list/get/messages/children/search use the same native durable
  reader and real Session identifiers. Search drops the directory-prefix
  predicate **only** for explicitly granted all-native scope; a root-scoped
  search still applies authorization **before** candidate ranking.
- Broad Session location metadata is labeled
  `{scope:"native-session",path:<native-directory>}` rather than claiming a
  phantom approved root. The path is authorized *Session metadata only*;
  consumers must not reinterpret it as authority to invoke file/process tools.
- Supervision, mutation, egress, and native runtime commit guards keep
  independent authorization/revalidation. Reducing the grant back to
  approved-roots or none revokes broad admission.
- Request supervision remains a separately enabled authority; it does not
  become enabled merely through Session visibility.
- The OXP `ofxp` capability can use the connected host's OFXP runtime to reach
  explicitly trusted peers. Its `roots`, `list`, `describe`, `call`, and
  `receipt` actions are a cross-runtime capability path: the peer identity and
  OXP connector principal are preserved, and the remote host independently
  checks its peer grant, approved root, capability contract, and revocation
  state. The OXP connector needs its `integrations` grant to use this path;
  OFXP pairing/host setup uses the separate default-off `ofxpManagement`
  grant. Pairing alone grants no roots or capabilities.
- OFXP now exposes `session.list`, `session.get`, `session.messages`,
  `session.children`, and bounded historical `session.search` as supervision-
  plane capabilities. They are discoverable only with the peer's separate
  `sessionSupervision = "approved-roots"` grant, apply approved-root filters
  before listing/ranking, bound Session result pages, and revalidate peer/root
  authority before egress. OXP
  calls them through the same lazy `list → describe → call` path while
  preserving the OXP connector as external provenance; it does not fabricate a
  source Session.
- OFXP also exposes bounded `request.list`, Permission reply, and Question
  answer/reject supervision on that path. Each request is tied to an existing
  Session beneath the selected peer-approved root and requires both the
  `sessionSupervision` and `requestSupervision` grants. The remote native
  Permission/Question services settle requests after grant/root revalidation;
  `external_directory` requests can only be rejected.
- OFXP exposes `session.selection` as a bounded Session-supervision read of the
  selected agent and credential-free provider/model/variant projection. Model
  account credentials and route authority remain on the remote owner.
- OFXP exposes `session.pause`, `session.resume`, `session.abort`,
  `session.archive`, and `session.unarchive` through the target's native
  `OxpSessionControl` owner. Calls require the existing Session beneath the
  selected root, carry `ofxp.supervisor` attribution where the owner emits
  turn provenance, and use grant-revalidated commit guards and durable
  invocation receipts.
- OFXP exposes `session.steer`, `session.send`, and `session.turn` through the
  same native Session control owner. These prompt actions additionally require
  a separate default-off `sessionControl` grant; admission uses durable
  receipts and preserves `ofxp.supervisor` provenance. OXP reaches them through
  the existing lazy peer capability route and retains its connector principal.
- OFXP exposes `session.select` under the same default-off `sessionControl`
  grant. The target resolves the provider/account/model using its native owner;
  OXP cannot name a provider credential or fabricate a Session.
- OFXP exposes `session.todo.get` with the separate Session-supervision grant
  and `session.todo.set` with the additional default-off `sessionControl`
  grant. Both route through the target's native V1 Todo service; updates are
  bounded and receipt-backed, and committed retries do not apply twice.
- OFXP exposes bounded `session.checkpoint` reads through the target Session's
  native checkpoint tool. The adapter forces both checkpoint `from` and
  `across` to the selected Session. It rejects restore because the native
  restore implementation can mutate worktree paths outside the selected OFXP
  root; no root-scoped restore preflight exists.
- OFXP exposes recursive `session.delete` only with the additional default-off
  `sessionControl` grant. It performs a bounded complete descendant walk before
  entering native lifecycle control and repeats the walk at the commit guard;
  any child outside the approved root rejects the whole operation.
- OFXP exposes `session.goal.status` through the target's native Goal owner.
  Goal writes remain unavailable until the durable Goal event records external
  peer attribution; verifier completion remains owned by the independent local
  auditor. Create/update also require trusted current human-turn provenance.
  The local OXP `openfork_session.goal` adapter additionally accepts explicit
  `resume` only for a blocked focused Goal and requires `expectedRevision`.
  It revalidates the existing target-Session supervision grant, commits through
  Core's Goal transition CAS, records `oxp.supervisor`/`ofxp.supervisor` actor
  attribution in the durable audit, and wakes the worker as a host-owned
  synthetic turn. This does not manufacture human provenance or broaden the
  persisted Goal objective/constraints. OXP resume is not evidence that OFXP's
  remote `session.goal` capability exposes this action.
- OFXP exposes `session.background_subagents` under `sessionControl`. It only
  promotes live subagent jobs already owned by the target Session, using the
  native background-job owner and one durable invocation receipt.
- This does **not** federate the remote host's native Session database into
  local `openfork_session`. That tool still addresses only the host serving
  OXP. Remote Session inventory, bounded reads, request supervision, and the
  listed Session controls are available through the OXP `ofxp` broker.
- The grant schema retains `messaging`, `delegation`, and `nestedDelegation`
  fields, but OFXP advertises neither message nor worker execution. Settings
  show these planes as unavailable and offer no grant toggles or messaging /
  collaboration presets. Messaging has no durable peer-message/delivery owner,
  deduplication, conversational Session provenance, or explicit wake policy.
  Worker delegation has no peer/root-owned durable worker identity and grant
  checks at start, continuation, cancellation, and result boundaries; OXP
  connector workers cannot stand in for peer-owned workers. The authenticated
  gateway test checks that both Hello features are false and no `message.*` or
  `worker.*` capability is discoverable. The fields are compatibility data,
  not executable authority.
- Local `openfork_session list` exposes `cursor` and `nextCursor` for
  deterministic native Session-record pagination. Its cursor represents the
  last **consumed** Session row (updatedAt + id), not a fetched page tail, so
  skipped results or a partially consumed 100-row page cannot silently lose
  later candidates. The cursor is an ordering token, **not** an authorization
  token; each continued page reauthorizes every returned Session. OFXP remote
  Session list uses a separate opaque server-side cursor so hidden row IDs and
  timestamps never cross the peer boundary.

## Verification gates

- Native Session regression: outside-root get/search/list/send, explicit root
  denial, downgrade revocation, native Session path projection.
- Large-inventory pagination fixture: 133 distinct Sessions across 80-result
  pages, with no skipped/duplicated IDs; invalid cursor rejected.
- Authority regression: a rootless Session grant is **not** a filesystem
  `read` grant and is revoked by a supervision-scope downgrade.
- Desktop sidecar validator, Electron-main trusted IPC, app control typings,
  and generated MCP manifest carry `all-native` without widening existing
  `approved-roots` configs.
- Repository parity verifier and all affected TypeScript package typechecks.

These gates prove the **modified source and local fixture behavior**, not that
an already-running OXP sidecar was reloaded. Verify the new generated MCP schema
fingerprint against the restarted host before claiming a live ChatGPT-to-Session
success.

## Remaining cross-runtime Session federation frontier

The exact supported scope of `openfork_session` is **the native Session
database of the host serving this OXP connection**. Remote Session
list/get/messages/children/search are available through `openfork_ofxp`; they do
not make remote Sessions addressable through `openfork_session`, nor do they
implement remote controls, request supervision, or worker lifecycle.
`all-native` must not claim remote Sessions until there is an explicit,
identity-preserving multi-runtime Session federation.

To reach Session visibility/control parity across connected runtimes, build:

1. An authoritative native Session-source registry: stable runtime/host
   identity, database generation, SessionID, durable owner and actual
   capabilities; no directory heuristics or synthetic Session rows.
2. A source selection/routing layer for direct ID lookups, search, and
   pagination, with an unambiguous tuple `(runtimeID, sessionID)`. Discovery
   must distinguish *unknown ID*, *authorized-but-source-offline*,
   *authorization denied*, and *wrong native owner* without leaking
   unauthorized Session existence.
3. Each source's separately configured OXP/OFXP/remote grants, source-local
   native-session authorization, liveness/heartbeat, and audit receipts.
   Controlling a Session routes to its owner; no cross-instance SQLite
   mutation and no cross-host principal inheritance.
4. A live acceptance test comparing a bounded authoritative native UI inventory
   with the OXP enumerator under the same source/scope, including archives,
   global Sessions, project switches, sidecar restarts, stale transport schemas,
   revocation, blocked workers, and transport disconnect/reconnect.

Do not claim this future Session federation is implemented by either the
local-host `all-native` change or the existing OFXP capability-call path.

## Release/activation

1. Build/restart the owning OpenFork desktop and sidecar so the generated MCP
   manifest and runtime code agree. OXP's currently running connector can
   retain stale schema until host replacement.
2. Enable Session supervision and select **All native sessions** in the OXP
   settings. Leave filesystem read/write/process root grants independent.
3. Reconnect OXP and verify the target via `openfork_session get` and
   `search` using the original Session ID/title.
4. Execute an explicitly requested `steer` or `send`, verify the real
   target Session's resulting message/provenance, and inspect the native
   pending-job/blocked-request state rather than inferring from timestamps.
