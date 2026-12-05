import { expect, test } from "bun:test"
import { beginV1DrainResidency, residentPartPayloadCodeUnits, v1DrainResidencyStats } from "../session/v1-drain-residency"
import { residencyMemoryOwnerStats } from "./residency-memory-owners"

test("bootstrap-free NodeService owner metrics expose only scalar counters", () => {
  const before = v1DrainResidencyStats()
  const owner = beginV1DrainResidency()
  try {
    owner.updateHydratedSnapshot(1_500, 1_500)
    const sample = residencyMemoryOwnerStats()
    expect(sample.v1.activeDrains).toBe(before.activeDrains + 1)
    expect(sample.v1.hydratedSnapshotMessages).toBe(before.hydratedSnapshotMessages + 1_500)
    expect(sample.v1.hydratedSnapshotParts).toBe(before.hydratedSnapshotParts + 1_500)
    expect(sample.compression.queuedJobs).toBeGreaterThanOrEqual(0)
    expect(sample.compression.inFlightInputEstimatedBytes).toBeGreaterThanOrEqual(0)
    expect(sample.decompression.retainedEstimatedBytes).toBeGreaterThanOrEqual(0)
    expect(sample.toolOutput.outputs).toBeGreaterThanOrEqual(0)
    expect(sample.watcher.activeRoots).toBeGreaterThanOrEqual(0)
    expect(sample.watcher.activeSubscriptions).toBeGreaterThanOrEqual(sample.watcher.activeRoots)
    expect(sample.instances.cachedProjects).toBeGreaterThanOrEqual(0)
    expect(sample.instances.retainedWarmupFibers).toBeGreaterThanOrEqual(0)
    expect(sample.instances.activeCaches).toBeGreaterThanOrEqual(0)
    expect(sample.instances.residentDirectoryValues).toBeGreaterThanOrEqual(0)
    expect(Object.keys(sample)).toEqual(["v1", "compression", "decompression", "toolOutput", "watcher", "instances"])
    expect(Object.values(sample).every((group) =>
      Object.values(group).every((value) =>
        typeof value === "number" || (Array.isArray(value) && value.every((entry) => typeof entry === "number")),
      ),
    )).toBe(true)
  } finally {
    owner.close()
  }
  expect(v1DrainResidencyStats().activeDrains).toBe(before.activeDrains)
})

test("resident payload measurement is string length only, without serialization or recursive metadata inspection", () => {
  const metadata = { toJSON: () => { throw new Error("must not serialize") } }
  const payload = "😀é".repeat(100_000)
  expect(residentPartPayloadCodeUnits({ type: "text", text: payload, metadata })).toBe(payload.length)
  expect(residentPartPayloadCodeUnits({ type: "reasoning", text: "r", metadata })).toBe(1)
  expect(residentPartPayloadCodeUnits({ type: "file", url: "data:hello" })).toBe(10)
  expect(residentPartPayloadCodeUnits({ type: "tool", state: { output: payload, attachments: [{ url: "uri" }], input: metadata, metadata } })).toBe(payload.length + 3)
  expect(residentPartPayloadCodeUnits({ type: "tool", state: { error: "error", metadata } })).toBe(5)
  expect(residentPartPayloadCodeUnits({ type: "tool", state: { raw: "pending", input: metadata } })).toBe(7)
  expect(residentPartPayloadCodeUnits({ type: "unknown", metadata })).toBe(0)
})
