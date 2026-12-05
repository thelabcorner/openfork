# Browser / CDP / OXP Agent Experience audit — October 30, 2026

**Scope:** canonical `main` checkout. Source changes only, no deployed-host reload, no new branch or commit. Preserve concurrent dirty work. This is an implementation and regression report, not a claim that all browser operations were exercised against a live Chrome or Electron instance.

## AX objective and research

The repository-local `.agents/skills/agent-experience/SKILL.md` (v1.1.0) is the normative 16-dimension review method: discovery, choice, parameter expressibility, context cost, execution, observable effects, repair, partial progress, replay/idempotency, verification, continuity, delegation, permission, end-to-end economics, contract/versioning, and diagnostics. An agent discovering a schema is not proof that it can execute an action.

Supporting references (verified during this review):

- Microsoft, **What is Agent Experience (AX)?**: https://developer.microsoft.com/blog/what-is-agent-experience-ax/
- Microsoft, **Agent Experience practitioner playbook**: https://developer.microsoft.com/blog/introducing-the-agent-experience-ax-practitioner-playbook/
- Chrome DevTools MCP: https://github.com/ChromeDevTools/chrome-devtools-mcp
- Chrome DevTools Protocol, Accessibility domain: https://chromedevtools.github.io/devtools-protocol/tot/Accessibility/
- Playwright MCP: https://github.com/microsoft/playwright-mcp

The reference tools expose more than navigation and clicks: accessibility snapshots, screenshots, console, network requests, performance traces, and typed error/recovery workflows. OpenFork should follow these user-goal capabilities **without** inventing native Session authority for external OXP callers.

## Actual ownership/transport

`BrowserHostBroker` in Core owns host registration, tab mirror, owner/principal authorization, request forwarding, interruption certainty and host-epoch isolation. Electron Desktop owns the real `BrowserOperations`, `ControlSessionManager`, CDP, guest/webview registry, Chrome extension bridge and visual coordinator. V1 native and the OXP/OFXP transports adapt into this broker; protocol wire schemas are in `packages/protocol/src/groups/browser.ts`.

**30 OXP browser operations** presently have typed discriminated-union branches, progressive `capability.describe({focusAction})` and broker dispatch paths:

- Session/tab: `status`, `open`, `claim`, `navigate`, `close`, `resize`, `set_appearance`.
- Observe: `snapshot`, `screenshot`, `query`, `highlight`, `annotate`, `evaluate`, `wait_for`.
- Act: `click`, `type`, `press`, `scroll`.
- Visual SnapEye: `visual_capture`, `visual_diff`, `visual_record`, `visual_history`, `visual_artifact`.
- Recording and introspection: `recording_start`, `recording_stop`, `profiler_start`, `profiler_stop`, `react_inspect`, `open_devtools`, `extensions_list`.

These are advertised/executable **provided an authorized live host is connected**. The OXP `browser.status` call in the connected environment returned `BrowserHostUnavailable` (no Desktop host registered), so source and simulated dispatch tests are the current verification boundary.

### Repairs implemented

| Defect                                                                                                           | Owner and repair                                                                                                                                                                        | Regression proof                                           |
| ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Foreign user/agent tab IDs, URLs and titles leaked in external status, including nested `status.guest.activeTab` | Shared `ExchangeBrowser.scopeExternalStatus` now filters external principal tabs; both OXP and OFXP use it                                                                              | `test/oxp/browser.test.ts`                                 |
| Chrome extension `chrome.tabs` and `chrome.url` duplicated foreign URL data after merged-tab filtering           | External status removes this unsupported external Chrome lane projection, retaining only an attached boolean                                                                            | `test/oxp/browser.test.ts`                                 |
| OXP screenshots echoed large base64 into JSON text rather than image media                                       | OXP screenshot result emits an actual MCP `image` block and compact provenance/size; bounded size with explicit error                                                                   | `test/oxp/browser.test.ts`                                 |
| OXP snapshots duplicated entire AX trees and up to 20k page text in both model text and structured data          | The agent-facing text now has at most 80 ref/name/state rows and 2k page-text characters, with explicit truncation; complete bounded typed snapshot remains inspectable in `structured` | `test/oxp/browser.test.ts`                                 |
| Broker authorized envelope `tabId` while Desktop handlers consumed a distinct `operation.input.tabId`            | Core now resolves both fields, denies mismatch, authorizes the effective target and refuses cross-principal tab reads/writes pre-forward                                                | Core pure + real broker/HTTP fixture `host-broker.test.ts` |
| Desktop silently fell back from a stale explicit tab ID to the active tab                                        | Explicit IDs now fail with `BrowserTabNotFound`; no accidental active-tab action                                                                                                        | Desktop `operations.test.ts`                               |
| CDP AX tree `nodeId` is a string; numeric-only indexing dropped children and scanned roots quadratically         | Indexed string-ID graph with O(N) root detection, number compatibility and depth bounds                                                                                                 | Desktop `operations.test.ts`                               |
| `snapshot` options were accepted by schema but ignored at Desktop                                                | Input forwarding; tabId, maxDepth (1–16), includeHidden and text-only mode now operate                                                                                                  | Desktop dispatcher test                                    |
| Typing sometimes returned a success envelope even when the page script reported missing or noneditable target    | Typed negative errors and explicit success confirmation                                                                                                                                 | Desktop dispatcher test                                    |
| Browser focused schema had zero authored parameter guidance                                                      | All 30 OXP `args` branches now carry short actionable descriptions, preserving typed schema constraints                                                                                 | `test/oxp/browser.test.ts`, `test/oxp/capability.test.ts`  |

No new permission was granted by adding schema descriptions, and no new native/browser capability identity was registered. The native V1 tool registry remains authoritative for inventory.

## Executable parity boundaries

| Entry point                            | What this pass can establish                                                                                            | Limitation / exception                                                                                                                                                                                        |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V1 Session/worker native browser tools | Existing 30-tool inventory + host dispatch path; new Desktop operations regression                                      | Requires real owned Session and live Desktop                                                                                                                                                                  |
| OXP progressive `browser`              | All 30 typed operations, focused AX descriptions, external principal, result image projection, permission/receipt tests | Connected runtime has no live Desktop browser host; source edits are not automatically deployed                                                                                                               |
| OFXP peer browser                      | Shared Core authorization and fixed external status scope; `ExchangeBrowser` derives real broker contract               | Revalidate peer grant and run real peer transport fixtures before claiming live parity                                                                                                                        |
| Desktop CDP/webview                    | Actual operation dispatcher and mock CDP semantics exercised                                                            | Not real running Electron/Chrome CDP                                                                                                                                                                          |
| Chrome extension native-messaging lane | Follow-up 2026-10-31 enables authentic OXP/OFXP external principals, typed MV3 protocol v3, real Chrome open/claim, CDP snapshots and source-level ownership tests | Four Chrome-only operations remain unsupported and live Chrome/Native Messaging certification is outstanding. See `chrome-extension-oxp-ax-2026-10-31.md`. |
| ACP and Code Mode                      | Can invoke native Session-owned execution where existing host routes permit                                             | Not independently certified end-to-end by this source test pass                                                                                                                                               |
| MCP external                           | OXP emits genuine image content and typed error/result envelopes                                                        | Requires live host and MCP client rendering validation                                                                                                                                                        |

### Remaining P0/P1 gates

1. **Live host registration/handshake:** install or launch the current Desktop binary/source, verify host epoch and capability advertisement, then execute `status → open → snapshot → type/click → screenshot → close` from the real OXP caller. Observe user takeover, revocation during a request, and aborted/ambiguous mutation replay.
2. **Chrome extension external support (source implementation landed October 31):** native messaging now preserves `{kind:"external",principalId}`, ownership isolation is enforced in the broker/Desktop relay, and `open.args.lane="chrome"` targets the real Chrome profile. Do not fabricate a Session. Live Chrome pairing, extension activation, and unsupported Chrome operation/parameter parity remain independent gates; see `chrome-extension-oxp-ax-2026-10-31.md`.
3. **Console/network observability:** unlike Chrome DevTools MCP and Playwright MCP, OpenFork has no dedicated OXP browser console-message/network-request/performance-trace operations. Design CDP event subscriptions with per-tab owner scope, bounded ring buffers, redaction, cancellation, no permanently enabled domains when idle, and full native/OXP/OFXP/ACP dispatcher evidence before introducing any new public capability.
4. **Snapshot semantic depth / AX tree quality:** validate real CDP ignored-role behavior, frame/shadow-DOM coverage, selector/ref stability across document changes, and semantics of `format=aria` vs `format=debug`. The current implementation only makes `text` skip the AX tree; other formats currently share one tree projection.
5. **Efficiency and result contracts:** the bounded OXP snapshot summary is now implemented and covered; remaining work is image/recording artifact transport across every supported surface, measured actual bytes/tokens and round trips, bounded JS evaluation, and 25-tab concurrency. Retaining the full snapshot in `structured` still consumes transport bytes and potentially downstream context when expanded.
6. **Shared-host appearance and browser chrome:** `set_appearance` changes Desktop-global appearance rather than solely one tab. Audit every host-global effect and tighten per-principal authorization/consent before saying all mutating operations have tab-local semantics.
7. **Navigation and wait semantics:** assert `waitUntil`, actual ready-state, timeout and no false “navigation complete” success; add real HTTP/webview fixtures.
8. **Coverage and release qualification:** run `bun packages/opencode/script/verify-oxp-native-parity.ts --quick`, scoped Core/OpenFork/Desktop fixtures, typechecks and static checks, and distinguish pre-existing unrelated failures from changed code regressions.

## Validation checkpoints

Focused checkpoints: 71 Core broker tests passed; 36 Desktop operation and Chrome-extension integration tests passed; the scoped OXP browser suite including the latest 90-element snapshot fixture passed 10/10. The OXP parity verifier also passed after its historical zero-description assertion was updated. The Desktop package's broad typecheck encounters existing unrelated app/model-route errors; Core and OpenFork package typechecks passed before the final snapshot-summary addition. These are **bounded source/host-simulation proofs**, not live CDP. No live CDP host is available from this OXP connection.

**Release decision:** keep browser grants/defaults unchanged and do not advertise live deployment success or Chrome-extension external capability until the remaining gates have independent executable evidence. Source-only behavioral improvements are testable but do not hot-reload the connected OXP host (`runtime.refreshable=false`).
