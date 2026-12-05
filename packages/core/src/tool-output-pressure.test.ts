import { describe, expect, test } from "bun:test"
import {
  measureToolOutputPressure,
  recordToolOutputPressure,
  recordV1ToolOutputPressure,
  resetToolOutputPressureStats,
  toolOutputPressureStats,
} from "./tool-output-pressure"

describe("payload-free tool output ingress pressure telemetry", () => {
  test("does not serialize structured values or preserve media/filename text", () => {
    let serialized = false
    const structured = { toJSON: () => { serialized = true; throw new Error("Unexpected stringify") } }
    const uri = "data:image/png;base64," + "a".repeat(6 * 1024 * 1024)
    const output = {
      structured,
      content: [
        { type: "file" as const, uri, mime: "image/png", name: "private-name.png" },
        { type: "text" as const, text: "secret prompt" },
      ],
    }
    const profile = measureToolOutputPressure(output)
    expect(profile).toEqual({
      textItems: 1,
      fileItems: 1,
      textEstimatedBytes: "secret prompt".length * 2,
      fileUriEstimatedBytes: uri.length * 2,
      structuredOpaque: true,
    })
    expect(serialized).toBe(false)
    resetToolOutputPressureStats()
    recordToolOutputPressure(output)
    const snapshot = toolOutputPressureStats()
    expect(snapshot).toMatchObject({
      outputs: 1,
      largeOutputs: 1,
      structuredOpaqueOutputs: 1,
      maxCombinedEstimatedBytes: profile.textEstimatedBytes + profile.fileUriEstimatedBytes,
      sizeBucketCounts: [0, 0, 0, 1],
    })
    expect(JSON.stringify(snapshot)).not.toContain("secret")
    expect(JSON.stringify(snapshot)).not.toContain("private-name")
    expect(JSON.stringify(snapshot)).not.toContain("data:image")
  })

  test("retains only bounded numeric histogram state over many independent outputs", () => {
    resetToolOutputPressureStats()
    const output = { structured: undefined, content: [{ type: "text" as const, text: "abc" }] }
    for (let i = 0; i < 10_000; i++) recordToolOutputPressure(output)
    const stats = toolOutputPressureStats()
    expect(stats).toMatchObject({
      outputs: 10_000,
      largeOutputs: 0,
      structuredOpaqueOutputs: 0,
      maxTextEstimatedBytes: 6,
      maxFileUriEstimatedBytes: 0,
      maxCombinedEstimatedBytes: 6,
      sizeBucketCounts: [10_000, 0, 0, 0],
    })
    resetToolOutputPressureStats()
  })

  test("classifies growing output bands without changing its values", () => {
    resetToolOutputPressureStats()
    const widths = [1, 32_768, 524_288, 4_194_304]
    for (const width of widths) recordToolOutputPressure({ structured: null, content: [
      { type: "text", text: "x".repeat(width) },
    ] })
    expect(toolOutputPressureStats().sizeBucketCounts).toEqual([1, 1, 1, 1])
    resetToolOutputPressureStats()
  })

  test("V1 successful settlements have a separate bounded string-length distribution", () => {
    resetToolOutputPressureStats()
    const payload = { output: "😀".repeat(100_000), attachments: [{ url: "a".repeat(400_000) }], metadata: { toJSON() { throw Error("must not serialize") } } }
    for (let i = 0; i < 100; i++) recordV1ToolOutputPressure(payload)
    const stats = toolOutputPressureStats()
    expect(stats).toMatchObject({ outputs: 0, v1SettledOutputs: 100, v1LargeOutputs: 100, v1MaxTextEstimatedBytes: 400000, v1MaxFileUriEstimatedBytes: 800000, v1MaxCombinedEstimatedBytes: 1200000, v1SizeBucketCounts: [0, 0, 100, 0] })
    expect(JSON.stringify(stats)).not.toContain(payload.output.slice(0, 8))
    resetToolOutputPressureStats()
    expect(toolOutputPressureStats().v1SettledOutputs).toBe(0)
  })
})
