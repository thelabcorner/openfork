import { describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { encodeNativeMessage, MAX_HOST_TO_EXT, NativeMessageReader, loadHostConfig } from "./native-host"

describe("NativeMessageReader", () => {
  test("discovers the canonical OpenFork Desktop callback path, not only the legacy OpenCode alias", () => {
    const root = mkdtempSync(join(tmpdir(), "openfork-native-host-"))
    const previous = {
      XDG_STATE_HOME: process.env.XDG_STATE_HOME,
      OPENCODE_BROWSER_CALLBACK_URL: process.env.OPENCODE_BROWSER_CALLBACK_URL,
      OPENCODE_BROWSER_CALLBACK_TOKEN: process.env.OPENCODE_BROWSER_CALLBACK_TOKEN,
    }
    try {
      const configDirectory = join(root, "openfork")
      mkdirSync(configDirectory)
      writeFileSync(
        join(configDirectory, "browser-host.json"),
        JSON.stringify({
          callbackUrl: "http://127.0.0.1:12901",
          callbackToken: "test-token",
        }),
      )
      process.env.XDG_STATE_HOME = root
      delete process.env.OPENCODE_BROWSER_CALLBACK_URL
      delete process.env.OPENCODE_BROWSER_CALLBACK_TOKEN
      expect(loadHostConfig()).toEqual({ callbackUrl: "http://127.0.0.1:12901", callbackToken: "test-token" })
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      rmSync(root, { recursive: true, force: true })
    }
  })
  test("decodes a large native frame split across many small stdin chunks", () => {
    const payload = { id: "large", data: "x".repeat(512 * 1024) }
    const frame = encodeNativeMessage(payload)
    const reader = new NativeMessageReader()
    const messages: unknown[] = []
    for (let offset = 0; offset < frame.length; offset += 1024) {
      messages.push(...reader.push(frame.subarray(offset, Math.min(frame.length, offset + 1024))))
    }
    expect(messages).toEqual([payload])
  })

  test("decodes back-to-back frames while preserving a partial tail", () => {
    const first = encodeNativeMessage({ id: 1 })
    const second = encodeNativeMessage({ id: 2, value: "tail" })
    const joined = Buffer.concat([first, second])
    const split = first.length + 3
    const reader = new NativeMessageReader()
    expect(reader.push(joined.subarray(0, split))).toEqual([{ id: 1 }])
    expect(reader.push(joined.subarray(split))).toEqual([{ id: 2, value: "tail" }])
  })

  test("384 KiB raw visual chunks remain safely below Chrome's 1 MiB host-to-extension frame ceiling", () => {
    const bytes = Buffer.alloc(384 * 1024, 0x5a)
    const frame = encodeNativeMessage({
      type: "artifact_rpc_result",
      response: {
        ok: true,
        id: "visual-read-chunk",
        result: { bytes: bytes.toString("base64"), byteLength: bytes.byteLength },
      },
    })
    expect(frame.byteLength - 4).toBeLessThan(MAX_HOST_TO_EXT)
    expect(frame.byteLength - 4).toBeGreaterThan(512 * 1024)
  })
})
