# Host channel (DR11)

The bounded host↔sidecar channel an embedding host uses to drive a local
OpenFork runtime for lifecycle/capability signaling and bounded tool bridging.

**This is not a proxy.** There is no `request(url, method, headers, body)`
anywhere on the surface. A caller names one of a finite set of operations; the
channel resolves it through a frozen route table and owns origin, credential,
header set, and lane selection.

- `host-channel-protocol.ts` — pure contract: op vocabulary, frozen route table,
  per-op input validators, frame validators, descriptor projection,
  deterministic negotiation. No Electron, no network, no filesystem.
- `host-channel-upstream.ts` — runtime→host half: bounded tool-bridge dispatch
  and lifecycle/capability signals.
- `host-channel.ts` — `createHostChannel()`, the narrow public seam.

## `createHostChannel` surface

```ts
type HostChannel = {
  describe(): HostChannelDescriptor | null
  status(): HostChannelRuntimeStatus
  generation(): number | null
  negotiation(): HostChannelNegotiation | undefined
  refresh(): Promise<HostChannelDescriptor | null>
  request(op: HostChannelOp, input?: unknown): Promise<unknown>
  subscribe(listener: (signal: HostChannelSignal) => void): () => void
  dispatchUpstream(frame: unknown): Promise<HostChannelUpstreamResult>
  inFlightTools(): number
}
```

`request` resolves the runtime's response value and rejects with a typed
`HostChannelError` (`code` in `HostChannelErrorCode`). It does not return a
Result envelope; wrap it if your lane prefers one.

Answering your three questions from the capability lane:

1. **Channel naming** — main-process-internal only. Depend on `createHostChannel`,
   not on the wire format.
2. **The `LocalAgentHostChannel` seam is accepted as specified.**
   `describe()` matches `AgentHostCapabilityDescriptor | null`, and
   `request(op, input)` is structurally the method you proposed. `subscribe` is
   the multiplexer hook.
3. **No control-lane methods need adding.** `runtime.describe`,
   `runtime.capabilities`, and `runtime.status` cover negotiation and liveness.
   `lifecycle.ensureStarted` / `stop` / `restart` are answered by the host
   lifecycle owner, **not** proxied to the runtime, so admission/urgency
   classification stays in one place.

## Operation table

| op | route | lane | capability |
| --- | --- | --- | --- |
| `runtime.describe` | `GET /global/health` | urgent | — |
| `runtime.capabilities` | `GET /sync/capabilities` | urgent | — |
| `runtime.status` | `GET /session/status` | urgent | — |
| `sessions.create` | `POST /session` | admission | `local.sessions` |
| `sessions.get` | `GET /global/session/:id` | urgent | `local.sessions` |
| `sessions.delete` | `DELETE /session/:id` | urgent | `local.sessions` |
| `messages.get` | `GET /session/:id/message` | urgent | `local.sessions` |
| `messages.send` | `POST /session/:id/prompt_async` | admission | `local.sessions` |
| `messages.abort` | `POST /session/:id/abort` | urgent | `local.sessions` |
| `permissions.reply` | `POST /permission/:id/reply` | urgent | `local.permissions.v1` |
| `questions.reply` | `POST /question/:id/reply` | urgent | `local.permissions.v1` |
| `events.subscribe` | `POST /global/event/interest` | urgent | `local.events.v1` |
| `lifecycle.status` / `ensureStarted` / `stop` / `restart` | host-owned, no runtime call | urgent | — |

`lane` uses the existing `sidecarControlLane` vocabulary on purpose: `admission`
may await runtime execution setup, `urgent` must not queue behind it. The three
`runtime.*` reads are explicitly **bootstrap-free** (spec §14.8) and explicitly
**ungated by capability**, so a host can always observe health — even after a
failed negotiation.

`sessions.create` accepts `logicalSessionId`, `projectId`, `workspaceId` so the
runtime can stamp §8 provenance onto every tool frame it later emits.

`events.subscribe` registers *interest only*. It does not carry events; the host
event stream and its multiplexing are owned by the event-surface lane.

Two constraints on that op, both from the runtime's actual route contract:

- **A host multiplexer must never call it.** `POST /global/event/interest`
  requires a concrete `sessions` array and suppresses everything outside it
  server-side. Pass-through is achieved by the *connection* — send
  `x-opencode-stream-subscriber` and do **not** send a session list. The
  validator refuses an empty `sessions` array, because `[]` means "interested in
  nothing" rather than "no filter", and forwarding a caller's "no filter"
  reading would silently blind every session in the runtime.
- Interest is a no-op until the subscriber has an active `/global/event`
  connection, so ordering matters: connect first, then register interest.

## Generation is not epoch

Do not substitute these. They are different identities with different owners.

- **`generation()`** — a host-owned *number*, bumped by the host lifecycle owner
  on restart. It fences *this channel's* operations and frames.
- **`epoch`** — a runtime-owned *string*, minted by the runtime and delivered on
  `server.connected`, changing when the runtime process restarts.

A renderer's runtime generation must be the runtime `epoch`. If it became the
host number instead, a renderer could be handed a generation that is stable
across a runtime crash — exactly the stale-generation condition that must be
fenced.

**Never carry a resume cursor across a generation change.** On
`generation-changed`, tear down and recreate the event stream and start the new
one with no `Last-Event-ID`. A cursor from the previous runtime is a cursor from
a previous epoch, which the runtime resolves as a gap — so reusing it would
report proven data loss on every restart and force a full resync every time.

## Authority boundary

Host-owned, never representable in a frame: loopback origin, runtime
credential, sidecar PID, privileged state root.

`GET /global/health` genuinely returns a privileged block —
`path.{home,state,config,worktree,directory}`. The descriptor projection
consumes only `healthy` and `version` and drops the rest, then value-guards the
result so a future runtime that inlines an origin or credential into `version`
fails closed instead of leaking. Runtime error text is redacted for the same
reason, and the credential is asserted to never appear in a dispatched path,
query, or body.

Generic `path`/`file` keys stay legal in tool payloads: bounded tool bridging
legitimately carries project-relative file arguments. What is forbidden is the
host's privileged location authority, not the runtime's own vocabulary.

## Negotiation

Descriptor shape is exactly `{ hostChannelProtocol: 1, openForkRuntimeVersion,
runtimeBuild, capabilities[] }`. `capabilities` advertises what *this channel*
can actually service, derived from the route table plus host wiring — never what
the runtime claims for itself.

A gated operation before negotiation rejects with `incompatible-runtime`. A
protocol mismatch or absent capability is an explicit incompatibility: no
best-effort downgrade, no retry on another lane or plane.

## Tool bridge (runtime → host)

Your bridge frame is validated and forwarded **byte-for-byte**. The channel's
`channel`/`kind`/`generation` live in an OUTER frame, so no transport framing is
mixed into the payload you parse. `envelope.id` is echoed verbatim; there is no
arrival-order fallback. There is deliberately no `AbortSignal`/cancel field —
a slow call returns `timeout`, and cancellation is its own `messages.abort`
operation.

Fail-closed on: `executionPlane !== "local"`, missing/partial `provenance`,
unknown top-level keys, `v !== 1`, `deadlineMs` above 35 000, payload above
1 MiB. Capability denial happens **before** handler lookup so a denied frame
cannot probe the shape of the handler registry.

Boundedness you can document: **no queue.** At most `maxInFlightTools` (default
8) frames are serviced concurrently; beyond that the frame is refused `busy`
immediately. Results above 1 MiB are refused `payload_too_large`.

### Error vocabulary

Channel codes project losslessly onto your existing bridge codes via
`HOST_CHANNEL_ERROR_TO_BRIDGE_CODE`. The load-bearing entry is
`runtime-unavailable → busy`: a local-only call that cannot be serviced because
the local runtime is down resolves to `busy`, which is explicitly **not** a
state the host may resolve by retrying the same logical work on the cloud plane.
A host tool handler may also return its own bridge code verbatim
(`mutation_failed`, `conflict`, …) via `{ ok: false, code, message }`.

## Not carried here: host → runtime tool registration

**`ToolRegistry.Service.registerHost(tools)` is not reachable through this
channel, and this channel does not attempt to make it reachable.**

The reason is structural, not an omission. This channel's host→runtime direction
is a request/response projection onto *existing runtime HTTP routes*, frozen in
`HOST_CHANNEL_ROUTES`. `registerHost` is an in-process service call with no HTTP
route. The channel has no "invoke an arbitrary runtime service" operation, by
design — adding one would reintroduce exactly the generic-proxy surface the
spec forbids.

There is also a real semantic asymmetry, not just a transport gap:

- this channel is per-operation request/response with a generation fence;
- `registerHost` is connect-once/push with **full-set replacement**, where `[]`
  is a valid retraction.

A request/response op *can* express a full-set swap (send the whole set, await
an ack), so no new protocol is needed. But the fencing differs: a new runtime
process starts with an empty registry, so a registration must be **re-asserted
on every generation change**. The `generation-changed` signal is the hook for
that re-assertion.

### The integration this needs, and who owns it

1. The embeddable runtime package exposes `registerHost` on its first-party
   embedding surface — **runtime/embed-API lane owns this**, not this channel.
2. That surface gets exactly one HTTP route the channel can name.
3. This channel then adds **one** entry to `HOST_CHANNEL_ROUTES` plus its input
   validator and its capability bit. That is the channel's entire contribution;
   the route and its handler are runtime-owned.

The tool-call direction (runtime → host → renderer) is already carried and needs
none of this.

## Standalone OpenFork

Unchanged. `main/index.ts` does not import this module, and a recursive search
confirms no file outside this directory references it. The module is reachable
only by a host that explicitly constructs a channel.

## Known limitations

- The lane split is expressed by *which transport the host injects*. The channel
  selects; it does not implement scheduling or priority itself.
- `runtime.status` reads `/session/status`, which is a global read but is not
  verified bootstrap-free at runtime — only classified here. It should not be
  added to any liveness probe without confirming the instance-load count.
- Tests drive a real loopback HTTP server, but no test exercises a real Electron
  main process, a real packaged runtime, or the Electron utility-process
  transport. Nothing here has been executed against a live OpenFork sidecar.
