import { describe, expect, test } from "bun:test"
import { ChromeRecordingCapture, type ChromeRecordingDebugger } from "./recording"

const jpegLike = "/9j/" + "A".repeat(256)

function harness() {
  const commands: Array<{ method: string; params?: Record<string, unknown> }> = []
  const listeners = new Set<(tabId: number, method: string, params: unknown) => void>()
  const detaches = new Set<(tabId: number, reason: string) => void>()
  const debuggerApi: ChromeRecordingDebugger = {
    isAttached: () => true,
    sendCommand: async (_tabId, method, params) => {
      commands.push({ method, params })
      return {}
    },
    onEvent: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    onDetach: (listener) => {
      detaches.add(listener)
      return () => { detaches.delete(listener) }
    },
  }
  const recordings = new ChromeRecordingCapture(debuggerApi)
  return {
    recordings, commands, listeners, detaches,
    emit: (tabId: number, method: string, params: unknown) => {
      for (const listener of [...listeners]) listener(tabId, method, params)
    },
    detach: (tabId: number) => {
      for (const listener of [...detaches]) listener(tabId, "canceled_by_user")
    },
  }
}

describe("Chrome MV3 bounded screencast", () => {
  test("start/stop returns only bounded JPEGs to the private authenticated Desktop carrier", async () => {
    const h = harness()
    const started = await h.recordings.start(12, "session:one", {
      format: "webm", maxBytes: 65_536, maxDurationMs: 3000,
    })
    expect(started.recording).toMatchObject({ tabId: "12", format: "webm" })
    expect(h.commands.map((command) => command.method))
      .toEqual(["Page.enable", "Page.startScreencast"])
    expect(h.recordings.current()).toMatchObject({ active: true })
    h.emit(12, "Page.screencastFrame", { sessionId: 7, data: jpegLike })
    h.emit(33, "Page.screencastFrame", { sessionId: 9, data: jpegLike })
    const stopped = await h.recordings.stop(12, "session:one", started.recording.recordingId)
    expect(stopped.__openforkScreencast.frames).toEqual([jpegLike])
    expect(stopped.__openforkScreencast).toMatchObject({
      tabId: "12", format: "webm", maxBytes: 65_536,
    })
    expect(h.commands.some((command) =>
      command.method === "Page.screencastFrameAck" && command.params?.sessionId === 7)).toBe(true)
    expect(h.commands.map((command) => command.method)).toContain("Page.stopScreencast")
    expect(h.listeners.size).toBe(0)
    expect(h.detaches.size).toBe(0)
    await expect(h.recordings.stop(12, "session:one", started.recording.recordingId))
      .rejects.toThrow("No owned Chrome recording")
  })

  test("cannot read another principal's frames, and revocation clears all buffered evidence", async () => {
    const h = harness()
    const start = await h.recordings.start(12, "external:one", { maxDurationMs: 3000 })
    h.emit(12, "Page.screencastFrame", { sessionId: 3, data: jpegLike })
    await expect(h.recordings.stop(12, "external:two", start.recording.recordingId))
      .rejects.toThrow("No owned Chrome recording")
    expect(h.recordings.activeCount).toBe(1)
    await h.recordings.release(12)
    expect(h.recordings.activeCount).toBe(0)
    expect(h.listeners.size).toBe(0)
    await expect(h.recordings.stop(12, "external:one", start.recording.recordingId))
      .rejects.toThrow("No owned Chrome recording")
  })

  test("frame count and encoded-byte budgets stop CDP capture without unbounded buffers", async () => {
    const h = harness()
    const start = await h.recordings.start(12, "session:one", {
      maxBytes: 65_536, maxDurationMs: 3000,
    })
    const large = "/9j/" + "A".repeat(40_000)
    h.emit(12, "Page.screencastFrame", { sessionId: 1, data: large })
    h.emit(12, "Page.screencastFrame", { sessionId: 2, data: large })
    expect(h.recordings.current().active).toBe(false)
    const stopped = await h.recordings.stop(12, "session:one", start.recording.recordingId)
    expect(stopped.__openforkScreencast.frames).toEqual([large])
    expect(h.commands.map((c) => c.method)).toContain("Page.stopScreencast")
  })

  test("detach aborts capture; invalid requests never trigger the screencast command", async () => {
    const h = harness()
    await expect(h.recordings.start(12, "session:one", {
      format: "gif", maxDurationMs: 2000,
    })).rejects.toThrow("GIF")
    await expect(h.recordings.start(12, "session:one", {
      format: "webm", maxDurationMs: 60_001,
    })).rejects.toThrow("limits")
    expect(h.commands).toHaveLength(0)
    const started = await h.recordings.start(12, "session:one", { maxDurationMs: 2000 })
    h.emit(12, "Page.screencastFrame", { sessionId: 1, data: jpegLike })
    h.detach(12)
    for (let i = 0; i < 20 && h.listeners.size; i++) await Bun.sleep(2)
    await expect(h.recordings.stop(12, "session:one", started.recording.recordingId))
      .rejects.toThrow("No owned Chrome recording")
    expect(h.listeners.size).toBe(0)
  })

  test("disconnect tears down the producer even before its recording is stopped", async () => {
    const h = harness()
    const started = await h.recordings.start(12, "session:one", { maxDurationMs: 3000 })
    await h.recordings.releaseAll()
    expect(h.recordings.current().active).toBe(false)
    await expect(h.recordings.stop(12, "session:one", started.recording.recordingId))
      .rejects.toThrow("No owned Chrome recording")
  })

  test("a late CDP start acknowledgement after human revocation cannot resurrect an unobserved screencast", async () => {
    let finishLateStart: (() => void) | undefined
    let stops = 0
    const listeners = new Set<(tabId: number, method: string, params: unknown) => void>()
    const api: ChromeRecordingDebugger = {
      isAttached: () => true,
      onEvent: (fn) => { listeners.add(fn); return () => { listeners.delete(fn) } },
      onDetach: () => () => undefined,
      sendCommand: async (_tabId, method) => {
        if (method === "Page.startScreencast")
          await new Promise<void>((resolve) => { finishLateStart = resolve })
        if (method === "Page.stopScreencast") stops++
        return {}
      },
    }
    const recorder = new ChromeRecordingCapture(api)
    const start = recorder.start(12, "session:one", { maxDurationMs: 3000 })
    for (let i = 0; i < 50 && !finishLateStart; i++) await Bun.sleep(2)
    expect(finishLateStart).toBeDefined()
    await recorder.release(12)
    expect(recorder.activeCount).toBe(0)
    finishLateStart!()
    await expect(start).rejects.toThrow("revoked")
    expect(stops).toBeGreaterThanOrEqual(2)
    expect(listeners.size).toBe(0)
  })

  test("a successor recording waits for late cancelled-start cleanup before issuing a new Page.startScreencast", async () => {
    let unblockOld: (() => void) | undefined
    const commands: string[] = []
    const api: ChromeRecordingDebugger = {
      isAttached: () => true,
      onEvent: () => () => undefined,
      onDetach: () => () => undefined,
      sendCommand: async (_tabId, method) => {
        commands.push(method)
        if (method === "Page.startScreencast" && !unblockOld)
          await new Promise<void>((resolve) => { unblockOld = resolve })
        return {}
      },
    }
    const recorder = new ChromeRecordingCapture(api)
    const first = recorder.start(12, "session:one", { maxDurationMs: 3000 })
    for (let i = 0; i < 50 && !unblockOld; i++) await Bun.sleep(2)
    expect(unblockOld).toBeDefined()
    await recorder.release(12)
    const next = recorder.start(12, "session:two", { maxDurationMs: 3000 })
    await Bun.sleep(5)
    expect(commands.filter((x) => x === "Page.startScreencast")).toHaveLength(1)
    unblockOld!()
    await expect(first).rejects.toThrow("revoked")
    const second = await next
    expect(second.recording.tabId).toBe("12")
    const starts = commands.reduce((items, x, index) => x === "Page.startScreencast" ? [...items, index] : items, [] as number[])
    const stops = commands.reduce((items, x, index) => x === "Page.stopScreencast" ? [...items, index] : items, [] as number[])
    expect(starts).toHaveLength(2)
    expect(stops.some((index) => index > starts[0]! && index < starts[1]!)).toBe(true)
    await recorder.release(12)
  })

  test("failed CDP stop acknowledgement fails closed and detaches debugger instead of exporting unconfirmed frames", async () => {
    let detachCount = 0
    const api: ChromeRecordingDebugger = {
      isAttached: () => true,
      detach: async () => { detachCount++ },
      onEvent: (fn) => {
        event = fn
        return () => { event = undefined }
      },
      onDetach: () => () => undefined,
      sendCommand: async (_tabId, method) => {
        if (method === "Page.stopScreencast") throw new Error("CDP debugger stop failed")
        return {}
      },
    }
    let event: ((tabId: number, method: string, params: unknown) => void) | undefined
    const recorder = new ChromeRecordingCapture(api)
    const started = await recorder.start(12, "session:one", { maxDurationMs: 3000 })
    event?.(12, "Page.screencastFrame", { sessionId: 10, data: jpegLike })
    await expect(recorder.stop(12, "session:one", started.recording.recordingId))
      .rejects.toThrow("could not confirm")
    expect(detachCount).toBeGreaterThan(0)
    expect(recorder.activeCount).toBe(0)
    await expect(recorder.stop(12, "session:one", started.recording.recordingId))
      .rejects.toThrow("No owned Chrome recording")
  })
})
