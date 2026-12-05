# Docker lazy capability

Status: source-level read-only foundation, single-container lifecycle preview, and internal durable lifecycle receipt owner; native/OXP/OFXP fixture-backed parity and a read-only local daemon smoke test have passed. Apply remains unavailable. Installed-runtime and full live action acceptance remain release gates.

## Why

Agents frequently spend unnecessary turns reconstructing container inventory, Compose identity, health and logs through shell commands. The native lazy Docker capability centralizes bounded observations without presenting a generic daemon command interface. It is not a Docker deployment agent.

## Discovery and execution

- Native: `tool({action:"describe",tool:"docker"})`, followed by the returned contract and arguments. Explicit @docker mentions may preseed the same contract.
- Native Code: search for Docker, describe `native:docker`, then use the exact descriptor in Code's call interface. Native session permissions are unchanged.
- OXP: describe/call the brokered `docker` capability under an explicit approved root. OXP Code uses the returned ref `docker`; inherited rootID does not grant access. Both read and process grants are necessary.
- OFXP: the peer catalog exposes Docker only with both read and process grants. Peer Code calls the same peer dispatcher; the target root and grant revision are revalidated.
- Docker remains lazy; adding it does not add a permanent direct MCP tool.

The owner is `packages/opencode/src/docker/typed.ts`. The shared injectable exact-argv runner is `src/docker/process.ts`, with host-local scope and child environment helpers. Surface adapters do not manufacture Session identities. No process executes during discovery.

### Structured observations for Code

Every Code route returns the same domain value (bounded text in `output`
plus the source-owned metadata); external authority receipts are separate.
Discover, overview, containers, inspect, topology and diagnose include
`observations: {version:1, kind, rows, observed, truncated}`.
Project rows include the name, status and config-file count. Container rows
include the verified full immutable ID, name, service, state, running/health,
exit/restart counts, and bounded ports/dependencies with explicit truncation.
The row projection has a 24 KiB serialized-row budget; result text has a
64 KiB byte budget. These are independent of scan completeness. Never infer
absence from omitted/truncated rows or treat unknown health as healthy.
The projection omits raw inspect payloads, environment, ownership labels
and host mount-source paths. Logs remain bounded best-effort-redacted text.
Use the exact schema returned by Code.describe, then access e.g.
`(await call("native:docker", {action:"containers", project:"app"})).observations.rows`;
external Code uses the ref returned by its own search (currently `docker`).

## Read-only contract

| Action | Intended observation |
| --- | --- |
| status | Context and daemon/Compose reachability, scoped project count |
| discover | Owned Compose project inventory |
| overview | Project service/container state and published ports |
| containers | Owned containers, optionally filtered by service |
| inspect | Selected factual fields for an owned container |
| logs | Bounded trailing logs for an owned container; redaction is best-effort |
| topology | Observed container/network/port relationships and available dependency evidence |
| diagnose | Bounded factual findings and explicit coverage, not a root-cause verdict |
| plan | Read-only start/stop/restart preview for one existing, ownership-verified full container ID |

Workdir is relative to the authorized root. Absolute, drive-relative, UNC and parent-traversal workdirs are rejected. An explicit project is needed when project selection is ambiguous. Contexts must resolve to a supported local socket/pipe, and daemon commands pin that verified endpoint. Ambient Docker destination overrides are rejected; other sensitive environment selectors are stripped. Scope verification requires canonical Compose ownership evidence, not merely matching project/container names. Full immutable IDs are required for container operations. The CLI is resolved from absolute host PATH entries, never an implicit current-directory or application-bin search. The host's configured PATH, Docker configuration and daemon remain trusted inputs. Returned logs and metadata are untrusted data; no guarantee is made that arbitrary application log text contains no secrets or host paths.

Configuration rendering and validation/diff are deferred because Compose configuration may read external files or resolve remote references. Lifecycle execution, builds, deploy/verify, exec, cleanup, image/volume mutations, arbitrary arguments and remote contexts are not part of the current schema. File edits remain owned by existing file tools. Shell routing is advisory, not an authority escalation or an execution receipt.

## Lifecycle preview and execution boundary

`plan` requires an explicit scoped Compose project, a full immutable container
ID, and an operation (`start`, `stop`, `restart`). It pins the local endpoint,
observes the daemon ID before and after exact-target inspection, and validates
the container's canonical Compose file/directory evidence. It requires stable
running/created/exited state, explicit lifecycle timestamps and flags, and a
restart count. It refuses truncated, ambiguous, foreign or unstable evidence.
Starting an already running container or stopping a stopped container is
reported as a no-op; restarting a stopped container requires a different plan.
Only observation commands run.

`metadata.plan` version 1 contains the proposed operation, target identity,
observed state, desired running state, disposition and deterministic SHA-256
observation fingerprint. The fingerprint binds the daemon ID and pinned
endpoint, canonical root/workdir and Compose file paths, container ID/service,
operation and observed lifecycle state. It is **not** a secret, signature,
durable plan receipt, authorization, expiration guarantee or proof that the
target remained unchanged. It does not cover arbitrary mutable mount contents,
the Compose configuration's transitive dependencies or other daemon clients.
The result always declares `approvalGranted:false` and
`executionAvailable:false`.

An apply action must remain absent until these execution gates are implemented:

1. One host-owned execution/receipt boundary shared by native, OXP and OFXP;
   never repurpose a peer's identity or fabricate a Session. A fresh exact
   target approval must cover operation, root, daemon and full ID. A digest
   supplied by a model cannot grant authority. Require write and process
   authority separately from read; native approval must identify the actual
   proposed change rather than rely on a broad read permission.
2. Re-observe the exact plan under the current authorization, compare the
   fingerprint, fail closed on drift, and revalidate immediately before
   execution. Serialize conflicting operations on the same container; neither
   a filesystem snapshot nor a daemon ID is a transaction lock on Docker.
3. Persist a non-replay receipt before the mutation boundary. All surfaces must
   use the shared Core Docker receipt owner described below; OFXP additionally
   preserves its existing peer invocation `claimStart` contract (not a
   nonexclusive prepare call). Code calls must use those same owning
   dispatchers and classify mutation truthfully.
4. Execute only the exact approved operation against the pinned full ID. A
   failed, cancelled, timed-out or disconnected request after the mutation
   boundary is potentially ambiguous. Do not retry it automatically; retain
   the durable receipt, reconcile fresh observations, and distinguish observed
   final state from evidence of causality. An unreadable or revoked result
   does not make a performed mutation disappear.
5. Test stale approval, concurrent replay, grant/target changes, lost receipts,
   cancellation at each boundary, and all supported invocation paths with
   fixtures. Real state-changing acceptance needs a dedicated authorized
   disposable project. Builds/recreation/config rendering are separate
   containment problems, not implicit extensions of a lifecycle plan.

### Durable lifecycle admission (internal, not wired to apply)

Core owns `packages/core/src/docker/lifecycle-receipt.ts` and the
`docker_lifecycle_receipt` table. The generated forward migration and
fresh-schema snapshot create a physical partial unique index on the target
digest for `started` and `ambiguous` states. This reservation binds the
observed daemon identity and full container ID, independent of endpoint
alias, root, invocation surface and operation. It arbitrates independent
database writers, not just calls within one process.

The future operator-approval owner supplies an opaque approval ID, a digest
binding the real principal and its authorization, the host-observed target
digest, the preview fingerprint, operation, and bounded approval times.
The receipt service does not issue approvals, infer them from tool
arguments or validate current grants. No raw path, daemon ID, command output
or credential is stored. The caller must still re-observe the target and
check current authorization/expiry immediately before any dispatch.

Claim uses an IMMEDIATE transaction and returns fresh permission to enter
the execution boundary only after the transaction commits. Repeated
identical claims return the existing receipt with `fresh:false`, even
after settlement; a conflicting immutable binding or active target fails
closed. Only the original fresh claimant receives an opaque settlement
key; only its digest is persisted. That key must never enter a tool
result, trace or transport. The receipt owner never itself runs Docker.

The claimant can record `verified`, `not_dispatched`, or `ambiguous`
with a digest of runtime evidence; repeated exact settlements are
idempotent. `not_dispatched` is legal only when the eventual execution
owner knows dispatch was never attempted, not when Docker returns an
error or a process result is lost. A process crash, lost acknowledgment
or ambiguous settlement keeps the target reserved. There is intentionally
no timed release, automatic retry, deletion or generic unlock API.
Operator-authorized reconciliation and a safe retention design for
terminal receipts remain future work; the existing time-bounded OFXP
receipt retention cannot be substituted for the Docker lock.

Disposable-database tests cover concurrent identical claims, independent
principals and connections, immutable binding substitutions, expiry,
settlement-key checks, terminal evidence conflicts, non-dispatch release,
failed storage, schema upgrade, and persisted started/ambiguous locks
after reopening the database. No installed database has been migrated
by these tests.

## Acceptance and remaining gates

Fixture-backed source tests exercise all nine actions in the native registry/lazy broker and native Code, OXP broker and Code, OFXP peer dispatcher and Code (54 action/route combinations). The shared process service is replaced by a simulated runner with a real temporary Compose ownership witness; authorization and invocation paths remain real. External tests revoke permissions both between daemon commands and immediately before result delivery, including the Code route. Exact action parity, generated native/OXP documentation and the fixed transport manifest have independent checks. Unauthorized plans are rejected without a subprocess and unsupported apply requests cannot execute through Code.

Additional executor fault tests cover malformed identity, truncated inventory,
duplicate project evidence, failed CLI diagnostics, daemon unavailability,
pre-cancellation, secret-shaped redaction and large result budgets. All three
Code dispatchers also execute a program that accesses the structured container
ID and health fields directly.

Opt-in host smoke: from `packages/opencode`, run
`bun script/verify-docker-readonly-host.ts <approved-workspace>`.
It executes only scoped status through the real source process layer, outputs
selected status scalars, and does not mutate Docker. On the development Windows
host the probe observed Docker client/server 29.9.3, Compose v5.7.1 and a
reachable named-pipe daemon; zero projects attributable to the repository
and incomplete inventory coverage. This is not installed-runtime certification.

Remaining gates: full live scoped-action acceptance, ACP/MCP provider
acceptance, installer availability, remote peer TLS deployment, operator
approval and reconciliation, receipt integration into an authorized
executor, stale-plan and cancellation gates, and mutating-operation parity. Keep
coverage truthful; arbitrary application log text is never guaranteed
secret-free.

The authoritative universal parity policy is [tool-surface-parity.md](./tool-surface-parity.md); the generated mapping is [oxp-native-tool-parity.md](./oxp-native-tool-parity.md).
