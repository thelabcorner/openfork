import { Effect, Option } from "effect"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { CodingActivity } from "@opencode-ai/core/coding-activity"
import { ToolOutputProjection } from "@opencode-ai/core/tool-output-projection"
import { ReadFilesystem } from "@/read/filesystem"
import { FileSearch } from "@/search/filesystem"
import { renderGrep } from "@/tool/read/inspect"
import { isPdfAttachment, isVideoAttachment, isAudioAttachment, isAmbiguousTsPath, resolveAttachmentMime } from "@/util/media"
import { videoContactSheetEvidence } from "./media-preview"
import { ExchangeAttribution } from "./attribution"
import { ExchangeError } from "./error"

const OUTPUT_BYTES = 96 * 1024
const OUTPUT_LINES = 500
const SUPPORTED_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"])

export const InvalidArgument = ExchangeError.InvalidArgument
export const Cancelled = ExchangeError.Cancelled
export const DependencyUnavailable = ExchangeError.DependencyUnavailable
export const Conflict = ExchangeError.Conflict
export type Error = ExchangeError.Error

export interface Attachment {
  readonly kind: "file" | "resource"
  readonly handle: string
  readonly mediaType?: string
  readonly name?: string
  readonly bytes?: number
}

export interface Result {
  readonly title?: string
  readonly output: string
  readonly attachments?: readonly Attachment[]
  /** MCP-native visual/audio content; NEVER included in structuredContent. */
  readonly mediaContent?: readonly (
    | { readonly type: "image"; readonly data: string; readonly mimeType: string }
    | { readonly type: "audio"; readonly data: string; readonly mimeType: string }
  )[]
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface Input {
  /** Already-authorized canonical local target. Never resolved from caller cwd. */
  readonly path: string
  /** Optional symbol-locator snapshot that a subsequent window must still match. */
  readonly expectedFingerprint?: string
  /** Public/root-relative spelling safe to cross the external boundary. */
  readonly displayPath: string
  readonly action?: "read" | "tail" | "grep"
  readonly pattern?: string
  readonly ripgrep?: Ripgrep.Interface
  readonly offset?: number
  readonly limit?: number
  readonly columnOffset?: number
  readonly signal?: AbortSignal
  /** Explicit OXP single-target multimodal presentation, with bounded bytes. */
  readonly inlineMedia?: boolean
  readonly projectionMarker?: string
  /**
   * Optional boundary attribution folded into the single read record. It is the
   * only thing that can give this producer a `projectFolder`; the display-path
   * heuristic below names a project and never a directory.
   */
  readonly attribution?: ExchangeAttribution.Attribution
}

export interface Execution {
  readonly result: Result
  /** Stable text-file stat fingerprint for principal-specific edit grounding. */
  readonly fingerprint?: string
}

export interface Hooks<E> {
  /** Re-check principal authority immediately before any local bytes escape. */
  readonly revalidate: () => Effect.Effect<unknown, E>
}

function positive(value: number | undefined, fallback: number) {
  if (value === undefined) return Effect.succeed(fallback)
  if (!Number.isSafeInteger(value) || value <= 0) {
    return Effect.fail(new InvalidArgument({ detail: "offset/limit must be positive integers" }))
  }
  return Effect.succeed(value)
}

export function statFingerprint(stat: { readonly mtime: Option.Option<Date>; readonly size: unknown }) {
  return ReadFilesystem.statFingerprint(stat)
}

/**
 * Display-name-only project heuristic for producers no boundary attributed.
 *
 * It derives a *name*, so it can never supply a project folder. Attributed
 * boundaries carry their own canonical root instead; see `ExchangeAttribution`.
 */
function projectName(entity: string, displayPath: string) {
  const canonical = entity.replace(/\\/g, "/")
  const relative = displayPath.replace(/\\/g, "/").replace(/^\.\//, "")
  if (relative && canonical.endsWith(`/${relative}`)) {
    const root = canonical.slice(0, canonical.length - relative.length - 1)
    const name = root.slice(root.lastIndexOf("/") + 1)
    if (name) return name
  }
  const segments = canonical.split("/").filter(Boolean)
  return segments.length > 1 ? segments[segments.length - 2] : segments[0]
}

const recordRead = (input: Input) =>
  CodingActivity.record({
    entity: input.path,
    kind: "read",
    ...ExchangeAttribution.apply(input.attribution, { project: projectName(input.path, input.displayPath) }),
  }).pipe(Effect.ignore)

function dependency(error: unknown): Error {
  if (error instanceof ReadFilesystem.InvalidWindow) return new InvalidArgument({ detail: error.message })
  if (error instanceof ReadFilesystem.Aborted || (error instanceof globalThis.Error && error.name === "AbortError")) {
    return new Cancelled({ detail: "Read was cancelled" })
  }
  return new DependencyUnavailable({ detail: "Read dependency is unavailable" })
}

function renderWindow(displayPath: string, file: ReadFilesystem.LineResult, fingerprint: string): {
  output: string
  truncated: boolean
  nextOffset?: number
  continuation?: ReturnType<typeof ReadFilesystem.continuation>
} {
  const last = file.raw.length === 0 ? file.offset - 1 : file.offset + file.raw.length - 1
  const next = last + 1
  let output = `<path ${file.cut ? "linesAtLeast" : "lines"}="${file.count}">${displayPath}</path>\n<type>file</type>\n<content>\n`
  output += file.raw.map((line, index) => `${index + file.offset}: ${line}`).join("\n")
  const continuation = ReadFilesystem.continuation(file, fingerprint)
  if (continuation) {
    output += `\n\n(Incomplete line ${continuation.offset}. Resume with action="read", offset=${continuation.offset}, columnOffset=${continuation.columnOffset}, limit=1, expectedFingerprint=${JSON.stringify(fingerprint)} before advancing.)`
  } else if (file.clamped && file.requestedOffset !== undefined) {
    output += `\n\n(offset ${file.requestedOffset} is past end of file — ${file.count} lines. Showing last page ${file.offset}-${Math.max(file.offset, last)}.)`
  } else if (file.cut) {
    output += `\n\n(Output capped. Showing lines ${file.offset}-${last}; total line count unknown. Use offset=${next} to continue.)`
  } else if (file.more) {
    output += `\n\n(Showing lines ${file.offset}-${last} of ${file.count}. Use offset=${next} to continue.)`
  } else {
    output += `\n\n(End of file - total ${file.count} lines)`
  }
  if (file.tailBudgetClipped) output += `\n(Tail byte budget retained only a suffix of the requested lines; read earlier lines starting before offset=${file.offset}.)`
  output += "\n</content>"
  const truncated = file.cut || file.more || file.tailBudgetClipped === true
  return {
    output,
    truncated,
    ...(continuation ? { continuation } : file.cut || file.more ? { nextOffset: next } : {}),
  }
}

function project(result: Result, marker: string) {
  const projected = ToolOutputProjection.project(result.output, {
    maxLines: OUTPUT_LINES,
    maxBytes: OUTPUT_BYTES,
    strategy: "head",
    marker,
  })
  const metadata: Record<string, unknown> = {
    ...result.metadata,
    projectionTruncated: projected.truncated,
    truncated: projected.truncated || result.metadata?.truncated === true,
  }
  if (projected.truncated && typeof result.metadata?.offset === "number") {
    const retryOffset = result.metadata.offset
    const nextOffset = result.metadata.nextOffset
    const span = typeof nextOffset === "number" && nextOffset > retryOffset ? nextOffset - retryOffset : undefined
    const retainedRatio = projected.originalBytes > 0 ? projected.retainedBytes / projected.originalBytes : 0
    const recommendedLimit =
      span === undefined
        ? Math.max(1, OUTPUT_LINES - 16)
        : Math.max(1, Math.min(OUTPUT_LINES - 16, Math.floor(span * retainedRatio * 0.8)))
    delete metadata.nextOffset
    delete metadata.continuation
    metadata.retryOffset = retryOffset
    metadata.recommendedLimit = recommendedLimit
  }
  return {
    ...result,
    output: projected.content,
    metadata,
  } satisfies Result
}

/**
 * Principal-neutral read execution. The caller owns trust/root resolution and
 * supplies a live egress guard; this function owns filesystem semantics only.
 */
export function execute<E>(fs: FSUtil.Interface, input: Input, hooks: Hooks<E>): Effect.Effect<Execution, Error | E> {
  return Effect.gen(function* () {
    if (input.signal?.aborted) return yield* new Cancelled({ detail: "Read was cancelled" })
    const action = input.action ?? "read"
    if (input.columnOffset !== undefined && (action !== "read" || input.offset === undefined || !Number.isSafeInteger(input.columnOffset) || input.columnOffset < 1)) {
      return yield* new InvalidArgument({ detail: "columnOffset requires a positive line offset and action=read; copy the returned continuation" })
    }
    const before = yield* fs.stat(input.path).pipe(Effect.mapError(dependency))
    if (input.expectedFingerprint !== undefined && statFingerprint(before) !== input.expectedFingerprint) {
      return yield* new Conflict({ detail: "File changed since the prior observation; restart the read before relying on this window" })
    }

    if (before.type === "Directory") {
      if (input.columnOffset !== undefined) return yield* new InvalidArgument({ detail: "columnOffset requires a text file, not a directory" })
      if (action === "grep") {
        return yield* new InvalidArgument({ detail: "File grep requires a text file, not a directory" })
      }
      const items = yield* ReadFilesystem.list(fs, input.path).pipe(Effect.mapError(dependency))
      const limit = yield* positive(
        input.limit,
        action === "tail" ? ReadFilesystem.DEFAULT_TAIL : ReadFilesystem.DEFAULT_READ_LIMIT,
      )
      let offset = yield* positive(input.offset, 1)
      let start = offset - 1
      if (start >= items.length && items.length > 0) {
        offset = Math.max(1, items.length - Math.min(limit, items.length) + 1)
        start = offset - 1
      }
      const rows =
        action === "tail" ? items.slice(Math.max(0, items.length - limit)) : items.slice(start, start + limit)
      const usedOffset = action === "tail" ? Math.max(1, items.length - rows.length + 1) : offset
      const truncated = usedOffset - 1 + rows.length < items.length
      yield* hooks.revalidate().pipe(Effect.asVoid)
      return {
        result: project(
          {
            title: input.displayPath,
            output: `<path entries="${items.length}">${input.displayPath}</path>\n<type>directory</type>\n<entries>\n${rows.join("\n")}\n${truncated ? `(Showing ${rows.length} of ${items.length} entries. Use offset to continue.)` : `(${items.length} entries.)`}\n</entries>`,
            metadata: {
              action,
              path: input.displayPath,
              directory: true,
              entries: items.length,
              offset: usedOffset,
              ...(truncated ? { nextOffset: usedOffset + rows.length } : {}),
              truncated,
            },
          },
          input.projectionMarker ?? "<note>Read output truncated; narrow the read window</note>",
        ),
      }
    }

    if (before.type !== "File") {
      return yield* new InvalidArgument({ detail: "Read supports files and directories only" })
    }

    const sample = yield* ReadFilesystem.readSample(
      fs,
      input.path,
      Number(before.size),
      ReadFilesystem.SAMPLE_BYTES,
      input.signal,
    ).pipe(Effect.mapError(dependency))
    const mime = resolveAttachmentMime(sample, input.path, FSUtil.mimeType(input.path))
    const tsSource = isAmbiguousTsPath(input.path) && mime === "text/plain"
    const tsTranslation = isAmbiguousTsPath(input.path) && mime === "application/xml"
    if (isAmbiguousTsPath(input.path) && mime === "application/octet-stream") {
      return yield* new InvalidArgument({
        detail: "Ambiguous .ts/.mts file: not verified UTF-8 TypeScript and not structurally verified MPEG-TS. Inspect packet cadence/encoding; refusing binary-as-source guessing.",
      })
    }
    if (SUPPORTED_IMAGE_MIMES.has(mime) || isPdfAttachment(mime) || isVideoAttachment(mime) || isAudioAttachment(mime)) {
      if (input.columnOffset !== undefined) return yield* new InvalidArgument({ detail: "columnOffset requires text, not a media attachment" })
      let mediaContent: Result["mediaContent"]
      let mediaReason: string | undefined
      let mediaDelivery: "descriptor-only" | "inline-image" | "inline-audio" | "sampled-video" = "descriptor-only"
      let videoEvidence: { intervalSeconds: number; durationSeconds?: number; maxFrames: number } | undefined
      // A descriptor does not imply that an external model sees the media.
      // Only the opt-in bounded single-target transport supplies MCP image/audio
      // content. No raw video block exists in MCP; send a contact sheet instead.
      if (input.inlineMedia && (isVideoAttachment(mime) || isAudioAttachment(mime) || SUPPORTED_IMAGE_MIMES.has(mime))) {
        const size = Number(before.size)
        const max = isVideoAttachment(mime) ? 20 * 1024 * 1024 : isAudioAttachment(mime) ? 2 * 1024 * 1024 : 4 * 1024 * 1024
        if (size > 0 && size <= max) {
          yield* hooks.revalidate().pipe(Effect.asVoid)
          const bytes = yield* fs.readFile(input.path).pipe(Effect.mapError(dependency))
          if (input.signal?.aborted) return yield* new Cancelled({ detail: "Read was cancelled" })
          if (bytes.byteLength <= max) {
            if (isVideoAttachment(mime)) {
              const preview = yield* Effect.promise(() => videoContactSheetEvidence(bytes, input.signal))
              if (input.signal?.aborted) return yield* new Cancelled({ detail: "Read was cancelled during video sampling" })
              if (preview) {
                mediaContent = [{ type: "image", mimeType: "image/jpeg", data: preview.data }]
                mediaDelivery = "sampled-video"
                videoEvidence = {
                  intervalSeconds: preview.intervalSeconds,
                  ...(preview.durationSeconds === undefined ? {} : { durationSeconds: preview.durationSeconds }),
                  maxFrames: preview.maxFrames,
                }
              } else {
                mediaReason = "Could not extract a video contact sheet; FFmpeg may be unavailable or the video may be invalid."
              }
            } else {
              const data = Buffer.from(bytes).toString("base64")
              mediaContent = isAudioAttachment(mime)
                ? [{ type: "audio", mimeType: mime, data }]
                : [{ type: "image", mimeType: mime, data }]
              mediaDelivery = isAudioAttachment(mime) ? "inline-audio" : "inline-image"
            }
          } else {
            mediaReason = "File changed or exceeded the inline media limit during reading."
          }
        } else {
          mediaReason = size === 0 ? "Empty media file." : `Exceeds the ${max / (1024 * 1024)} MiB inline media limit.`
        }
      }
      if (!input.inlineMedia) mediaReason = "This read returns an attachment handle, not decoded media; read the file individually to request media content."
      if (isPdfAttachment(mime)) mediaReason = "PDF handle only; this MCP read path does not render PDF pages."
      yield* hooks.revalidate().pipe(Effect.asVoid)
      yield* recordRead(input)
      const kind = isVideoAttachment(mime) ? "Video" : isAudioAttachment(mime) ? "Audio" :
        isPdfAttachment(mime) ? "PDF" : "Image"
      const status = mediaDelivery === "sampled-video"
        ? `Sampled video contact sheet attached: up to six frames approximately every ${videoEvidence!.intervalSeconds.toFixed(2)} seconds ${videoEvidence!.durationSeconds === undefined ? "from the beginning (whole-file coverage not established)" : "distributed over the video's probed duration"}. Individual transient frames may be missed.`
        : mediaDelivery === "inline-image" || mediaDelivery === "inline-audio"
          ? `${kind} bytes attached as native MCP ${isAudioAttachment(mime) ? "audio" : "image"} content.`
          : `${kind} descriptor only; content NOT delivered to the model. ${mediaReason ?? "No media preview available."}`
      return {
        result: project(
          {
            title: input.displayPath,
            // External callers receive an approved-root descriptor, not the
            // file bytes. The transport owns any separate media transfer.
            output: `${kind} attachment available (${Number(before.size)} bytes; ${mime}). ${status}`,
            ...(mediaContent ? { mediaContent } : {}),
            attachments: [
              {
                kind: "file",
                handle: input.displayPath,
                mediaType: mime,
                name: input.displayPath.split("/").at(-1),
                bytes: Number(before.size),
              },
            ],
            metadata: {
              action: "read", path: input.displayPath, attachment: true, mediaType: mime,
              mediaBytes: Number(before.size), truncated: false, grounded: false,
              mediaDelivery,
              ...(mime === "video/mp2t" ? { detectedFileKind: "mpeg-transport-stream", detection: "packet-sync-verified" } : {}),
              ...(mediaReason ? { mediaReason } : {}),
              ...(videoEvidence ? { videoSampling: videoEvidence } : {}),
              ...(mediaContent?.length ? { previewType: isVideoAttachment(mime) ? "contact-sheet" : "native-media" } : {}),
            },
          },
          input.projectionMarker ?? "<note>Read output truncated; narrow the read window</note>",
        ),
      }
    }

    if (!input.path.toLowerCase().endsWith(".br") && ReadFilesystem.isBinary(input.path, sample)) {
      return yield* new InvalidArgument({ detail: "This binary file type is not supported by the read surface" })
    }

    if (action === "grep") {
      if (!input.pattern?.trim() || input.pattern.length > 1024) {
        return yield* new InvalidArgument({
          detail: "File grep requires a non-empty pattern of at most 1024 characters",
        })
      }
      if (!input.ripgrep) return yield* new DependencyUnavailable({ detail: "File grep service is unavailable" })
      const found = yield* ReadFilesystem.grep(fs, input.ripgrep, input.path, input.pattern, input.signal).pipe(
        Effect.mapError(dependency),
      )
      const after = yield* fs.stat(input.path).pipe(Effect.mapError(dependency))
      if (after.type !== "File" || statFingerprint(before) !== statFingerprint(after)) {
        return yield* new Conflict({ detail: "File changed during grep; retry before relying on the matches" })
      }
      yield* hooks.revalidate().pipe(Effect.asVoid)
      yield* recordRead(input)
      const output = renderGrep(input.displayPath, input.pattern, found.hits, found.truncated, found.coverage)
      return {
        result: project(
          {
            title: `grep ${input.displayPath}`,
            output,
            metadata: {
              action: "grep",
              path: input.displayPath,
               matches: found.hits.length,
               truncated: found.truncated || FileSearch.incomplete(found.coverage),
               coverage: found.coverage,
               coverageIncomplete: FileSearch.incomplete(found.coverage),
            },
          },
          input.projectionMarker ?? "<note>File grep output truncated; narrow the pattern</note>",
        ),
        // Grep exposes snippets and offsets, not a full read fingerprint.
        // It must NOT elevate the caller's edit/patch prior-read grounding.
      }
    }

    const limit = yield* positive(
      input.limit,
      input.columnOffset !== undefined ? 1 : action === "tail" ? ReadFilesystem.DEFAULT_TAIL : ReadFilesystem.DEFAULT_READ_LIMIT,
    )
    const offset = yield* positive(input.offset, 1)
    const file: ReadFilesystem.LineResult = action === "tail"
      ? yield* ReadFilesystem.tail(fs, input.path, limit, input.signal).pipe(Effect.mapError(dependency))
      : yield* ReadFilesystem.clampRead(fs, input.path, { limit, offset, columnOffset: input.columnOffset, signal: input.signal }).pipe(Effect.mapError(dependency))

    const after = yield* fs.stat(input.path).pipe(Effect.mapError(dependency))
    if (after.type !== "File" || statFingerprint(before) !== statFingerprint(after)) {
      return yield* new Conflict({
        detail: "File changed while it was being read; retry before relying on this content",
      })
    }
    yield* hooks.revalidate().pipe(Effect.asVoid)
    yield* recordRead(input)
    const rendered = renderWindow(input.displayPath, file, statFingerprint(after))
    return {
      result: project(
          {
            title: input.displayPath,
            output: tsSource
              ? "<note>Verified UTF-8 text with .ts/.mts extension (TypeScript source candidate), not MPEG transport-stream video. Compilation/syntax not verified.</note>\n" + rendered.output
              : tsTranslation
                ? "<note>Qt Linguist XML translation catalog detected from .ts content, not TypeScript or MPEG-TS video.</note>\n" + rendered.output
                : rendered.output,
            metadata: {
              action,
              path: input.displayPath,
               lines: file.count,
               lineCountComplete: !file.cut,
              offset: file.offset,
              ...(tsSource ? { detectedFileKind: "typescript-candidate", detection: "verified-text-not-video" } : {}),
              ...(tsTranslation ? { detectedFileKind: "qt-translation", detection: "xml-content-header" } : {}),
               ...(rendered.nextOffset === undefined ? {} : { nextOffset: rendered.nextOffset }),
               ...(rendered.continuation ? { continuation: rendered.continuation } : {}),
               ...(file.columnOffset === undefined ? {} : { columnOffset: file.columnOffset }),
               evidenceCoverage: file.partialLine || file.columnOffset !== undefined ? "partial-line" : "line-window",
               ...(file.tailBudgetClipped ? { tailBudgetClipped: true } : {}),
            truncated: rendered.truncated,
          },
        },
        input.projectionMarker ?? "<note>Read output truncated; narrow the read window</note>",
      ),
      fingerprint: statFingerprint(after),
    }
  })
}

export * as ExchangeRead from "./read"
