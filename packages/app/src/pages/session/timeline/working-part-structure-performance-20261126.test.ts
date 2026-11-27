import { describe, expect, test } from "bun:test"
import { createEffect, createMemo, createRoot, createSignal } from "solid-js"
import { isServer } from "solid-js/web"
import type { Part } from "@opencode-ai/sdk/v2"
import {
  projectWorkingAssistantParts,
  reuseWorkingAssistantPartsProjection,
  workingAssistantPartsEqual,
} from "./working-part-structure"

/**
 * Browser-side Solid fixture for the exact streaming structuralParts memo in
 * projection.ts. Run with --conditions=browser and the app test preloads:
 *
 * bun test --conditions=browser --preload ../ui/test/solid-jsx.ts \
 *   --preload ./happydom.ts src/pages/session/timeline/working-part-structure-performance-20261126.test.ts
 *
 * Synthetic owner-hot-path evidence only; not installed Electron latency.
 * Timing observations are deliberately NOT CI assertions.
 */
const asPart = (input: Record<string, unknown>): Part => input as unknown as Part

const text = (id: string, value: string) => asPart({ id, type: "text", text: value })
const reasoning = (id: string, value: string, ended = false) =>
  asPart({ id, type: "reasoning", text: value, time: ended ? { start: 1, end: 2 } : { start: 1 } })
const tool = (id: string, name: string, status: string) =>
  asPart({ id, type: "tool", tool: name, state: { status, input: {}, output: "large", metadata: {} } })

function sampleParts(count: number) {
  const parts: Part[] = []
  for (let i = 0; i < count; i++) {
    const id = "part-" + i
    if (i % 5 === 0) parts.push(reasoning(id, "A meaningful reasoning body"))
    else if (i % 5 === 1) parts.push(tool(id, i % 2 === 0 ? "question" : "bash", "completed"))
    else parts.push(text(id, "An already visible answer"))
  }
  // Make every measured delta an in-place mutation of a visible final text Part.
  parts[count - 1] = text("part-" + (count - 1), "Visible text")
  return parts
}

function p(samples: number[], q: number) {
  const sorted = [...samples].sort((a, b) => a - b)
  return +sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]!.toFixed(3)
}

function benchmark(partCount: number, streamCount: number, mode: "legacy" | "single") {
  const owners: Array<{
    mutate: () => void
    read: () => readonly Part[]
    reruns: () => number
    downstream: () => number
    dispose: () => void
  }> = []
  for (let stream = 0; stream < streamCount; stream++) {
    const parts = sampleParts(partCount)
    owners.push(
      createRoot((dispose) => {
        const [revision, setRevision] = createSignal(0)
        let reruns = 0
        let downstream = 0
        const projected = mode === "legacy"
          ? createMemo(
              () => {
                revision()
                reruns++
                return projectWorkingAssistantParts(parts)
              },
              [] as Part[],
              { equals: workingAssistantPartsEqual },
            )
          : createMemo(
              (previous: Part[]) => {
                revision()
                reruns++
                return reuseWorkingAssistantPartsProjection(parts, previous)
              },
              [] as Part[],
            )
        createEffect(() => {
          projected()
          downstream++
        })
        return {
          mutate: () => {
            const last = parts[parts.length - 1] as Part & { text: string }
            // The array AND Part object retain identity, as the real Solid
            // event reducer may mutate existing Part objects in place.
            last.text += "x"
            setRevision((value) => value + 1)
          },
          read: projected,
          reruns: () => reruns,
          downstream: () => downstream,
          dispose,
        }
      }),
    )
  }

  const tick = () => {
    for (const owner of owners) owner.mutate()
    for (const owner of owners) owner.read()
  }
  for (let i = 0; i < 300; i++) tick()
  const samples: number[] = []
  for (let i = 0; i < 800; i++) {
    const started = performance.now()
    tick()
    samples.push((performance.now() - started) * 1000)
  }

  const counts = owners.map((owner) => ({ reruns: owner.reruns(), downstream: owner.downstream() }))
  owners.forEach((owner) => owner.dispose())
  return { p50us: p(samples, 0.5), p95us: p(samples, 0.95), counts }
}

describe("working Part projection single-pass (browser-side Solid)", () => {
  // Bun's normal Node test condition loads Solid's SSR module, where
  // createEffect is intentionally inert. This must never become a false
  // regression in the default suite or a false zero-microsecond benchmark.
  const browserTest = isServer ? test.skip : test
  browserTest("content-only in-place streaming keeps the structural memo downstream asleep", () => {
    for (const partCount of [50, 200, 500]) {
      for (const streams of [1, 3, 6]) {
        // Alternate arm order to reduce process-heat and allocator confounds.
        const first = (partCount + streams) % 2 === 0 ? "legacy" : "single"
        const a = benchmark(partCount, streams, first)
        const b = benchmark(partCount, streams, first === "legacy" ? "single" : "legacy")
        const baseline = first === "legacy" ? a : b
        const optimized = first === "single" ? a : b
        for (const result of [baseline, optimized]) {
          for (const count of result.counts) {
            expect(count.reruns).toBe(1101)
            // Unlike SSR's inert createEffect, the real browser scheduler must
            // run the initial observer; unchanged structure must not wake it.
            expect(count.downstream).toBe(1)
          }
        }
        console.log("working-part-structure-paired", JSON.stringify({
          parts: partCount, streams,
          baseline: { p50us: baseline.p50us, p95us: baseline.p95us },
          singlePass: { p50us: optimized.p50us, p95us: optimized.p95us },
          improvementP50Percent: +((1 - optimized.p50us / baseline.p50us) * 100).toFixed(1),
          projectedObjectsPerLegacyTick: partCount * streams,
          projectedObjectsPerUnchangedTick: 0,
        }))
      }
    }
  }, 30_000)

  test("canonical old oracle recognizes structural transitions", () => {
    const list = [text("t", " "), reasoning("r", "No reasoning ava"), tool("q", "question", "running")]
    const before = projectWorkingAssistantParts(list)
    ;(list[0] as Part & { text: string }).text = "hello"
    const afterText = projectWorkingAssistantParts(list)
    expect(workingAssistantPartsEqual(before, afterText)).toBe(false)
    const beforeQuestion = projectWorkingAssistantParts(list)
    ;(list[2] as Part & { state: { status: string } }).state.status = "completed"
    expect(workingAssistantPartsEqual(beforeQuestion, projectWorkingAssistantParts(list))).toBe(false)
    const prefix = projectWorkingAssistantParts([reasoning("r", "No reasoning ava")])
    const completed = projectWorkingAssistantParts([reasoning("r", "No reasoning ava", true)])
    expect(workingAssistantPartsEqual(prefix, completed)).toBe(false)
  })

  test("in-place edits preserve exact canonical structural transitions and snapshot identity", () => {
    const parts = [
      text("text", "  "),
      reasoning("reasoning", "No"),
      tool("question", "question", "pending"),
      tool("read", "read", "running"),
      asPart({ id: "attachment", type: "file", mime: "image/png" }),
    ]
    let previous = projectWorkingAssistantParts(parts)
    const verify = () => {
      const canonical = projectWorkingAssistantParts(parts)
      const equal = workingAssistantPartsEqual(previous, canonical)
      const next = reuseWorkingAssistantPartsProjection(parts, previous)
      expect(workingAssistantPartsEqual(next, canonical)).toBe(true)
      expect(next === previous).toBe(equal)
      previous = next
    }

    verify()
    ;(parts[0] as Part & { text: string }).text = "\t   "
    verify() // whitespace remains invisible
    ;(parts[0] as Part & { text: string }).text = "Hello"
    verify() // first visible character changes row topology
    ;(parts[0] as Part & { text: string }).text = "Hello, more tokens"
    verify() // visible text growth is structurally inert
    ;(parts[2] as Part & { state: { status: string } }).state.status = "running"
    verify() // question pending and running remain hidden
    ;(parts[2] as Part & { state: { status: string } }).state.status = "completed"
    verify() // question becomes visible
    ;(parts[3] as Part & { state: { status: string } }).state.status = "completed"
    verify() // ordinary tool status is irrelevant
    ;(parts[1] as Part & { time: { start: number; end?: number } }).time.end = 2
    verify() // unfinished unavailable prefix now counts as visible text
    ;(parts[1] as Part & { text: string }).text = "No reasoning available."
    verify() // exact sentinel hides completed reasoning again
    parts.reverse()
    verify() // ordering is structural
    parts.push(text("new", "Visible"))
    verify() // append
    parts.pop()
    verify() // removal
    ;(parts[2] as Part & { id: string }).id = "renamed"
    verify() // mutation of an existing id must be detected
  })

  test("deterministic randomized source mutations match the old projection/equality oracle", () => {
    const parts = sampleParts(80)
    let previous = projectWorkingAssistantParts(parts)
    let seed = 0x13579bdf
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed
    }
    for (let step = 0; step < 1000; step++) {
      const index = random() % parts.length
      const current = parts[index]!
      switch (step % 10) {
        case 0:
          parts[index] = text(current.id, "x")
          break
        case 1:
          parts[index] = text(current.id, " \t ")
          break
        case 2:
          parts[index] = reasoning(current.id, "No reasoning ava")
          break
        case 3:
          parts[index] = reasoning(current.id, "No", true)
          break
        case 4:
          parts[index] = tool(current.id, "question", "running")
          break
        case 5:
          parts[index] = tool(current.id, "question", "completed")
          break
        case 6:
          parts[index] = tool(current.id, "bash", "running")
          break
        case 7: {
          const other = (index + 1) % parts.length
          ;[parts[index], parts[other]] = [parts[other]!, parts[index]!]
          break
        }
        case 8:
          if (parts.length < 110) parts.push(text("added-" + step, "New"))
          else parts.pop()
          break
        case 9:
          parts[index] = asPart({ id: current.id, type: "file", mime: "image/png" })
          break
      }
      const canonical = projectWorkingAssistantParts(parts)
      const same = workingAssistantPartsEqual(previous, canonical)
      const next = reuseWorkingAssistantPartsProjection(parts, previous)
      expect(workingAssistantPartsEqual(next, canonical)).toBe(true)
      expect(next === previous).toBe(same)
      previous = next
    }
  })
})
