import { describe, expect, test } from "bun:test"
import { crc32 as nativeCrc32 } from "node:zlib"
import {
  compressDeltaRef,
  compressText,
  decodeValueBytesRaw,
  decodeV5Correction,
  OCDBFrameError,
  parseV5Header,
} from "../../src/database/json-codec"
import { crc32 as legacyTableCrc32 } from "../../src/search/front-code"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

describe("Node 24 native CRC32 preserves all historical OCDB checksums", () => {
  test("legacy table implementation and native zlib agree across offsets, lengths and bytes", () => {
    expect(nativeCrc32(encoder.encode("123456789"))).toBe(0xcbf43926)
    for (const length of [0, 1, 2, 3, 7, 32, 255, 256, 4096, 1024 * 1024]) {
      const parent = new Uint8Array(length + 7)
      for (let i = 0; i < parent.length; i++) parent[i] = (Math.imul(i + 11, 97) ^ (i >>> 2)) & 255
      const view = parent.subarray(3, length + 3)
      expect(nativeCrc32(view)).toBe(legacyTableCrc32(view))
      expect(nativeCrc32(Buffer.from(view))).toBe(legacyTableCrc32(view))
    }
  })

  test("new v3 frame uses byte-for-byte legacy CRC and still fails on one changed byte", () => {
    const raw = encoder.encode(JSON.stringify({ text: "compatibility".repeat(1200) }))
    const frame = compressText(decoder.decode(raw))
    expect(frame).toBeInstanceOf(Uint8Array)
    if (typeof frame === "string") throw new Error("expected a compressed v3 frame")
    expect(frame[4]).toBe(3)
    const crc = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(10, true)
    expect(crc).toBe(legacyTableCrc32(frame.subarray(14)))
    expect(decodeValueBytesRaw(frame)).toEqual(raw)
    const changed = Uint8Array.from(frame)
    changed[changed.length - 1]! ^= 1
    expect(() => decodeValueBytesRaw(changed)).toThrow(OCDBFrameError)
  })

  test("historical v2 raw-byte CRC remains valid after native verification", () => {
    const raw = encoder.encode(JSON.stringify({ text: "unchanged historical event".repeat(700) }))
    const original = compressText(decoder.decode(raw))
    if (typeof original === "string") throw new Error("expected compressed frame")
    const legacy = Uint8Array.from(original)
    legacy[4] = 2
    const view = new DataView(legacy.buffer, legacy.byteOffset, legacy.byteLength)
    view.setUint32(10, legacyTableCrc32(raw), true)
    expect(decodeValueBytesRaw(legacy)).toEqual(raw)
    view.setUint32(10, view.getUint32(10, true) ^ 0x100, true)
    expect(() => decodeValueBytesRaw(legacy)).toThrow(OCDBFrameError)
  })

  test("v5 correction CRC is identical and corrupted corrections still fail closed", () => {
    const base = encoder.encode('{"text":"' + "A".repeat(5000) + '"}')
    const updated = encoder.encode('{"text":"' + "A".repeat(4999) + 'Z"}')
    const frame = compressDeltaRef(updated, base, "legacy-v5-id", 1, 1)
    const header = parseV5Header(frame)
    expect(header.storedCrc).toBe(legacyTableCrc32(header.correction))
    expect(decodeV5Correction(header.correction, header.codec, header.storedCrc).length).toBeGreaterThan(0)
    const corrupted = Uint8Array.from(header.correction)
    corrupted[corrupted.length - 1]! ^= 1
    expect(() => decodeV5Correction(corrupted, header.codec, header.storedCrc)).toThrow(OCDBFrameError)
  })
})
