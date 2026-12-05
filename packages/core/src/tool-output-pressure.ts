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
// V1 has a different ownership boundary: a successful terminal tool-part
// settlement, rather than Core's V2 ToolOutputStore ingress. Keep separate
// counters so retries, replay, and migration do not silently change meaning.
let v1SettledOutputs = 0
let v1LargeOutputs = 0
let v1MaxTextEstimatedBytes = 0
let v1MaxFileUriEstimatedBytes = 0
let v1MaxCombinedEstimatedBytes = 0
const v1Distribution = [0, 0, 0, 0]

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

/** Record the incoming V1 result once a previously nonterminal part settles.
 * Observe pre-normalization string lengths without copying text or media.
 * This is a cumulative result-size distribution, not current heap residency.
 */
export function recordV1ToolOutputPressure(result: {
  readonly output: string
  readonly attachments?: readonly { readonly url: string }[]
}): void {
  const text = result.output.length * 2
  let media = 0
  for (const attachment of result.attachments ?? []) media += attachment.url.length * 2
  const combined = text + media
  v1SettledOutputs++
  if (combined >= buckets[1]) v1LargeOutputs++
  v1MaxTextEstimatedBytes = Math.max(v1MaxTextEstimatedBytes, text)
  v1MaxFileUriEstimatedBytes = Math.max(v1MaxFileUriEstimatedBytes, media)
  v1MaxCombinedEstimatedBytes = Math.max(v1MaxCombinedEstimatedBytes, combined)
  v1Distribution[classify(combined)]++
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
    v1SettledOutputs,
    v1LargeOutputs,
    v1MaxTextEstimatedBytes,
    v1MaxFileUriEstimatedBytes,
    v1MaxCombinedEstimatedBytes,
    v1SizeBucketCounts: [...v1Distribution] as readonly number[],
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
  v1SettledOutputs = 0
  v1LargeOutputs = 0
  v1MaxTextEstimatedBytes = 0
  v1MaxFileUriEstimatedBytes = 0
  v1MaxCombinedEstimatedBytes = 0
  v1Distribution.fill(0)
}
