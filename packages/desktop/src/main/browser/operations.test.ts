import { expect, mock, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, readdirSync, unlinkSync, rmdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { supportsOptionalWebM } from "./browser-webm"

// operations.ts imports electron's `nativeTheme` (main-process only); stub the
// module so the ownership branches can be exercised without Electron.
mock.module("electron", () => ({
  nativeTheme: { shouldUseDarkColors: false },
}))

import type { GuestRecord, GuestRegistry } from "./guest"
import { BrowserPermissionDeniedError, BrowserStaleRefError } from "./errors"
import type { ControlSessionManager } from "./control-session"
import type { BrowserDispatchContext, HostOwner } from "./contracts"
import type { BrowserOperationsOptions } from "./operations"
import type { WebviewVisualController } from "./visual/webview-controller"

const { BrowserOperations, buildA11yTree } = await import("./operations")

// Stubbed registry + sessions: no CDP, no webview, no Electron. The ownership
// branches must be asserted BEFORE any control-session/CDP path is reached.

const agentOwner = (sessionId: string): HostOwner => ({ kind: "agent", sessionId })
const userOwner: HostOwner = { kind: "user" }
const externalOwner = (principalId: string): HostOwner => ({ kind: "external", principalId })
const context = (sessionId = "sess-1"): BrowserDispatchContext => ({
  requestId: `test-${sessionId || "internal"}`,
  sessionId,
  windowId: "win-1",
  messageId: "msg-test",
  timeoutMs: 15_000,
})
const externalContext = (principalId = "oxp-parent-one"): BrowserDispatchContext => ({
  requestId: `test-${principalId}`,
  principal: { kind: "external", principalId },
  windowId: "win-1",
  timeoutMs: 15_000,
})

const makeRecord = (tabId: string, owner: HostOwner, overrides: Partial<GuestRecord> = {}): GuestRecord => {
  const muted = { setAudioMuted: () => undefined } as unknown as GuestRecord["webContents"]
  return {
    runtimeTabId: tabId,
    lifecycleGeneration: 1,
    windowId: "win-1",
    owner,
    webContentsId: 1,
    url: "https://example.com",
    title: "Example",
    readyState: "complete",
    loading: false,
    canGoBack: false,
    canGoForward: false,
    zoomFactor: 1,
    colorScheme: "light",
    controller: "none",
    generation: 0,
    crashed: false,
    attached: true,
    muted: false,
    snapshotVersion: 0,
    webContents: muted,
    ...overrides,
  } as GuestRecord
}

type Harness = {
  operations: InstanceType<typeof BrowserOperations>
  records: Map<string, GuestRecord>
  calls: string[]
  tabRequests: Array<{ tabId: string; url: string }>
  snapshotRefs: Map<string, Map<string, { x: number; y: number; selector?: string }>>
  visualCalls: Array<{ operation: string; input: Record<string, unknown> }>
}

const makeHarness = (initial: GuestRecord[], overrides: Partial<BrowserOperationsOptions> = {}): Harness => {
  const records = new Map(initial.map((record) => [record.runtimeTabId, record]))
  const calls: string[] = []
  const tabRequests: Array<{ tabId: string; url: string }> = []
  const snapshotRefs = new Map<string, Map<string, { x: number; y: number; selector?: string }>>()
  const visualCalls: Array<{ operation: string; input: Record<string, unknown> }> = []
  let operationsRef: Harness["operations"] | undefined
  const registry = {
    get: (tabId: string) => records.get(tabId),
    requireTab: (tabId?: string) => (tabId ? records.get(tabId) : undefined),
    list: () => [...records.values()],
    get activeTab() {
      return records.values().next().value
    },
    get size() {
      return records.size
    },
    getAppearance: () => "system" as const,
    getRecording: () => ({ active: false }),
    setRecording: (value: { active: boolean }) => calls.push(`recording:${value.active}`),
    getSnapshotRefs: (tabId: string) => snapshotRefs.get(tabId),
    bumpSnapshotVersion: (tabId: string) => {
      const record = records.get(tabId)!
      return ++record.snapshotVersion
    },
    setSnapshotRefs: (tabId: string, refs: Map<string, { x: number; y: number; selector?: string }>) => {
      snapshotRefs.set(tabId, refs)
    },
    setController: () => undefined,
    setOwner: (tabId: string, owner: HostOwner) => {
      calls.push(`setOwner:${tabId}`)
      const record = records.get(tabId)
      if (record) record.owner = owner
    },
    setMuted: (tabId: string, muted: boolean) => {
      calls.push(`setMuted:${tabId}`)
      const record = records.get(tabId)
      if (record) record.muted = muted
    },
    activate: (tabId: string) => calls.push(`activate:${tabId}`),
    remove: (tabId: string) => {
      calls.push(`remove:${tabId}`)
      records.delete(tabId)
    },
  } as unknown as GuestRegistry
  const visual = {
    run: async (_tab: GuestRecord, operation: string, input: Record<string, unknown>) => {
      visualCalls.push({ operation, input })
      return { visual: { schemaVersion: 1, protocolVersion: 1, runId: "test", status: "ok", operation } }
    },
  } as unknown as WebviewVisualController
  const options: BrowserOperationsOptions = {
    registry,
    sessions: {} as unknown as ControlSessionManager,
    visual,
    recordingDirectory: ".",
    maxResultBytes: 64_000,
    onTabRequest: (request) => {
      calls.push(`tabRequest:${request.tabId}`)
      tabRequests.push({ tabId: request.tabId, url: request.url })
      // Mimic the renderer: mount the <webview> and register it immediately.
      const record = makeRecord(request.tabId, userOwner, { url: request.url })
      records.set(request.tabId, record)
      queueMicrotask(() => {
        operationsRef?.prepareOpen(request.tabId, record)
        operationsRef?.resolveOpen(request.tabId, record)
      })
      return 1
    },
    onTabRequestExpired: () => undefined,
    onTabClose: (tabId) => calls.push(`tabClose:${tabId}`),
    onTabClosed: (tabId) => calls.push(`tabClosed:${tabId}`),
    onPointerEvent: () => undefined,
    ...overrides,
  }
  const operations = new BrowserOperations(options)
  operationsRef = operations
  return { operations, records, calls, tabRequests, snapshotRefs, visualCalls }
}

test("CDP accessibility tree uses string AX node IDs and bounded traversal, not numeric DOM IDs", () => {
  const ax = {
    nodes: [
      { nodeId: "root", role: { value: "RootWebArea" }, name: { value: "Page" }, childIds: ["button"] },
      { nodeId: "button", role: { value: "button" }, name: { value: "Save" }, childIds: ["label"] },
      { nodeId: "label", role: { value: "StaticText" }, name: { value: "Save" } },
    ],
  }
  expect(buildA11yTree(ax, 0)).toMatchObject([{ role: "RootWebArea", children: [] }])
  expect(buildA11yTree(ax, 1)).toMatchObject([
    { role: "RootWebArea", children: [{ role: "button", name: "Save", children: [] }] },
  ])
  expect(buildA11yTree(ax, 2)[0]?.children[0]?.children[0]?.name).toBe("Save")
  expect(
    buildA11yTree(
      {
        nodes: [
          { nodeId: 1, role: { value: "RootWebArea" }, childIds: [2] },
          { nodeId: 2, role: { value: "button" }, name: { value: "Next" } },
        ],
      },
      2,
    )[0]?.children[0]?.name,
  ).toBe("Next")
})

test("typing reports missing/noneditable targets as failures, not fabricated success", async () => {
  for (const [outcome, errorType] of [
    [{ notFound: true }, "BrowserTargetNotFoundError"],
    [{ notText: true }, "BrowserOperationFailedError"],
    [{}, "BrowserOperationFailedError"],
  ] as const) {
    const send = async () => ({ result: { value: outcome } })
    const sessions = {
      withSession: async (
        _tabId: string,
        _wc: unknown,
        _operation: string,
        run: (send: typeof send, cleanup: typeof send) => Promise<unknown>,
      ) => run(send, send),
    } as unknown as ControlSessionManager
    const { operations } = makeHarness([makeRecord("owned", agentOwner("sess-1"))], { sessions })
    await expect(
      operations.dispatch(
        "owned",
        {
          name: "type",
          input: { text: "hello" },
        },
        context(),
      ),
    ).rejects.toHaveProperty("constructor.name", errorType)
  }
})

test("Electron observation runs through the real dispatcher and retains sanitized network evidence per principal", async () => {
  const commands: string[] = []
  let receive: ((method: string, params: Record<string, unknown>) => void) | undefined
  const sessions = {
    withSession: async (_: unknown, __: unknown, ___: unknown,
      run: (send: (method: string) => Promise<unknown>) => Promise<unknown>) =>
        run(async (method) => { commands.push(method); return {} }),
    onTabDebuggerEvent: (_tabId: string, _wc: unknown,
      callback: (method: string, params: Record<string, unknown>) => void) => {
      receive = callback
      return () => { receive = undefined }
    },
  } as unknown as ControlSessionManager
  const { operations } = makeHarness([makeRecord("owned", agentOwner("sess-1"))], { sessions })
  const started = await operations.dispatch("owned", {
    name: "observe", input: { action: "start", kind: "network", durationMs: 1200 },
  }, context())
  const captureId = (started.observation as { captureId: string }).captureId
  expect(commands).toContain("Network.enable")
  receive?.("Network.requestWillBeSent", {
    requestId: "request-123",
    request: { method: "GET", url: "https://example.com/private?token=SECRET_CANARY",
      headers: { Authorization: "SECRET_CANARY", "Content-Type": "text/plain" } },
  })
  const status = await operations.dispatch("owned", { name: "observe",
    input: { action: "status", captureId } }, context())
  expect((status.observation as { count: number }).count).toBe(1)
  expect(JSON.stringify(status)).not.toContain("SECRET_CANARY")
  await expect(operations.dispatch("owned", { name: "observe",
    input: { action: "status", captureId } }, externalContext("foreign"))).rejects.toBeInstanceOf(BrowserPermissionDeniedError)
  const stopped = await operations.dispatch("owned", { name: "observe",
    input: { action: "stop", captureId } }, context())
  expect(stopped.observation).toMatchObject({ active: false, count: 1, stoppedReason: "user" })
  const exported = await operations.dispatch("owned", { name: "observe",
    input: { action: "export", captureId } }, context())
  expect(JSON.stringify(exported)).not.toContain("SECRET_CANARY")
  expect((exported.observation as { har: { log: { entries: unknown[] } } }).har.log.entries).toHaveLength(1)
})

test("Electron observation stop and new start are serialized across delayed CDP cleanup", async () => {
  const commands: string[] = []
  let finishDisable: (() => void) | undefined
  let delayFirstDisable = true
  const sessions = {
    withSession: async (_: unknown, __: unknown, ___: unknown,
      run: (send: (method: string) => Promise<unknown>) => Promise<unknown>) =>
      run(async (method) => {
        commands.push(method)
        if (method === "Network.disable" && delayFirstDisable) {
          delayFirstDisable = false
          await new Promise<void>((resolve) => { finishDisable = resolve })
        }
        return {}
      }),
    onTabDebuggerEvent: () => () => undefined,
  } as unknown as ControlSessionManager
  const { operations } = makeHarness([makeRecord("owned", agentOwner("sess-1"))], { sessions })
  const started = await operations.dispatch("owned", { name: "observe",
    input: { action: "start", kind: "network", durationMs: 2000 } }, context())
  const captureId = (started.observation as { captureId: string }).captureId
  let stopSettled = false
  let next: Promise<Record<string, unknown>> | undefined
  try {
    const stop = operations.dispatch("owned", { name: "observe",
      input: { action: "stop", captureId } }, context()).then((value) => {
      stopSettled = true
      return value
    })
    for (let i = 0; i < 25 && !finishDisable; i++) await Bun.sleep(2)
    expect(finishDisable).toBeDefined()
    const enablesBefore = commands.filter((method) => method === "Network.enable").length
    next = operations.dispatch("owned", { name: "observe",
      input: { action: "start", kind: "network", durationMs: 2000 } }, context())
    await Bun.sleep(5)
    expect(stopSettled).toBe(false)
    expect(commands.filter((method) => method === "Network.enable").length).toBe(enablesBefore)
    finishDisable!()
    await stop
    const replacement = await next
    expect((replacement.observation as { active: boolean }).active).toBe(true)
    expect(commands.filter((method) => method === "Network.enable").length).toBe(enablesBefore + 1)
    const currentId = (replacement.observation as { captureId: string }).captureId
    // Do not leave an active timer/subscription after this test.
    await operations.dispatch("owned", { name: "observe",
      input: { action: "cancel", captureId: currentId } }, context())
  } finally {
    finishDisable?.()
  }
})

test("Electron query honors the canonical typed scoped locator instead of silently querying the entire top document", async () => {
  let evaluated = ""
  const sessions = {
    withSession: async (_: unknown, __: unknown, ___: unknown,
      run: (send: (method: string, params?: Record<string, unknown>) => Promise<unknown>) => Promise<unknown>) =>
      run(async (method, params) => {
        if (method === "Runtime.evaluate") {
          evaluated = String(params?.expression ?? "")
          return { result: { value: { matches: [{
            selector: { kind: "id", value: "#inside", confidence: "high" },
            rect: { x: 20, y: 30, width: 40, height: 15 },
            center: { x: 40, y: 38 },
            visibility: "visible", display: "block", position: "static",
          }], count: 1, truncated: false } } }
        }
        return {}
      }),
  } as unknown as ControlSessionManager
  const { operations } = makeHarness([makeRecord("owned", agentOwner("sess-1"))], { sessions })
  const input = { target: { type: "css" as const, value: "#inside",
    scope: { frame: "#explicit-frame", shadowHosts: ["#open-shadow"] } }, maxResults: 1 }
  const response = await operations.dispatch("owned", { name: "query", input }, context())
  expect(evaluated).toContain("#explicit-frame")
  expect(evaluated).toContain("#open-shadow")
  expect(evaluated).toContain("#inside")
  expect(response).toMatchObject({ queried: { count: 1,
    matches: [{ scope: { frame: "#explicit-frame", shadowHosts: ["#open-shadow"] } }] } })
  await expect(operations.dispatch("owned", { name: "query",
    input: { target: { type: "css", value: "#inside",
      scope: { frame: "#explicit-frame", shadowHosts: Array(7).fill("#host") } } },
  }, context())).rejects.toThrow("scope exceeds bounded")
})

test("recording_stop never selects a foreign principal's recording by global ID or implicit first match", async () => {
  const commands: string[] = []
  const sessions = {
    withSession: async (_: unknown, __: unknown, ___: unknown,
      run: (send: (method: string) => Promise<unknown>) => Promise<unknown>) =>
      run(async (method) => { commands.push(method); return {} }),
  } as unknown as ControlSessionManager
  const { operations } = makeHarness([
    makeRecord("tab-a", agentOwner("sess-1")),
    makeRecord("tab-b", agentOwner("sess-2")),
  ], { sessions })
  // Pre-existing other-owner capture, without spinning up a debugger/timer.
  const recordings = (operations as unknown as {
    activeRecordings: Map<string, unknown>
  }).activeRecordings
  recordings.set("foreign-id", {
    recordingId: "foreign-id", tabId: "tab-b", startedAt: Date.now(),
    frames: ["SECRET_FOREIGN_FRAME"], timer: undefined, unsubscribe: () => undefined,
  })
  for (const input of [{ recordingId: "foreign-id" }, {}]) {
    await expect(operations.dispatch("tab-a", {
      name: "recording_stop", input,
    }, context("sess-1"))).rejects.toThrow("No active recording for the owned tab")
  }
  await expect(operations.dispatch("tab-b", {
    name: "recording_stop", input: { recordingId: "foreign-id" },
  }, context("sess-1"))).rejects.toBeInstanceOf(BrowserPermissionDeniedError)
  expect(commands).toHaveLength(0)
  expect(recordings.has("foreign-id")).toBe(true)
})

test("recording_start rejects unsupported GIF/audio and unsafe resource limits before CDP dispatch", async () => {
  const commands: string[] = []
  const sessions = {
    withSession: async (_: unknown, __: unknown, ___: unknown,
      run: (send: (method: string) => Promise<unknown>) => Promise<unknown>) =>
      run(async (method) => { commands.push(method); return {} }),
  } as unknown as ControlSessionManager
  const { operations } = makeHarness([makeRecord("owned", agentOwner("sess-1"))], { sessions })
  for (const input of [
    { format: "gif" as const },
    { format: "jpeg-sequence" as const, includeAudio: true },
    { maxBytes: 500 * 1024 * 1024 },
    { maxDurationMs: 12 * 60 * 60 * 1000 },
  ]) {
    await expect(operations.dispatch("owned", { name: "recording_start", input },
      context())).rejects.toThrow()
  }
  expect(commands).toHaveLength(0)
})

test("bounded JPEG sequence capture reports its real format, stops at memory cap, and purges frames on revocation", async () => {
  const commands: string[] = []
  let screencast: ((tabId: string, params: Record<string, unknown>) => void) | undefined
  const sessions = {
    withSession: async (_: unknown, __: unknown, ___: unknown,
      run: (send: (method: string) => Promise<unknown>) => Promise<unknown>) =>
      run(async (method) => { commands.push(method); return {} }),
    onScreencastFrame: (callback: typeof screencast) => {
      screencast = callback
      return () => { screencast = undefined }
    },
  } as unknown as ControlSessionManager
  const { operations, calls } = makeHarness([makeRecord("owned", agentOwner("sess-1"))], { sessions })
  const started = await operations.dispatch("owned", {
    name: "recording_start", input: { format: "jpeg-sequence", maxBytes: 65_536, maxDurationMs: 1000 },
  }, context())
  expect(started.recording).toMatchObject({ format: "jpeg-sequence", tabId: "owned" })
  expect(commands).toContain("Page.startScreencast")
  const records = (operations as unknown as { activeRecordings: Map<string, {
    frames: string[]; finished: boolean
  }> }).activeRecordings
  const id = (started.recording as { recordingId: string }).recordingId
  expect(records.has(id)).toBe(true)
  screencast?.("owned", { data: "A".repeat(50_000) })
  expect(records.get(id)?.frames).toHaveLength(1)
  screencast?.("owned", { data: "B".repeat(50_000) })
  expect(records.get(id)?.finished).toBe(true)
  expect(screencast).toBeUndefined()
  expect(calls).toContain("recording:false")
  const heldFrames = records.get(id)!.frames
  operations.invalidateRecording("owned")
  expect(records.size).toBe(0)
  expect(heldFrames).toHaveLength(0)
  await expect(operations.dispatch("owned", {
    name: "recording_stop", input: { recordingId: id },
  }, context())).rejects.toThrow("No active recording for the owned tab")
})

test("embedded recording dispatcher writes genuine playable WebM only for the same owned tab", async () => {
  if (!await supportsOptionalWebM()) return
  const outputDir = mkdtempSync(join(tmpdir(), "openfork-webm-owned-test-"))
  let screencast: ((tabId: string, params: Record<string, unknown>) => void) | undefined
  const commands: string[] = []
  const sessions = {
    withSession: async (_: unknown, __: unknown, ___: unknown,
      run: (send: (method: string) => Promise<unknown>) => Promise<unknown>) =>
      run(async (method) => { commands.push(method); return {} }),
    onScreencastFrame: (callback: typeof screencast) => {
      screencast = callback
      return () => { screencast = undefined }
    },
  } as unknown as ControlSessionManager
  const { operations } = makeHarness([makeRecord("owned", agentOwner("sess-1"))], {
    sessions, recordingDirectory: outputDir,
  })
  let ownArtifact: string | undefined
  try {
    const frame = spawnSync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
      "color=c=blue:s=64x64:r=12", "-frames:v", "1",
      "-vcodec", "mjpeg", "-f", "image2pipe", "pipe:1",
    ], { encoding: "buffer", timeout: 5000, windowsHide: true, maxBuffer: 1024 * 1024 })
    expect(frame.status).toBe(0)
    expect(Buffer.isBuffer(frame.stdout)).toBe(true)
    const started = await operations.dispatch("owned", {
      name: "recording_start",
      input: { tabId: "owned", format: "webm", maxBytes: 200_000, maxDurationMs: 3000 },
    }, context())
    const id = (started.recording as { recordingId: string }).recordingId
    const data = (frame.stdout as Buffer).toString("base64")
    screencast?.("owned", { data })
    screencast?.("owned", { data })
    screencast?.("owned", { data })
    const stopped = await operations.dispatch("owned", {
      name: "recording_stop", input: { tabId: "owned", recordingId: id },
    }, { ...context(), timeoutMs: 65_000 })
    const recorded = stopped.recording as {
      sizeBytes: number; artifact: { path: string; mime: string }
    }
    ownArtifact = recorded.artifact.path
    expect(recorded.artifact.mime).toBe("video/webm")
    const bytes = readFileSync(ownArtifact)
    expect(bytes.byteLength).toBe(recorded.sizeBytes)
    expect(bytes.subarray(0, 4)).toEqual(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))
    const probed = spawnSync("ffprobe", [
      "-v", "error", "-show_entries", "stream=codec_name,width,height",
      "-of", "json", "pipe:0",
    ], { input: bytes, encoding: "utf8", timeout: 5000, windowsHide: true, maxBuffer: 100_000 })
    expect(probed.status).toBe(0)
    expect(JSON.parse(probed.stdout).streams[0])
      .toMatchObject({ codec_name: "vp8", width: 64, height: 64 })
    expect(commands).toContain("Page.stopScreencast")
  } finally {
    operations.invalidateRecording("owned")
    // Only remove the exact artifact created inside this test's unique temp
    // directory. Never delete the directory recursively or touch other data.
    if (ownArtifact?.startsWith(outputDir + "\\") && readdirSync(outputDir).includes(ownArtifact.slice(outputDir.length + 1)))
      unlinkSync(ownArtifact)
    if (readdirSync(outputDir).length === 0) rmdirSync(outputDir)
  }
})

test("Chrome capture finalization validates the exact owner/tab and never exports untrusted raw frames", async () => {
  if (!await supportsOptionalWebM()) return
  const directory = mkdtempSync(join(tmpdir(), "openfork-chrome-recording-finalize-"))
  const { operations } = makeHarness([], { recordingDirectory: directory })
  const frame = spawnSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
    "color=c=green:s=64x64:r=12", "-frames:v", "1",
    "-vcodec", "mjpeg", "-f", "image2pipe", "pipe:1",
  ], { encoding: "buffer", timeout: 5000, windowsHide: true, maxBuffer: 1024 * 1024 })
  if (frame.status !== 0 || !Buffer.isBuffer(frame.stdout)) throw new Error("JPEG fixture generator missing")
  const recordingId = crypto.randomUUID()
  const capture = {
    recordingId, tabId: "chrome:12", format: "jpeg-sequence",
    startedAt: 1000, stoppedAt: 1200, maxBytes: 200_000,
    frames: [(frame.stdout as Buffer).toString("base64")],
  }
  let artifactPath: string | undefined
  try {
    for (const invalid of [
      { ...capture, tabId: "chrome:foreign" },
      { ...capture, recordingId: "../../path-escape" },
      { ...capture, frames: ["SECRET_CANARY_NOT_JPEG"] },
    ]) {
      await expect(operations.finalizeChromeRecording(invalid, "chrome:12", () => true))
        .rejects.toThrow()
    }
    expect(readdirSync(directory)).toHaveLength(0)
    await expect(operations.finalizeChromeRecording(capture, "chrome:12", () => false))
      .rejects.toThrow("ownership was revoked")
    const controller = new AbortController()
    controller.abort()
    await expect(operations.finalizeChromeRecording(capture, "chrome:12", () => true, controller.signal))
      .rejects.toThrow("ownership was revoked")
    let ownerChecks = 0
    await expect(operations.finalizeChromeRecording(capture, "chrome:12", () => ++ownerChecks === 1))
      .rejects.toThrow("ownership was revoked")
    expect(readdirSync(directory)).toHaveLength(0)
    const recorded = await operations.finalizeChromeRecording(capture, "chrome:12", () => true)
    const artifact = (recorded.recording as { artifact: { path: string; mime: string } }).artifact
    expect(artifact.mime).toBe("text/html")
    artifactPath = artifact.path
    const html = readFileSync(artifactPath, "utf8")
    expect(html).toContain("data:image/jpeg;base64")
    await expect(operations.finalizeChromeRecording(capture, "chrome:12", () => true))
      .rejects.toThrow()
  } finally {
    if (artifactPath?.startsWith(directory + "\\") &&
      readdirSync(directory).includes(artifactPath.slice(directory.length + 1)))
      unlinkSync(artifactPath)
    if (readdirSync(directory).length === 0) rmdirSync(directory)
  }
})

test("explicit stale or unknown tab IDs never fallback to an unrelated active tab", async () => {
  const { operations } = makeHarness([makeRecord("owned", agentOwner("sess-1"))])
  await expect(
    operations.dispatch(
      "missing",
      {
        name: "snapshot",
        input: { tabId: "missing" },
      },
      context(),
    ),
  ).rejects.toBeInstanceOf((await import("./errors")).BrowserTabNotFoundError)
})

test("snapshot dispatch respects tabId, format, includeHidden and maxDepth on the real operations dispatcher", async () => {
  const calls: Array<{ tabId: string; method: string; params?: Record<string, unknown> }> = []
  const sessions = {
    withSession: async (
      tabId: string,
      _wc: unknown,
      _operation: string,
      run: (
        send: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
        cleanup: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
      ) => Promise<unknown>,
    ) => {
      const send = async (method: string, params?: Record<string, unknown>) => {
        calls.push({ tabId, method, params })
        if (method === "Page.getFrameTree")
          return { frameTree: { frame: { id: "frame-1", loaderId: "desktop-loader" } } }
        if (method === "Runtime.evaluate")
          return {
            result: {
              value: {
                elements: [],
                text: "Page text",
                truncated: false,
                count: 0,
                viewport: { width: 800, height: 600, dpr: 1, scrollX: 0, scrollY: 0 },
                url: "https://example.com",
                title: "Example",
                readyState: "complete",
              },
            },
          }
        if (method === "Accessibility.getFullAXTree")
          return {
            nodes: [
              { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["button"] },
              { nodeId: "button", role: { value: "button" }, name: { value: "Save" } },
            ],
          }
        return {}
      }
      return run(send, send)
    },
  } as unknown as ControlSessionManager
  const { operations } = makeHarness(
    [makeRecord("tab-1", agentOwner("sess-1")), makeRecord("tab-2", agentOwner("sess-1"))],
    { sessions },
  )
  const textOnly = await operations.dispatch(
    undefined,
    {
      name: "snapshot",
      input: { tabId: "tab-2", maxDepth: 1, includeHidden: true, format: "text" },
    },
    context(),
  )
  const first = textOnly.snapshot as { tabId: string; tree: unknown[]; text: string }
  expect(first.tabId).toBe("tab-2")
  expect(first.tree).toEqual([])
  expect(first.text).toBe("Page text")
  expect(calls.every((item) => item.tabId === "tab-2")).toBe(true)
  expect(calls.find((item) => item.method === "Runtime.evaluate")?.params?.expression).toContain("!true &&")
  const a11y = await operations.dispatch(
    undefined,
    {
      name: "snapshot",
      input: { tabId: "tab-2", maxDepth: 1, format: "a11y" },
    },
    context(),
  )
  expect((a11y.snapshot as { tree: Array<{ children: unknown[] }> }).tree[0]?.children).toHaveLength(1)
})

test("Electron refuses snapshot references after a frame-loader change or selector drift before any CDP click", async () => {
  let loader = "loader-original"
  let centerX = 12
  let identity = "n1"
  const commands: string[] = []
  const send = async (method: string, params?: Record<string, unknown>) => {
    commands.push(method)
    if (method === "Page.getFrameTree")
      return { frameTree: { frame: { loaderId: loader } } }
    if (method === "Runtime.evaluate") {
      const expression = String(params?.expression ?? "")
      if (expression.includes("const nodes = document.querySelectorAll"))
        return { result: { value: { valid: true, x: centerX, y: 22, identity } } }
      return { result: { value: null } }
    }
    return {}
  }
  const sessions = { withSession: async (_: unknown, __: unknown, ___: unknown, run: (send: typeof send) => Promise<unknown>) => run(send) } as unknown as ControlSessionManager
  const record = makeRecord("tab-ref", agentOwner("sess-1"), { snapshotVersion: 7 })
  const harness = makeHarness([record], { sessions })
  harness.snapshotRefs.set("tab-ref", new Map([["e1", { x: 12, y: 22, selector: "#save", documentId: "loader-original", identity: "n1" }]]))
  const click = () => harness.operations.dispatch("tab-ref", {
    name: "click",
    input: { target: { ref: "e1", snapshotVersion: 7 } },
  }, context())
  loader = "loader-after-navigation"
  await expect(click()).rejects.toBeInstanceOf(BrowserStaleRefError)
  expect(commands).not.toContain("Input.dispatchMouseEvent")
  loader = "loader-original"
  centerX = 90
  await expect(click()).rejects.toBeInstanceOf(BrowserStaleRefError)
  expect(commands).not.toContain("Input.dispatchMouseEvent")
  // React can replace a node with the exact same selector and geometry.
  // A changed WeakMap object identity is still stale and must not be clicked.
  centerX = 12
  identity = "n2"
  await expect(click()).rejects.toBeInstanceOf(BrowserStaleRefError)
  expect(commands).not.toContain("Input.dispatchMouseEvent")
})

test("claim on a user tab flips the owner to the session (O4)", async () => {
  const { operations, records, calls } = makeHarness([makeRecord("tab_user", userOwner)])
  const result = await operations.dispatch(undefined, { name: "claim", input: { tabId: "tab_user" } }, context())
  expect(result).toEqual({ claimed: { tabId: "tab_user", owner: agentOwner("sess-1") } })
  expect(records.get("tab_user")?.owner).toEqual(agentOwner("sess-1"))
  expect(calls).toContain("setOwner:tab_user")
})

test("status keeps renderer lifecycle epochs off the broker wire", async () => {
  const { operations } = makeHarness([makeRecord("tab_status", userOwner, { lifecycleGeneration: 99 })])
  const result = await operations.dispatch(undefined, { name: "status", input: {} }, context(""))
  const tabs = result.tabs as Array<Record<string, unknown>>
  expect(tabs).toHaveLength(1)
  expect(tabs[0]).not.toHaveProperty("lifecycleGeneration")
})

test("claim on the session's own tab is idempotent (O6)", async () => {
  const { operations, records, calls } = makeHarness([makeRecord("tab_own", agentOwner("sess-1"))])
  const result = await operations.dispatch(undefined, { name: "claim", input: { tabId: "tab_own" } }, context())
  expect(result).toEqual({ claimed: { tabId: "tab_own", owner: agentOwner("sess-1") } })
  expect(records.get("tab_own")?.owner).toEqual(agentOwner("sess-1"))
  expect(calls).not.toContain("setOwner:tab_own")
})

test("claim on another session's tab throws BrowserPermissionDenied (O5)", async () => {
  const { operations } = makeHarness([makeRecord("tab_other", agentOwner("sess-2"))])
  await expect(
    operations.dispatch(undefined, { name: "claim", input: { tabId: "tab_other" } }, context()),
  ).rejects.toBeInstanceOf(BrowserPermissionDeniedError)
})

test("voluntary release returns only the exact owned tab to the human, never grants auto-reclaim", async () => {
  const harness = makeHarness([
    makeRecord("mine", agentOwner("sess-1")),
    makeRecord("foreign", agentOwner("sess-2")),
    makeRecord("user", userOwner),
  ])
  await expect(harness.operations.dispatch("foreign", { name: "release",
    input: { tabId: "foreign" } }, context())).rejects.toBeInstanceOf(BrowserPermissionDeniedError)
  await expect(harness.operations.dispatch("user", { name: "release",
    input: { tabId: "user" } }, context())).rejects.toBeInstanceOf(BrowserPermissionDeniedError)
  expect(harness.calls.some((action) => action.startsWith("setOwner:"))).toBe(false)
  const released = await harness.operations.dispatch("mine", { name: "release",
    input: { tabId: "mine" } }, context())
  expect(released).toEqual({ released: { tabId: "mine", owner: userOwner } })
  expect(harness.records.get("mine")?.owner).toEqual(userOwner)
  await expect(harness.operations.dispatch("mine", { name: "release",
    input: { tabId: "mine" } }, context())).rejects.toBeInstanceOf(BrowserPermissionDeniedError)
  expect(harness.records.get("foreign")?.owner).toEqual(agentOwner("sess-2"))
})

test("Desktop keeps a no-reclaim fence after broker restart until a fresh human owner assignment", async () => {
  const h = makeHarness([makeRecord("mine", agentOwner("sess-1"))])
  const released = await h.operations.dispatch("mine", {
    name: "release", input: { tabId: "mine" },
  }, context())
  expect(released).toMatchObject({ released: { owner: { kind: "user" } } })
  await expect(h.operations.dispatch("mine", {
    name: "claim", input: { tabId: "mine" },
  }, context())).rejects.toBeInstanceOf(BrowserPermissionDeniedError)
  await expect(h.operations.dispatch("mine", {
    name: "open", input: { tabId: "mine", claim: true, url: "https://example.com/next" },
  }, context())).rejects.toBeInstanceOf(BrowserPermissionDeniedError)
  // A human-authorized broker control clears the live-host fence.
  const assigned = await h.operations.dispatch("mine", {
    name: "set_tab_owner", input: { tabId: "mine", owner: agentOwner("sess-1") },
  }, context())
  expect(assigned).toMatchObject({ assigned: { owner: { kind: "agent", sessionId: "sess-1" } } })
  const idempotent = await h.operations.dispatch("mine", {
    name: "claim", input: { tabId: "mine" },
  }, context())
  expect(idempotent).toMatchObject({ claimed: { tabId: "mine" } })
})

test("external principal can claim a user tab but cannot claim another external principal's tab", async () => {
  const harness = makeHarness([
    makeRecord("tab_user", userOwner),
    makeRecord("tab_other", externalOwner("oxp-parent-two")),
  ])
  const claimed = await harness.operations.dispatch(
    undefined,
    { name: "claim", input: { tabId: "tab_user" } },
    externalContext(),
  )
  expect(claimed).toEqual({ claimed: { tabId: "tab_user", owner: externalOwner("oxp-parent-one") } })
  expect(harness.records.get("tab_user")?.owner).toEqual(externalOwner("oxp-parent-one"))
  await expect(
    harness.operations.dispatch(undefined, { name: "claim", input: { tabId: "tab_other" } }, externalContext()),
  ).rejects.toBeInstanceOf(BrowserPermissionDeniedError)
})

test("setTabOwner flips the owner to ANY user-chosen value (D7)", async () => {
  const { operations, records } = makeHarness([makeRecord("tab_a", userOwner)])
  const result = await operations.dispatch(
    undefined,
    { name: "set_tab_owner", input: { tabId: "tab_a", owner: agentOwner("sess-2") } },
    context(),
  )
  expect(result).toEqual({ assigned: { tabId: "tab_a", owner: agentOwner("sess-2") } })
  expect(records.get("tab_a")?.owner).toEqual(agentOwner("sess-2"))
  // "Return to me"
  await operations.dispatch(
    undefined,
    { name: "set_tab_owner", input: { tabId: "tab_a", owner: userOwner } },
    context(),
  )
  expect(records.get("tab_a")?.owner).toEqual(userOwner)
})

test("broker-only ownership assignment rejects a malformed incoming owner without changing guest ownership", async () => {
  const { operations, records } = makeHarness([makeRecord("tab_a", userOwner)])
  for (const owner of [
    { kind: "external", principalId: "" },
    { kind: "agent", sessionId: "" },
    { kind: "external" },
    { kind: "alien", sessionId: "sess-1" },
  ]) {
    await expect(operations.dispatch(undefined, {
      name: "set_tab_owner", input: { tabId: "tab_a", owner: owner as HostOwner },
    }, context())).rejects.toThrow("valid owner")
    expect(records.get("tab_a")?.owner).toEqual(userOwner)
  }
})

test("close with another session's tab throws BrowserPermissionDenied (broker double-check)", async () => {
  const { operations } = makeHarness([makeRecord("tab_other", agentOwner("sess-2"))])
  await expect(
    operations.dispatch(undefined, { name: "close", input: { tabId: "tab_other" } }, context()),
  ).rejects.toBeInstanceOf(BrowserPermissionDeniedError)
})

test("close of the session's own tab destroys it and emits tab.closed (O11)", async () => {
  const { operations, records, calls } = makeHarness([makeRecord("tab_own", agentOwner("sess-1"))])
  const result = await operations.dispatch(undefined, { name: "close", input: { tabId: "tab_own" } }, context())
  expect(result).toMatchObject({ closed: { tabId: "tab_own", guestsRemaining: 0 } })
  expect(records.has("tab_own")).toBe(false)
  expect(calls).toContain("tabClosed:tab_own")
})

test("duplicate inherits the source tab's owner (O17)", async () => {
  const { operations, records, tabRequests, calls } = makeHarness([makeRecord("tab_src", agentOwner("sess-1"))])
  const result = await operations.dispatch(undefined, { name: "duplicate", input: { tabId: "tab_src" } }, context())
  const duplicated = result as { duplicated: { tabId: string; url: string } }
  // The renderer registered the new webview; resolveOpen copied the source owner.
  expect(records.get(duplicated.duplicated.tabId)?.owner).toEqual(agentOwner("sess-1"))
  expect(tabRequests[0]?.url).toBe("https://example.com")
  expect(calls).toContain(`activate:${duplicated.duplicated.tabId}`)
})

test("setMuted flips the record's muted flag and syncs (O18)", async () => {
  const { operations, records, calls } = makeHarness([makeRecord("tab_a", userOwner)])
  const result = await operations.dispatch(
    undefined,
    { name: "set_muted", input: { tabId: "tab_a", muted: true } },
    context(),
  )
  expect(result).toEqual({ muted: { tabId: "tab_a", muted: true } })
  expect(records.get("tab_a")?.muted).toBe(true)
  expect(calls).toContain("setMuted:tab_a")
})

test("visual element ref resolves through the current snapshot selector before SnapEye runs", async () => {
  const record = makeRecord("tab_visual", agentOwner("sess-1"), { snapshotVersion: 7 })
  const harness = makeHarness([record])
  harness.snapshotRefs.set("tab_visual", new Map([["e1", { x: 10, y: 20, selector: "#save" }]]))

  await harness.operations.dispatch(
    "tab_visual",
    {
      name: "visual_diff",
      input: { name: "panel", target: { kind: "element", target: { ref: "e1", snapshotVersion: 7 } } },
    },
    context(),
  )

  expect(harness.visualCalls).toHaveLength(1)
  expect(harness.visualCalls[0]?.operation).toBe("diff")
  expect(harness.visualCalls[0]?.input.target).toEqual({ kind: "css", selector: "#save" })
})

test("visual element ref fails stale before the SnapEye runtime is invoked", async () => {
  const record = makeRecord("tab_visual", agentOwner("sess-1"), { snapshotVersion: 8 })
  const harness = makeHarness([record])
  harness.snapshotRefs.set("tab_visual", new Map([["e1", { x: 10, y: 20, selector: "#save" }]]))

  await expect(
    harness.operations.dispatch(
      "tab_visual",
      {
        name: "visual_capture",
        input: { name: "panel", target: { kind: "element", target: { ref: "e1", snapshotVersion: 7 } } },
      },
      context(),
    ),
  ).rejects.toBeInstanceOf(BrowserStaleRefError)
  expect(harness.visualCalls).toHaveLength(0)
})

// --- DevTools/CDP handoff (P9.2) -----------------------------------------------
// Opening DevTools must detach the engine debugger, open detached DevTools, and
// re-attach (re-applying appearance) when DevTools closes. It must NOT crash,
// and must degrade cleanly when the control session is unavailable. We drive a
// fake webContents + session manager through the open_devtools dispatch path.

const makeDevtoolsHarness = () => {
  const calls: string[] = []
  let devtoolsOpen = false
  let devtoolsClosedHandler: (() => void) | null = null
  const wc = {
    id: 1,
    isDevToolsOpened: () => devtoolsOpen,
    openDevTools: (_opts: unknown) => {
      calls.push("openDevTools")
      devtoolsOpen = true
    },
    focusDevTools: () => {
      calls.push("focusDevTools")
    },
    once: (event: string, cb: () => void) => {
      if (event === "devtools-closed") devtoolsClosedHandler = cb
    },
    isDestroyed: () => false,
  } as unknown as GuestRecord["webContents"]
  const record = makeRecord("tab_dt", userOwner, { webContents: wc as GuestRecord["webContents"] })
  const records = new Map([[record.runtimeTabId, record]])
  let reattachCount = 0
  const sessions = {
    detach: (id: number) => {
      calls.push(`detach:${id}`)
    },
    reattach: async (_wc: unknown, tabId: string) => {
      reattachCount += 1
      calls.push(`reattach:${tabId}`)
    },
  } as unknown as ControlSessionManager
  const registry = {
    get: (tabId: string) => records.get(tabId),
    requireTab: (tabId?: string) => (tabId ? records.get(tabId) : undefined),
    list: () => [...records.values()],
    get size() {
      return records.size
    },
    setOwner: () => undefined,
    setMuted: () => undefined,
    activate: () => undefined,
    remove: (tabId: string) => records.delete(tabId),
  } as unknown as GuestRegistry
  const options: BrowserOperationsOptions = {
    registry,
    sessions,
    visual: { run: async () => ({ visual: {} }) } as unknown as WebviewVisualController,
    recordingDirectory: ".",
    maxResultBytes: 64_000,
    onTabRequest: () => 1,
    onTabRequestExpired: () => undefined,
    onTabClose: () => undefined,
    onTabClosed: () => undefined,
    onPointerEvent: () => undefined,
  }
  const operations = new BrowserOperations(options)
  return {
    operations,
    calls,
    fireDevtoolsClosed: () => devtoolsClosedHandler?.(),
    getReattachCount: () => reattachCount,
  }
}

test("open_devtools detaches engine debugger, opens detached DevTools, re-attaches on close", async () => {
  const { operations, calls, fireDevtoolsClosed, getReattachCount } = makeDevtoolsHarness()
  const result = await operations.dispatch(undefined, { name: "open_devtools", input: { tabId: "tab_dt" } }, context())
  expect((result as any).devtools.open).toBe(true)
  // Engine session detached BEFORE DevTools opened.
  expect(calls.indexOf("detach:1")).toBeLessThan(calls.indexOf("openDevTools"))
  // No crash, and not yet reattached.
  expect(getReattachCount()).toBe(0)

  // DevTools closes — engine session must re-attach (and reapply appearance).
  fireDevtoolsClosed()
  expect(getReattachCount()).toBe(1)
  expect(calls).toContain("reattach:tab_dt")
})

test("open_devtools on an already-open DevTools reports open without re-detaching", async () => {
  const { operations, calls } = makeDevtoolsHarness()
  // First open.
  await operations.dispatch(undefined, { name: "open_devtools", input: { tabId: "tab_dt" } }, context())
  calls.length = 0
  // Second open while already open.
  const result = await operations.dispatch(undefined, { name: "open_devtools", input: { tabId: "tab_dt" } }, context())
  expect((result as any).devtools).toMatchObject({ open: true, focused: true })
  // Must not detach/re-open a second time.
  expect(calls).not.toContain("detach:1")
  expect(calls).not.toContain("openDevTools")
})


test("Electron WebMCP native dispatch preserves document identity and rejects stale page calls before execution", async () => {
  let loader = "loader-1"
  let calls = 0
  const send = async (method: string, params?: Record<string, unknown>) => {
    if (method === "Page.getFrameTree") return { frameTree: { frame: { loaderId: loader } } }
    if (method === "Runtime.evaluate") {
      calls++
      const expr = String(params?.expression ?? "")
      expect(expr).toContain("inPageWebMcp")
      expect(params?.userGesture).toBe(true)
      return { result: { value: expr.includes('"name":"search_docs"')
        ? { supported: true, origin: "https://example.com", url: "https://example.com",
            status: "returned", output: "ok", executionMayHaveOccurred: true }
        : { supported: true, origin: "https://example.com", url: "https://example.com",
            tools: [{ name: "search_docs", description: "Search",
              signature: "wm1-12345678-10", inputSchema: { type: "object" } }],
            total: 1, truncated: false },
      } }
    }
    return {}
  }
  const sessions = {
    withSession: async (_: unknown, __: unknown, ___: unknown, run: (send: typeof send) => Promise<unknown>) => run(send),
  } as unknown as ControlSessionManager
  const { operations } = makeHarness([makeRecord("tab-webmcp", agentOwner("sess-1"))], { sessions })
  const list = (await operations.dispatch("tab-webmcp",
    { name: "webmcp_list", input: {} }, context())).webmcp as any
  expect(list.documentId).toBe("loader-1")
  expect(list.tools[0].name).toBe("search_docs")
  const call = (await operations.dispatch("tab-webmcp", { name: "webmcp_call", input: {
    documentId: list.documentId, name: "search_docs",
    signature: list.tools[0].signature, input: { q: "hello" },
  } }, context())).webmcp as any
  expect(call.status).toBe("returned")
  expect(calls).toBe(2)
  loader = "loader-2"
  await expect(operations.dispatch("tab-webmcp", { name: "webmcp_call", input: {
    documentId: list.documentId, name: "search_docs",
    signature: list.tools[0].signature, input: {},
  } }, context())).rejects.toThrow("navigated")
  expect(calls).toBe(2)
})

test("screenshot fallback resizes the target tab, hides overlays, and rejects invalid image bytes", async () => {
  const directory = mkdtempSync(join(tmpdir(), "openfork-screenshot-owned-test-"))
  const target = makeRecord("target", agentOwner("sess-1"))
  const other = makeRecord("other", agentOwner("sess-1"))
  const commands: Array<{ tabId: string; method: string; params?: Record<string, unknown> }> = []
  let viewportReads = 0
  let screenshotData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII="
  const send = async (tabId: string, method: string, params?: Record<string, unknown>) => {
    commands.push({ tabId, method, params })
    if (method === "Runtime.evaluate") {
      const expression = String(params?.expression ?? "")
      if (expression.includes("innerWidth")) {
        viewportReads++
        return { result: { value: viewportReads === 1
          ? { width: 0, height: 0, dpr: 1, scrollX: 0, scrollY: 0 }
          : { width: 1440, height: 900, dpr: 1, scrollX: 0, scrollY: 0 } } }
      }
      return { result: { value: true } }
    }
    if (method === "Page.captureScreenshot") return { data: screenshotData }
    return {}
  }
  const sessions = {
    withSession: async (tabId: string, _: unknown, __: unknown,
      run: (send: (method: string, params?: Record<string, unknown>) => Promise<unknown>) => Promise<unknown>) =>
      run((method, params) => send(tabId, method, params)),
  } as unknown as ControlSessionManager
  const { operations } = makeHarness([other, target], { sessions, recordingDirectory: directory })
  try {
    const result = await operations.dispatch("target", {
      name: "screenshot", input: { format: "png" },
    }, context())
    const shot = (result as { screenshot: { width: number; height: number; path: string } }).screenshot
    expect(shot.width).toBe(1440)
    expect(shot.height).toBe(900)
    expect(commands.find((command) => command.method === "Emulation.setDeviceMetricsOverride")?.tabId).toBe("target")
    const hideIndex = commands.findIndex((command) => command.method === "Runtime.evaluate" &&
      String(command.params?.expression).includes("data-openfork-annotation-ui"))
    const captureIndex = commands.findIndex((command) => command.method === "Page.captureScreenshot")
    const showIndex = commands.findIndex((command) => command.method === "Runtime.evaluate" &&
      String(command.params?.expression).includes("querySelectorAll"))
    expect(hideIndex).toBeGreaterThanOrEqual(0)
    expect(captureIndex).toBeGreaterThan(hideIndex)
    expect(showIndex).toBeGreaterThan(captureIndex)
    expect(readFileSync(shot.path).equals(Buffer.from(screenshotData, "base64"))).toBe(true)

    screenshotData = "aGVsbG8="
    const beforeFailure = commands.length
    await expect(operations.dispatch("target", {
      name: "screenshot", input: { format: "png" },
    }, context())).rejects.toThrow("invalid image data")
    const failureCommands = commands.slice(beforeFailure)
    expect(failureCommands.some((command) => command.method === "Page.captureScreenshot")).toBe(true)
    expect(failureCommands.at(-1)?.method).toBe("Runtime.evaluate")
    expect(String(failureCommands.at(-1)?.params?.expression)).toContain("querySelectorAll")
    expect(readdirSync(directory)).toHaveLength(1)
  } finally {
    for (const name of readdirSync(directory)) {
      if (name.startsWith("screenshot-")) unlinkSync(join(directory, name))
    }
    if (readdirSync(directory).length === 0) rmdirSync(directory)
  }
})
