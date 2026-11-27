import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { IncomingMessage } from "node:http"
import { Readable } from "node:stream"
import { downloadFile, isPublicIPv4, type DownloadOptions } from "@/download/transfer"

const created: string[] = []
afterEach(async () => {
  for (const dir of created.splice(0)) await fs.rm(dir, { recursive: true, force: true })
})

async function fixture(bytes: Buffer, statusCode = 200, headers: Record<string, string> = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "openfork-download-"))
  created.push(directory)
  const openResponse: NonNullable<DownloadOptions["openResponse"]> = async () =>
    Object.assign(Readable.from([bytes]), {
      statusCode,
      headers: { "content-length": String(bytes.length), ...headers },
    }) as unknown as IncomingMessage
  return { directory, destination: path.join(directory, "artifact.bin"), openResponse }
}

describe("download shared transfer executor", () => {
  test("streams, hashes and commits exact bytes with independent SHA-256", async () => {
    const bytes = Buffer.from([0, 1, 2, 255, 3, 4, 0, 5])
    const expectedSha256 = createHash("sha256").update(bytes).digest("hex")
    const f = await fixture(bytes)
    const result = await downloadFile(
      { url: "https://example.com/binary", destination: f.destination, expectedSha256 },
      { openResponse: f.openResponse },
    )
    expect(result).toMatchObject({ sizeBytes: bytes.length, sha256: expectedSha256, verified: true, httpStatus: 200 })
    expect(await fs.readFile(f.destination)).toEqual(bytes)
    expect((await fs.readdir(f.directory)).sort()).toEqual(["artifact.bin"])
  })

  test("does not overwrite a destination or leave staging residue", async () => {
    const f = await fixture(Buffer.from("replacement"))
    await fs.writeFile(f.destination, "original")
    await expect(downloadFile(
      { url: "https://example.com/content", destination: f.destination },
      { openResponse: f.openResponse },
    )).rejects.toThrow()
    expect(await fs.readFile(f.destination, "utf8")).toBe("original")
    expect(await fs.readdir(f.directory)).toEqual(["artifact.bin"])
  })

  test("rejects untrusted expected hash and deletes partial artifact", async () => {
    const f = await fixture(Buffer.from("different"))
    await expect(downloadFile(
      { url: "https://example.com/content", destination: f.destination, expectedSha256: "0".repeat(64) },
      { openResponse: f.openResponse },
    )).rejects.toThrow("SHA-256 mismatch")
    expect(await fs.readdir(f.directory)).toEqual([])
  })

  test("enforces byte limit even with a deceptive Content-Length", async () => {
    const f = await fixture(Buffer.from("1234567890"), 200, { "content-length": "4" })
    await expect(downloadFile(
      { url: "https://example.com/content", destination: f.destination, maxBytes: 6 },
      { openResponse: f.openResponse },
    )).rejects.toThrow()
    expect(await fs.readdir(f.directory)).toEqual([])
  })

  test("rechecks authorization before publication", async () => {
    const f = await fixture(Buffer.from("secret"))
    await expect(downloadFile(
      { url: "https://example.com/content", destination: f.destination },
      { openResponse: f.openResponse, beforeCommit: async () => { throw new Error("write revoked") } },
    )).rejects.toThrow("write revoked")
    expect(await fs.readdir(f.directory)).toEqual([])
  })

  test("rejects local/reserved addresses and unsupported URL schemes before network", async () => {
    const f = await fixture(Buffer.from("content"))
    for (const url of ["http://127.0.0.1/file", "http://10.4.2.3/file", "http://169.254.169.254/latest", "http://[::1]/", "file:///etc/passwd", "https://user:secret@example.com"]) {
      await expect(downloadFile(
        { url, destination: f.destination }, { openResponse: f.openResponse },
      )).rejects.toThrow()
    }
    expect(await fs.readdir(f.directory)).toEqual([])
  })

  test("public IPv4 classifier is conservative", () => {
    expect(isPublicIPv4("8.8.8.8")).toBe(true)
    expect(isPublicIPv4("1.1.1.1")).toBe(true)
    for (const ip of ["127.0.0.1", "10.0.0.1", "192.168.1.1", "100.64.0.1", "169.254.169.254", "198.18.0.1", "203.0.113.2", "224.0.0.1", "::1"]) {
      expect(isPublicIPv4(ip)).toBe(false)
    }
  })

  test("rejects unsuccessful status codes without publishing", async () => {
    const f = await fixture(Buffer.from("not found"), 404)
    await expect(downloadFile(
      { url: "https://example.com/file", destination: f.destination },
      { openResponse: f.openResponse },
    )).rejects.toThrow("404")
    expect(await fs.readdir(f.directory)).toEqual([])
  })

  test("follows an authorized redirect and streams only the final response", async () => {
    const f = await fixture(Buffer.from("final artifact"))
    const seen: string[] = []
    const openResponse: NonNullable<DownloadOptions["openResponse"]> = async (url) => {
      seen.push(url.toString())
      if (seen.length === 1) {
        return Object.assign(Readable.from([]), {
          statusCode: 302,
          headers: { location: "/release/asset.bin" },
        }) as unknown as IncomingMessage
      }
      return f.openResponse(url, new AbortController().signal)
    }
    const result = await downloadFile(
      { url: "https://example.com/download", destination: f.destination },
      { openResponse },
    )
    expect(seen).toEqual(["https://example.com/download", "https://example.com/release/asset.bin"])
    expect(result.url).toBe("https://example.com/release/asset.bin")
    expect(await fs.readFile(f.destination, "utf8")).toBe("final artifact")
  })

  test("rejects pre-cancelled transfers before network or filesystem publication", async () => {
    const f = await fixture(Buffer.from("never"))
    const controller = new AbortController()
    controller.abort()
    let opened = false
    await expect(downloadFile(
      { url: "https://example.com/data", destination: f.destination },
      { signal: controller.signal, openResponse: async (...args) => {
        opened = true
        return f.openResponse(...args)
      } },
    )).rejects.toThrow("cancelled")
    expect(opened).toBe(false)
    expect(await fs.readdir(f.directory)).toEqual([])
  })
})
