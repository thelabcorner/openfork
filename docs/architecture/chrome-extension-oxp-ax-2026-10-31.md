# Chrome MV3 extension ↔ OpenFork/OXP Agent Experience engineering pass

**Date:** 2026-10-31. **Checkout:** existing `main` in `/webstormprojects/opencode`; no branch, commit or live host installation. All conclusions are scoped to inspected source or explicit tests. The pre-existing connected OXP runtime has `runtime.refreshable=false`, and its browser capability reports no registered live Desktop browser host.

## Target, not the embedded browser

The user requested **OpenFork's connection to the Chrome extension itself**: Chrome MV3 extension and `chrome.debugger`, authenticated Chrome-launched Native Messaging, Desktop BrowserHost relay, Core browser broker, and actual external OXP/OFXP browser control of existing Chrome profile tabs. Embedded Electron webviews are only a separately selectable fallback, not a substitute for Chrome.

The authoritative AX skill is `.agents/skills/agent-experience/SKILL.md` v1.1.0. This pass reviews executable contracts, principal isolation, truthful results, recovery after browser/host disconnect, and ability to verify what browser the agent actually controlled—not mere discovery of `browser` in a catalog.

### Actual path

```text
OXP capability(browser, action=call)
  → OxpBrowser (external principal oxp:{connector}:{parentConversation})
  → Core BrowserHostBroker (authorize owner + envelope/operation tabId)
  → Desktop BrowserHost authenticated callback (port/token)
  → ExtensionBridge / ExtensionHost
  → POST /v1/browser/extension/poll (Chrome native-host HTTP long-poll)
  → Chrome-launched native-host.ts (4-byte LE framed stdin/stdout)
  → Chrome runtime.connectNative Port → MV3 sw.ts
  → Chrome tabs/scripting/debugger API → existing Chrome profile tab
  → Native Port response → Desktop /extension/response → Core → OXP result
```

Chrome must launch the Native Messaging process; Desktop does not own or initiate Chrome's stdio. Native registration exact `chrome-extension://<id>/` remains enforced. The first-party native host authenticates against the Desktop callback token. No arbitrary localhost page or content script may call `dispatchOperation` directly.

## Implemented

| Layer                              | Source-owned change                                                                                                                                                                                                                                                        | Test signal                                      |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Chrome wire                        | BROWSER_PROTOCOL_VERSION 3; optional `sessionId` and `messageId`; explicit `BrowserPrincipal` external or Session; reject inconsistent identities                                                                                                                          | `extensions/chrome/src/shared/protocol.test.ts`  |
| Native messaging Desktop discovery | Chrome-launched host now searches OpenFork canonical `browser-host.json` paths on XDG, macOS and Windows in addition to older OpenCode aliases, including Windows LocalAppData; no Desktop token is passed to web pages                                                    | `extensions/chrome/host/native-host.test.ts`     |
| Desktop extension bridge           | External OXP principal can use Chrome; preserves original principal and request provenance; no made-up Session; external ownership gate before forwarding, including user claim and foreign denial                                                                         | `integration-e2e.test.ts`                        |
| Chrome tab owner                   | `open` and `claim` echo external owner, status refresh preserves trusted prior owner in Desktop mirror, external kind handled by `isOwner`                                                                                                                                 | Desktop + SW tests                               |
| Browser lane choice                | `open.args.lane=chrome\|webview\|auto`; explicit Chrome fails when offline, webview stays embedded, result `opened.lane` reports actual destination; don't rewrite explicit browser choice to existing different lane; no duplicate fallback after ambiguous Chrome create | Core broker and Desktop tests                    |
| External status                    | `chrome.attached` survives typed OXP schema decoding; no foreign Chrome tab URLs, titles or active page identities                                                                                                                                                         | `test/oxp/browser.test.ts`                       |
| MV3 command security               | `runtime.onMessageExternal` localhost control and content-script/internal `runtime.onMessage` control reject requests; only authenticated native-Port commands execute                                                                                                     | `sw-external.test.ts`                            |
| CDP AX snapshot                    | Shared pure indexed `buildA11yTree`; Chrome now serializes canonical `A11yNode`, honors `maxDepth/includeHidden/format=text`; versioned element refs survive service-worker suspension                                                                                     | `sw-external.test.ts`, Desktop tests             |
| Screenshot privacy                 | Never use `chrome.tabs.captureVisibleTab` as fallback for a different requested tab; CDP-only, fails explicitly, verifies screenshot data, returns dynamic viewport metadata                                                                                               | `sw-external.test.ts`                            |
| Chrome typing                      | Confirm editable focus and successful DOM edit, report actual caret, fail rather than fabricating a successful type result                                                                                                                                                 | `sw-external.test.ts`                            |
| Query/scroll                       | Query now uses the shared canonical locator matcher across CSS/text/role/XPath/testid/label/name/placeholder rather than silently treating each input as a CSS selector; scroll reports current CDP viewport instead of fictitious zero offsets                            | `sw-external.test.ts`, `dispatch-policy.test.ts` |
| Highlight and annotations          | `highlight` response now uses canonical `highlighted` key; target locators trigger lazy CDP attachment, while simple coords/refs avoid unnecessary attach                                                                                                                  | `dispatch-policy.test.ts`                        |
| OXP media + AX summaries           | Previous parallel source pass: screenshots as MCP image content rather than duplicated base64 text, 80 element/2k character bounded snapshot summary with full typed data available separately                                                                             | `test/oxp/browser.test.ts`                       |

### Supported Chrome path vs the OXP catalog

The OXP browser advertises **30** native browser operations; Chrome MV3 service worker currently handles **26** (including owner transition `claim`, snapshots, clicks, typing, screenshots, SnapEye capture/diff/record, React inspection, query, highlights, navigation, viewport and appearance). These four operations **do not yet execute in Chrome**, although available for embedded Electron: `recording_start`, `recording_stop`, `open_devtools`, `extensions_list`. Chrome-native developer tools are a UI/debugger-owner decision; enumeration of extensions requires extra privileges that must not be silently requested. The Chrome service worker also handles several native UI-only operations not advertised to external OXP.

Other Chrome-specific functional gaps remain (not certified): `wait_for` condition variants beyond text/URL, nested-element scroll target handling, input modifier/event fidelity, JS evaluation argument forwarding, dynamic screenshot image pixel dimensions when full-page, cross-origin frames/shadow DOM AX coverage, and real Chrome/DevTools debugger handoff. Treat these as unresolved parity work, not as supported features.

### Live verification gate

1. Build and deploy generated `sw.bundle.js`, then **intentionally reload** the MV3 unpacked extension through Chrome, and restart the **specific** OpenFork Desktop main process so the current BrowserHost and ExtensionBridge are registered. Do not kill other Electron instances or assume source writes hot-reload the host.
2. Confirm extension's Native Messaging host install manifest and exact allowed extension origin, connectNative port, `/v1/browser/extension/hello` and `/poll` liveness, `chrome.attached=true` through OXP `status`.
3. OXP call `open` with `args:{url:"https://example.com",lane:"chrome",newTab:true}`; verify `opened.lane="chrome"`, external owner, Chrome tab UI and the tab's real existing profile cookies/history.
4. Chain `snapshot→click/type→screenshot→query→close` through the **same** OXP parent conversation; validate typed results, image rendering and Chrome visual outcome.
5. Verify native OpenFork Session and two independent OXP parent conversations control only their own tabs; user-owned Chrome tab requires deliberate claim; a Chrome extension direct message from localhost cannot sidestep grants.
6. Simulate native host disconnect/MV3 suspension/Chrome restart, revoked OXP browser grant during egress, debugger attached by DevTools, timeout/cancel and unresolved writes; never automatically replay an ambiguous mutation.
7. Measure latency, binary payload caps, CDP attach overhead, tab count scale, memory use and tool-selection/token economics. Test packaged Desktop and actual installed Chrome build.
8. Windows native-host installation must be validated against a real Chrome-launchable executable. The source manifest in this tree references a `.bat` launcher, while Chrome's native-messaging documentation specifies a host **binary**. This source-only pass did not prove the BAT path can be launched by Chrome under Windows or that its stdio preserves binary framing. Do not treat pairing manifest existence as evidence of native-host process health.

### Engineering follow-ups (no unsupported claims)

- Chrome-specific command parity: implement correct `wait_for` selector/expression, nested scroll targets, Chrome input modifier/caret behavior, and JS evaluation argument/result budgets.
- Progressive console/network/performance introspection akin to Chrome DevTools MCP: per-tab scoped ring buffers, bounded query outputs, optional CDP domain activation, redaction of sensitive request headers/cookies, and no idle global subscriptions. Declare them in canonical native V1 inventory and OXP/OFXP ledger; do not bolt on OXP-only command handlers.
- Human-facing tab sharing: OXP `status` deliberately hides user/other-agent tab URLs. Provide a deliberate user-owned "Share this Chrome tab with agent" UI ownership assignment rather than exposing unrestricted Chrome history; broker `claim` remains an explicit operation with known tabId.
- Explicit `chrome` vs `webview` on status and invocation receipts; already introduced `opened.lane`, but navigation receipts could similarly identify lane.
- Deployment evidence separate from source tests and scope to Chrome rather than Electron.

## External architectural references

- Chrome Extensions native messaging (Native Port owns process lifetime, exact allowed origins, framing and size caps): https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging
- Chrome debugger API: https://developer.chrome.com/docs/extensions/reference/api/debugger
- Chrome DevTools Protocol, Accessibility: https://chromedevtools.github.io/devtools-protocol/tot/Accessibility/
- Chrome DevTools MCP: https://github.com/ChromeDevTools/chrome-devtools-mcp
- Playwright MCP: https://github.com/microsoft/playwright-mcp
