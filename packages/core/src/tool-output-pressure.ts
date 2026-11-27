import type { ToolOutput } from "@opencode-ai/llm"

/**
 * Process-local, payload-free pressure counters for Core's tool-output ingress.
 *
 * No serializing structured data, copying media, session IDs, filenames, URIs,
 * tool names, or sample retention. This measures incoming STRING CODE UNITS
 * conservatively as UTF-16 bytes. It is NOT a live heap ownership estimate:
 * structured/native objects and retained result lifetimes are opaque here.
 */
export interface ToolOutputPressureSample {
  readonly textItems: number
  readonly fileItems: number
  readonly textEstimatedBytes: number
  readonly fileUriEstimatedBytes: number
  readonly structuredOpaque: boolean
}

const buckets = [64 * 1024, 1024 * 1024, 8 * 1024 * 1024] as const
let count = 0
let largeOutputs = 0
let maxTextEstimatedBytes = 0
let maxFileUriEstimatedBytes = 0
let maxCombinedEstimatedBytes = 0
let structuredOpaqueOutputs = 0
const distribution = [0, 0, 0, 0]

function classify(bytes: number) {
  if (bytes < buckets[0]) return 0
  if (bytes < buckets[1]) return 1
  if (bytes < buckets[2]) return 2
  return 3
}

export function measureToolOutputPressure(output: ToolOutput): ToolOutputPressureSample {
  let textItems = 0
  let fileItems = 0
  let textEstimatedBytes = 0
  let fileUriEstimatedBytes = 0
  for (const item of output.content) {
    if (item.type === "text") {
      textItems++
      textEstimatedBytes += item.text.length * 2
    } else if (item.type === "file") {
      fileItems++
      fileUriEstimatedBytes += item.uri.length * 2
    }
  }
  return {
    textItems,
    fileItems,
    textEstimatedBytes,
    fileUriEstimatedBytes,
    structuredOpaque: output.structured !== undefined && output.structured !== null,
  }
}

export function recordToolOutputPressure(output: ToolOutput): void {
  const sample = measureToolOutputPressure(output)
  const combined = sample.textEstimatedBytes + sample.fileUriEstimatedBytes
  count++
  if (combined >= buckets[1]) largeOutputs++
  if (sample.structuredOpaque) structuredOpaqueOutputs++
  maxTextEstimatedBytes = Math.max(maxTextEstimatedBytes, sample.textEstimatedBytes)
  maxFileUriEstimatedBytes = Math.max(maxFileUriEstimatedBytes, sample.fileUriEstimatedBytes)
  maxCombinedEstimatedBytes = Math.max(maxCombinedEstimatedBytes, combined)
  distribution[classify(combined)]++
}

/** Low-cardinality scalar snapshot. No output-derived strings or objects retained. */
export function toolOutputPressureStats() {
  return {
    outputs: count,
    largeOutputs,
    structuredOpaqueOutputs,
    maxTextEstimatedBytes,
    maxFileUriEstimatedBytes,
    maxCombinedEstimatedBytes,
    sizeBucketCounts: [...distribution] as readonly number[],
  }
}

/** Test-only reset; not called during normal runtime lifecycle. */
export function resetToolOutputPressureStats() {
  count = 0
  largeOutputs = 0
  structuredOpaqueOutputs = 0
  maxTextEstimatedBytes = 0
  maxFileUriEstimatedBytes = 0
  maxCombinedEstimatedBytes = 0
  distribution.fill(0)
}
