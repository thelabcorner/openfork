/**
 * Chrome MV3-owned bounded screencast buffers. No filesystem, local network
 * relay, service-worker persistence or WebM encoding occurs in the extension.
 *
 * Frames are transferred only to the already authenticated Desktop native
 * messaging carrier, which finalizes an actual artifact under its own root.
 * A lost MV3 worker loses the capture, rather than resurrecting foreign frames.
 */
export interface ChromeRecordingDebugger {
  sendCommand(tabId: number, method: string, params?: Record<string, unknown>): Promise<unknown>
  onEvent(callback: (tabId: number, method: string, params: unknown) => void): () => void
  onDetach(callback: (tabId: number, reason: string) => void): () => void
  isAttached(tabId: number): boolean
  /** Fail-closed CDP shutdown if Page.stopScreencast never acknowledges. */
  detach?(tabId: number): Promise<void>
}

interface Capture {
  readonly tabId: number
  readonly principalKey: string
  readonly recordingId: string
  readonly startedAt: number
  readonly format: "jpeg-sequence" | "webm"
  readonly maxBytes: number
  readonly maxDurationMs: number
  frames: string[]
  encodedBytes: number
  active: boolean
  cancelled: boolean
  stoppedAt?: number
  stopFailed?: boolean
  stopPromise?: Promise<void>
  timeout: ReturnType<typeof setTimeout>
  retention: ReturnType<typeof setTimeout>
  removeEvent: () => void
  removeDetach: () => void
}

export interface InternalChromeScreencast {
  readonly recordingId: string
  readonly tabId: string
  readonly format: "jpeg-sequence" | "webm"
  readonly startedAt: number
  readonly stoppedAt: number
  readonly maxBytes: number
  readonly frames: readonly string[]
}

const MAX_CAPTURE_MS = 60_000
const MAX_CAPTURE_BYTES = 25 * 1024 * 1024
const MAX_FRAME_CHARS = 2 * 1024 * 1024
const MAX_FRAMES = 720
const STOP_ACK_TIMEOUT_MS = 5000

function failure(message: string, tag = "BrowserOperationFailed") {
  return Object.assign(new Error(message), { tag, retryable: false })
}

export class ChromeRecordingCapture {
  private readonly byTab = new Map<number, Capture>()
  private readonly cleanups = new Map<number, Promise<void>>()
  private readonly starting = new Map<number, Promise<void>>()
  constructor(
    private readonly debuggerApi: ChromeRecordingDebugger,
    private readonly now: () => number = Date.now,
  ) {}

  get activeCount(): number {
    return [...this.byTab.values()].filter((capture) => capture.active).length
  }

  current(): { active: boolean; recordingId?: string } {
    const active = [...this.byTab.values()].find((capture) => capture.active)
    return active ? { active: true, recordingId: active.recordingId } : { active: false }
  }

  async start(tabId: number, principalKey: string, input: {
    format?: string; includeAudio?: boolean; maxBytes?: number; maxDurationMs?: number
  }): Promise<{ recording: { recordingId: string; tabId: string; format: string; startedAt: number } }> {
    if (!Number.isSafeInteger(tabId) || tabId < 1 || !principalKey)
      throw failure("Recording requires an explicitly owned tab", "BrowserPermissionDenied")
    const format = input.format ?? "jpeg-sequence"
    if (format !== "jpeg-sequence" && format !== "webm")
      throw failure("Chrome GIF recording is not supported", "BrowserUnsupportedOperation")
    if (input.includeAudio)
      throw failure("Chrome audio recording is not supported", "BrowserUnsupportedOperation")
    const maxBytes = input.maxBytes ?? MAX_CAPTURE_BYTES
    const maxDurationMs = input.maxDurationMs ?? MAX_CAPTURE_MS
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 65_536 || maxBytes > MAX_CAPTURE_BYTES ||
        !Number.isSafeInteger(maxDurationMs) || maxDurationMs < 1000 || maxDurationMs > MAX_CAPTURE_MS)
      throw failure("Recording limits must be 64KiB–25MiB and 1–60 seconds")
    // A cancelled first start can have a late Page.startScreencast ACK even
    // after revocation deleted its state. Drain that startup and its final
    // Page.stopScreencast before any successor is allowed to start.
    await this.starting.get(tabId)?.catch(() => undefined)
    await this.cleanups.get(tabId)
    if (this.byTab.size > 0) throw failure("A Chrome recording is already captured or awaiting export")
    if (!this.debuggerApi.isAttached(tabId))
      throw failure("Chrome debugger is not attached", "BrowserNotAttached")

    const recordingId = crypto.randomUUID()
    const startedAt = this.now()
    const state: Capture = {
      tabId, principalKey, recordingId, startedAt, format, maxBytes, maxDurationMs,
      encodedBytes: 0, frames: [], active: true, cancelled: false,
      timeout: undefined as unknown as ReturnType<typeof setTimeout>,
      retention: undefined as unknown as ReturnType<typeof setTimeout>,
      removeEvent: () => {}, removeDetach: () => {},
    }
    this.byTab.set(tabId, state)
    state.removeEvent = this.debuggerApi.onEvent((sourceTabId, method, params) => {
      if (sourceTabId !== tabId || method !== "Page.screencastFrame" || state.cancelled) return
      const frame = params && typeof params === "object" ? params as Record<string, unknown> : {}
      const sessionId = frame.sessionId
      // Acknowledging every frame (including rejected frames) avoids stalling
      // Chrome's screencast producer and leaking its debugger subscription.
      if (typeof sessionId === "number" && Number.isSafeInteger(sessionId) && sessionId >= 0)
        void this.debuggerApi.sendCommand(tabId, "Page.screencastFrameAck", { sessionId }).catch(() => undefined)
      if (!state.active) return
      const data = frame.data
      if (typeof data !== "string" || data.length < 16 || data.length > MAX_FRAME_CHARS ||
        !data.startsWith("/9j/") || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return
      if (state.frames.length >= MAX_FRAMES || state.encodedBytes + data.length > state.maxBytes) {
        void this.finish(state)
        return
      }
      state.frames.push(data)
      state.encodedBytes += data.length
    })
    state.removeDetach = this.debuggerApi.onDetach((detachedTab) => {
      if (detachedTab === tabId) void this.release(tabId, state.recordingId)
    })
    state.timeout = setTimeout(() => { void this.finish(state) }, maxDurationMs)
    state.retention = setTimeout(() => { void this.release(tabId, state.recordingId) }, maxDurationMs + 5 * 60_000)
    state.timeout.unref?.()
    state.retention.unref?.()
    const startup = (async () => {
      try {
        await this.debuggerApi.sendCommand(tabId, "Page.enable", {})
        if (this.byTab.get(tabId) !== state || !state.active || state.cancelled)
          throw failure("Recording was revoked before screencast start", "BrowserControlInterrupted")
        await this.debuggerApi.sendCommand(tabId, "Page.startScreencast", {
          format: "jpeg", quality: 70, maxWidth: 1280, maxHeight: 720, everyNthFrame: 1,
        })
        if (this.byTab.get(tabId) !== state || !state.active || state.cancelled)
          throw failure("Recording was revoked before startup completed", "BrowserControlInterrupted")
      } catch (error) {
        // A slow Page.startScreencast response may race user revocation or the
        // deadline AFTER the earlier stop. Send a fresh stop after that late
        // response so no unobserved screencast remains running in Chrome.
        if (this.debuggerApi.isAttached(tabId))
          await this.debuggerApi.sendCommand(tabId, "Page.stopScreencast", {}).catch(() => undefined)
        await this.release(tabId, state.recordingId)
        throw error
      }
    })()
    this.starting.set(tabId, startup)
    try {
      await startup
    } finally {
      if (this.starting.get(tabId) === startup) this.starting.delete(tabId)
    }
    return { recording: { recordingId, tabId: String(tabId), format, startedAt } }
  }

  private finish(state: Capture): Promise<void> {
    if (state.stopPromise) return state.stopPromise
    state.active = false
    state.stoppedAt = this.now()
    clearTimeout(state.timeout)
    state.removeEvent()
    state.removeDetach()
    if (!this.debuggerApi.isAttached(state.tabId)) state.stopFailed = true
    state.stopPromise = this.debuggerApi.isAttached(state.tabId)
      ? (async () => {
          let timer: ReturnType<typeof setTimeout> | undefined
          try {
            await Promise.race([
              this.debuggerApi.sendCommand(state.tabId, "Page.stopScreencast", {}),
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error("CDP stop acknowledgement timed out")), STOP_ACK_TIMEOUT_MS)
                timer.unref?.()
              }),
            ])
          } catch {
            state.stopFailed = true
            // A timeout leaves the producer's state unknown: detach the
            // debugger rather than allowing an untracked Chrome capture.
            await this.debuggerApi.detach?.(state.tabId).catch(() => undefined)
          } finally {
            if (timer) clearTimeout(timer)
          }
        })()
      : Promise.resolve()
    return state.stopPromise
  }

  async stop(tabId: number, principalKey: string, recordingId?: string): Promise<{
    __openforkScreencast: InternalChromeScreencast
  }> {
    const state = this.byTab.get(tabId)
    if (!state || state.principalKey !== principalKey ||
      (recordingId !== undefined && state.recordingId !== recordingId))
      throw failure("No owned Chrome recording exists for this tab", "BrowserTargetNotFound")
    await this.finish(state)
    if (this.byTab.get(tabId) !== state || state.cancelled)
      throw failure("Chrome capture was revoked during stop", "BrowserControlInterrupted")
    if (state.stopFailed) {
      await this.release(tabId, state.recordingId)
      throw failure("Chrome could not confirm that screencast capture stopped")
    }
    if (state.frames.length === 0) {
      await this.release(tabId, state.recordingId)
      throw failure("Chrome did not produce any bounded JPEG frames")
    }
    const frames = state.frames.splice(0)
    state.encodedBytes = 0
    clearTimeout(state.retention)
    this.byTab.delete(tabId)
    return {
      __openforkScreencast: {
        recordingId: state.recordingId,
        tabId: String(tabId),
        format: state.format,
        startedAt: state.startedAt,
        stoppedAt: state.stoppedAt ?? this.now(),
        maxBytes: state.maxBytes,
        frames,
      },
    }
  }

  async release(tabId: number, recordingId?: string): Promise<void> {
    const state = this.byTab.get(tabId)
    // A stale request may settle AFTER a new human-authorized recording
    // starts. Old cleanup must never revoke the successor capture.
    if (state && recordingId !== undefined && state.recordingId !== recordingId) return
    if (!state) return this.cleanups.get(tabId)
    this.byTab.delete(tabId)
    state.cancelled = true
    state.frames.length = 0
    clearTimeout(state.timeout)
    clearTimeout(state.retention)
    const cleanup = this.finish(state)
    this.cleanups.set(tabId, cleanup)
    try { await cleanup } finally {
      if (this.cleanups.get(tabId) === cleanup) this.cleanups.delete(tabId)
    }
  }

  async releaseAll(): Promise<void> {
    await Promise.all([...this.byTab.keys()].map((tabId) => this.release(tabId)))
  }
}
