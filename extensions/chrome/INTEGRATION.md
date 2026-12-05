# chrome-attach — Cross-Peer Integration Contract (Coordinator Landing)

**Swarm:** `chrome-attach-feature` · 3 peers · model `muse-spark-1.2-contributor@xhigh` · **First-party only** (`desktop+sidecar`)

This file is the **single integration point** the three peers reconcile against. It captures the interfaces already published to `swarm_memory` and the file-system artifacts verified on disk.

## Verified artifacts (2026-09-09)

- `extensions/chrome/manifest.json` — MV3, permissions `debugger,activeTab,tabs,scripting,tabGroups,storage,downloads,nativeMessaging`, `host_permissions <all_urls>`, classic bundled `background.service_worker src/background/sw.bundle.js`, content `ISOLATED world=document_start all_frames:false`, `externally_connectable http://127.0.0.1 + localhost`, side_panel. `assets/icon48.png` is web-accessible so the selected Chrome page tab can carry the opencode favicon marker without mutating the site's original icon declarations.
- `extensions/chrome/src/background/sw.ts` — `DebuggerManager` + `NativePortV2` + `dispatchOperation`, including `claim/set_tab_owner` ownership transitions and the browser CDP operations; native host connection is eager on every MV3 worker boot. Exactly one native request listener is installed. CDP attachment is lazy and restricted to operations that actually issue debugger commands; scripting-only operations do not attach the debugger.
- `extensions/chrome/src/background/active-tab-icon.ts` + `src/content/active-tab-favicon.ts` — selected-tab favicon controller. Tracks the active tab per Chrome window, clears the previous marker on activation changes, re-applies after navigation, and keeps the custom icon last if a site dynamically replaces its favicon. The page's original favicon nodes are left untouched and become authoritative again when the marker is removed.
- `extensions/chrome/src/background/tab-waits.ts` — navigation and URL waits are event-driven (`tabs.onUpdated` / `tabs.onRemoved`) with one initial state read rather than cross-process polling loops.
- `extensions/chrome/host/com.opencode.desktop.json.template` — native host skeleton — **verified via glob**.
- `extensions/chrome/src/shared/{protocol,framing}.ts` — `isBrokerRequest`, framing helpers — **verified via glob**.
- `extensions/chrome/src/content/content.ts` → `content.js` — UTF-8 closed-shadow overlay with arrow cursor, click ping, hide/show barrier — **verified and built**.
- `packages/desktop/src/main/browser/{index,host,guest,control-session,contracts}.ts` — BrowserEngine/BrowserHost/GuestRegistry/ControlSession — **ground truth from research md §3.1**.

## Wire contract (byte-identical to `contracts.ts` — do not drift)

```
BrokerRequest { requestId, sessionId?, principal?, windowId, workspaceId?, directory?, messageId?, toolCallId?, tabId?, operation:{name,input}, timeoutMs }
BrokerResponse = {ok:true,requestId,result,elapsedMs,snapshotAfter?} | {ok:false,requestId,error:{tag,message,retryable,details?},elapsedMs}
BROWSER_PROTOCOL_VERSION = 3 (external OXP/OFXP principals are distinct from native Sessions; chrome capability remains additive)
Paths: POST /v1/browser/request + POST /v1/browser/request/:id/abort + POST /api/browser/host/hello + POST /api/browser/event
Extension relay: POST /v1/browser/extension/hello + GET /v1/browser/extension/poll + POST /v1/browser/extension/response + POST /v1/browser/extension/disconnect
Auth: every loopback BrowserHost path uses Bearer <callbackToken>; Chrome→native-host launch is additionally constrained by exact allowed_origins
Framing: native stdio = [4-byte LE len][UTF-8 JSON], host→ext ≤1 MiB (kMaximumNativeMessageSize), ext→host ≤64 MiB
```

## Lane routing (ExtensionBridge — desktop-bridge track)

```
Lane resolve:
  tabId present & extensionHost.hasTab(tabId) → extension
  else if registry.requireTab(tabId) → webview
  else → BrowserTabNotFound
  tabId absent & extension activeTab exists & capabilities.chrome → extension else webview activeTab
  status → merges both lanes' tab lists
Single responder: InFlight {request,timer,respond} — one writer, as host.ts:87-91
Health when Chrome is paired: GET /health → {ok,connected,chrome:true,lanes:["extension","webview"]}
```

## React DevTools on Chrome tabs

- The Chrome companion does not bundle React DevTools and does not request the
  broad `management` permission to enumerate installed Chrome extensions.
- React inspection reads Fiber data from the selected page and works without
  React DevTools. React profiling checks that the page already exposes a
  DevTools-compatible hook with a connected renderer and event-listener API.
  That is a live capability check, not proof of a particular extension ID.
- The official React DevTools extension normally supplies this hook before the
  page's React renderer initializes. If the hook or renderer is missing, enable
  the extension for that site and reload the page; OpenFork reports the missing
  capability instead of installing a late synthetic hook that cannot observe
  commits.
- Chrome's DevTools UI can be opened by the user and will show the React panels
  when the official extension is active. The Chrome companion's `chrome.debugger`
  session conflicts with an open DevTools window, so close that window before
  asking the agent to profile the same tab.

## Overlay contract (overlay-ops track)

- Closed shadow `host.attachShadow({mode:"closed"})` at `z-index:2147483646`, `position:fixed inset:0 pointerEvents:none`, `MutationObserver` re-append — transplant from `packages/desktop/src/guest/annotation-overlay.ts:291-330`.
- Cursor: `BrowserPointerEvent {tabId,phase:"move"|"click",x,y,sequence,createdAt}` with pacing `AGENT_CURSOR_MOVE_MS=160` / `CLICK_LEAD_MS=40` (contracts.ts:65-66), `requestAnimationFrame` batch, `chrome.tabs.sendMessage({type:"opencode:cursor"|"opencode:highlight"})`.
- Hygiene: `HIDE_FOR_TOOL_USE` → `Page.captureScreenshot` → `SHOW_AFTER_TOOL_USE`; teardown on `onDetach/pagehide/navigation`.

## Native host pairing (all peers)

**Critical topology rule:** Chrome owns Native Messaging process lifetime and stdio. Desktop must never try to spawn/own Chrome's Native Messaging pipe. `chrome.runtime.connectNative()` causes Chrome to launch `native-host.ts`; that Chrome-launched process keeps an authenticated loopback long-poll to Desktop BrowserHost. Normal control is:

`sidecar → BrowserHost → ExtensionBridge → ExtensionHost queue → /extension/poll → native host stdout → MV3 worker → chrome.debugger → worker response → native host stdin → /extension/response → original BrowserHost request`.

This is why the old Desktop-child-process `ExtensionHost` shim was invalid even though mock tests passed.

Write per-browser JSON `com.opencode.desktop` to:
- Chrome macOS `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/`
- Chrome Linux `~/.config/google-chrome/NativeMessagingHosts/`
- Brave/Edge variant dirs (BraveSoftware/Brave-Browser, Microsoft Edge) — polyfill from stolo community
- Windows `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.opencode.desktop` (REG_SZ → manifest path)
JSON: `{name, description, path:"<hostBinary>", type:"stdio", allowed_origins:["chrome-extension://<id>/"]}` — no wildcard.

## Current landed state (2026-09-09)

- Sidecar status reconciliation now treats the host's Chrome+webview status list as authoritative, so Chrome tabs are not overwritten by the broker's older webview-only mirror.
- Chrome ownership is preserved in Desktop across raw `chrome.tabs.query()` refreshes; new Chrome tabs enter as `user`, `browser_claim` transitions to `agent(sessionId)`, and `set_tab_owner` is supported.
- Disconnect clears the Chrome mirror and fails queued/pending extension work instead of leaking stale commands into a later reconnect.
- Performance hardening (2026-09-13): removed unused `Target.setAutoAttach`/OOPIF event fan-out; coalesced concurrent debugger attach; removed the synthetic 30-second service-worker alarm; made content overlay DOM/observers lazy; eliminated the service-worker `requestAnimationFrame` exception + 16 ms screenshot fallback delay; cached screenshot tab metadata; event-driven navigation/text/URL waits; O(1) Chrome tab-id routing in Desktop; status lanes refresh concurrently; hot automation results no longer clone/republish the entire Chrome mirror; relay queue dequeues are amortized O(1); native-host callback config is cached; fragmented native-message parsing uses a growable buffer rather than repeated `Buffer.concat`.
- Native framing microbenchmark (local, 512 KiB message split into 513 × 1 KiB chunks, 20 iterations): old concat reader `368.22 ms`, new reader `12.78 ms`, approximately `28.8×` faster.
- Regression validation after the optimization pass: Chrome-extension unit tests `13/13`; Desktop extension bridge integration `13/13`; complete Desktop browser suite `125/125`. Generated `sw.bundle.js`, `sw.js`, and `content.js` are rebuilt from source.
- Live activation requires a Desktop main-process relaunch and Chrome extension reload. Do not kill all Electron processes; the currently running pre-fix main reports `/health chrome:false` and 404 for `/v1/browser/extension/hello` until intentionally relaunched.

## October 31, 2026 — real Chrome ↔ OXP executable exposure

The preferred agent workflow is now `browser status` (read `chrome.attached`),
then `browser open` with `lane:"chrome"` and `newTab:true` to create a
tab in the installed Chrome profile. `lane:"webview"` explicitly chooses the
embedded Electron browser. `lane:"auto"` allows reuse of owned tabs and
prefers Chrome for a newly created tab when paired; for a strict Chrome
requirement, explicitly choose `lane:"chrome"`. The `opened.lane` result
states the actual destination. The broker never rewrites an explicitly
selected Chrome lane into navigation in an existing Electron tab.

The MV3/native relay uses the canonical v3 principal rather than synthesizing
a native Session: `{kind:"external",principalId}` for OXP/OFXP or
`{kind:"session",sessionId}` for native. Desktop and Core verify ownership
before dispatch. Chrome's response echoes the real owner for created/claimed
tabs. The native host transport remains Chrome-launched, and Chrome cannot be
reached by directly calling the extension's externally-connectable messaging
API: that API only supports health/discovery; internal/content-script
browser-control requests are rejected as well.
The Chrome-launched native host now probes the canonical OpenFork Desktop
callback configuration alongside legacy OpenCode paths, across XDG state,
macOS application support, Windows Roaming and Windows LocalAppData.

The Chrome service worker now returns a proper protocol accessibility tree
using the shared pure CDP AX tree normalizer. Snapshot parameters `maxDepth`,
`includeHidden` and `format=text` are forwarded. Chrome CDP screenshot
errors fail closed instead of falling back to a different active tab through
`captureVisibleTab`, typed input must be confirmed by the page, and
`highlight` returns the correct result discriminant. Snapshot-ref storage
remains versioned and Chrome debugger attachment stays lazy.

**Verified in source tests only:** mocked real service-worker dispatch for
principal open/claim, AX snapshot schema, screenshot safety, typing, external
message denial; Desktop-to-native relay with external ownership isolation and
explicit lane selection; shared Core broker authorization; OXP schema/result
projection. The existing OXP connection reports no live registered Desktop
browser host, and `runtime.refreshable=false`; these changes do **not**
automatically update a running Desktop app or Chrome extension.

**Not yet equivalent to embedded Electron:** the Chrome service worker does
not implement `recording_start`, `recording_stop`, `open_devtools` or
`extensions_list`. `open_devtools` and enumeration of other installed
extensions require distinct Chrome/API/UI considerations; do not invent
extension permissions. Console/network event introspection is also not yet
an OXP browser capability. Complete the live multi-principal integration
matrix, screenshot/frame transport and request cancellation before claiming
production parity. See
`docs/architecture/chrome-extension-oxp-ax-2026-10-31.md`.

## November 7, 2026 — existing-tab discovery and explicit claim

Source-level OXP now supports the following workflow. This is NOT proof that
the installed Desktop or Chrome extension has loaded the change.

1. The agent calls browser operation **status** with ordinary empty args.
   It automatically returns already-owned tabs AND up to 40 human-owned tabs
   by ID, bounded title, site origin and active state. No special discovery
   flag or user-provided tool instructions are required. Private page paths,
   URL queries, fragments, local file paths and other agents' tabs remain hidden.
   The discovery.remaining count reports further undisplayed entries.
2. The agent calls **claim** with the chosen tabId. Do not interact until the host
   acknowledges ownership. A previously human-released tab requires separate
   user-initiated assignment in Desktop; discovery never bypasses that fence.
3. Supply the same tabId to **snapshot**, **click**, **type**, **press**,
   **scroll**, **navigate**, **evaluate** or **wait_for**. These last seven
   operations now accept explicit tabId; previously they could target only the
   most-recently-owned tab in a multi-tab OXP conversation.

The top-level OXP browser capability description and status/claim operation
contracts all explain this flow. Optional includeUserTabs=false is an explicit
owned-only privacy override; the default is discoverable. The human can simply
request "use the tab I already have open" without specifying tool arguments.

The OXP browser grant, per-conversation identity, broker ownership checks and
egress revalidation still apply. Remote OFXP status does not inherit local OXP
discovery or even its human-tab count. A real OXP capability → shared HTTP
broker → simulated Desktop callback integration test now covers hidden status,
automatic discovery, denied pre-claim keypress, confirmed claim, authorized
post-claim keypress and subsequent owned-tab status. Installed Chrome/Desktop
acceptance remains open.

## November 7, 2026 — WebMCP native Chrome bridge support

WebMCP is a website-defined **browser-native tool registry**, not an OpenFork MCP server. The supported API is `document.modelContext.getTools()` + `executeTool(registeredTool, input)` (W3C draft: https://webmachinelearning.github.io/webmcp/). A page without WebMCP support/registration cannot be made tool-capable by the extension and is reported as unsupported or empty.

**Two explicit operations:** `webmcp_list` discovers a bounded set of the **main document's** registered tools on an already-owned Chrome tab (name, optional title, description, JSON input/output schemas, annotations and descriptor fingerprint). It returns Chrome's main-frame `chrome.scripting` `documentId`. `webmcp_call` uses the same tab, exact `documentId`, tool name and fingerprint plus JSON object arguments to invoke **one** registered page tool. This is not generic `eval`; the page's own registered tool implementation executes. The fingerprint catches changed exposed metadata but is not cryptographic authentication and cannot attest to website code; separate host/tool authorization remains mandatory.

**Chrome extension (preferred):** The native messaging / broker authority path remains `OpenFork Session/OXP/OFXP → BrowserHost broker → ExtensionBridge → native messaging → MV3 service worker`. The service worker invokes the shared `inPageWebMcp` consumer with `chrome.scripting.executeScript({world:"MAIN",target:{tabId,frameIds:[0]},func,...})`. Unlike CDP Runtime.evaluate this does **not attach `chrome.debugger`** or trigger Chrome's “started debugging this browser” banner for WebMCP. For invocation the service worker first obtains the exact main-frame `documentId` in a read-only `ISOLATED` script, verifies the caller's ID and uses `target:{tabId,documentIds:[id]}` for the page-side execution. This prevents navigating or mistargeting another document between admission and invocation. The page result's `frameId:0` and document ID are also verified. On a navigation/timeout after dispatch, side effects may already have happened: **no blind retry**.

**Embedded Electron lane:** Uses the same self-contained in-page consumer through its owned CDP `Runtime.evaluate`, pinned to `Page.getFrameTree` main-frame loader ID before and after. The embedded browser has no Chrome extension native messaging dependency.

**Security:** OXP/OFXP and native operations use the existing principal/tab ownership and permission pipeline. `webmcp_list` is read-only; `webmcp_call` is always classified as potentially mutating, even if the page claims `readOnlyHint`. OXP/OFXP ambiguous external results enter the existing “inspect before replay” failure contract. Only current **main-frame** tools are returned: no cross-origin permission-policy/frame opt-in has been implemented. Scripted page tool output and descriptions are untrusted. Registry ≤32 tools / ~38KiB, per schema ≤8KiB, input ≤16KiB, output ≤48KiB. Chrome 149–154 JSON-encoded input schemas/call arguments and newer object-shaped API are both handled.

**Browser and release requirements:** Chrome/Chromium needs the experimental WebMCP feature enabled (e.g. `chrome://flags/#enable-webmcp-testing` / supported origin trial), on a secure origin with actual website tool registration. OpenFork's extension does **not** turn the feature on globally, impersonate native WebMCP support, insert a polyfill into other people's pages, or auto-register tools on their behalf. A developer must rebuild with `bun extensions/chrome/build.ts`, reload the unpacked extension, and ensure the current Desktop/sidecar protocol is running. A running extension/native host uses its already loaded version until reload. Existing Chrome tabs remain user-owned unless explicitly claimed.

**Verification:** pure in-page VM suite (including legacy versions, schema changes, frame filtering, boundedness and no retry), Chrome MV3 service-worker broker test (no CDP on WebMCP, correct MAIN-world document binding and stale rejection), Desktop dispatcher test, OXP broker/authority test, OFXP uncertain-commit classifier, typechecks, generated extension bundle freshness check. All of this is **source-test evidence** until live Chrome has been reloaded with this bundle, the browser's WebMCP feature is enabled, and the target website registers a tool.

### November 7 validation and additional safeguards

After reviewing response-loss behavior, the bridge now marks interrupted WebMCP calls as `certainty:"dispatched_unconfirmed"`, `retryable:false` throughout Chrome → Desktop → OXP/OFXP. Chrome scripting failures, invalid post-invocation receipts, cross-document navigation, and native-relay timeout/abort all fail without advertising a safe retry; preflight stale document rejection stays a known no-execution rejection. The embedded Electron lane similarly preserves uncertain-call certainty after CDP evaluation is dispatched. This is why `webmcp_list` and `webmcp_call` cannot share the ordinary retry policy.

Scoped proof (latest run): Chrome MV3 `33 pass / 0 fail`, Desktop browser/extension tests `67 / 0`, OXP/OFXP shared-browser and certainty tests `44 / 0` = **144 / 0**; Desktop typecheck passed. Extension bundle generated and checked via `bun extensions/chrome/build.ts --check`. OXP quick parity suite's browser mapping tests passed, but its full quick run failed two pre-existing expectations in `test/oxp/capability.test.ts` (overlong browser capability description, omitted `pdf` lazy capability). Those unrelated failures have not been patched or hidden.

**Scope limitation:** this browser-native adapter consumes the draft's imperative public `getTools()` / `executeTool()` interfaces. Chrome's experimental declarative `<form toolname>` feature is separately specified and is not independently synthesized or auto-submitted by OpenFork; any form tool exposed by the browser through `getTools()` will follow the same public registry path, but do not assume all declarative forms appear there. Use the existing DOM browser operations for normal HTML forms. Do not deploy a synthetic WebMCP polyfill, bypass user confirmation, or claim Chrome's origin trial is always enabled. The installed extension and Desktop/sidecar need an intentional reload for live certification; **no reload/restart was performed**.

## November 14, 2026 — browser tab focus and workflow groups

- Newly created **Chrome** tabs default to `active:false` even if the agent omits `activate`. An explicit `activate:true` is honored only when the human has enabled **Allow agent-requested tab focus** in the Chrome extension side panel or options page (Chrome `storage.local` setting `allowAgentTabForeground`). Missing/unavailable storage fails closed. Embedded Electron broker opens also now default to background.
- The agent supplies optional `open.groupName`, a short human-readable workflow label (for example `Docs` or `Research`). This is carried through `packages/protocol/src/groups/browser.ts`, the Desktop contract, the OXP browser schema, and native `browser_open` tool instructions. The visible group title is never built from an OpenFork prefix or Session/OXP ID; legacy callers without `groupName` receive a short hostname-derived fallback.
- Chrome `tabGroups` now reuses the group per controlling principal and Chrome window rather than creating one group per tab. The numeric group ID is cached in `chrome.storage.session`, which survives MV3 worker suspension but not an entire browser restart. Concurrent creation is serialized per principal/window; deleted groups are regenerated, and groups belonging to other principals are not selected by matching titles. Explicit new labels can rename a cached workflow group without rewriting a user-customized title on each open.
- UI: `extensions/chrome/src/sidepanel/sidepanel.{html,js}` exposes the opt-in directly; `src/options/options.{html,js}` exposes the same persisted setting from extension preferences. The option is **off by default**.
- Validation: `bun test src/background/agent-tab-groups.test.ts src/background/sw-external.test.ts` from `extensions/chrome`: **32 passed, 0 failed**, including external OXP principal ownership, explicit activation gating, grouping reuse, concurrent opens and stale group recovery. Protocol, Desktop browser operations and BrowserShared test suites: **74 passed, 0 failed**. `bun extensions/chrome/build.ts` and `--check` both completed. Source changes require an intentional Chrome extension reload and Desktop/sidecar rebuild before they affect the installed runtime; no live Chrome acceptance is implied.

