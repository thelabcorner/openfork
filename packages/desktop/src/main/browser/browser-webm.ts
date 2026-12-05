import { spawn } from "node:child_process"

/**
 * Optional FFmpeg adapter. A verified external ffmpeg executable is required;
 * nothing is downloaded, installed, invoked through a shell, or loaded from an
 * untrusted page. The adapter never writes files; the caller owns output scope.
 *
 * Input: bounded CDP-generated JPEG frames, at a fixed nominal 12fps.
 * Output: a validated, bounded, playable, muted WebM/VP8 byte buffer.
 *
 * This does not solve irregular frame timing, live audio, installed Chrome
 * extension recording, or bundled encoder licensing/deployment.
 */
const MAX_FRAMES = 720
const MAX_INPUT_BYTES = 25 * 1024 * 1024
const MAX_FRAME_BYTES = 2 * 1024 * 1024
const MAX_OUTPUT_BYTES = 25 * 1024 * 1024
const MAX_FRAME_DIMENSION = 1280
const FPS = 12

type RunResult = { bytes: Buffer; stderr: string; code: number | null }
let available: Promise<boolean> | undefined

function jpegDimensions(bytes: Buffer): { width: number; height: number } | undefined {
  if (bytes.length < 20 || bytes[0] !== 0xff || bytes[1] !== 0xd8 ||
    bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) return
  let position = 2
  while (position + 9 < bytes.length) {
    if (bytes[position] !== 0xff) return
    while (position < bytes.length && bytes[position] === 0xff) position++
    const marker = bytes[position++]
    if (marker === undefined || marker === 0xd9 || marker === 0xda) return
    if (marker >= 0xd0 && marker <= 0xd7) continue
    if (position + 2 > bytes.length) return
    const length = bytes.readUInt16BE(position)
    if (length < 2 || position + length > bytes.length) return
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      if (length < 7) return
      return { height: bytes.readUInt16BE(position + 3), width: bytes.readUInt16BE(position + 5) }
    }
    position += length
  }
}

/** Also validate JPEG-sequence previews; never place arbitrary page-controlled
 * data into a model-delivered HTML artifact merely because it looks like b64. */
export function validateCapturedJpegs(frames: readonly string[]): Buffer[] {
  if (!Array.isArray(frames) || frames.length < 1 || frames.length > MAX_FRAMES)
    throw new Error("WebM recording requires 1–720 captured JPEG frames")
  let total = 0
  let expected: string | undefined
  return frames.map((encoded) => {
    if (typeof encoded !== "string" || !encoded || encoded.length > MAX_FRAME_BYTES * 2 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded))
      throw new Error("Invalid bounded JPEG frame")
    const bytes = Buffer.from(encoded, "base64")
    const dimensions = jpegDimensions(bytes)
    if (!dimensions || dimensions.width < 1 || dimensions.height < 1 ||
      dimensions.width > MAX_FRAME_DIMENSION || dimensions.height > MAX_FRAME_DIMENSION)
      throw new Error("JPEG frame is malformed or exceeds the viewport limit")
    const resolution = `${dimensions.width}x${dimensions.height}`
    if (expected !== undefined && resolution !== expected)
      throw new Error("Recording resolution changed mid-stream; a new capture is required")
    expected = resolution
    total += bytes.byteLength
    if (bytes.byteLength > MAX_FRAME_BYTES || total > MAX_INPUT_BYTES)
      throw new Error("Captured JPEG data exceeded the fixed encoding budget")
    return bytes
  })
}

/** Bounded, no-shell FFmpeg command. Never hand page-controlled arguments to it. */
async function runFfmpeg(
  args: string[],
  source: readonly Buffer[],
  timeoutMs: number,
  maxOutputBytes: number,
  signal?: AbortSignal,
): Promise<RunResult> {
  if (signal?.aborted) throw new Error("Browser WebM encode was cancelled")
  return new Promise<RunResult>((resolve, reject) => {
    const child = spawn("ffmpeg", args, {
      windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"],
    })
    const chunks: Buffer[] = []
    let total = 0
    let stderr = ""
    let settled = false
    const finish = (err?: Error, code: number | null = null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
      if (err) {
        child.kill()
        reject(err)
      } else {
        resolve({ bytes: Buffer.concat(chunks, total), stderr, code })
      }
    }
    const abort = () => finish(new Error("Browser WebM encode was cancelled"))
    signal?.addEventListener("abort", abort, { once: true })
    const timer = setTimeout(() => finish(new Error("FFmpeg encoding exceeded the fixed time limit")), timeoutMs)
    timer.unref?.()
    child.on("error", () => finish(new Error("FFmpeg executable is unavailable")))
    child.on("close", (code) => finish(undefined, code))
    child.stdin.on("error", () => {
      if (!settled) finish(new Error("FFmpeg input pipe closed before encoding completed"))
    })
    child.stdout.on("data", (chunk: Buffer) => {
      total += chunk.byteLength
      if (total > maxOutputBytes) {
        finish(new Error("WebM output exceeded the recording size budget"))
        return
      }
      chunks.push(chunk)
    })
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8").slice(0, Math.max(0, 8192 - stderr.length))
    })
    // Source is already capped at 25 MiB. Node's pipe backpressure keeps
    // producer writes bounded, and the child never interprets a command shell.
    void (async () => {
      try {
        for (const frame of source) {
          if (settled) return
          if (!child.stdin.write(frame))
            await new Promise<void>((resolveDrain, rejectDrain) => {
              child.stdin.once("drain", resolveDrain)
              child.stdin.once("error", rejectDrain)
            })
        }
        child.stdin.end()
      } catch {
        finish(new Error("FFmpeg input pipe failed during encoding"))
      }
    })()
  })
}

/** Cached bounded probe: opt-in executable on PATH, not a runtime dependency. */
export function supportsOptionalWebM(): Promise<boolean> {
  available ??= runFfmpeg(
    ["-hide_banner", "-encoders"], [], 5_000, 128 * 1024,
  ).then((value) => value.code === 0 && /libvpx\s/.test(value.bytes.toString("utf8")))
    .catch(() => false)
  return available
}

export async function encodeWebM(
  frames: readonly string[],
  options: { signal?: AbortSignal; timeoutMs?: number; maxOutputBytes?: number } = {},
): Promise<Buffer> {
  const checked = validateCapturedJpegs(frames)
  if (!await supportsOptionalWebM())
    throw new Error("Optional FFmpeg/libvpx encoder is not available")
  const maximum = options.maxOutputBytes ?? MAX_OUTPUT_BYTES
  if (!Number.isSafeInteger(maximum) || maximum < 1024 || maximum > MAX_OUTPUT_BYTES)
    throw new Error("Invalid WebM output budget")
  const duration = options.timeoutMs ?? 45_000
  if (!Number.isSafeInteger(duration) || duration < 1000 || duration > 60_000)
    throw new Error("Invalid WebM encoding deadline")
  const encoded = await runFfmpeg([
    "-hide_banner", "-loglevel", "error", "-nostdin",
    "-f", "image2pipe", "-framerate", String(FPS), "-vcodec", "mjpeg", "-i", "pipe:0",
    "-an", "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "7",
    "-b:v", "1500k", "-pix_fmt", "yuv420p", "-f", "webm", "pipe:1",
  ], checked, duration, maximum, options.signal)
  if (encoded.code !== 0 || encoded.bytes.length < 32 ||
    !encoded.bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])))
    throw new Error("FFmpeg failed to produce a valid WebM container")
  return encoded.bytes
}
