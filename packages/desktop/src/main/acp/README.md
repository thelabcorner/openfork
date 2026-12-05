# ACP stdio connection seam (DR11, §22)

The Electron-main host seam for talking to a local OpenFork ACP agent over
stdio. It replaces the retired proprietary host-channel experiment
(`8ef32e29a3`, retained in donor Git history for audit only). That rejected
channel is deliberately absent from the merged product tree.

## What this is, and what it deliberately is not

This is a **transport pipe**, not an ACP implementation.

- `acp-stdio-codec.ts` — bounded ndjson framing, JSON-RPC envelope validation,
  byte budgets, authority redaction. Pure; no Electron, no ACP SDK import.
- `acp-connection.ts` — connection-generation fencing, request discipline
  (explicit timeouts, published in-flight cap, result budget).

It knows **nothing** about ACP. No method names, no session lifecycle, no
capabilities. Those belong to `@agentclientprotocol/sdk` and
`packages/opencode/src/acp/`. The codec validates only the envelope, and there
is a test asserting it accepts an arbitrary unknown method — if that test ever
needs a method allowlist, this file has started owning ACP semantics and become
a second protocol that can drift from the SDK.

The ACP SDK connection is **injected** through the structural `AcpTransport`
type rather than imported. That keeps the module free of a hard dependency on
the SDK's transport, makes it testable without it, and leaves process lifetime
with DR02/DR09.

## Ownership boundary

| Concern                                                            | Owner                                                    |
| ------------------------------------------------------------------ | -------------------------------------------------------- |
| ACP method/session/capability semantics                            | `@agentclientprotocol/sdk`, `packages/opencode/src/acp/` |
| Process spawn, lifetime, crash/restart                             | DR02 supervisor / DR09 embed API                         |
| Event stream, cursor, epoch, heartbeat liveness                    | DR04 / DR12                                              |
| Renderer-facing capability + MessagePort                           | DR03 / DR04                                              |
| **ndjson framing, connection fencing, request budgets, redaction** | **this file**                                            |
| ACP → PresGen translation in main                                  | DR03, downstream of this                                 |

## Two generations — do not conflate

Confirmed with DR01 and DR12, who own the other half:

- **Fence 1, this file.** A host-owned **numeric** connection generation, bumped
  when the ACP process is replaced. Scope: refuse in-flight requests _and
  responses_ belonging to a dead process. A dead child cannot answer, so holding
  its work is never correct. `AcpConnection.generation()`.
- **Fence 2, DR01/DR12.** A runtime-minted **epoch string**. Scope: cursor
  validity and execution-leg identity. A resume cursor is valid only within one
  epoch.

They fail in **opposite directions**, so a single-generation test passes either
way. Keying cursor validity on fence 1 drops still-valid cursors when the host
bumps without an epoch change, and admits stale cursors when the epoch changes
without a host bump.

**This module therefore has no cursor, no epoch, and no resume field**, and a
test asserts its public surface contains none of `cursor`, `epoch`, `resume`,
`lastEventId`. Do not add one here.

## Request discipline

- **Timeout policy is explicit and required.** `timeoutMs: number` for a bounded
  request, or `timeoutMs: "turn"` for an agent turn with no host deadline. There
  is no default, because a silent default is how a turn method ends up with a
  30s deadline and a truncated agent run. A malformed policy is refused.
- **Refuse, never queue.** Over `maxInFlight` (default 32, published as
  `DEFAULT_MAX_IN_FLIGHT_ACP`) a request is refused `busy` immediately. The cap
  is exported so a host can document it rather than discover it.
- **Budgets.** `ACP_MAX_FRAME_BYTES` 8 MiB per ndjson line;
  `ACP_MAX_RESULT_BYTES` 4 MiB per result. The result cap is deliberately
  **strictly below** the frame cap — when they were equal the per-result check
  was unreachable, because the decoder refused the line first. A test pins that
  relationship.
- **Refuse, never truncate.** An oversize line fails the decode rather than
  yielding a partial frame, because downstream consumers commonly swallow parse
  failures and continue with silently missing content.

## No raw ACP frames to the renderer

This is structural, not a convention. The public surface is
`request(id, method, params, opts)`, `receive(chunk)`, `invalidate(reason)`,
`generation()`, `inFlight()`, `pendingIds()`. There is **no** accessor that
returns a raw frame, a raw line, or the decoder. Callers receive validated
results and validated notifications only.

Host authority is refused outbound and redacted inbound: loopback URLs and
`Basic`/`Bearer` credentials are scrubbed from agent-authored text, and keys
normalizing to `url`/`origin`/`token`/`password`/`pid`/`userDataPath`/`home` and
friends are refused in both directions. Project-relative `path`/`file` arguments
stay legal — the agent's workspace vocabulary is not host authority.

## Topology note

DR15 proved OpenFork's ACP MCP registration is keyed by `directory`, not by
session, so two ACP sessions on one cwd share one MCP registry. Until that is
fixed, one ACP process per PresGen session is the only defensible topology.

This seam supports either topology: it fences whatever connection it is handed,
and N independent connections simply carry N independent generations. It does
not assume shared-process multi-session, so DR15's blocker does not change its
shape.

## Known limitations

Stated once:

- **No live ACP process.** Tests drive the seam through an injected transport.
  Nothing here has been executed against a real `openfork acp` child process,
  real stdio pipes, or a real Electron main process.
- **The ACP SDK is not exercised.** `AcpTransport` is satisfied by a recorder in
  tests; no SDK `ClientSideConnection` has been wired through this seam yet, and
  the SDK is not installed in this worktree, so that wiring is unverified.
- **No liveness policy.** Heartbeat-silence detection is deliberately absent;
  that belongs to the event-transport owner (DR04), not to a request/response
  seam.
- **Two budgets are asserted as constants, not measured.** No evidence yet that
  8 MiB / 4 MiB / 32-in-flight match real agent traffic.
- **Typecheck provenance, stated precisely.** This worktree has **no local
  dependency store at all**: there is no root `node_modules`, and
  `packages/desktop/node_modules` contains a single entry (`.ts-dist`). Nothing
  is extracted, including the declared `@agentclientprotocol/sdk@0.21.0`. The
  package typecheck therefore reports large volumes of errors in files nobody
  here touched, and its value for this lane is limited to "no diagnostics were
  attributed to these five files".

  The load-bearing check is different, and it works _because_ there is no store.
  The two source files import nothing but each other, so they were typechecked in
  full isolation — a standalone tsconfig, no `extends`, `include` naming only
  those two files — which returned exit 0. Because `include` covers only those
  files and a config with no `extends` inherits nothing, an unresolvable
  `node_modules` import would have failed that run loudly instead of passing
  quietly, so the exit 0 is itself evidence that the seam is dependency-free
  rather than a bare assertion. `bun test` likewise ran with no local store; the
  runtime and compiler come from bun itself.

  That config is deliberately **stricter** than `tsconfig.json`, following the
  principle that a gate which only re-runs what already passed is not a gate: it
  matches the project's `target`/`module`/`moduleResolution` and adds
  `noUnusedLocals`, `noUnusedParameters`, `noImplicitOverride`,
  `noFallthroughCasesInSwitch`, and `forceConsistentCasingInFileNames`.

  Three honest limits on that. **The test files are not type-checked by any
  gate**: `tsconfig.json` sets `exclude: ["src/**/*.test.ts"]`, so they are
  outside the project entirely, and `bun test` type-strips rather than
  type-checks. Their only evidence is execution (30/30). The isolated config
  also cannot cover them, because `types: []` cannot supply the runner's ambient
  types. And the compiler came from bun's global cache rather than a
  repo-pinned install, so its binary provenance — as opposed to its version — is
  unestablished.

- **The isolation control is the import surface, not `types`.** `"types": []`
  only suppresses automatic `@types/*` inclusion; it does not block module
  resolution of an explicit import. Keeping this module free of `node_modules`
  imports is what makes the isolated gate meaningful, and adding an ACP SDK
  import here should break that gate loudly rather than be quietly tolerated.

## What these gates do NOT verify

Recorded deliberately, because a passing suite reads as broader coverage than it
is. A green gate cannot see a wrong claim about intent, naming, or precedence,
and most of what this project has had to correct is of that kind.

- **My stricter isolated config has not yet earned its place.** It exits 0 both
  before and after tightening, so unlike the equivalent configs in other lanes —
  which caught a dead import and a stale barrel re-export — it has found nothing.
  It is currently a cheap, honest restatement of "these two files are clean",
  not a gate that has demonstrated it can fail.
- **Timeout policy is a claim about callers, not a check.** The seam refuses a
  malformed policy, but nothing here can tell whether a caller passed `"turn"`
  to a bounded operation and left it hanging forever. That is an intent decision
  at the call site.
- **"No raw frames to renderer" is structural here but behavioural there.** The
  seam exposes no raw frame, line, or decoder, and a test pins that. Whether the
  main-process composer then forwards a _validated result_ rather than
  reconstructing frames is a claim about DR03's code, which nothing in this lane
  can observe.
- **The ownership split is a precedence claim.** That framing belongs here and
  ACP semantics belong to the SDK is an architectural assertion. It is enforced
  only in the weak sense that a method allowlist would break a test — if someone
  added ACP semantics _and_ removed that test, no remaining check would notice.
- **The budgets are unvalidated.** 8 MiB / 4 MiB / 32-in-flight have never been
  compared against real agent traffic, so "correct" is currently an assertion.
