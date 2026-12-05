# ExecPlan: OpenFork Browser Automation VNext

**Status:** ACTIVE — source-level implementation and regression progress as of 2026-11-07; **NOT installed release certified**  
**Opened:** 2026-11-06 (America/Chicago)  
**Checkout:** `C:/Users/slooshied/WebstormProjects/opencode` (OXP approved root alias `/webstormprojects/opencode`)  
**Baseline HEAD:** `7193978e5328a3a2ca78af28ba8343aedcb63f2c`  
**Baseline worktree:** 275 porcelain entries at the start of this execution, versus 277 recorded in the earlier planning snapshot. Existing Chrome, Desktop, broker, tests and documentation were already modified. No reset, checkout, clean, stash, merge, commit, push, install, restart or deployment is authorized or performed here.

## Goal and release definition

Build a robust, composable, first-party, authorization-bounded browser automation platform with executable parity across the production OpenFork V1 native tool runtime and supported Code Mode, OXP, OFXP, ACP and MCP gateways. Chrome's installed Native Messaging extension and embedded Electron guest must both meet independent real-execution acceptance gates. Every executable operation must return truthful results: CDP command delivery is not proof of page mutation, network response, recording validity or human handoff success.

**Normative contracts read:** root `AGENTS.md`, `packages/{opencode,desktop,core}/AGENTS.md`, `FORK.md`, `docs/map/{README,architecture,v1-v2,surfaces}.md`, `docs/architecture/tool-surface-parity.md`, `docs/architecture/oxp-native-tool-parity.md`, `docs/architecture/oxp-browser-host-registry-2026-11-06.md`, `docs/architecture/oxp-chrome-extension-live-incident-2026-11-06.md` and `docs/architecture/browser-screenshot-model-delivery-2026-11-06.md`. Code-planning skill v1.0.0 deep ExecPlan operating contract inspected.

### Non-negotiable invariants

1. Preserve dirty working tree, installed Chrome host registration/ownership and outstanding independent work.
2. Preserve `native ToolRegistry (V1) → BrowserHostBroker → Desktop BrowserHost → ExtensionBridge → authorized Chrome/webview lane`, plus per-principal, tab, origin and grant authority, and accurate dispatch certainty.
3. No new local unauthenticated relay, ambient CDP export, unrestricted Node/OS-capable JS, implicit permission from discovery, MCP import-to-export or invented Session.
4. No replays of mutating operations with `dispatched_unconfirmed` outcome, no unverified tab stealing, no foreign-tab enumeration, no screenshot active-tab fallback and no false media delivery claim.
5. Keep SnapEye visual capture separate from continuous media recording, preserve React inspector/profiling and content-overlay visibility barriers.
6. Every changed schema/action needs a real dispatcher-backed proof for *each* supported surface or a reviewed narrow exception, not just a catalog name.

## Pinned independent upstream source references

- `anomalyco/browse` at `e8c93e5ff84527c38fff293f9250992c462671d5` — inspected live Git tree (427 entries), `cli/src/mcp/execute.ts`, `cli/src/execute-realm/membrane-policy.ts`, `cli/src/network-capture/har-redaction.ts`, `cli/src/session-manager/handoff.ts`; other target source/tests to continue.
- `anomalyco/browser-control` at `9ea31dc454ea70aaa6582231285984e04f6d8a6f` — inspected live Git tree (267 entries), `src/execute.ts`, `src/flight-recorder.ts`; other transport and tests to continue.
- **Observed** Browse exposes a Playwright-like programmable `execute` tool, bounded script execution and realm membrane, snapshot helpers, explicit handoff, console and network capture; its tool definition explicitly warns the restricted realm is **not a security boundary** and says to treat code as running as the user.
- **Observed** Browser Control's executable imports Playwright and many Node facilities, with explicit page-recovery paths and source for CDP screencast/flight recorder. This is not evidence that importing its relay is safe for OpenFork's distinct external principals.
- **Decision ADR-01:** Deliver typed broker-owned compositional execution first (A), test a *bounded* Playwright feasibility spike (B) without privileges, and decline competing privileged relay (C) absent measured necessity and an independently defensible authority membrane. Preserve upstream attribution and license review prior to copying code; use upstream as behavioral research, not wholesale merge.

## Existing owner map: inspected actual dispatchers

- `packages/opencode/src/tool/browser/*` and `packages/opencode/src/browser/{shared,broker-client}.ts`: V1 native provider-visible operation/tool, per-action permission ask, typed inputs and broker relay.
- `packages/opencode/src/oxp/browser.ts`: OXP `browser.<operation>` schema and authority/revalidation; dispatches through shared `BrowserHostBroker` with an **external conversation principal**. This does not create a native Session.
- `packages/core/src/browser/host-broker.ts`: shared service owns host callback registration, principal/tab routing and broker dispatch.
- `packages/desktop/src/main/browser/{host,operations,contracts}.ts`: host callback and Electron webview implementation, including CDP control.
- `packages/desktop/src/main/browser/extension-bridge/*`: Chrome lane forwarding via existing authenticated bridge.
- `extensions/chrome/src/background/{sw,dispatch-policy,debugger,snapshot-refs}.ts`: Chrome MV3 service worker, CDP operations, debugger policy and service-worker-resilient snapshot refs; `extensions/chrome/host/native-host.ts` remains Chrome-launched.
- `packages/opencode/src/exchange/tool-coverage.ts`, V1 ToolRegistry, OXP parity verifier and other surface dispatchers must be checked again **for every future new operation**, not inferred from these names.

## Milestones and observed progress

| ID | Dependency | Outcome and deliverable | Proof and current status |
|---|---|---|---|
| M0 | none | Reconcile live tree; inspect contracts, incidents, baseline and owners | **PASS for scoped inspection**. HEAD/worktree count established, no destructive operations. Browser live status remains independent. |
| M1 | M0 | Correct click/key/type/scroll/wait/evaluate semantics and truthful page-state receipts in both lanes | **SOURCE IMPLEMENTED; LIVE GATE OPEN.** Shared CDP execution, actual trusted input/keyboard events, explicit nested-scroll and wait predicates exercised in isolated Chrome CDP fixture. Installed Chrome and Electron side-by-side still unverified. |
| M2 | M1 | Accessible snapshot, bounded deltas, semantic role/name/testid/frame/shadow traversal, explicit locator uniqueness/actionability, invalidation on nav/mutation | **SOURCE IMPLEMENTED; LIVE GATE OPEN.** Chrome and Electron typed query schema parity, bounded 20k DOM scan, explicit same-origin iframe/open shadow scopes, 21k-node synthetic fixture; full installed visual parity pending. |
| M3 | M1,M2 | Typed first-party `browser.batch` with sequential owner-authorized leaf calls, assertions, conditions, timeouts, cancellations, step receipts | **SOURCE IMPLEMENTED; LIVE GATE OPEN.** Native V1, OXP, OFXP sequential per-leaf authority and certainty tests pass. Installed host, ACP/MCP variants still unverified. |
| M4 | M3 | Bounded Playwright-CDP compatibility feasibility spike with no persistence or broader privilege; C architecture rejection/acceptance ADR | **RESEARCH STARTED**. Upstream source pinned and key engines examined. No new relay introduced. |
| M5 | M1,M2 | Per-owned-tab console errors, bounded requests/responses, redaction-before-persistence, privacy-safe HAR export, capture start/status/stop/cancel | **SOURCE IMPLEMENTED; LIVE GATE OPEN.** Opaque request correlation IDs, bounded sanitized HAR, serialized CDP cleanup, canary/principal isolation tests. |
| M6 | M2,M3 | Explicit tab share/claim, pause for human, verified continue/release, owner-bound handoff/session recovery | **PARTIAL SOURCE IMPLEMENTED.** `browser_release` native/OXP/OFXP; broker no-reclaim fence, independent Desktop-host fence, Chrome MV3 `storage.session` fence surviving service-worker restarts, strict host-confirmed user assignment and reserved exact-tab human-control envelope. **Outstanding:** independently certified full-browser/host restart persistence, explicit pause/resume UX and installed flow. |
| M7 | M1,M5 | Continuous Chrome recording and bounded MP4/WebM artifact lifecycle distinct from SnapEye; cancellation and media validity | **SOURCE IMPLEMENTED FOR JPEG-SEQUENCE AND OPTIONAL MUTED VP8/WebM; LIVE GATE OPEN.** Webview and Chrome MV3 bounded CDP; private Chrome→Desktop Native Messaging; optional FFmpeg; actual ffprobe-validated VP8 from isolated Chrome CDP. GIF, MP4, audio, irregular frame timing, encoder deployment and installed-extension certification remain open. |
| M8 | M2,M3,M5,M6,M7 | Restart/disconnect/debugger contention/size-budget/multi-principal/cancellation negative tests | **PARTIAL PASS.** Lost mutation outcomes, late CDP start/stop cleanup, stale tabs, foreign principals, frame zeroization, aborted requests and size budgets. Installed reboot/reconnect adversarial validation open. |
| M9 | M1-M8 | Native V1, lazy/Code Mode, OXP, ACP, OFXP, MCP executable matrix and narrow reviewed exceptions | **PARTIAL PASS.** Native/OXP/OFXP shared operation schemas and V1 batch, OXP parity ledger; ACP/MCP installed executable matrix still open. |
| M10 | M1-M9 | Deterministic Chrome + Electron benchmark corpus with real page-state oracles, latency/roundtrips/bytes/CPU/memory/recovery | **ISOLATED CHROME MICROBENCH PASS; BROADER BENCH OPEN.** 21k synthetic DOM, 15 samples per operation, bounded query median 2.99ms/p95 5.35ms; snapshot median 11.14ms/p95 15.27ms. Not production host performance. |
| M11 | M1-M10 | Source/build/installed-host verification; adversarial review and release evidence/handoff | **SOURCE BUNDLE GENERATED; LIVE BLOCKED.** Chrome SW bundle built in-memory without broad deletions. Installed Chrome/Desktop user-authorized activation and independent acceptance remain required. |

### Current M1 implementation locations

- **New pure shared modules:** `packages/desktop/src/main/browser/cdp-input.ts` (key/modifier CDP encoding), `browser-evaluation.ts` (explicit argument execution and UTF-8 budgets), `browser-wait.ts` (condition/element-state script generation), `browser-scroll.ts` (nested scroll with measured positions).
- **Modified executable handlers:** `extensions/chrome/src/background/sw.ts`, `extensions/chrome/src/background/dispatch-policy.ts`, `packages/desktop/src/main/browser/operations.ts`.
- **New focused tests:** `packages/desktop/src/main/browser/{cdp-input,browser-evaluation,browser-dom-fixtures}.test.ts`; modified existing `extensions/chrome/src/background/{sw-external,dispatch-policy}.test.ts`. No test production discovery files touched.
- **Verified targeted runs:** Desktop `bun test src/main/browser/browser-dom-fixtures.test.ts src/main/browser/browser-evaluation.test.ts src/main/browser/cdp-input.test.ts src/main/browser/operations.test.ts` -> **30 pass, 0 fail**. Chrome `bun test src/background/dispatch-policy.test.ts src/background/sw-external.test.ts` -> **14 pass, 0 fail** (prior to latest scroll handler modification; rerun required). These are mock-CDP/source tests with pure simulated DOM behavior, **not** installed Chrome acceptance.
- **Typecheck:** `bun run typecheck` in Desktop failed in unrelated `packages/app/src/components/prompt-input/submit.ts`, OXP activity/pages, session types. No browser-file error in captured output. `packages/opencode` typecheck pending process completion. No inferred green build.

## Twelve acceptance contracts — verified only at actual scope

| AC | Release contract | Evidence required | Status |
|---|---|---|---|
| AC01 | Dirty tree and host architecture preserved | Initial/final porcelain delta, modified-file ownership, no destructive side effects | **SCOPED PASS**, final reconciliation pending |
| AC02 | Modifier clicks, keyboard chords and native page editing fidelity | CDP event assertions plus Chrome and Electron *real* React input/click/keyboard event counters | **PARTIAL**, isolated real Chrome CDP verifies native events; installed Chrome and real Electron React not certified |
| AC03 | Evaluate argument/UTF-8/result, complete wait schema and nested scrolling | Runtime fixtures for args/size, selector/text/url/expression and target states, measured nested scroll | **PARTIAL**, isolated browser and dispatcher tests pass; installed host/cancellation cases open |
| AC04 | Chrome and Electron semantic equivalence | Same fixtures executed through each live lane, comparable results/errors | **OPEN** for installed browser parity despite shared schema |
| AC05 | Semantic snapshots and stale unambiguous targeting | Portal, dynamic DOM, shadow, iframe, multi-match, aria/testid, bounded diffs, failed stale references | **PARTIAL**, isolated Chrome scope/stale/overlay tests pass; same installed/browser+Electron corpus open |
| AC06 | Typed composable batches under per-leaf authority | Real broker dispatcher, prompt permission, revocation, ownership, effect-certainty/cancel negative tests | **PARTIAL**, native/OXP/OFXP tests pass; installed host end-to-end open |
| AC07 | Governed programmable execution decision | B spike against real tab, authority/latency measurements, threat model, ADR C | **OPEN** |
| AC08 | Console, network, HAR confidentiality and bounds | CDP tests, redaction mutation tests, secret canaries absent from output/disk | **PARTIAL**, canary/network/frame tests pass; installed capture still unverified |
| AC09 | Human handoff explicit and safe | Claim/pause/continue/release tests, denial/timeout and ack != webpage success | **PARTIAL**, broker + Desktop HTTP + extension-control schema tested; restart durability and installed UI unverified |
| AC10 | Real bounded Chrome video | Decoder-validated playable media, limits, crash/cancel/tab-close tests, attachments | **PARTIAL**, real isolated CDP JPEG → FFmpeg/libvpx → ffprobe VP8 confirmed; installed MV3 bridge still unverified |
| AC11 | Every applicable executable tool surface | Native/lazy/Code/OXP/OFXP/ACP/MCP dispatcher integration with exceptions + ledger | **PARTIAL**, V1/OXP/OFXP source tests pass, ACP/MCP parity gate incomplete |
| AC12 | Installed Chrome + Electron and benchmark parity | Independent installed-build tests and reproducible CPU/latency/bytes/recovery benchmark corpus | **BLOCKED** live Chrome reload not authorized/verified; benchmark open |

**Completion rule:** No AC advances to verified on a build, mock, map, availability label or transport acknowledgment alone when its criterion requires real page-state or runtime integration.

## Threat model, adversarial review, and decision gates

- **Cross-principal:** attacker asks to act on a foreign tab or uses a stale tab ID. Broker must deny *before* CDP/screenshot; never return foreign owner URLs, cookies, request headers or recordings.
- **Mutation replay:** host disconnects after CDP dispatch but before reply. Receipt must be `dispatched_unconfirmed`, no automatic replay and no fabricated operation success.
- **Permission downgrade:** `wait_for.expression` evaluates arbitrary JS; native tool must require `browser.evaluate`, not weaker `browser.interact`. OXP/OFXP authority must be tested for equivalent egress/leaf protection.
- **Ref spoof:** same snapshotVersion but DOM target replaced; metadata + owner + document epoch/actionability must reject, not use historical coordinate.
- **Capture leakage:** network auth headers, bodies, URL query tokens, cookies and non-text blobs must be redacted/dropped BEFORE persistence or model output. Tests use artificial canary credentials and deny on ambiguous content.
- **Resource pressure:** packet, frame, screenshot, body, DOM size, elapsed time and replay/record buffers all have explicit ceilings; a stop/abort must terminate live capture.
- **Debugger contention:** DevTools and other extensions may own the CDP attach; failures must be typed, not switch to active Chrome tab or bypass to a new relay.
- **Functional falsification:** CDP `Input.dispatchMouseEvent`, `Input.dispatchKeyEvent`, `Input.insertText` and `Runtime.evaluate` can return success when page listeners or React state do not update. The test oracle must be actual input/change/key/mouse event records and rendered application state.

## 2026-11-07 execution evidence and next gates

- **Core broker:** `bun test test/browser/host-broker.test.ts` → **80 pass, 0 fail**. `bun run typecheck` → **PASS**. Covers owner release/no automatic reclaim, strict host ACK, bearer-authenticated exact-tab user-control envelope, malicious agent attempt to run `set_tab_owner` denied BEFORE host forwarding.
- **OpenFork tool/exchange/OXP/OFXP:** targeted eight-file suite covering browser batches, shared contracts, exchange certainty, native/OXP/OFXP, server HTTP reachability and parity matrix → **65 pass, 0 fail**. `bun run typecheck` → **PASS**.
- **Desktop:** five-file browser test suite including `host`, `operations`, optional WebM/ffprobe encoder, observation and extension bridge → **85 pass, 0 fail** before final control-envelope additions. Follow-up host/bridge suite → **48 pass, 0 fail**. Combined Desktop `bun run typecheck` remains **FAIL** in unrelated App files: `oxp-activity-page.tsx`, `oxp-invocation-detail.tsx`, `session.tsx`. No browser source errors in final captured typecheck output; **do not call this a green workspace build**.
- **Chrome:** five-file SW/recorder/native-principal/ref suite → **41 pass, 0 fail** before final human-control updates; targeted SW/shared protocol after the update → **27 pass, 0 fail**. Chrome capture tests also cover late-start races, canceled request IDs, superseding recordings and failed CDP stop ACK cleanup.
- **Real isolated Chromium:** `OPENFORK_EXERCISE_SCREENCAST=1` on `script/browser-vnext-chrome-fixture.ts` → **22 fixture assertions PASS**, real CDP JPEG capture (2 frames), locally encoded WebM checked by ffprobe: **VP8, 758×482, 9078 bytes**. This runs in a throwaway headless profile with installed extensions disabled, **not** user's actual installed MV3/Desktop pair.
- **Build safety:** Chrome background SW bundle is generated using `Bun.build` in memory and an exact-file byte comparison. Do **not** run the full `extensions/chrome/build.ts` here: it invokes a broad shell directory deletion. Do not assume source bundle output means the installed extension was reloaded.
- **Next P0:** certify the *actual installed* Desktop↔Native Messaging↔Chrome extension in a user-authorized controlled session, including release→manual reassign, trusted React interactions, record start/stop→decoded file, abort/host detach, and no raw-frame payload to OXP.
- **Next P1:** certify and, where necessary, persist no-reclaim protection across a **full broker + Desktop + Chrome process restart** (broker and Desktop in-memory fences plus Chrome session storage do not prove this case). Formalize the human pause/resume state machine and completion receipts; audit ACP/MCP tool surfaces and project-root authorization.
- **Next P2:** run same DOM/React/iframe/shadow fixtures on installed Chrome and Electron with benchmarks for wall-clock, CDP round trips, byte budgets, RSS, cancellation and restart recovery. Revisit bounded Playwright compatibility spike (M4), not an unowned privileged relay.

## Recovery / handoff

### November 7: user-owned tab discovery and explicit interaction scope

- **Root cause fixed in source:** OXP scoped its status inventory exclusively
  to the current external principal, making a user's existing tab ID
  undiscoverable while requiring that ID for explicit claim.
- **OXP-only discovery:** Status now exposes a default user-tab count and
  guidance and automatically includes up to 40 user-owned title/origin/ID
  descriptors with ordinary empty args. The user never has to instruct the
  agent to set a discovery flag. Optional includeUserTabs=false provides a
  caller-owned-only override. No private URL paths/query strings, local file
  paths or foreign-principal tabs; OFXP's separate privacy projection remains
  unchanged, including no human-tab count.
- **Model-facing discoverability:** The canonical OXP browser capability prose
  now explicitly says to call ordinary browser status for an existing tab,
  select the correct title/site, claim tabId, and then interact on that tabId.
  Status and claim schemas repeat the relevant execution guidance so the
  agent need not rely on a user-provided example prompt.
- **Exact tab selection:** Seven per-tab operation schemas previously omitted
  tabId: navigate/click/type/press/scroll/evaluate/wait_for. The optional
  explicit tabId now reaches the existing broker-owned authorization gate,
  preventing accidental use of a different most-recently-owned tab.
- **Actual dispatcher-backed test:** The OXP capability transport reaches the
  shared HTTP broker's registered callback and executes default (automatic)
  discovery status, a denied pre-claim press, a host-confirmed claim, an
  authorized post-claim press, and re-observation of the newly owned tab.
  No unauthorized keypress reaches the simulated callback host.
- **Current installed runtime remains old:** Browser status schema inspection
  from the running OXP connector did not yet advertise includeUserTabs.
  No Desktop/extension restart or installation was performed. Installed
  Chrome/Desktop acceptance and user-handoff process-restart verification
  remain open.

This campaign owns the scoped M1/M2/M3/M5/M6/M7/M8/M9/M10 browser files/tests explicitly detailed above; other concurrent dirty work remains independent. For rollback, restore *individual hunks against the pre-operation snapshot*, never run broad `git reset`/`restore`/`clean` on this dirty tree. No host restart, installed binaries, Chrome reload or deployment occurred. The November 6 Chrome incident requires a separate user-authorized installed Desktop/extension test. A generated source bundle is not an installed deployment; every unfinished acceptance gate remains OPEN rather than silently being counted as passed.
