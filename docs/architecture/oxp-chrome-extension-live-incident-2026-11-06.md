# OXP Chrome extension bridge — installed-build live incident (2026-11-06)

## Scope

This incident concerns **the installed Google Chrome extension Native Messaging bridge** (`args.lane = "chrome"`), **not** the embedded Electron `webview` browser. They are separate execution lanes and must have independent acceptance gates.

## Live observations (Nov 6, 2026)

- Installed OpenFork Dev/OXP: connected, OXP browser grant true.
- Desktop callback initially healthy on loopback, with Chrome native relay nominally connected.
- `OXP browser.status` timed out at 10 seconds and at 2.5 seconds.
- A direct authenticated `POST /v1/browser/request` for read-only status reached BrowserHost and returned `BrowserTimeout` after 3.5 seconds.
- A single explicit `browser.open` call with `lane:"chrome", newTab:true, url:"https://example.com/"` also timed out after 4.5 seconds. **Do not replay without first checking Chrome state**; dispatched mutation outcome is unconfirmed.
- A separate `lane:"webview"` open → snapshot → PNG/JPEG screenshot → close worked. This proves the sidecar/host broker path, **not** Chrome Native Messaging.
- Chrome's native-host Bun PID 28132 and main Chrome process had been running since **October 22**, but `extensions/chrome/host/native-host.ts` and bundled MV3 service-worker code had been updated October 31. Therefore a restart of OpenFork Dev by itself did not load the newer Chrome extension/native-host code.

## Discovery-file collateral defect and containment

While investigating, the Desktop `host.test.ts` suite was executed on the same Windows workstation as a running OpenFork install. The test instantiated BrowserHost with default production `browser-host.json` paths. Its start overwrote the live host's aliases and its stop unconditionally deleted them. This is a **test isolation defect and a potential production multi-host ownership race**. We isolated every test host (`hostConfigPaths: []` by default in the suite) and added an exact temp-path test for two overlapping host lifetimes.

After the stale Oct 22 native-host PID was stopped, Chrome launched a fresh Bun native host but could not find any of the six expected host discovery files. The running Desktop callback was still listening and the sidecar browser status then completed quickly, but `chrome.attached:false`. No arbitrary token was fabricated, exported, logged, or obtained via process memory.

## Source repairs

- `packages/desktop/src/main/browser/extension-bridge/extension-bridge.ts`: a connected-but-unresponsive Chrome relay cannot block browser.status; bounded optional refresh reports cached Chrome mirror.
- `packages/desktop/src/main/browser/extension-bridge/extension-host.ts`: timed-out messages are removed from the queue or explicitly aborted if already delivered.
- `packages/desktop/src/main/browser/host.ts`: browser host cleanup deletes only discovery files whose URL/token match this host; heartbeat/manual registration repairs missing aliases using exclusive-create semantics; configurable path injection isolates tests.
- `packages/desktop/src/main/browser/host.test.ts`: all mock BrowserHosts are explicitly forbidden from touching production discovery aliases; regression verifies owner-safe cleanup and repair after a missing file.
- `packages/desktop/src/main/browser/extension-bridge/integration-e2e.test.ts`: regressions for hung Chrome status and queued-request timeout.

## Proof and remaining gate

- 43 targeted Desktop host/extension-bridge tests passed (0 failed).
- 14 native-host/MV3 service-worker tests passed (0 failed).
- Electron desktop build and Windows x64 NSIS installer completed; packaged OXP tunnel-client verification passed.
- Desktop package-wide typecheck failed only in unrelated pre-existing app-layer model-route and UI types, with no reported error in modified bridge/host files.
- The **live Chrome extension lane has NOT yet passed end-to-end acceptance** after the corrected build is installed. Testing must use `lane:"chrome"` explicitly, first `browser.status` and `chrome.attached:true`, then one owned-tab Chrome open, snapshot and screenshot, and close. Never substitute a successful webview capture for that proof.

## Recovery and retest

Reinstall the new dev installer from `packages/desktop/dist/installers/oxp-chrome-extension-repair-20261106/openfork-desktop-win-x64.exe` and fully relaunch Desktop (not a UI refresh) to republish the real callback discovery files. Chrome native-host polling will then rediscover the current Desktop listener. Reload the unpacked Chrome extension via `chrome://extensions` so its MV3 worker uses the bundled October 31 code instead of a retained October 22 worker. Then retry OXP `browser.status` and `lane:"chrome"` operations. Keep other browser tabs and agent sessions intact; do not restart Chrome globally. After these steps, classify real Chrome results independently from Electron webview.

This report is evidence, not a claim that the installed Chrome path has been repaired before retest.
