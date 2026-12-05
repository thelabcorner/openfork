import { app, BrowserWindow, nativeImage, type NativeImage } from "electron"
import { createHash } from "node:crypto"
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { BrowserOperations } from "../src/main/browser/operations"
import { ControlSessionManager } from "../src/main/browser/control-session"
import { ControlArbiter } from "../src/main/browser/arbitration"
import type { GuestRecord, GuestRegistry } from "../src/main/browser/guest"
import type { BrowserDispatchContext, HostOwner } from "../src/main/browser/contracts"
import type { WebviewVisualController } from "../src/main/browser/visual/webview-controller"

const resultPath = process.env.OPENCODE_SCREENSHOT_RESULT_PATH
const profile = process.env.OPENCODE_SCREENSHOT_PROFILE
if (!resultPath) throw new Error("OPENCODE_SCREENSHOT_RESULT_PATH is required")
if (!profile) throw new Error("OPENCODE_SCREENSHOT_PROFILE is required")
const progressPath = `${resultPath}.progress`
let lastStage = "entry"
function mark(stage: string) {
  lastStage = stage
  appendFileSync(progressPath, `${new Date().toISOString()} ${stage}\n`)
}
function stage<T>(name: string, timeoutMs: number, run: () => Promise<T>): Promise<T> {
  mark(`begin:${name}`)
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      mark(`timeout:${name}`)
      reject(new Error(`Timed out after ${timeoutMs}ms at stage ${name}`))
    }, timeoutMs)
    run().then(
      (value) => {
        clearTimeout(timer)
        mark(`end:${name}`)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        mark(`error:${name}`)
        reject(error)
      },
    )
  })
}

mkdirSync(join(profile, "session"), { recursive: true })
app.setName("OpenFork Screenshot Harness")
app.setPath("userData", profile)
app.setPath("sessionData", join(profile, "session"))
app.commandLine.appendSwitch("force-device-scale-factor", "1")
app.on("window-all-closed", () => {})
writeFileSync(`${resultPath}.loaded`, JSON.stringify({ pid: process.pid, electron: process.versions.electron ?? null }))
mark("loaded")

void main().then(
  () => app.quit(),
  async (error) => {
    mark(`fatal:${lastStage}`)
    await writeFile(
      resultPath,
      JSON.stringify(
        {
          ok: false,
          stage: lastStage,
          error: error instanceof Error ? error.stack ?? error.message : String(error),
        },
        null,
        2,
      ),
      "utf8",
    ).catch(() => undefined)
    console.error(error)
    app.exit(1)
  },
)

async function main() {
  await stage("app.whenReady", 15_000, () => app.whenReady())
  const work = join(profile, "work")
  await mkdir(work, { recursive: true })

  mark("window.create")
  const win = new BrowserWindow({
    show: false,
    x: -10_000,
    y: -10_000,
    skipTaskbar: true,
    focusable: false,
    width: 800,
    height: 600,
    useContentSize: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  })
  const wc = win.webContents
  const owner: HostOwner = { kind: "agent", sessionId: "ses-screenshot-harness" }
  const tab: GuestRecord = {
    runtimeTabId: "tab-screenshot-harness",
    lifecycleGeneration: 1,
    windowId: "win-screenshot-harness",
    owner,
    webContentsId: wc.id,
    url: "",
    title: "screenshot fixture",
    readyState: "complete",
    loading: false,
    canGoBack: false,
    canGoForward: false,
    zoomFactor: 1,
    colorScheme: "light",
    controller: "none",
    generation: 1,
    crashed: false,
    attached: true,
    muted: false,
    snapshotVersion: 0,
    webContents: wc,
  } as GuestRecord

  const registry = {
    get: (tabId: string) => (tabId === tab.runtimeTabId ? tab : undefined),
    requireTab: (tabId?: string) => (tabId === undefined || tabId === tab.runtimeTabId ? tab : undefined),
    list: () => [tab],
    get activeTab() {
      return tab
    },
    get size() {
      return 1
    },
    getAppearance: () => "light" as const,
    getRecording: () => ({ active: false }),
    setRecording: () => undefined,
    getSnapshotRefs: () => undefined,
    bumpSnapshotVersion: () => {
      tab.snapshotVersion += 1
      return tab.snapshotVersion
    },
    setSnapshotRefs: () => undefined,
    setController: (_tabId: string, controller: "none" | "agent" | "human") => {
      tab.controller = controller
    },
    setOwner: () => undefined,
    setMuted: () => undefined,
    activate: () => undefined,
    remove: () => undefined,
  } as unknown as GuestRegistry

  const sessions = new ControlSessionManager({ arbiter: new ControlArbiter(), colorScheme: () => "light" })
  const operations = new BrowserOperations({
    registry,
    sessions,
    visual: {} as WebviewVisualController,
    recordingDirectory: work,
    maxResultBytes: 64_000,
    onTabRequest: () => 1,
    onTabRequestExpired: () => undefined,
    onTabClose: () => undefined,
    onTabClosed: () => undefined,
    onPointerEvent: () => undefined,
  })
  const context: BrowserDispatchContext = {
    requestId: "screenshot-harness",
    sessionId: "ses-screenshot-harness",
    principal: { kind: "session", sessionId: "ses-screenshot-harness" },
    windowId: tab.windowId,
    messageId: "msg-screenshot-harness",
    toolCallId: "tool-screenshot-harness",
    timeoutMs: 15_000,
  }

  try {
    mark("fixture.load.start")
    await stage("window.loadURL", 20_000, () =>
      win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(fixtureHtml())}`),
    )
    mark("fixture.load.end")
    win.showInactive()
    mark("window.shown")
    await stage("paint.frame", 5_000, () =>
      wc.executeJavaScript("new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 50)))", true),
    )
    const result = (await stage("operations.dispatch", 30_000, () =>
      operations.dispatch(tab.runtimeTabId, { name: "screenshot", input: { format: "png" } }, context),
    )) as {
      screenshot: {
        tabId: string
        mime: "image/png" | "image/jpeg"
        data: string
        width: number
        height: number
        path: string
        viewport: { width: number; height: number; dpr: number; scrollX: number; scrollY: number }
      }
    }
    const shot = result.screenshot
    if (shot.mime !== "image/png") throw new Error(`Unexpected screenshot MIME: ${shot.mime}`)
    if (!shot.data) throw new Error("Screenshot returned no image data")
    const buffer = Buffer.from(shot.data, "base64")
    if (buffer.toString("base64") !== shot.data) throw new Error("Screenshot data was not canonical base64")
    const magic = buffer.subarray(0, 8).toString("hex")
    if (magic !== "89504e470d0a1a0a") throw new Error(`Screenshot was not a PNG: ${magic}`)
    if (buffer.byteLength < 1_000) throw new Error(`Screenshot PNG was unexpectedly small: ${buffer.byteLength}`)

    const image = nativeImage.createFromBuffer(buffer)
    const imageSize = image.getSize()
    if (imageSize.width !== shot.width || imageSize.height !== shot.height) {
      throw new Error(`Decoded size ${imageSize.width}x${imageSize.height} did not match ${shot.width}x${shot.height}`)
    }
    if (shot.width !== 800 || shot.height !== 600) {
      throw new Error(`Unexpected screenshot dimensions: ${shot.width}x${shot.height}`)
    }
    if (shot.width !== shot.viewport.width || shot.height !== shot.viewport.height) {
      throw new Error(
        `Screenshot dimensions ${shot.width}x${shot.height} did not match viewport ` +
          `${shot.viewport.width}x${shot.viewport.height}`,
      )
    }

    const screenshotPixel = pixel(image, 20, 20)
    if (!(screenshotPixel.g > 180 && screenshotPixel.r < 80 && screenshotPixel.b < 80)) {
      throw new Error(`Screenshot overlay was not hidden; pixel=${JSON.stringify(screenshotPixel)}`)
    }

    const overlayStyleCount = (await wc.executeJavaScript(
      'document.querySelectorAll("[data-openfork-screenshot-overlay]").length',
      true,
    )) as number
    if (overlayStyleCount !== 0) throw new Error(`Screenshot overlay style was not removed: ${overlayStyleCount}`)

    const overlayPresent = (await wc.executeJavaScript(
      'document.querySelector("[data-openfork-annotation-ui]") !== null',
      true,
    )) as boolean
    if (!overlayPresent) throw new Error("Fixture annotation overlay was missing")

    const control = await stage("control.capturePage", 15_000, () => wc.capturePage())
    const controlPixel = pixel(control, 20, 20)
    if (!(Math.max(controlPixel.r, controlPixel.b) > 180 && controlPixel.g < 80)) {
      throw new Error(`Restored annotation overlay was not visible in control capture; pixel=${JSON.stringify(controlPixel)}`)
    }

    const artifact = await readFile(shot.path)
    if (!artifact.equals(buffer)) throw new Error("Screenshot artifact bytes did not match returned data")
    await rm(work, { recursive: true, force: true })
    const artifactRemoved = await readFile(shot.path).then(
      () => false,
      () => true,
    )
    if (!artifactRemoved) throw new Error("Screenshot artifact was not removed")

    mark("result.write")
    await writeFile(
      resultPath,
      JSON.stringify(
        {
          ok: true,
          electron: process.versions.electron ?? null,
          tabId: shot.tabId,
          mime: shot.mime,
          data: shot.data,
          width: shot.width,
          height: shot.height,
          imageSize,
          viewport: shot.viewport,
          dataLength: shot.data.length,
          byteLength: buffer.byteLength,
          magic,
          sha256: createHash("sha256").update(buffer).digest("hex"),
          screenshotPixel,
          controlPixel,
          overlayStyleCount,
          overlayPresent,
          artifactMatches: true,
          artifactRemoved,
        },
        null,
        2,
      ),
      "utf8",
    )
  } finally {
    await sessions.detachAll().catch(() => undefined)
    if (!win.isDestroyed()) win.destroy()
  }
}

function pixel(image: NativeImage, x: number, y: number) {
  const size = image.getSize()
  const bitmap = image.getBitmap()
  const index = (y * size.width + x) * 4
  return {
    b: bitmap[index] ?? 0,
    g: bitmap[index + 1] ?? 0,
    r: bitmap[index + 2] ?? 0,
    a: bitmap[index + 3] ?? 0,
  }
}

function fixtureHtml() {
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <title>OpenFork screenshot fixture</title>
    <style>
      html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: #00ff00; }
      #marker { position: absolute; left: 350px; top: 250px; width: 100px; height: 100px; background: #0000ff; }
      [data-openfork-annotation-ui] {
        position: fixed; left: 0; top: 0; width: 240px; height: 240px;
        background: #ff0000; color: #ffffff; z-index: 2147483647;
      }
    </style>
  </head>
  <body>
    <div id="marker"></div>
    <div data-openfork-annotation-ui>agent annotation overlay</div>
  </body>
</html>`
}
