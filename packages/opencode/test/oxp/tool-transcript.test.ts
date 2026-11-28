import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, readdir, rmdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { CallToolResult } from "@modelcontextprotocol/server"
import { OxpToolTranscript, sanitizeCapture } from "@/oxp/tool-transcript"

const roots: string[] = []
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "openfork-oxp-capture-test-"))
  roots.push(root)
  return OxpToolTranscript.captureDirectory(root)
}
afterEach(async () => {
  // These are test-owned, mkdtemp-created roots, never application directories.
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})
const id = "oxpi_test_trace_12345"

describe("local OXP tool transcript data plane", () => {
  test("records by default and ignores a legacy disabled setting without erasing evidence", async () => {
    const dir = await fixture()
    expect(await OxpToolTranscript.captureEnabled(dir)).toBe(true)
    const request = OxpToolTranscript.requestTranscript({ action: "read", path: "/repo/a.ts", limit: 180 })
    expect(await OxpToolTranscript.writeTranscript(dir, id, "request", request)).toBe(true)
    expect(await OxpToolTranscript.readTranscript(dir, id, "request")).toEqual(request)
    expect(await OxpToolTranscript.writeTranscript(dir, id, "request", { ...request, args: {} })).toBe(false)
    expect(await OxpToolTranscript.readTranscript(dir, id, "request")).toEqual(request)
    const state = await OxpToolTranscript.captureState(dir)
    expect(state).toMatchObject({ enabled: true, storedFiles: 1, sensitive: true })
    expect(state.storedBytes).toBeGreaterThan(0)
    expect(state.maxFiles).toBe(Number.MAX_SAFE_INTEGER)
    expect(state.maxBytes).toBe(Number.MAX_SAFE_INTEGER)
    expect(state.storedBytes).toBeLessThan(state.maxBytes)
    await writeFile(path.join(dir, "capture-settings.json"), JSON.stringify({ version: 1, enabled: false }))
    expect(await OxpToolTranscript.captureEnabled(dir)).toBe(true)
    expect(await OxpToolTranscript.writeTranscript(dir, id, "outcome", OxpToolTranscript.outcomeTranscript({
      content: [{ type: "text", text: "nothing" }],
    } as CallToolResult))).toBe(true)
    expect(await OxpToolTranscript.readTranscript(dir, id, "request")).toEqual(request)
    expect(await OxpToolTranscript.readTranscript(dir, id, "outcome")).toMatchObject({
      projection: "captured-mcp-result/v1",
      output: "nothing",
    })
    expect((await OxpToolTranscript.captureState(dir)).enabled).toBe(true)
  })

  test("retains the model-facing output and structured response without reconstructing current filesystem state", async () => {
    const dir = await fixture()
    const result = {
      content: [{ type: "text", text: "<path>/code/a.ts</path>\n1: hello" }],
      structuredContent: {
        output: "<path>/code/a.ts</path>\n1: hello",
        data: { count: 1, entries: [{ path: "/code/a.ts", line: 1, match: "hello" }] },
        metadata: { action: "read", lines: 2 },
        mutation: { attempted: false, committed: false },
      },
    } as CallToolResult
    const captured = OxpToolTranscript.outcomeTranscript(result)
    expect(captured).toMatchObject({
      projection: "captured-mcp-result/v1",
      output: "<path>/code/a.ts</path>\n1: hello",
      structured: { count: 1, entries: [{ path: "/code/a.ts", match: "hello" }] },
      metadata: { action: "read", lines: 2 },
      capture: { truncated: false, redacted: false },
    })
    expect(await OxpToolTranscript.writeTranscript(dir, id, "outcome", captured)).toBe(true)
    expect(await OxpToolTranscript.readTranscript(dir, id, "outcome")).toEqual(captured)
    const actual = await readFile(path.join(dir, id + ".outcome.json.gz"))
    expect(actual[0]).toBe(31) // gzip, separate from SQLite
    expect(actual[1]).toBe(139)
  })

  test("preserves the ordered model-facing MCP text blocks and nonstandard structured fields", async () => {
    const dir = await fixture()
    const result = OxpToolTranscript.outcomeTranscript({
      isError: true,
      content: [
        { type: "text", text: "part one" },
        { type: "image", mimeType: "image/png", data: "BASE64_SECRET_BINARY_BYTES" },
        { type: "text", text: "part two" },
        { type: "resource_link", uri: "file:///analysis/results", name: "results" },
        { type: "resource", resource: { uri: "file:///analysis/note.txt", text: "third model-visible text", mimeType: "text/plain" } },
        { type: "resource", resource: { uri: "file:///analysis/picture", blob: "BINARY_BLOB_SECRET" } },
      ],
      structuredContent: {
        output: "part one",
        data: { rc: 1 },
        cursor: { page: 2, complete: false },
        nested: { resource: { name: "a.txt", content: "hello" } },
      },
    } as unknown as CallToolResult)
    expect(result).toMatchObject({
      isError: true,
      output: "part one",
      content: [
        { type: "text", text: "part one" },
        { type: "image", mimeType: "image/png", omitted: "Binary or embedded media not retained" },
        { type: "text", text: "part two" },
        { type: "resource_link", uri: "file:///analysis/results", name: "results" },
        { type: "resource", resource: { text: "third model-visible text" } },
        { type: "resource", resource: { omitted: "Binary resource bytes not retained" } },
      ],
      structuredContent: { cursor: { page: 2, complete: false } },
      capture: { mediaOmitted: 2, truncated: false },
    })
    expect(JSON.stringify(result)).not.toContain("BASE64_SECRET_BINARY_BYTES")
    expect(JSON.stringify(result)).not.toContain("BINARY_BLOB_SECRET")
    expect(await OxpToolTranscript.writeTranscript(dir, id, "outcome", result)).toBe(true)
    const recovered = await OxpToolTranscript.readTranscript(dir, id, "outcome")
    expect(recovered?.content).toEqual(result.content)
    expect(recovered?.structuredContent).toEqual(result.structuredContent)
  })

  test("does not spend its capture budget twice on UI aliases before recording later MCP blocks", () => {
    const first = "A".repeat(80_000)
    const second = "B".repeat(80_000)
    const extra = "C".repeat(5_000)
    const captured = OxpToolTranscript.outcomeTranscript({
      content: [
        { type: "text", text: first },
        { type: "text", text: second },
      ],
      structuredContent: {
        output: first,
        data: { extra },
        anotherField: "a retained field not consumed by the Session viewer",
      },
    } as CallToolResult)
    expect(captured.capture.truncated).toBe(false)
    const blocks = captured.content as Array<{ type: string; text: string }>
    expect(blocks).toHaveLength(2)
    expect(blocks[1]?.text).toBe(second)
    expect(captured.output).toBe(first)
    expect(JSON.stringify(captured.structuredContent)).toContain("anotherField")
  })

  test("masks nested keys, inline credentials, bearer headers and split argv flags before persistence", async () => {
    const dir = await fixture()
    const args = {
      argv: ["curl", "--token", "never-store-this-argv-token", "-H", "Authorization: Bearer super-secret-123", "--api-key=never-store-this-key", "https://example.org/?token=never-store-this-url"],
      payload: { password: "hidden-password", apiKey: "hidden-key", nested: [{ cookie: "hidden-cookie" }] },
      content: "Normal investigative query",
    }
    const payload = OxpToolTranscript.requestTranscript(args)
    expect(payload.capture.redacted).toBe(true)
    expect(payload.args).toMatchObject({ content: "Normal investigative query" })
    expect(await OxpToolTranscript.writeTranscript(dir, id, "request", payload)).toBe(true)
    const stored = JSON.stringify(await OxpToolTranscript.readTranscript(dir, id, "request"))
    for (const secret of [
      "never-store-this-argv-token", "super-secret-123", "never-store-this-key",
      "never-store-this-url", "hidden-password", "hidden-key", "hidden-cookie",
    ]) expect(stored).not.toContain(secret)
    expect(stored).toContain("[redacted]")
    expect(stored).toContain("Normal investigative query")
  })

  test("never invokes getters and handles cycles, deep structures, and bounded long text", () => {
    const unsafe: Record<string, unknown> = { text: "x".repeat(500_000) }
    unsafe.self = unsafe
    Object.defineProperty(unsafe, "getter", { enumerable: true, get: () => { throw new Error("getter executed") } })
    const captured = sanitizeCapture(unsafe, 3_000)
    expect(captured.truncated).toBe(true)
    expect((captured.value as { text: string }).text.length).toBeLessThan(4_000)
    expect(JSON.stringify(captured.value)).not.toContain("getter")
    expect(sanitizeCapture({ output: '{"apiKey":"secret-value"}' }, 2048).value).not.toMatchObject({
      output: '{"apiKey":"secret-value"}',
    })
    expect(sanitizeCapture(["x", "y"], 200).truncated).toBe(false)
    const accessorArray = ["safe", "other"]
    Object.defineProperty(accessorArray, "1", {
      configurable: true, enumerable: true,
      get: () => { throw new Error("array getter executed") },
    })
    const arrayCapture = sanitizeCapture(accessorArray, 1000)
    expect(arrayCapture.value).toEqual(["safe", "[accessor omitted]"])
    expect(arrayCapture.truncated).toBe(true)
  })

  test("serializes concurrent writers and refuses to bypass an existing write lock", async () => {
    const dir = await fixture()
    const results = await Promise.all(Array.from({ length: 24 }, (_, index) =>
      OxpToolTranscript.writeTranscript(
        dir, `oxpi_concurrent_${String(index).padStart(5, "0")}`, "request",
        OxpToolTranscript.requestTranscript({ index, result: `observed-${index}` }),
      ),
    ))
    expect(results.every(Boolean)).toBe(true)
    const current = await OxpToolTranscript.captureState(dir)
    expect(current.storedFiles).toBe(24)
    expect(current.storedBytes).toBeLessThan(current.maxBytes)

    // An unknown active lock may belong to another process. Never remove it
    // automatically or write outside the serialized write lock.
    const lock = path.join(dir, ".capture-write.lock")
    await mkdir(lock)
    try {
      expect(await OxpToolTranscript.writeTranscript(
        dir, "oxpi_blocked_12345", "request",
        OxpToolTranscript.requestTranscript({ action: "start" }),
      )).toBe(false)
      expect(await OxpToolTranscript.readTranscript(dir, "oxpi_blocked_12345", "request")).toBeUndefined()
    } finally {
      await rmdir(lock)
    }
  })

  test("writes payloads beyond the former 2MiB inflated and 256MiB aggregate quotas", async () => {
    const dir = await fixture()
    const big = "x".repeat(3 * 1024 * 1024)
    const transcript: Parameters<typeof OxpToolTranscript.writeTranscript>[3] = {
      projection: "captured-request/v1",
      args: { payload: big },
      capture: { truncated: false, redacted: false, capturedAt: Date.now() },
    }
    expect(await OxpToolTranscript.writeTranscript(dir, id, "request", transcript)).toBe(true)
    const recovered = await OxpToolTranscript.readTranscript(dir, id, "request")
    expect(recovered?.args).toMatchObject({ payload: big })
    const state = await OxpToolTranscript.captureState(dir)
    expect(state.maxFiles).toBe(Number.MAX_SAFE_INTEGER)
    expect(state.maxBytes).toBe(Number.MAX_SAFE_INTEGER)
    expect(state.storedFiles).toBe(1)
    expect(state.storedBytes).toBeGreaterThan(0)
  })

  test("caps the request and outcome transcripts at no fixed char budget", () => {
    const bigArgs = { text: "a".repeat(500_000) }
    const request = OxpToolTranscript.requestTranscript(bigArgs)
    expect((request.args as { text: string }).text.length).toBe(500_000)
    expect(request.capture.truncated).toBe(false)
    const outcome = OxpToolTranscript.outcomeTranscript({
      content: [{ type: "text", text: "b".repeat(400_000) }],
    } as CallToolResult)
    expect(outcome.capture.truncated).toBe(false)
    const bigOutcome = OxpToolTranscript.outcomeTranscript({
      content: [{ type: "text", text: "c".repeat(300_000) }],
    } as CallToolResult)
    expect(bigOutcome.output?.length).toBe(300_000)
  })

  test("legacy gzip writeTranscript is unreachable from the activity recorder", async () => {
    const recorder = await readFile(path.resolve(import.meta.dirname, "../../src/oxp/activity-recorder.ts"), "utf8")
    const hits = new Set([...recorder.matchAll(/writeTranscript\(/g)])
    expect(hits.size).toBe(0)
  })

  test("rejects path traversal, does not read unrelated files or binary media", async () => {
    const dir = await fixture()
    expect(() => OxpToolTranscript.readTranscript(dir, "../../external", "request")).toThrow()
    const result = OxpToolTranscript.outcomeTranscript({
      content: [
        { type: "text", text: "Image available as binary attachment" },
        { type: "image", data: "AAAABASE64PAYLOAD", mimeType: "image/png" },
      ],
    } as CallToolResult)
    expect(result.capture.mediaOmitted).toBe(1)
    expect(JSON.stringify(result)).not.toContain("AAAABASE64PAYLOAD")
    await OxpToolTranscript.writeTranscript(dir, id, "outcome", result)
    const files = await readdir(dir)
    expect(files.filter((entry) => entry.endsWith(".json.gz"))).toEqual([id + ".outcome.json.gz"])
  })
})
