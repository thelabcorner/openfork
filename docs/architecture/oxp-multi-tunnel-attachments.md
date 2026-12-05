# OXP multi-tunnel attachments

OpenFork can expose the same local OXP MCP endpoint through multiple named
OpenAI Secure MCP Tunnel and Cloudflare Tunnel attachments. Attachments are
independent transport configurations, not independent security principals.
Every attachment reaches the sidecar's existing OXP listener and therefore uses
the same approved roots, grants, connector principal, receipts, and durable
worker delegation domain.

## Shared listener, separate transport identities

The sidecar owns exactly one OXP MCP listener. Electron main owns attachment
configuration, credentials, public routes, tunnel processes, and lifecycle.
Multiple callers can legitimately use that listener concurrently; a second
listener or a second grant domain is neither required nor created by another
attachment.

The transport identities are nevertheless distinct:

- OpenAI attachments must have distinct tunnel IDs. OpenFork runs one
  tunnel-client for each distinct OpenAI tunnel ID.
- Cloudflare attachments must have distinct hostnames. OpenFork runs one
  `cloudflared` process and one loopback bearer route for each hostname. A
  token-only attachment may start before a hostname is configured, but it has
  no usable public route or copyable connector URL until that setup is complete.
- Every transport targets the current secret sidecar endpoint. A sidecar
  endpoint generation change retargets all Cloudflare routes and reconnects
  active OpenAI attachments before they are considered current again.

### Why one OpenAI tunnel ID cannot be shared

The upstream OpenAI tunnel service has one shared command queue for a tunnel ID
and does not provide replica affinity between independent pollers. Two local
tunnel-client processes using the same ID therefore compete for the same
upstream queue; a response is not guaranteed to return to the process that
owns the corresponding local attachment lifecycle. Independent connect,
disconnect, health, and failure handling cannot be made safe on that shared
identity. Persistence rejects duplicate OpenAI tunnel IDs for this reason.

This is a transport-isolation requirement. The repository does **not** prove
that ChatGPT itself rejects duplicate connector registration, and OpenFork does
not claim that behavior. The requirement holds even if ChatGPT accepts the
configuration, because the unsafe shared queue exists below that product layer.

## Ownership and request paths

```text
ChatGPT connector
  -> OpenAI tunnel-client (one per distinct tunnel ID)
  -> dedicated OXP MCP listener in the sidecar
  -> OXP adapter and existing authorization
  -> authoritative local Core/V1 owners

ChatGPT connector
  -> Cloudflare edge and cloudflared (one per hostname)
  -> loopback relay route (one bearer token per hostname)
  -> the same dedicated OXP MCP listener
  -> the same OXP adapter and authorization
```

The Cloudflare relay remains loopback-only. Each configured hostname has an
independently generated route token, constant-time route selection, protected
resource metadata rewriting, Host translation, and Origin removal. Public URLs
and route tokens are exposed only to the authorized Electron/Settings boundary;
diagnostics redact every attachment's tunnel ID and public URL.

## Lifecycle and failure isolation

Attachments can be created, edited, connected, disconnected, and deleted
individually. The shared OpenAI API key remains global to OXP. Cloudflare tunnel
and route credentials are scoped to their attachment; deleting one attachment
removes only its Cloudflare secrets.

An attachment failure changes only that attachment's report. It does not stop
or restart sibling attachments. Conversely, sidecar loss, OXP disable, sidecar
replacement, and application shutdown are shared-domain events and must retire
every active transport. Disable and shutdown retire the local endpoint only
after remote reachability has been stopped.

Retirement is proof-based. A failed or unproven process-tree stop keeps the
affected ownership fenced and blocks a duplicate start for that attachment.
Other attachments may continue only when their own retirement and ownership
proofs remain valid. Endpoint/schema generation changes invalidate stale
callbacks immediately and serialize retirement/reconnection so an old route
cannot become authoritative or coexist with a replacement route.

Revoking the shared OpenAI key attempts retirement of every active OpenAI
attachment. Deleting or disconnecting one attachment does not revoke the shared
OXP authority or implicitly disconnect its siblings.

## Persistence and compatibility

Attachment configuration is persisted in `oxp-attachments.json`, separately
from legacy `oxp-desktop.json`. Existing singleton OpenAI and Cloudflare
settings migrate into stable `openai-primary` / `cloudflare-primary` records
when the corresponding legacy setting or auto-connect policy exists. A fresh
installation does not create empty records merely to mirror absent legacy
configuration; token-only Cloudflare migration uses the config facade's
`ensurePrimaryCloudflareAttachment()`.
Legacy singleton fields remain compatibility mirrors, and legacy IPC/platform
methods continue to address the primary attachment rather than creating a
second identity. If a primary record is deleted, legacy wrappers resolve the
first remaining record of the same kind.

The renderer/platform contract adds `saveAttachment`, `clearAttachmentSecret`,
`deleteAttachment`, `connectAttachment`, and `disconnectAttachment`.
`OxpAttachmentSaveInput.tunnelToken` is transport-only: it may update the
attachment's OS-backed Cloudflare credential but never enters
`oxp-attachments.json` or the projected attachment view.

The attachment store validates bounded, uniquely identified records and fails
closed on malformed durable state. Legacy files remain usable as migration and
rollback inputs; attachment deletion must not silently rewrite unrelated legacy
state or credentials.

## Verification scope

`controller-attachments.test.ts` uses injected fake transports and a fake
sidecar to exercise independent attachment failure, unproven-stop fencing,
endpoint reconvergence, credential/config rollback, all-attachment shutdown,
legacy primary wrappers, and diagnostics redaction. `cloudflare-relay.test.ts`
exercises real loopback HTTP forwarding for multiple routes, target rotation,
per-route revocation, metadata identity, and invalid-update rollback. Config and
credential tests cover migration, unique bounded records, legacy mirrors,
per-attachment secret isolation, and compensation. Desktop/app typechecks and
the OXP boundary gates verify the renderer/preload and shared-authority
contracts; the Settings helper permits URL copy only for a connected HTTPS URL
that matches the attachment hostname.

These local tests verify OpenFork's ownership and isolation behavior. They do
not establish an undocumented ChatGPT duplicate-registration policy or replace
the upstream tunnel-service queue/affinity constraint described above.
