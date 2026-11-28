# OXP parent tool observation spans and durable continuation

## Purpose

OXP exposes tools to an already-running ChatGPT agent through OpenAI's MCP
interface. Tool availability is controlled by the host, not by OpenFork.
Historically an approximately 25-minute window was observed. Longer
September–October 2026 ChatGPT runs do **not** prove a universal new MCP tool
window or a continuous single-turn lease.

**OXP cannot observe ChatGPT's actual expiry, turn boundary, lease issuance or
host-side renewals.** A successful OXP call beyond 25 minutes is evidence of
availability at that invocation, not of guaranteed future access or uninterrupted
access since the first call. The `openai/session` identifier spans potentially
multiple user turns.

Tunnel, sidecar, endpoint, grants and workers can all remain healthy while
ChatGPT loses external tool access. Durable native workers are therefore the
continuity solution, rather than synthetic keepalives.

## Core invariant

Long-running work must not require continued possession of the ChatGPT parent's
current OXP tool window for correctness or ordinary execution progress. Native
permission and question requests are deliberate external decision points: a worker
may pause there until an authorized supervisor responds, including after a later
parent-tool epoch reopens.

Direct augmentation and supervision calls remain appropriate for bounded work.
When meaningful work may outlive the current parent-tool window, the ChatGPT
parent should transfer the remaining execution into a durable native OpenFork
worker before the window expires.

`openfork_worker` is therefore both:

- the OXP delegation surface; and
- the OXP continuity/handoff primitive.

The worker is a real native OpenFork Session with durable execution ownership. It
does not depend on the MCP request or parent tool window that created it.

### Native request blocking

Delegated workers must distinguish **executing** from **waiting for external
input**. A native Permission or Question request is not a worker failure and must
not be hidden behind an indefinitely generic `running` state.

Supervisors must likewise never derive a stale-worker conclusion solely from a
quiet message tail, unchanged Session timestamp, or elapsed wall time. Those are
all expected while the native runner is suspended on the Permission/Question
Deferred. Before replacing, cancelling, or declaring a worker exhausted, the
supervisor must classify it through `openfork_worker wait/result`; a
`state="blocked"` result means the execution is healthy but externally gated.

The ownership split is:

- native Permission/Question services remain the authoritative owners of pending
  requests and their deferred execution;
- the delegated-worker owner projects a safe `blocked` execution state plus
  non-sensitive request references;
- OXP `openfork_worker wait/result` carries that projection to the external
  supervisor;
- OXP `openfork_request` remains the single mutation surface for listing and
  resolving those requests. Every projected blocker carries its owning
  `sessionID`: for a direct blocker this equals the worker ID, while a blocker in
  a nested delegated child carries that child Session ID.

The supervisor resolves the request and then waits on the **same worker** again.
It must not cancel/restart a healthy worker merely because it is blocked. OXP must
also never let a delegated worker approve its own permission request: request
supervision remains a separately authorized plane with commit-time authority
revalidation. An `external_directory` blocker is explicitly marked and remains
reject-only over OXP; its native path stays redacted.

If the process-local delegated BackgroundJob is absent, OXP must not treat a stale
durable execution-owner row as proof of active execution. The worker is projected
from durable message/request state as recoverable, blocked, terminal, or idle
instead of polling forever as generic `running`.

If the parent tool epoch expires while a worker is blocked, the worker remains
truthfully blocked rather than losing or fabricating the decision. A later epoch
can rediscover the worker, inspect the pending request, resolve it if authorized,
and allow the existing execution to continue.

## Correlation scope and trust

The only accepted parent key is the documented tool-call metadata
`_meta["openai/session"]`: an anonymized **conversation** identifier.
It is not a host-issued turn identifier or tool-access lease. Calls tied
to the same conversation may span distinct user turns. Consequently, even
a 90-minute correlated span cannot prove a 90-minute *single-turn* MCP window.

`_meta["openai/subject"]` is user identity, not conversation identity.
MCP transport session headers (`Mcp-Session-Id`), TCP connections, tunnels,
requests, OXP connector IDs and native OpenFork Session IDs are also invalid
correlation fallbacks. Unattributed requests remain unattributed.

The canonical ingress is MCP `2026-07-28`; the compatibility stateless
2025 adapter does not grant any additional parent identity. Conversation
values remain at ingress, hashed for ephemeral tracking and separately
pseudonymized for Core activity. Do not persist prompts, arguments, secrets,
paths or raw identifiers for observation telemetry.

## Authoritative model: observed spans, not host epochs

The tracker stores up to 256 process-local, request-driven conversation
**observation spans** with a monotonic first-call anchor
(`epochObservedAt`), `lastCallAt`, call count, an advisory flag and a
durable-continuation hint. Historical names `epoch` and `parentEpochs`
are retained for compatibility but count **tracking segments**, not confirmed
ChatGPT turn/lease renewals. Each new span receives a distinct process-local
ordinal, including after eviction, so durable activity counts cannot conflate
separate spans with the same conversation key.

There is no fixed 25-, 60-, or 90-minute timeout. A call at 25+ minutes
keeps the same first-call anchor. Entries are evicted after two hours
without activity, on bounded-capacity pressure or on sidecar exit. Subsequent
calls after eviction begin *new observation spans*, not authenticated new
host epochs. A monotonic clock does not survive process restart.

Successful leaf dispatches are measured by **call start**, not completion.
Supported milestone thresholds: 25, 30, 45, 60 and 90 minutes after first
observed call in a retained correlated span. No milestone is counted twice
per span. A call starting at 10 minutes and completing at 50 minutes is
**not** evidence of a new successful tool invocation at minute 50.
Late/out-of-order completions use a `spanID` fence so they cannot affect
a replaced or evicted entry.

Aggregate-only metrics are:
- `callsStartedAfterPriorBaseline`: starts beyond the old 25-minute point,
  regardless of result.
- `successfulCallsStartedAfterPriorBaseline`: successfully dispatched
  calls whose invocation started beyond 25 minutes.
- `maxSuccessfulCallStartAgeMs`: maximum age at successful invocation start.
- `longestSuccessfulCallStartSpanMs`: longest interval between first and last
  successful call **starts** within one retained correlated span.
- `successfulCallStartMilestones`: number of spans with at least one
  successful invocation starting at/after each of 25/30/45/60/90 minutes.

The aggregate-only counters are visible on explicit
`openfork_info action=diagnostics` and `openfork_diagnostics` requests,
not inserted into the ordinary status or every tool result. Their projection
is safe even when the normal configuration-backed diagnostic route is
unavailable.

These are **conversation-correlated observation measurements**, not
single-turn timing samples. A second user message can occur between
successful calls with the same `openai/session`. Without host-authenticated
turn metadata, OXP cannot separate those cases. Conversely, a failed tool
dispatch does not prove the MCP host window closed; a quiet interval does
not imply worker failure or lease expiry.

## Continuity advisory

The first correlated request starting at or after 20 minutes of observed span
age is scheduled for one bounded response advisory. The tracker marks this
attempt at ingress; transport delivery is not independently acknowledged.
Its threshold is intentionally conservative but **does not** claim a known deadline or fixed time remaining. The notice encourages
a self-contained `openfork_worker start` handoff only when work may outlive
the host tool surface. If a durable worker has already been established,
prefer letting it continue to launching a duplicate; avoid repeated
`openfork_worker wait` polling.

This decoration occurs only in the common OXP server response boundary,
for both success and error, without changing mutation truth. File/Git,
process, Session, request and worker domain owners need no knowledge of
ChatGPT timing. The tracker uses no periodic timer and creates no worker
without an explicit authorized action.

Structured advisory metadata uses
`deadlineModel="unverified-host-limit-observed-span"`, the historical
`epoch` field, `observedAgeMs`, `priorBaselineMs=1500000`,
`observedBeyondPriorBaseline`, the recommended action and any
durable-continuation hint. These observations never confer authority.

An earlier host event could replace the first tool-call anchor only if
its authenticity, correlation and semantics were independently validated;
do not synthesize turn identifiers from socket/transport state or elapsed
time.

## Delegation is the continuity boundary

The external ChatGPT principal itself does not become durable merely because OXP
needs continuity.

Instead:

```text
ephemeral external execution
ChatGPT -> OXP -> direct augmentation/supervision
        lifetime depends on current parent tool epoch

durable delegated execution
ChatGPT -> OXP -> native OpenFork worker Session
        lifetime depends on OpenFork durable execution ownership
```

This preserves the existing OXP identity rule:

- ChatGPT still has no fake backing OpenFork Session;
- the OXP principal remains external;
- delegated workers have truthful `oxp.delegation` / `workerDelegation`
  provenance;
- worker execution survives parent-tool expiry;
- the next reopened epoch can rediscover workers through
  `openfork_worker list/get/result/continue`.

The transport tracker may remember worker IDs as an optimization/advisory hint,
but durable worker discovery must continue to come from native Session metadata
and execution-owner state.

## Non-solutions

Do not attempt to "keep the window alive" with:

- MCP notifications;
- synthetic no-op calls;
- tunnel reconnects;
- progress events;
- schema refreshes;
- periodic pings;
- server-initiated pseudo-messages;
- fake ChatGPT Sessions;
- automatic worker creation merely because a clock threshold was reached.

Those mechanisms either cannot renew the ChatGPT parent tool window or would
silently widen execution authority.

The tracker observes liveness. The parent agent decides whether to delegate
through the currently authorized OXP delegation/root/nested-delegation boundary;
model and agent selection remain per-call runtime preferences rather than a
separate OXP authorization policy.

## Metrics and privacy

Useful observation metrics are bounded and non-content-bearing:

- `parentEpochs`: number of process-local observation spans created;
- `parentEpochReminders`: one-shot continuity advisories prepared for a
  response (not a guarantee that the host received the response);
- `trackedParents`: currently retained correlated conversation entries;
- `conversationCorrelatedCalls`: calls attributed through documented
  `openai/session`;
- `unattributedParentCalls`: calls for which no admissible correlation exists;
- successful invocation-start age, interval and milestone aggregate counters
  described above (never a claimed host tool-window duration).

Do not retain prompt text, tool arguments, file paths, credentials, or native
Session transcripts merely to implement epoch tracking. The correlation-source
counters contain **counts only**: they never include the raw correlation value,
its process-local hash, the durable HMAC digest, `openai/subject`, or any other
identifier. Installed-runtime certification can therefore prove which correlation
path is actually being exercised without weakening the privacy boundary.

## Required tests

Architecture and packaged-runtime certification must cover:

1. calls at 5/10/19 minutes do not move `epochObservedAt`;
2. the first call at or after 20 minutes gets the handoff reminder;
3. the reminder does not alter the underlying tool result or mutation truth;
4. worker start before expiry survives complete loss of parent OXP access;
5. absent an explicit native Permission/Question decision point, no parent call is
   required for the worker to finish;
6. a successful call after 25 minutes stays in the same retained span and
   does not assert a host epoch renewal or reset the advisory state;
7. reopened parent can recover the worker by durable handle or list discovery;
8. distinct parent conversations retain independent tracking state and
   globally distinct process-local segment ordinals;
9. tunnel reconnect or sidecar lifecycle events do not masquerade as parent epoch
   renewal;
10. tracker loss/restart does not affect authority or worker correctness;
11. disabled OXP still creates no periodic epoch timer;
12. no response advisory leaks paths, secrets, provider credentials, or internal
    native Session state;
13. identical `openai/session` values correlate across tool calls;
14. distinct `openai/session` values remain distinct;
15. `openai/subject` never becomes conversation identity;
16. 2025-era ingress is accepted only through the stateless transport adapter,
    while `Mcp-Session-Id` is never accepted or inferred as parent identity;
17. a delegated worker awaiting Permission/Question is surfaced as `blocked`
    rather than indefinitely `running`;
18. blocked worker output exposes only safe request references and directs
    resolution through `openfork_request`;
19. resolving a blocked request resumes the same worker execution instead of
    requiring cancellation/restart;
20. parent-epoch expiry while blocked does not discard, auto-approve, or fabricate
    the pending decision;
21. correlation-source counters distinguish canonical and unattributed calls
    without retaining any identifier value;
22. a blocker in a nested delegated child is projected on the parent worker with
    the child `sessionID`, and resolving that child request resumes the same
    parent worker;
23. a request resolved concurrently by another supervisor is reported as
    `OXP_NOT_FOUND`, never as a dependency/infrastructure failure;
24. a stale durable execution-owner row without a live delegated BackgroundJob
    projects `recoverable`/terminal state instead of polling forever as
    `running`;
25. an `external_directory` blocker exposes only a reject-only marker and safe
    request reference; its native path remains redacted.

26. successful calls beginning at 25/30/45/60/90 minutes are counted once
    per observation span, never represented as proof of a host turn lease;
27. a slow call crossing a milestone only at settlement does not count;
    late asynchronous settlements after eviction are fenced;
28. aggregate counters exclude parent identifiers, prompts, arguments, paths
    and secrets; no periodic timing poll or automatic worker creation occurs.

This behavior is a Gate N replacement/soak requirement. OXP should not be called a
complete standalone LocalMCP replacement until long-running work survives the
ChatGPT parent-tool boundary through this durable handoff path.
