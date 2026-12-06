import { autopsyMark } from "./autopsy-timing" // STARTUP-AUTOPSY: temporary probe, see 02-main-process.md
import { randomUUID } from "node:crypto"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import * as http from "node:http"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { getCACertificates, setDefaultCACertificates } from "node:tls"
import type { Event } from "electron"
import { app, BrowserWindow, dialog } from "electron"
import { Deferred, Effect, Fiber } from "effect"
import type { ServerReadyData } from "../preload/types"
import { checkAppExists, resolveAppPath } from "./apps"
import { CHANNEL } from "./constants"
import { registerIpcHandlers, sendDeepLinks, sendMenuCommand } from "./ipc"
import { forwardInitializationFailure } from "./initialization"
import { exportDebugLogs, initCrashReporter, initLogging, netLogEnabled, startNetLog, write as writeLog } from "./logging"
import { createMenu } from "./menu"
import {
  finishFirstLaunchOnboarding,
  initializeOldLayoutEligibility,
  isFirstLaunchOnboardingPending,
  isOldLayoutEligible,
} from "./onboarding"
import {
  getDefaultServerUrl,
  preferAppEnv,
  setDefaultServerUrl,
  spawnLocalServer,
  type SidecarListener,
} from "./server"
import { createMobileHandshake } from "./mobile-handshake"
import { reapPreviousSidecar } from "./sidecar-reaper"
import { createSidecarReadiness } from "./sidecar-readiness"
import { createSidecarStatus } from "./sidecar-status"
import { setupAutoUpdater, showUpdaterDialog } from "./updater"
import { safeWebContentsURL } from "./window-state"
import { migrateLegacyUserData, USER_DATA_NAMES } from "./user-data"
import {
  getLastFocusedWindow,
  registerRendererProtocol,
  setRelaunchHandler,
  setAppQuitting,
  setBackgroundColor,
  setDockIcon,
  restoreMainWindows,
  showMainWindows,
} from "./windows"
import { createWslServersController } from "./wsl/servers"
import { registerWslIpcHandlers } from "./wsl/ipc"
import { spawnWslSidecar } from "./wsl/sidecar"
import { migrate } from "./migrate"
import { cleanupStoreFiles } from "./store-cleanup"
import { startBackgroundCli } from "./background-cli"
import { nativeT, setNativeTranslations } from "./native-translations"
import { createDesktopNotifications } from "./notification-target"
import { reconcileWindowsNotificationIdentity } from "./notification-identity"
import { BrowserEngine, resolveGuestPreloadPath } from "./browser"
import { ClipboardHost } from "./clipboard/host"
import { createWindowsNativeBackend } from "./clipboard/win32-backend"
import { loadWindowsClipboardNative } from "./clipboard/win32-native"
import { registerBrowserIpcHandlers } from "./ipc"
import { RendererTrust } from "./browser/renderer-trust"
import { wireWebviewHardening } from "./windows"
import { OxpController } from "./oxp/controller"
import { registerOxpIpc } from "./oxp/ipc"
import { registerCompletionConfirmationIpc } from "./completion-confirmation-ipc"
import type { LocalCompletionTarget } from "./completion-confirmation"
import { OxpCredentials } from "./oxp/credentials"
const APP_NAMES: Record<string, string> = {
  dev: "OpenFork Dev",
  beta: "OpenFork Beta",
  prod: "OpenFork",
}
const APP_IDS: Record<string, string> = {
  dev: "ai.openfork.desktop.dev",
  beta: "ai.openfork.desktop.beta",
  prod: "ai.openfork.desktop",
}
const SOURCE_APP_ID = "ai.openfork.desktop.source-dev"
const SOURCE_TOAST_CLSID = "{4B2A1B50-D717-43AB-AE65-DA57D792B84D}"
// Stable per-channel CLSIDs: Electron otherwise generates a new activator
// each run, which cannot match a persistent Windows Start Menu shortcut.
const PACKAGED_TOAST_CLSIDS: Record<string, string> = {
  dev: "{AD18781A-7E56-5A28-B5D5-2DFAB15E4E37}",
  beta: "{10F19CEE-F5FA-5C0D-A842-0AB6CD746B84}",
  prod: "{78D78E90-FB22-5EB7-82CD-686A69561D4C}",
}
const TEST_ONBOARDING = process.env.OPENCODE_TEST_ONBOARDING === "1"
const SIDECAR_VERSION = process.env.OPENCODE_SIDECAR_V2 === "1" ? "v2" : "v1"
const jsCallStackFeature = "DocumentPolicyIncludeJSCallStacksInCrashReports"
const rendererHeapLimitMb = 16 * 1024
let logger: ReturnType<typeof initLogging>
let server: SidecarListener | null = null
const sidecarReadiness = createSidecarReadiness<ServerReadyData>()
let localCompletionTarget: LocalCompletionTarget | undefined
let sidecarShutdownRequested = false
let browserEngine: BrowserEngine | null = null
let clipboardHost: ClipboardHost | null = null
const pendingDeepLinks: string[] = []
const sidecarStatus = createSidecarStatus()
function useEnvProxy() {
  try {
    // Electron 41.2 runs Node 24.14.1; latest @types/node@24 is 24.12.2.
    ;(http as any).setGlobalProxyFromEnv()
  } catch (error) {
    if (logger) logger.warn("failed to load proxy environment", error)
  }
}
function emitDeepLinks(urls: string[]) {
  if (urls.length === 0) return
  pendingDeepLinks.push(...urls)
  const win = getLastFocusedWindow()
  if (win) sendDeepLinks(win, urls)
}
async function killSidecar() {
  if (!server) return
  const current = server
  server = null
  await current.stop()
}
function ensureLoopbackNoProxy() {
  const loopback = ["127.0.0.1", "localhost", "::1"]
  const upsert = (key: string) => {
    const items = (process.env[key] ?? "")
      .split(",")
      .map((value: string) => value.trim())
      .filter((value: string) => Boolean(value))
    for (const host of loopback) {
      if (items.some((value: string) => value.toLowerCase() === host)) continue
      items.push(host)
    }
    process.env[key] = items.join(",")
  }
  upsert("NO_PROXY")
  upsert("no_proxy")
}
const main = Effect.gen(function* () {
  autopsyMark("main-body-start") // STARTUP-AUTOPSY
  // on macOS apps run in `/` which can cause issues with ripgrep
  try {
    process.chdir(homedir())
  } catch {}
  process.env.OPENCODE_DISABLE_EMBEDDED_WEB_UI = "true"
  const appId = app.isPackaged ? APP_IDS[CHANNEL] : SOURCE_APP_ID
  const userDataChannel = app.isPackaged ? CHANNEL : "dev"
  const onboardingTestRoot = ((): string | undefined => {
    if (!TEST_ONBOARDING) return
    const root = join(tmpdir(), `opencode-onboarding-${randomUUID()}`)
    rmSync(root, { recursive: true, force: true })
    ;["data", "config", "cache", "state", "desktop", "session"].forEach((dir) =>
      mkdirSync(join(root, dir), { recursive: true }),
    )
    process.env.OPENCODE_DB = ":memory:"
    process.env.XDG_DATA_HOME = join(root, "data")
    process.env.XDG_CONFIG_HOME = join(root, "config")
    process.env.XDG_CACHE_HOME = join(root, "cache")
    process.env.XDG_STATE_HOME = join(root, "state")
    return root
  })()
  app.setName(app.isPackaged ? APP_NAMES[CHANNEL] : "OpenFork Dev")
  app.setAppUserModelId(appId)
  const toastClsid = app.isPackaged ? PACKAGED_TOAST_CLSIDS[CHANNEL]! : SOURCE_TOAST_CLSID
  if (process.platform === "win32") app.setToastActivatorCLSID(toastClsid)
  const canonicalUserData = onboardingTestRoot
    ? join(onboardingTestRoot, "desktop")
    : yield* Effect.promise(() => migrateLegacyUserData(app.getPath("appData"), userDataChannel))
  app.setPath(
    "userData",
    canonicalUserData,
  )
  if (onboardingTestRoot) app.setPath("sessionData", join(onboardingTestRoot, "session"))
  initializeOldLayoutEligibility(app.getPath("userData"))
  logger = initLogging()
  initCrashReporter()
  // Created before anything can spawn a backend: `handshake.env` has to reach
  // the sidecar, and `handshake.revoke()` has to be reachable from every
  // teardown path below.
  const handshake = createMobileHandshake({
    packaged: app.isPackaged,
    channel: CHANNEL,
    onLog: (message, meta) => logger.log(message, meta),
  })
  const desktopCredentials = new OxpCredentials(app.getPath("userData"))
  const oxpController = new OxpController(app.getPath("userData"), desktopCredentials)
  const wslServers = createWslServersController(
    app.getVersion(),
    async (distro) => {
      logger.log("spawning wsl sidecar", { distro })
      return spawnWslSidecar(distro, {
        onLine: (line) => logger.log("wsl sidecar", { distro, stream: line.stream, text: line.text }),
      })
    },
    {
      logger: {
        log: (message, meta) => logger.log(message, meta),
        error: (message, meta) => logger.error(message, meta),
      },
    },
  )
  let stopSidecarsInFlight: Promise<void> | undefined
  let sidecarsTeardownFinished = false
  const stopSidecars = () => {
    sidecarShutdownRequested = true
    return (stopSidecarsInFlight ??= (async () => {
      handshake.revoke()
      let firstError: unknown
      try {
        await oxpController.shutdown()
      } catch (error) {
        firstError = error
      }
      try {
        await killSidecar()
      } catch (error) {
        firstError ??= error
      }
      try {
        wslServers.stopAll()
      } catch (error) {
        firstError ??= error
      }
      if (firstError) throw firstError
    })().finally(() => {
      sidecarsTeardownFinished = true
    }))
  }
  const relaunch = () => {
    setAppQuitting()
    void stopSidecars().finally(() => {
      app.relaunch()
      app.quit()
    })
  }
  try {
    setDefaultCACertificates([...new Set([...getCACertificates("default"), ...getCACertificates("system")])])
  } catch (error) {
    logger.warn("failed to load system certificates", error)
  }
  logger.log("app starting", {
    version: app.getVersion(),
    packaged: app.isPackaged,
    onboardingTest: Boolean(onboardingTestRoot),
  })
  ensureLoopbackNoProxy()
  useEnvProxy()
  app.commandLine.appendSwitch("proxy-bypass-list", "<-loopback>")
  const jsFlags = app.commandLine.getSwitchValue("js-flags")
  if (!/(?:^|\s)--max-old-space-size(?:=|\s)\S+/.test(jsFlags)) {
    const heapFlag = `--max-old-space-size=${rendererHeapLimitMb}`
    app.commandLine.appendSwitch("js-flags", jsFlags ? `${jsFlags} ${heapFlag}` : heapFlag)
  }
  const features = app.commandLine.getSwitchValue("enable-features")
  app.commandLine.appendSwitch("enable-features", features ? `${jsCallStackFeature},${features}` : jsCallStackFeature)
  if (!app.isPackaged) app.commandLine.appendSwitch("remote-debugging-port", "9222")
  if (!app.requestSingleInstanceLock()) {
    app.quit()
    return
  }
  preferAppEnv(app.getPath("userData"))
  app.on("second-instance", (_event: Event, argv: string[]) => {
    const urls = argv.filter((arg: string) => arg.startsWith("opencode://"))
    if (urls.length) {
      logger.log("deep link received via second-instance", { urls })
      emitDeepLinks(urls)
    }
    const win = getLastFocusedWindow()
    if (win) {
      win.show()
      win.focus()
    }
  })
  app.on("open-url", (event: Event, url: string) => {
    event.preventDefault()
    logger.log("deep link received via open-url", { url })
    emitDeepLinks([url])
  })
  let quitTeardownStarted = false
  app.on("before-quit", (event) => {
    setAppQuitting()
    if (sidecarsTeardownFinished) return
    event.preventDefault()
    if (quitTeardownStarted) return
    quitTeardownStarted = true
    void stopSidecars()
      .catch((error) => writeLog("oxp", "bounded application teardown reported an error", undefined, "error"))
      .finally(() => app.quit())
  })
  app.on("will-quit", () => {
    setAppQuitting()
  })
  app.on("child-process-gone", (_event, details) => {
    writeLog("utility", "child process gone", { details }, "error")
  })
  app.on("render-process-gone", (_event, webContents, details) => {
    writeLog("window", "app render process gone", { url: safeWebContentsURL(webContents), details }, "error")
  })
  setRelaunchHandler(() => {
    relaunch()
  })
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      setAppQuitting()
      void stopSidecars().finally(() => app.quit())
    })
  }
  const serverReady = Deferred.makeUnsafe<ServerReadyData, unknown>()
  autopsyMark("whenReady-wait-start") // STARTUP-AUTOPSY
  yield* Effect.promise(() => app.whenReady())
  autopsyMark("whenReady-done") // STARTUP-AUTOPSY
  if (process.platform === "win32" && !TEST_ONBOARDING) {
    const identityResult = reconcileWindowsNotificationIdentity({
      packaged: app.isPackaged,
      appId,
      sourceAppId: SOURCE_APP_ID,
      toastClsid,
      shortcutName: app.getName(),
      executable: process.execPath,
      appPath: process.argv[1] ? resolve(process.argv[1]) : app.getAppPath(),
      appData: app.getPath("appData"),
    })
    if (identityResult !== "none") logger.log("Windows notification shortcut identity", { result: identityResult })
  }
  let notificationWindowsReady = false
  const desktopNotifications = createDesktopNotifications((deepLink) => {
    emitDeepLinks([deepLink])
    // Activation may be delivered during cold startup. The initial restore
    // below owns that phase; once initialized, a toast click must also restore
    // a window when the last window was closed/hidden.
    if (notificationWindowsReady) showMainWindows()
  })
  // Read only OXP's tiny non-secret lifecycle config on the startup path.
  // Keyring work, endpoint creation, and tunnel processes remain lazy.
  yield* Effect.promise(() => oxpController.initialize())
  if (!TEST_ONBOARDING) migrate()
  autopsyMark("migrate-done") // STARTUP-AUTOPSY
  // `opencode://` is a retained compatibility protocol, but OpenFork owns the
  // handler. Electron's default-app mode on Windows otherwise registers bare
  // electron.exe without the app argument, which can leave a broken handler (or
  // stale stock OpenCode icon) after development launches.
  if (process.defaultApp && process.argv[1]) {
    app.setAsDefaultProtocolClient("opencode", process.execPath, [resolve(process.argv[1])])
  } else {
    app.setAsDefaultProtocolClient("opencode")
  }
  registerRendererProtocol()
  wireWebviewHardening(resolveGuestPreloadPath())
  setDockIcon()
  const updater = yield* Effect.promise(() => setupAutoUpdater(stopSidecars))
  autopsyMark("updater-configured") // STARTUP-AUTOPSY
  const menuDeps = {
    trigger: (id: string) => {
      const win = getLastFocusedWindow()
      if (win) sendMenuCommand(win, id)
    },
    checkForUpdates: () => {
      if (updater) void showUpdaterDialog(updater, true)
    },
    relaunch,
  }
  const rendererTrust = new RendererTrust()
  for (const win of BrowserWindow.getAllWindows()) rendererTrust.register(win.webContents)
  app.on("browser-window-created", (_event, win) => {
    rendererTrust.register(win.webContents)
    win.webContents.once("destroyed", () => rendererTrust.unregister(win.webContents.id))
  })
  registerIpcHandlers({
    killSidecar: async () => {
      try {
        await oxpController.shutdown()
      } finally {
        await killSidecar()
      }
    },
    relaunch,
    awaitInitialization: Effect.fnUntraced(
      function* () {
        logger.log("awaiting server ready")
        const res = yield* Deferred.await(serverReady)
        if (sidecarReadiness.get() !== res) throw new Error("The local OpenFork runtime is no longer running")
        logger.log("server ready", { url: res.url })
        return res
      },
      (e) => Effect.runPromise(e),
    ),
    getSidecarURL: () => sidecarReadiness.get()?.url ?? null,
    rendererTrust,
    consumeInitialDeepLinks: () => pendingDeepLinks.splice(0),
    getDefaultServerUrl: () => getDefaultServerUrl(),
    showNotification: (input) => desktopNotifications.show(input),
    setDefaultServerUrl: (url) => setDefaultServerUrl(url),
    isFirstLaunchOnboardingPending,
    finishFirstLaunchOnboarding,
    isOldLayoutEligible,
    getDisplayBackend: async () => null,
    setDisplayBackend: async () => undefined,
    checkAppExists: (appName) => checkAppExists(appName),
    resolveAppPath: async (appName) => resolveAppPath(appName),
    updater: updater ?? undefined,
    showUpdater: () => {
      if (updater) void showUpdaterDialog(updater, true)
    },
    setBackgroundColor: (color) => setBackgroundColor(color),
    exportDebugLogs: () => exportDebugLogs(),
    recordFatalRendererError: (error) => writeLog("renderer", "fatal renderer error", { ...error }, "error"),
    setNativeTranslations: (bundle) => {
      if (setNativeTranslations(bundle)) createMenu(menuDeps)
    },
    sidecarStatus,
  })
  registerWslIpcHandlers(wslServers)
  autopsyMark("ipc-registered") // STARTUP-AUTOPSY (includes draft-store sqlite open + orphan scan)
  // Browser engine: guest registry + CDP control + arbitration + host bridge.
  // Constructed once; start() (host hello) happens after the sidecar is up.
  browserEngine = new BrowserEngine({
    windowId: app.isPackaged ? APP_IDS[CHANNEL] : "dev",
    sidecarProvider: () => {
      const ready = sidecarReadiness.get()
      return ready
        ? { url: ready.url, username: ready.username ?? "opencode", password: ready.password ?? "" }
        : null
    },
    broadcast: (channel, payload) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed() || win.webContents.isDestroyed()) continue
        win.webContents.send(channel, payload)
      }
    },
    getLastFocusedWebContents: () => getLastFocusedWindow()?.webContents ?? null,
    recordingDirectory: join(app.getPath("userData"), "browser-recordings"),
    logger: {
      log: (message, meta) => writeLog("browser", message, meta as Record<string, unknown>),
      error: (message, meta) => writeLog("browser", message, meta as Record<string, unknown>, "error"),
    },
  })
  registerBrowserIpcHandlers(browserEngine, rendererTrust)
  registerOxpIpc(oxpController, rendererTrust)
  registerCompletionConfirmationIpc(rendererTrust, () =>
    !sidecarShutdownRequested && server && localCompletionTarget?.url === sidecarReadiness.get()?.url
      ? localCompletionTarget : undefined)
  if (updater) {
    void updater.start()
    const updateTimer = setInterval(() => void updater.check(), 10 * 60 * 1000)
    updateTimer.unref()
    app.once("will-quit", () => clearInterval(updateTimer))
  }
  if (netLogEnabled()) {
    yield* Effect.promise(() => startNetLog()).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          logger.warn("failed to start net log", error)
        }),
      ),
    )
  }
  // Show a window as soon as we can instead of blocking on the sidecar (backend
  // process spawn + up-to-30s health-check poll below). The renderer's own
  // LoadingSplash already awaits `serverReady` via the `awaitInitialization` IPC
  // handler registered above, so it correctly waits for the backend itself --
  // there's no correctness reason to *also* keep the window from appearing at
  // all until that finishes. Previously this ran after `Fiber.await(loadingTask)`,
  // meaning the app showed nothing (no splash, no window) for the entire backend
  // startup, which is most of what makes cold start feel "extremely slow."
  app.on("window-all-closed", () => {
    if (process.platform === "darwin") return
    app.quit()
  })
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length > 0) {
      showMainWindows()
      return
    }
    restoreMainWindows()
  })
  autopsyMark("windows-restore-start") // STARTUP-AUTOPSY
  const windows = restoreMainWindows()
  notificationWindowsReady = true
  autopsyMark("windows-created", { count: windows.length }) // STARTUP-AUTOPSY
  // Retention cleanup is housekeeping, not a prerequisite for a usable window.
  // Run it after window creation so a large userData directory cannot extend
  // the critical path. It only targets legacy scoped .dat stores.
  void cleanupStoreFiles(app.getPath("userData"))
    .then((result) => {
      if (result.deleted.length > 0) {
        logger.log("cleaned scoped store files", { count: result.deleted.length, scanned: result.scanned })
      }
      autopsyMark("store-cleanup-done") // STARTUP-AUTOPSY
    })
    .catch((error) => logger.warn("failed to clean scoped store files", error))
  if (windows.length) createMenu(menuDeps)
  const loadingTask = yield* Effect.gen(function* () {
    const sidecarGeneration = sidecarReadiness.begin()
    logger.log("sidecar connection started", { version: SIDECAR_VERSION })
    sidecarStatus.set({ state: "starting", consecutiveFailures: 0, checkedAt: new Date().toISOString() })
    const prior = handshake.previous()
    yield* Effect.promise(() =>
      reapPreviousSidecar(prior, process.execPath, process.platform, (message, details) =>
        logger.warn(message, details),
      ),
    )
    // A stale target is never advertised while its replacement starts; the
    // mobile proxy separately verifies instance identity before binding.
    handshake.revoke()
    ensureLoopbackNoProxy()
    useEnvProxy()
    if (SIDECAR_VERSION === "v2") {
      logger.log("spawning v2 sidecar")
      const sidecar = yield* Effect.promise(() => startBackgroundCli(logger))
      sidecarStatus.set({ state: "healthy", consecutiveFailures: 0, checkedAt: new Date().toISOString() })
      const readiness = { url: sidecar.url, username: sidecar.username, password: sidecar.password }
      if (!sidecarReadiness.publish(sidecarGeneration, readiness)) {
        throw new Error("The local OpenFork runtime exited before initialization completed")
      }
      // The v2 daemon may predate this launch, so it never received our
      // OPENCODE_INSTANCE_ID. Pin to the identity it actually reports; if it
      // cannot report one, publish nothing rather than an unverifiable claim.
      const daemonInstanceID = yield* Effect.promise(() => handshake.discover(sidecar.url))
      if (daemonInstanceID) handshake.publish(sidecar.url, daemonInstanceID)
      else logger.warn("v2 sidecar did not report an instance identity; mobile PWA dev proxy will stay unbound")
      // Off the critical path: nothing the desktop does depends on this token.
      void handshake.ensureAgentToken(sidecar.url, {
        username: sidecar.username ?? "opencode",
        password: sidecar.password ?? "",
      })
      yield* Deferred.succeed(serverReady, readiness)
      if (process.platform === "win32") {
        void wslServers.initialize().catch((error) => logger.error("wsl server initialization failed", error))
      }
      logger.log("loading task finished")
      return
    }
    const pickEphemeralPort = Effect.gen(function* () {
      const res = yield* Deferred.make<number, unknown>()
      const socket = createServer()
      socket.on("error", (e) => Deferred.failSync(res, () => e))
      socket.listen(0, "127.0.0.1", () => {
        const address = socket.address()
        if (typeof address !== "object" || !address) {
          socket.close()
          Deferred.failSync(res, () => new Error("Failed to get port"))
          return
        }
        const p = address.port
        socket.close(() => Effect.runSync(Deferred.succeed(res, p)))
      })
      return yield* Deferred.await(res)
    })
    const isEAddrInUse = (error: unknown): boolean => {
      if (!error) return false
      if (typeof error === "string") return error.includes("EADDRINUSE")
      const e = error as { code?: string; message?: string; cause?: unknown; error?: unknown; _tag?: string }
      if (e.code === "EADDRINUSE") return true
      if (typeof e.message === "string" && e.message.includes("EADDRINUSE")) return true
      if (e.cause) return isEAddrInUse(e.cause)
      if (e.error && e.error !== error) return isEAddrInUse(e.error)
      return false
    }
    // OPENCODE_PORT is a global CLI env that collides with JetBrains ACP (4096) and
    // any `opencode serve --port` instances. Desktop's sidecar must be
    // independent: always use an ephemeral port. Honor an explicit desktop-only
    // override (OPENCODE_DESKTOP_PORT) if the developer needs a fixed port.
    if (process.env.OPENCODE_PORT) {
      logger.log(
        `OPENCODE_PORT=${process.env.OPENCODE_PORT} ignored for desktop sidecar (using ephemeral port to avoid EADDRINUSE)`,
      )
    }
    const fromEnv = process.env.OPENCODE_DESKTOP_PORT
    const parsedEnvPort = fromEnv ? Number.parseInt(fromEnv, 10) : NaN
    const hasEnvPort = fromEnv !== undefined && !Number.isNaN(parsedEnvPort) && parsedEnvPort !== 0
    const hostname = "127.0.0.1"
    let port: number
    let password = randomUUID()
    let spawnResult: Awaited<ReturnType<typeof spawnLocalServer>> | null = null
    const trySpawn = (p: number) =>
      Effect.tryPromise({
        try: () =>
          spawnLocalServer(hostname, p, password, {
            userDataPath: app.getPath("userData"),
            env: handshake.env,
            onStdout: (message) => {
              // One electron-log entry per line, with the server line as the
              // message itself. Passing it wrapped as `{ message }` meta is
              // what produced the multi-line `> stderr { message: ... }` dump,
              // and pairing writeLog with an extra console.log is what echoed
              // every line twice. electron-log's console transport already
              // prints in dev (`[desktop] ... (server) > ...`), file always.
              for (const line of message.split("\n")) {
                const trimmed = line.trim()
                if (trimmed) writeLog("server", trimmed)
              }
            },
            onStderr: (message) => {
              for (const line of message.split("\n")) {
                const trimmed = line.trim()
                if (!trimmed) continue
                // The server's structured stderr formatter includes its
                // original Effect severity. Preserve it so INFO/DEBUG output
                // remains subject to the main-process log throttle instead of
                // turning every dev log into an unsheddable warning.
                const level = /(?:^|\s)level=([A-Z]+)(?:\s|$)/.exec(trimmed)?.[1]
                const severity = level === "ERROR" ? "error" : level === "WARN" ? "warn" : level ? "info" : "warn"
                writeLog("server", trimmed, undefined, severity)
              }
            },
             onExit: (code) => {
               if (!sidecarReadiness.invalidate(sidecarGeneration)) return
               localCompletionTarget = undefined
               server = null
              handshake.revoke()
              if (!sidecarShutdownRequested) {
                sidecarStatus.set({ state: "stopped", consecutiveFailures: 0, checkedAt: new Date().toISOString() })
                writeLog("utility", "sidecar exited", { code }, "warn")
              }
            },
            onLiveness: (state, details) => {
              if (state === "stopped" && sidecarShutdownRequested) return
              sidecarStatus.set({ state, ...details })
              writeLog("utility", `sidecar liveness ${state}`, details, state === "suspected-hang" ? "error" : "info")
            },
          }),
        catch: (cause) => cause as unknown,
      })
    if (hasEnvPort) {
      port = parsedEnvPort
      logger.log("spawning sidecar", { url: `http://${hostname}:${port}`, source: "env" })
      autopsyMark("sidecar-spawn-start") // STARTUP-AUTOPSY
      spawnResult = yield* trySpawn(port).pipe(
        Effect.catchIf(isEAddrInUse, () =>
          Effect.gen(function* () {
            logger.warn(`sidecar port ${port} in use (EADDRINUSE), retrying with ephemeral port`, {
              error: `EADDRINUSE ${hostname}:${port}`,
            })
            port = yield* pickEphemeralPort
            password = randomUUID()
            logger.log("spawning sidecar", { url: `http://${hostname}:${port}`, source: "fallback" })
            autopsyMark("sidecar-spawn-retry") // STARTUP-AUTOPSY
            return yield* trySpawn(port)
          }),
        ),
      )
    } else {
      port = yield* pickEphemeralPort
      logger.log("spawning sidecar", { url: `http://${hostname}:${port}`, source: "ephemeral" })
      autopsyMark("sidecar-spawn-start") // STARTUP-AUTOPSY
      spawnResult = yield* trySpawn(port).pipe(
        Effect.catchIf(isEAddrInUse, () =>
          Effect.gen(function* () {
            logger.warn(`ephemeral port ${port} in use, retrying`, { error: `EADDRINUSE ${hostname}:${port}` })
            port = yield* pickEphemeralPort
            password = randomUUID()
            logger.log("spawning sidecar", { url: `http://${hostname}:${port}`, source: "ephemeral-retry" })
            autopsyMark("sidecar-spawn-retry")
            return yield* trySpawn(port)
          }),
        ),
      )
    }
    const url = `http://${hostname}:${port}`
    const { listener, health, oxp, completion } = spawnResult!
    autopsyMark("sidecar-ready-msg") // STARTUP-AUTOPSY (utility process sent {type:"ready"})
    server = listener
    void oxpController.attachSidecar(oxp).catch(() =>
      writeLog("oxp", "failed to attach OXP sidecar bridge", undefined, "warn"),
    )
    const readiness = { url, username: "opencode", password }
    if (!sidecarReadiness.publish(sidecarGeneration, readiness)) {
      throw new Error("The local OpenFork runtime exited before initialization completed")
    }
    localCompletionTarget = { url, client: completion }
    const sidecarIdentity = spawnResult!.identity
    const sidecarPID = sidecarIdentity.pid
    if (typeof sidecarPID === "number" && Number.isSafeInteger(sidecarPID) && sidecarPID > 0) {
      handshake.publish(url, undefined, {
        pid: sidecarPID,
        startedAt: sidecarIdentity.startedAt,
        inspectorURL: sidecarIdentity.inspectorURL,
      })
    } else {
      // Keep the identity-verified dev URL usable, but never publish incomplete
      // ownership metadata that could authorize a PID-only stale-process kill.
      logger.warn("sidecar process id unavailable; stale-sidecar reaping metadata omitted", {
        instanceID: handshake.instanceID,
      })
      handshake.publish(url)
    }
    // Off the critical path: nothing the desktop does depends on this token.
    void handshake.ensureAgentToken(url, { username: "opencode", password })
    yield* Deferred.succeed(serverReady, readiness)
    if (process.platform === "win32") {
      void wslServers.initialize().catch((error) => logger.error("wsl server initialization failed", error))
    }
    yield* Effect.promise(() => health.wait).pipe(
      Effect.timeout("30 seconds"),
      Effect.catch((e) =>
        Effect.sync(() => {
          logger.error("sidecar health check failed", e.toString())
        }),
      ),
    )
    autopsyMark("sidecar-health-done") // STARTUP-AUTOPSY
    logger.log("loading task finished")
  }).pipe(forwardInitializationFailure(serverReady), Effect.forkChild)
  yield* Fiber.await(loadingTask)
  autopsyMark("loading-task-done") // STARTUP-AUTOPSY
  // Sidecar is up (serverReady settled by the loadingTask above): start the
  // browser host bridge (loopback listener + sidecar hello registration).
  const engine = browserEngine
  if (engine) {
    yield* Effect.promise(() => engine.start()).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          logger.error("failed to start browser host", error)
        }),
      ),
    )
  }
  // One authenticated Windows desktop owner. Loading the N-API identity and
  // registering the loopback host never read or alter the OS clipboard.
  // Read/write occur only after a scoped action approval and native lock.
  if (SIDECAR_VERSION === "v1" && process.platform === "win32") {
    yield* Effect.promise(async () => {
      const native = loadWindowsClipboardNative()
      const identity = native.identity()
      if (!identity.ok || !identity.userSID || !identity.sessionId) {
        throw new Error("Interactive Windows desktop identity is unavailable")
      }
      const host = new ClipboardHost({
        identity: {
          desktopID: randomUUID(),
          osUserID: identity.userSID,
          osSessionID: identity.sessionId,
          deviceLabel: app.getName(),
        },
        backend: createWindowsNativeBackend({ loadNative: () => native }),
        sidecarProvider: () => {
          const ready = sidecarReadiness.get()
          return ready
            ? { url: ready.url, username: ready.username ?? "opencode", password: ready.password ?? "" }
            : null
        },
        approve: async ({ binding, action }) => {
          const caller = binding.principalID.startsWith("oxp:") ? "ChatGPT" : "OpenFork agent"
          const result = await dialog.showMessageBox({
            type: "question",
            title: nativeT("desktop.clipboard.approval.title"),
            message: nativeT(
              action === "read" ? "desktop.clipboard.approval.read" : "desktop.clipboard.approval.write",
              { caller },
            ),
            detail: nativeT("desktop.clipboard.approval.detail", { device: app.getName() }),
            buttons: [
              nativeT("desktop.clipboard.approval.deny"),
              nativeT("desktop.clipboard.approval.allow"),
            ],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          })
          return result.response === 1
        },
        logger: {
          log: (message, metadata) => writeLog("desktop", message, metadata),
          error: (message, metadata) => writeLog("desktop", message, metadata, "error"),
        },
      })
      clipboardHost = host
      await host.start()
    }).pipe(
      Effect.catch(() => Effect.sync(() => {
        clipboardHost = null
        logger.warn("Windows clipboard host is unavailable; clipboard actions remain disabled")
      })),
    )
  }
  app.once("will-quit", () => {
    void browserEngine?.stop()
    void clipboardHost?.stop()
  })
})
Effect.runFork(main)
// OXP dev-sidecar refresh sentinel 2
