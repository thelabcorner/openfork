# Chrome debugger warning infobar — launch-path and attachment-lifetime investigation (2026-11-07)

## Problem and historical context

The user repeatedly sees **“opencode for Chrome started debugging this browser”** while OpenFork controls Chrome. The banner is created by Chrome's `chrome.debugger.attach()` API, not by OpenFork's page UI; the extension cannot resize/remove Chrome's own infobar with CSS.

Prior September 12 intervention installed Chromium's **`--silent-debugger-extension-api`** switch on Chrome launch paths and restarted Chrome. That worked for that Chrome process but did not establish a guarantee for every future Windows launch path. The extension also already used conditional CDP attachment to avoid the warning on operations that need no debugger.

Chromium references:
- https://chromium.googlesource.com/chromium/src/+/refs/heads/main/chrome/browser/extensions/api/debugger/debugger_api.cc
- https://github.com/GoogleChrome/chrome-launcher/blob/main/docs/chrome-flags-for-tools.md
- https://developer.chrome.com/docs/extensions/reference/api/debugger

## Verified November 7 root cause

The regular Windows Chrome browser process (started October 22) was running **without** `--silent-debugger-extension-api`. Its taskbar shortcut and `ChromeHTML` URL handler had the switch, but `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\GoogleChromeAutoLaunch_...` was missing it. Hence a background auto-started Chrome instance could persist and be reused even when the user later opened Chrome via a correctly configured shortcut.

A separate Playwright headless Chrome process used the same `chrome.exe` executable, so a blanket by-exe process restart was both misleading and unsafe.

## Remediation applied

1. From the user's separate `chrome-silent-debugger` repository, ran its **59-test suite** and `install -FullCoverage -WhatIf`. Only the existing current-user Chrome auto-launch registry value needed a change.
2. Ran guarded `install -FullCoverage` with its write-ahead journal. Registry auto-launch now includes `--silent-debugger-extension-api`. The existing taskbar and URL handler still include it.
3. Ran **non-force** restart: three visible Chrome windows accepted normal close, but Chrome's old background process remained. The helper safely refused to kill it. Attempted normal Chrome `chrome://quit/` dispatch and narrowly scoped WM_CLOSE for the Chrome tray; the background process did not exit. **No force-close, mass kill, or manipulation of Chrome profile/session state occurred.**
4. Updated `chrome-silent-debugger/src/ChromeSilentDebugger.psm1` so its status/restart process selection excludes unrelated headless/remote-debugging-pipe Chrome; added tests and README. Its updated **63-test suite passes**.
5. In OpenFork's `extensions/chrome/src/background/sw.ts`, a broker-authorized `release` or `set_tab_owner` now detaches the existing debugger after releasing recording/observation resources, preventing stale CDP control and a lingering warning on human handoff. Updated SW tests and rebuilt `sw.bundle.js`. Chrome regression suite: **38 passed**, `bun build.ts --check` passed.
6. `extensions/chrome/build.ts` now uses in-memory build artifacts without recursively deleting the shared `.build-tmp` folder (previously the builder removed it even when unrelated users had placed files there).

## Exact acceptance state

- Installed **Windows launch paths**: all discovered current-user Chrome launch surfaces contain the switch; managed journal installed.
- **Running ordinary Chrome process**: still does **not** have the switch. A process cannot adopt a startup flag retroactively.
- **Live banner-suppression outcome**: **NOT YET CERTIFIED**. Chrome must fully exit (including background icon) and restart from the configured launcher. No automatic restart should force-kill a separate Playwright instance or remove unsaved Chrome session data.
- Extension source changes require a reload of the unpacked Chrome extension (or a clean Chrome restart).
- No Chrome executable or profile/Local State files were patched. The command-line flag hides the security indicator for **all** extensions using `chrome.debugger`, not only OpenFork; it does not grant new debugger permission.

### Safe final verification

Exit **regular Chrome** using the system-tray icon's **Exit** command (after preserving open work), then launch through its pinned taskbar shortcut. Verify the ordinary Chrome master process command line contains `--silent-debugger-extension-api`; do not count headless Playwright. Trigger one owned Chrome extension CDP snapshot, confirm the warning infobar does not appear, release the tab, and confirm Chrome remains responsive. Do not claim deployment success before this visual check.

### Entry-point matrix

| Surface | Owner | Relevance |
| --- | --- | --- |
| Native OpenFork browser Session | BrowserHostBroker / native Session tools | Chrome lane uses extension's CDP attachment rules |
| OXP/OFXP browser capability | Same broker, authorized external principal | Same Chrome extension release semantics; no fake Session |
| ACP/MCP-adapted Session tool | Native authorized dispatch | Same extension lane and debugger release behavior |
| Embedded Electron webview | Electron CDP/BrowserEngine | No Chrome extension debugger infobar; not a valid acceptance substitute |
| Chrome startup | Windows Chrome process | Only supported global infobar suppression switch; requires process start |
