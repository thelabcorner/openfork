import path from "path"
import z from "node:zlib"
import { Effect, Option, Stream } from "effect"
import type { FSUtil } from "@opencode-ai/core/fs-util"
import { Ripgrep } from "@opencode-ai/core/ripgrep"

export const DEFAULT_READ_LIMIT = 2000
export const DEFAULT_TAIL = 80
export const MAX_LINE_LENGTH = 2000
export const MAX_BYTES = 50 * 1024
export const SAMPLE_BYTES = 4096
export const GREP_MAX = 50

const MAX_LINE_SUFFIX = `... (line truncated to ${MAX_LINE_LENGTH} chars)`

class ReadStop extends Error {}

export class Aborted extends Error {
  override name = "AbortError"
}

export class InvalidWindow extends Error {}

export interface LineWindow {
  readonly limit: number
  readonly offset: number
  readonly columnOffset?: number
  readonly signal?: AbortSignal
}

function checkAbort(signal?: AbortSignal) {
  if (signal?.aborted) throw new Aborted("Read cancelled")
}

export interface LineResult {
  readonly raw: readonly string[]
  readonly count: number
  readonly cut: boolean
  readonly more: boolean
  readonly offset: number
  readonly clamped?: boolean
  readonly requestedOffset?: number
  /** Only the first returned line may start in its interior. */
  readonly columnOffset?: number
  /** The last returned line is incomplete; resume it before advancing. */
  readonly partialLine?: { readonly offset: number; readonly columnOffset: number }
  readonly tailBudgetClipped?: boolean
}

export function statFingerprint(stat: { readonly mtime: Option.Option<Date>; readonly size: unknown }) {
  return `${Option.getOrElse(stat.mtime, () => new Date(0)).getTime()}:${Number(stat.size)}`
}

export function continuation(file: LineResult, fingerprint: string) {
  return file.partialLine
    ? { ...file.partialLine, limit: 1, expectedFingerprint: fingerprint }
    : undefined
}

function lowSurrogate(value: number) {
  return value >= 0xdc00 && value <= 0xdfff
}

function lineSlice(text: string, columnOffset = 1) {
  const start = columnOffset - 1
  if (!Number.isSafeInteger(start) || start < 0 || start > text.length ||
      (start > 0 && start < text.length && lowSurrogate(text.charCodeAt(start)))) {
    throw new InvalidWindow("columnOffset is outside the selected line or splits a UTF-16 surrogate pair; use the returned continuation")
  }
  let end = Math.min(text.length, start + MAX_LINE_LENGTH)
  if (end < text.length && lowSurrogate(text.charCodeAt(end))) end--
  return {
    text: text.slice(start, end) + (end < text.length ? MAX_LINE_SUFFIX : ""),
    nextColumn: end < text.length ? end + 1 : undefined,
  }
}

/** Stop at the first incomplete line: the next line offset must not skip unseen suffix bytes. */
function lineWindow(opts: LineWindow) {
  const raw: string[] = []
  const state = { bytes: 0, count: 0, cut: false, more: false, done: false }
  let partialLine: LineResult["partialLine"]
  return {
    accept(text: string) {
      checkAbort(opts.signal)
      if (state.done) throw new ReadStop()
      state.count++
      if (state.count < opts.offset) return
      if (partialLine || raw.length >= opts.limit) {
        state.more = true
        return
      }
      const slice = lineSlice(text, state.count === opts.offset ? opts.columnOffset : undefined)
      const size = Buffer.byteLength(slice.text, "utf8") + (raw.length ? 1 : 0)
      if (state.bytes + size > MAX_BYTES) {
        state.cut = true
        state.more = true
        state.done = true
        throw new ReadStop()
      }
      raw.push(slice.text)
      state.bytes += size
      if (slice.nextColumn !== undefined) {
        partialLine = { offset: state.count, columnOffset: slice.nextColumn }
        state.more = true
      }
    },
    result(): LineResult {
      if (opts.columnOffset !== undefined && !raw.length) throw new InvalidWindow("columnOffset requires an existing line; offset will not be clamped")
      return { raw, count: state.count, cut: state.cut, more: state.more, offset: opts.offset,
        ...(opts.columnOffset === undefined ? {} : { columnOffset: opts.columnOffset }),
        ...(partialLine ? { partialLine } : {}) }
    },
  }
}

export const list = Effect.fn("ReadFilesystem.list")(function* (fs: FSUtil.Interface, filepath: string) {
  const items = yield* fs.readDirectoryEntries(filepath)
  return yield* Effect.forEach(
    items,
    Effect.fnUntraced(function* (item) {
      if (item.type === "directory") return item.name + "/"
      if (item.type !== "symlink") return item.name
      const target = yield* fs.stat(path.join(filepath, item.name)).pipe(Effect.catch(() => Effect.void))
      if (target?.type === "Directory") return item.name + "/"
      return item.name
    }),
    { concurrency: 16 },
  ).pipe(Effect.map((entries: string[]) => entries.sort((a, b) => a.localeCompare(b))))
})

export const readSample = Effect.fn("ReadFilesystem.readSample")(function* (
  fs: FSUtil.Interface,
  filepath: string,
  fileSize: number,
  sampleSize = SAMPLE_BYTES,
  signal?: AbortSignal,
) {
  checkAbort(signal)
  if (fileSize === 0) return new Uint8Array()
  const bytes = yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fs.open(filepath, { flag: "r" })
      return Option.getOrElse(yield* file.readAlloc(Math.min(sampleSize, fileSize)), () => new Uint8Array())
    }),
  )
  checkAbort(signal)
  return bytes
})

const lines = Effect.fn("ReadFilesystem.lines")(function* (
  fs: FSUtil.Interface,
  filepath: string,
  opts: LineWindow,
) {
  checkAbort(opts.signal)
  const window = lineWindow(opts)
  const decoder = new TextDecoder("utf-8")
  yield* fs.stream(filepath).pipe(
    Stream.map((bytes) => decoder.decode(bytes, { stream: true })),
    Stream.splitLines,
    Stream.runForEach((text) =>
      Effect.try({
        try: () => window.accept(text),
        catch: (error) => error instanceof Error ? error : new Error(String(error)),
      }),
    ),
    Effect.catchIf((error) => error instanceof ReadStop, () => Effect.void),
  )
  return yield* Effect.try({ try: () => window.result(), catch: (error) => error instanceof Error ? error : new Error(String(error)) })
})

const brotliText = Effect.fn("ReadFilesystem.brotliText")(function* (
  fs: FSUtil.Interface,
  filepath: string,
  signal?: AbortSignal,
) {
  checkAbort(signal)
  const compressed = yield* fs.readFile(filepath)
  checkAbort(signal)
  let text: string
  try {
    text = z.brotliDecompressSync(Buffer.from(compressed)).toString("utf8")
  } catch (error) {
    return yield* Effect.fail(
      new Error(`Unable to decompress Brotli file ${filepath}: ${error instanceof Error ? error.message : String(error)}`),
    )
  }
  try {
    text = JSON.stringify(JSON.parse(text), null, 2)
  } catch {
  }
  return text
})

const brotliLines = Effect.fn("ReadFilesystem.brotliLines")(function* (
  fs: FSUtil.Interface, filepath: string, opts: LineWindow,
) {
  const text = yield* brotliText(fs, filepath, opts.signal)
  const window = lineWindow(opts)
  return yield* Effect.try({
    try: () => {
      try {
        for (const line of text.split(/\r?\n/)) window.accept(line)
      } catch (error) {
        if (!(error instanceof ReadStop)) throw error
      }
      return window.result()
    },
    catch: (error) => error instanceof Error ? error : new Error(String(error)),
  })
})

export const readLines = Effect.fn("ReadFilesystem.readLines")(function* (
  fs: FSUtil.Interface,
  filepath: string,
  opts: LineWindow,
) {
  return path.extname(filepath).toLowerCase() === ".br"
    ? yield* brotliLines(fs, filepath, opts)
    : yield* lines(fs, filepath, opts)
})

export const clampRead = Effect.fn("ReadFilesystem.clampRead")(function* (
  fs: FSUtil.Interface,
  filepath: string,
  opts: LineWindow,
) {
  const file = yield* readLines(fs, filepath, opts)
  if (file.raw.length > 0 || (file.count === 0 && opts.offset <= 1)) return { ...file, clamped: false } satisfies LineResult
  if (file.count === 0) return { ...file, clamped: true, requestedOffset: opts.offset } satisfies LineResult
  const offset = Math.max(1, file.count - Math.min(opts.limit, file.count) + 1)
  const next = yield* readLines(fs, filepath, { limit: opts.limit, offset, signal: opts.signal })
  return { ...next, clamped: true, requestedOffset: opts.offset } satisfies LineResult
})

export const tail = Effect.fn("ReadFilesystem.tail")(function* (
  fs: FSUtil.Interface,
  filepath: string,
  limit: number,
  signal?: AbortSignal,
) {
  checkAbort(signal)
  const ring: ReturnType<typeof lineSlice>[] = []
  let count = 0
  let bytes = 0
  let budgetClipped = false
  const accept = (text: string) => {
    checkAbort(signal)
    count++
    const line = lineSlice(text)
    ring.push(line)
    bytes += Buffer.byteLength(line.text, "utf8") + 1
    while (ring.length > Math.max(1, limit)) {
      bytes -= Buffer.byteLength(ring.shift()!.text, "utf8") + 1
    }
    while (bytes > MAX_BYTES && ring.length > 1) {
      budgetClipped = true
      bytes -= Buffer.byteLength(ring.shift()!.text, "utf8") + 1
    }
  }
  const decoder = new TextDecoder("utf-8")
  if (path.extname(filepath).toLowerCase() === ".br") {
    const text = yield* brotliText(fs, filepath, signal)
    yield* Effect.try({
      try: () => { for (const line of text.split(/\r?\n/)) accept(line) },
      catch: (error) => error instanceof Error ? error : new Error(String(error)),
    })
  } else yield* fs.stream(filepath).pipe(
    Stream.map((bytes) => decoder.decode(bytes, { stream: true })),
    Stream.splitLines,
    Stream.runForEach((text) =>
      Effect.try({
        try: () => accept(text),
        catch: (error) => error instanceof Error ? error : new Error(String(error)),
      }),
    ),
  )
  const offset = count === 0 ? 1 : Math.max(1, count - ring.length + 1)
  const partialIndex = ring.findIndex((line) => line.nextColumn !== undefined)
  const partial = partialIndex >= 0 ? ring[partialIndex] : undefined
  const raw = (partial ? ring.slice(0, partialIndex + 1) : ring).map((line) => line.text)
  return { raw, count, cut: false, more: Boolean(partial), offset, clamped: false,
    tailBudgetClipped: budgetClipped && ring.length < Math.min(count, Math.max(1, limit)),
    ...(partial ? { partialLine: { offset: offset + partialIndex, columnOffset: partial.nextColumn! } } : {}),
  } as LineResult
})

export const grep = Effect.fn("ReadFilesystem.grep")(function* (
  fs: FSUtil.Interface,
  ripgrep: Ripgrep.Interface,
  filepath: string,
  pattern: string,
  signal?: AbortSignal,
) {
  checkAbort(signal)
  if (path.extname(filepath).toLowerCase() === ".br") {
    const raw = (yield* brotliText(fs, filepath, signal)).split(/\r?\n/)
    let expression: RegExp
    try {
      expression = new RegExp(pattern)
    } catch {
      expression = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    }
    const hits: Array<{ line: number; text: string; previewColumn: number; previewTruncated: boolean }> = []
    for (let index = 0; index < raw.length; index++) {
      checkAbort(signal)
      const match = expression.exec(raw[index]!)
      if (!match) continue
      const preview = Ripgrep.matchPreview(raw[index]!, Buffer.byteLength(raw[index]!.slice(0, match.index), "utf8"))
      hits.push({ line: index + 1, ...preview })
      if (hits.length > GREP_MAX) break
    }
    return { hits: hits.slice(0, GREP_MAX), truncated: hits.length > GREP_MAX, count: raw.length, coverage: { omittedRecords: 0, processPartial: false } }
  }
  let coverage: Ripgrep.Coverage = { omittedRecords: 0, processPartial: false }
  const onCoverage = (value: Ripgrep.Coverage) => { coverage = value }
  const result = yield* ripgrep.grep({ cwd: path.dirname(filepath), pattern, file: path.basename(filepath), limit: GREP_MAX + 1, signal, onCoverage }).pipe(
    Effect.catchTag("Ripgrep.InvalidPatternError", () =>
      ripgrep.grep({
        cwd: path.dirname(filepath),
        pattern: pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
        file: path.basename(filepath),
        limit: GREP_MAX + 1,
        signal,
        onCoverage,
      }),
    ),
  )
  return {
    hits: result.slice(0, GREP_MAX).map((item) => ({ line: item.line, text: item.text, previewColumn: item.previewColumn, previewTruncated: item.previewTruncated })),
    truncated: result.length > GREP_MAX,
    count: result.length,
    coverage,
  }
})

export function isBinary(filepath: string, bytes: Uint8Array) {
  const ext = path.extname(filepath).toLowerCase()
  if ([
    ".zip", ".tar", ".gz", ".exe", ".dll", ".so", ".class", ".jar", ".war", ".7z",
    ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".odt", ".ods", ".odp",
    ".bin", ".dat", ".obj", ".o", ".a", ".lib", ".wasm", ".pyc", ".pyo",
  ].includes(ext)) return true
  if (bytes.length === 0) return false
  let nonPrintable = 0
  for (const byte of bytes) {
    if (byte === 0) return true
    if (byte < 9 || (byte > 13 && byte < 32)) nonPrintable++
  }
  return nonPrintable / bytes.length > 0.3
}

export * as ReadFilesystem from "./filesystem"
