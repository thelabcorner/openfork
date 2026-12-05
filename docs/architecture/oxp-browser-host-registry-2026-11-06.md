# OXP ↔ Desktop browser host registry ownership — 2026-11-06

## Observed incident and actual source

OXP granted `browser: true` and advertised its `browser` capability, yet calling `browser.status` returned `OXP_DEPENDENCY_UNAVAILABLE: No live Desktop browser host is registered`.

The Desktop app was running and its authenticated local BrowserHost loopback callback answered `/health` with `connected: true`, `chrome: true`, and `lanes: [extension, webview]`. Its host-config files identified the callback listener. Therefore the issue was **not** the Chrome extension lane, OXP capability exposure, or permission, and restarting arbitrary Chrome tabs would not repair it.

The Desktop process registers its BrowserHost via `POST /api/browser/host/hello` to the sidecar's `BrowserHostBroker`. The HTTP server creates that broker in its served Effect graph with process-wide `memoMap`. The independent OXP active `ManagedRuntime` previously used its own implicit memo map. Consequently it instantiated a separate, empty `BrowserHostBroker` despite receiving calls in the same sidecar process. The read-only `status` operation then rejected at the sidecar before forwarding to the live callback.

## Authoritative producer → consumer data path

```
Desktop BrowserEngine.start() (only after sidecar ready)
  → BrowserHost.start() local callback listener
  → Desktop BrowserHost.registerHello()
  → authenticated POST /api/browser/host/hello
  → served HTTP BrowserHostBroker.register() (process-wide service owner)
  → broker connections map keyed by Desktop windowId

OXP tool call / browser.status
  → OxpHost active runtime
  → OxpServer → OxpCapability → OxpBrowser
  → SAME BrowserHostBroker.dispatch() instance
  → browser owner/policy/version checks
  → authenticated callback POST /v1/browser/request to Desktop
  → Desktop ExtensionBridge routes to Chrome or embedded webview
  → broker result → OXP result / MCP
```

The correction is in `packages/opencode/src/oxp/active-runtime.ts`:

```ts
ManagedRuntime.make(activeLayer ??= buildActiveLayer(), { memoMap })
```

This uses the same process-owned Effect layer memo map already used by the local HTTP listener. The OXP graph remains **lazily activated**; idle OXP Settings does not import/initialize its browser or provider execution graph. Browser permissions, active grants, externally scoped principals, per-tab ownership, version checks, cancellation, and callback bearer authorization are unchanged. No fake Session or global tab grant is introduced. OXP media blocks remain unchanged, as they already carry screenshots as MCP `image` content.

## Proof

`packages/opencode/test/oxp/browser-host-shared-runtime.test.ts` builds independent HTTP and OXP runtime graphs, registers a simulated Desktop browser host through the HTTP-side broker, and invokes `browser.status` using the real OXP server capability dispatcher and an attributed parent conversation. The OXP invocation forwards to the loopback callback and confirms a typed successful response. A negative control constructs a graph **without** the shared memo map and verifies its private browser registry is empty. Finally, retiring OXP alone does not remove the HTTP owner's live host registration.

The previous browser-unavailable error suggested `browser_open`, which cannot start or register a missing Desktop host. Both Core's broker error and the native browser error fallback now describe the actual missing registration and distinguish it from an ordinary missing tab.

Also exercise `test/oxp/browser.test.ts`, `test/oxp/server.test.ts`, `packages/core/test/browser/host-broker.test.ts`, `packages/desktop/src/main/browser/host.test.ts`, and package typecheck. All previous browser policy and provenance behavior should remain unchanged.

## Executable boundary matrix

| Surface | Registry / authority | Expected status |
| --- | --- | --- |
| Desktop browser host | Sidecar HTTP `BrowserHostBroker.register()`; authenticated host hello | Owns registration, heartbeat and callback |
| Native V1 session browser | Same sidecar broker via `BrokerClient`; Session principal and browser grant | Existing executable path |
| OXP browser capability | Same process-owned broker via new active runtime memo-map sharing; conversation-bound external principal | Regression-proved executable |
| OXP code composition | OXP capability dispatch to same browser owner, with per-leaf admission | No new authority |
| Chrome extension / embedded webview | Desktop ExtensionBridge, after authorized broker forwarding | No lane-selection change |
| OFXP, ACP, external MCP | Their existing explicit authorization and adapters; no automatic re-export | No new grant or implicit peer access |

## Operational validation

The source patch and tests do not hot-swap code inside the already running installed Desktop/sidecar. Apply the patched build and restart/reload **the owning sidecar/runtime through an intentional, safe lifecycle operation**, preserving active sessions and work. A live OXP `browser.status` call must then succeed and confirm `connected`, with Chrome availability only when the extension lane itself is attached. Opening a new tab is not a substitute for an unregistered host.

Do not claim production success based solely on source tests. Verify live MCP execution against the **same sidecar** serving the Desktop registration. Avoid printing callback tokens, Basic auth values, private tab URLs or other users' tab state in diagnostics.
