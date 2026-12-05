import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { encodeWebM, supportsOptionalWebM } from "./browser-webm"

const ffmpegJPEG = (): Buffer => {
  const generated = spawnSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=red:s=64x64:r=12",
    "-frames:v", "1",
    "-vcodec", "mjpeg", "-f", "image2pipe", "pipe:1",
  ], { encoding: "buffer", windowsHide: true, maxBuffer: 1024 * 1024, timeout: 5000 })
  if (generated.status !== 0 || !Buffer.isBuffer(generated.stdout))
    throw new Error("Could not generate a bounded FFmpeg JPEG test fixture")
  return generated.stdout
}

describe("optional bounded FFmpeg WebM encoder", () => {
  test("rejects malformed input, empty sequence, unbounded count and unsafe output budgets", async () => {
    await expect(encodeWebM([])).rejects.toThrow("1–720")
    await expect(encodeWebM(["AAAA"])).rejects.toThrow("JPEG frame")
    await expect(encodeWebM(["SECRET_CANARY"])).rejects.toThrow("Invalid")
    await expect(encodeWebM(Array(721).fill("AAAA"))).rejects.toThrow("1–720")
  })

  test("encodes CDP-like JPEG frames into a genuinely playable, bounded WebM/VP8 container", async () => {
    if (!await supportsOptionalWebM()) return
    const frame = ffmpegJPEG().toString("base64")
    const encoded = await encodeWebM([frame, frame, frame], { timeoutMs: 15_000, maxOutputBytes: 200_000 })
    expect(encoded.byteLength).toBeGreaterThan(100)
    expect(encoded.byteLength).toBeLessThan(200_000)
    expect(encoded.subarray(0, 4)).toEqual(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))
    const probe = spawnSync("ffprobe", [
      "-v", "error", "-show_entries", "stream=codec_name,width,height",
      "-of", "json", "pipe:0",
    ], { input: encoded, windowsHide: true, encoding: "utf8", timeout: 5000, maxBuffer: 100_000 })
    expect(probe.status).toBe(0)
    const metadata = JSON.parse(probe.stdout)
    expect(metadata.streams[0]).toMatchObject({ codec_name: "vp8", width: 64, height: 64 })
  })

  test("rejects a mismatched JPEG resolution before invoking the encoder", async () => {
    if (!await supportsOptionalWebM()) return
    const initial = ffmpegJPEG()
    const swapped = Buffer.from(initial)
    const sof = swapped.indexOf(Buffer.from([0xff, 0xc0]))
    expect(sof).toBeGreaterThan(0)
    // Pixel dimensions are at SOF+5..+8. This frame claims 65x64 instead of 64x64.
    swapped.writeUInt16BE(65, sof + 7)
    await expect(encodeWebM([initial.toString("base64"), swapped.toString("base64")]))
      .rejects.toThrow("resolution changed")
  })
})
