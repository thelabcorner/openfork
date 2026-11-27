/**
 * Bounded read-only PDF intelligence shared by native, Code, OXP and OFXP.
 *
 * NO network, PDF writes, form edits, PDF JavaScript, OCR, or subprocesses.
 * Callers must authorize the exact real path before invoking this leaf and
 * revalidate authority before returning its output.
 */
import { createHash } from "node:crypto"
import { open } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

export const MAX_PDF_BYTES = 64 * 1024 * 1024
const MAX_DOCUMENT_PAGES = 4_000
const MAX_PAGE_TEXT = 512 * 1024
const MAX_RETURN_CHARS = 18_000
const MAX_SEARCH_PAGES = 250
const MAX_SEARCH_HITS = 60
const MAX_QUERIES = 8

export type Action = "inspect" | "outline" | "read" | "search" | "render"
export type RenderFormat = "png" | "jpeg"
export interface RenderRegion {
  /** Page coordinates in upright PDF points, from top-left. */
  x: number
  y: number
  width: number
  height: number
}
export interface RenderedPage {
  page: number
  citation: string
  width: number
  height: number
  pageWidthPt: number
  pageHeightPt: number
  scale: number
  mimeType: "image/png" | "image/jpeg"
  bytes: number
  region?: RenderRegion
  /** Transient result-only pixels; never serialize in tool text/metadata. */
  data: string
}
export interface Input {
  action: Action
  path: string
  page?: number
  endPage?: number
  offset?: number
  limit?: number
  queries?: readonly string[]
  caseSensitive?: boolean
  maxHits?: number
  /** Number of ordered literal matches already returned on the starting page. */
  skipHits?: number
  /** Guard against a different PDF silently occupying the same path on resume. */
  expectedFingerprint?: string
  scale?: number
  format?: RenderFormat
  quality?: number
  region?: RenderRegion
}
export type Result = {
  action: Action
  file: { fingerprint: string; pageCount: number; bytes: number }

  result: unknown
  truncated: boolean
  continuation?: Record<string, number>
  /** Only set for render; adapters must move these to image content blocks. */
  media?: RenderedPage[]
}

const MAX_RENDER_PAGES = 2
const MAX_RENDER_PIXELS = 2_400_000
const MAX_RENDER_DATA_BYTES = 2_500_000
const MAX_RENDER_TOTAL_BYTES = 3_000_000
const MAX_RENDER_TIME_MS = 20_000

async function renderPage(
  document: Awaited<ReturnType<typeof loadDocument>>["document"],
  pageNumber: number,
  fingerprint: string,
  options: Pick<Input, "scale" | "format" | "quality" | "region">,
  signal?: AbortSignal,
): Promise<RenderedPage> {
  assertNotAborted(signal)
  const page = await document.getPage(pageNumber)
  try {
    const base = page.getViewport({ scale: 1 })
    const region = options.region
    if (region && (region.x + region.width > base.width + 0.01 || region.y + region.height > base.height + 0.01))
      throw new Error("render region exceeds PDF page bounds")
    const scale = options.scale ?? 1.5
    const width = Math.ceil((region?.width ?? base.width) * scale)
    const height = Math.ceil((region?.height ?? base.height) * scale)
    if (width < 1 || height < 1 || width * height > MAX_RENDER_PIXELS) {
      throw new Error("render exceeds pixel budget; lower scale or select a smaller region")
    }
    // Lazy Node canvas backend. The PDF is read-only; no derived artifact is
    // persisted to disk. Viewport offsets crop without rendering whole pages.
    const { createCanvas } = await import("@napi-rs/canvas")
    const canvas = createCanvas(width, height)
    const context = canvas.getContext("2d")
    context.fillStyle = "#ffffff"
    context.fillRect(0, 0, width, height)
    const viewport = page.getViewport({
      scale,
      offsetX: -(region?.x ?? 0) * scale,
      offsetY: -(region?.y ?? 0) * scale,
    })
    const task = page.render({ canvasContext: context as never, canvas: canvas as never, viewport })
    const cancel = () => task.cancel()
    let timedOut = false
    const deadline = setTimeout(() => {
      timedOut = true
      task.cancel()
    }, MAX_RENDER_TIME_MS)
    signal?.addEventListener("abort", cancel, { once: true })
    try {
      await task.promise
    } catch (error) {
      if (timedOut) throw new Error("PDF page render timed out; try a smaller region or lower scale")
      assertNotAborted(signal)
      throw error
    } finally {
      signal?.removeEventListener("abort", cancel)
      clearTimeout(deadline)
    }
    assertNotAborted(signal)
    const format = options.format ?? "png"
    const bytes =
      format === "jpeg" ? canvas.toBuffer("image/jpeg", options.quality ?? 85) : canvas.toBuffer("image/png")
    if (bytes.byteLength > MAX_RENDER_DATA_BYTES) {
      throw new Error("rendered image exceeds transport budget; use JPEG or reduce scale/region")
    }
    return {
      page: pageNumber,
      citation: `${fingerprint}:p${pageNumber}`,
      width,
      height,
      pageWidthPt: base.width,
      pageHeightPt: base.height,
      scale,
      mimeType: format === "jpeg" ? "image/jpeg" : "image/png",
      bytes: bytes.byteLength,
      ...(region ? { region } : {}),
      data: bytes.toString("base64"),
    }
  } finally {
    page.cleanup()
  }
}

function integer(value: unknown, min: number, max: number, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${field} must be an integer between ${min} and ${max}`)
  }
  return value
}

function assertNotAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error("PDF read cancelled")
}

export function validate(input: Input): void {
  if (!["inspect", "outline", "read", "search", "render"].includes(input.action))
    throw new Error("Unknown PDF read action")
  if (typeof input.path !== "string" || !input.path.trim()) throw new Error("PDF path is required")
  if (input.page !== undefined) integer(input.page, 1, MAX_DOCUMENT_PAGES, "page")
  if (input.endPage !== undefined) integer(input.endPage, 1, MAX_DOCUMENT_PAGES, "endPage")
  if (input.offset !== undefined) integer(input.offset, 0, 5_000_000, "offset")
  if (input.limit !== undefined) integer(input.limit, 1, MAX_RETURN_CHARS, "limit")
  if (input.maxHits !== undefined) integer(input.maxHits, 1, MAX_SEARCH_HITS, "maxHits")
  if (input.skipHits !== undefined) integer(input.skipHits, 0, MAX_PAGE_TEXT * MAX_QUERIES, "skipHits")
  if (input.skipHits !== undefined && input.action !== "search") throw new Error("skipHits is only valid for search")
  if (input.expectedFingerprint !== undefined && !/^[0-9a-f]{24}$/.test(input.expectedFingerprint)) {
    throw new Error("expectedFingerprint must be a 24-character lowercase PDF SHA-256 prefix from inspect/read/search")
  }
  if (
    input.queries !== undefined &&
    (!Array.isArray(input.queries) ||
      !input.queries.length ||
      input.queries.length > MAX_QUERIES ||
      input.queries.some((q) => typeof q !== "string" || !q.trim() || q.length > 160))
  )
    throw new Error("queries must contain 1–8 nonempty literal strings, each at most 160 characters")
  if (input.action === "search" && !input.queries) throw new Error("search requires queries[]")
  if (input.action !== "search" && input.queries !== undefined) throw new Error("queries[] are only valid for search")
  if (input.action !== "search" && input.maxHits !== undefined) throw new Error("maxHits is only valid for search")
  if (input.action === "search" && input.limit !== undefined) throw new Error("search uses maxHits rather than limit")
  if (input.action === "outline" && input.limit !== undefined && input.limit > 120) {
    throw new Error("outline limit must not exceed 120 entries")
  }
  if (input.action === "outline" && input.offset !== undefined && input.offset > 20_000) {
    throw new Error("outline offset must not exceed 20000 entries")
  }
  if (input.action === "read" && input.page === undefined) throw new Error("read requires page (1-based)")
  if (input.endPage !== undefined && input.page === undefined) throw new Error("endPage requires page")
  if (input.endPage !== undefined && input.page !== undefined && input.endPage < input.page) {
    throw new Error("endPage cannot precede page")
  }
  if (
    input.action === "read" &&
    input.endPage !== undefined &&
    input.page !== undefined &&
    input.endPage - input.page >= 4
  ) {
    throw new Error("read accepts at most four pages per call; continue at the next page")
  }
  if (input.action === "render") {
    if (input.page === undefined) throw new Error("render requires page (1-based)")
    if (input.endPage !== undefined && input.endPage - input.page! >= MAX_RENDER_PAGES)
      throw new Error("render accepts at most two pages per call")
    if (input.scale !== undefined && (!Number.isFinite(input.scale) || input.scale < 0.5 || input.scale > 3))
      throw new Error("render scale must be between 0.5 and 3")
    if (input.format !== undefined && input.format !== "png" && input.format !== "jpeg")
      throw new Error("render format must be png or jpeg")
    if (
      input.quality !== undefined &&
      (!Number.isSafeInteger(input.quality) || input.quality < 40 || input.quality > 95)
    )
      throw new Error("JPEG quality must be an integer between 40 and 95")
    if (input.quality !== undefined && input.format !== "jpeg") throw new Error("quality requires format=jpeg")
    if (input.region !== undefined) {
      if (input.endPage !== undefined && input.endPage !== input.page)
        throw new Error("region rendering accepts one page per call")
      const r = input.region
      if (
        ["x", "y", "width", "height"].some((k) => !Number.isFinite(r[k as keyof RenderRegion])) ||
        r.x < 0 ||
        r.y < 0 ||
        r.width <= 0 ||
        r.height <= 0
      )
        throw new Error("render region must have nonnegative coordinates and positive dimensions")
    }
    if (
      input.offset !== undefined ||
      input.limit !== undefined ||
      input.queries !== undefined ||
      input.skipHits !== undefined ||
      input.maxHits !== undefined ||
      input.caseSensitive !== undefined
    )
      throw new Error("render only accepts page, endPage, scale, format, quality, region and fingerprint")
  } else if (
    input.scale !== undefined ||
    input.format !== undefined ||
    input.quality !== undefined ||
    input.region !== undefined
  ) {
    throw new Error("render image parameters require action=render")
  }
}

function stringLimit(s: unknown, n = 250): string {
  return String(s ?? "").slice(0, n)
}

/** Read text in PDF source order. This is not a table/figure/reading-order guarantee. */
export function textFromItems(items: readonly unknown[]) {
  let result = ""
  let textOverflow = false
  for (const candidate of items) {
    if (!candidate || typeof candidate !== "object" || !("str" in candidate)) continue
    const item = candidate as { str: string; hasEOL?: boolean }
    const piece = String(item.str ?? "")
    if (result.length + piece.length > MAX_PAGE_TEXT) {
      result += piece.slice(0, Math.max(0, MAX_PAGE_TEXT - result.length))
      textOverflow = true
      break
    }
    // Never invent spaces between individual PDF.js glyph/font runs: a word
    // may span multiple items. PDF.js supplies detected spaces in item.str.
    result += piece
    if (item.hasEOL) result += "\n"
  }
  return { text: result, textOverflow }
}

/** Escaped literal matching preserves source UTF-16 offsets. Lowercasing a
 * page can change its length (U+0130 is one example), corrupting citations. */
export function* literalMatches(text: string, query: string, caseSensitive = false): Generator<number> {
  const escaped = Array.from(query, (char) => ("\\^$.*+?()[]{}|".includes(char) ? "\\" + char : char)).join("")
  const pattern = new RegExp(escaped, caseSensitive ? "gu" : "giu")
  for (const match of text.matchAll(pattern)) yield match.index
}

async function extractPage(
  doc: Awaited<ReturnType<typeof loadDocument>>["document"],
  number: number,
  signal?: AbortSignal,
) {
  assertNotAborted(signal)
  const page = await doc.getPage(number)
  try {
    const content = await page.getTextContent({ disableNormalization: false })
    assertNotAborted(signal)
    const result = textFromItems(content.items)
    const viewport = page.getViewport({ scale: 1 })
    return {
      page: number,
      ...result,
      // Empty text could mean a scan, a blank page, or outlined/vector text;
      // only visual inspection can distinguish those possibilities.
      noExtractableText: result.text.trim().length === 0,
      renderRecommended: result.text.trim().length === 0,
      possibleOCR: result.text.trim().length === 0,
      widthPt: Math.round(viewport.width * 100) / 100,
      heightPt: Math.round(viewport.height * 100) / 100,
    }
  } finally {
    page.cleanup()
  }
}

async function loadDocument(bytes: Uint8Array) {
  // Do not import or start PDF.js while the lazy tool is only listed or
  // described. Parse only when an authorized PDF action actually executes.
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs")
  const pdfjsBuild = dirname(fileURLToPath(import.meta.resolve("pdfjs-dist/legacy/build/pdf.mjs")))
  const task = getDocument({
    data: bytes,
    // Crucial for non-embedded standard fonts and CJK glyph mapping. Without
    // these, PDF.js can report a successful render with missing visible text.
    standardFontDataUrl: join(pdfjsBuild, "../../standard_fonts") + "/",
    cMapUrl: join(pdfjsBuild, "../../cmaps") + "/",
    cMapPacked: true,
    // Headless getDocument only: NEVER instantiate the PDFViewer scripting
    // manager or evaluate document-supplied JS actions.
    useSystemFonts: true,
    disableFontFace: true,
    stopAtErrors: true,
  })
  const document = await task.promise
  return { task, document }
}

export async function execute(input: Input, options: { signal?: AbortSignal } = {}): Promise<Result> {
  validate(input)
  assertNotAborted(options.signal)
  // Do not infer source type from a filename extension.
  const handle = await open(input.path, "r")
  let bytes: Uint8Array
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new Error("PDF path must name a regular file")
    if (info.size < 8 || info.size > MAX_PDF_BYTES) {
      throw new Error(`PDF size must be between 8 bytes and ${MAX_PDF_BYTES} bytes`)
    }
    // One descriptor for stat/signature/content avoids stat→open→read races.
    bytes = new Uint8Array(await handle.readFile())
    if (bytes.byteLength > MAX_PDF_BYTES) throw new Error("PDF exceeded the maximum size during read")
    if (Buffer.from(bytes.subarray(0, 5)).toString("ascii") !== "%PDF-") {
      throw new Error("File does not contain a PDF signature")
    }
  } finally {
    await handle.close()
  }
  assertNotAborted(options.signal)
  const fingerprint = createHash("sha256").update(bytes).digest("hex").slice(0, 24)
  if (input.expectedFingerprint !== undefined && fingerprint !== input.expectedFingerprint) {
    throw new Error("PDF fingerprint changed since the previous read; restart with inspect to avoid mixing sources")
  }
  const { task, document } = await loadDocument(bytes)
  try {
    if (document.numPages > MAX_DOCUMENT_PAGES) throw new Error(`PDF exceeds ${MAX_DOCUMENT_PAGES} pages`)
    const file = { fingerprint, pageCount: document.numPages, bytes: bytes.byteLength }
    if (input.action === "render") {
      const start = integer(input.page, 1, document.numPages, "page")
      const end = Math.min(input.endPage ?? start, document.numPages)
      const images: RenderedPage[] = []
      let total = 0
      for (let page = start; page <= end; page++) {
        const image = await renderPage(document, page, fingerprint, input, options.signal)
        total += image.bytes
        if (total > MAX_RENDER_TOTAL_BYTES) {
          throw new Error("rendered page batch exceeds transport budget; render one page or use JPEG")
        }
        images.push(image)
      }
      assertNotAborted(options.signal)
      return {
        action: "render",
        file,
        truncated: false,
        result: {
          pages: images.map(({ data, ...metadata }) => metadata),
          visualOnly: true,
          guidance:
            "Images are available in the tool's image attachments. Inspect them visually; no OCR or text recognition was performed.",
        },
        media: images,
      }
    }
    if (input.action === "inspect") {
      const [metadata, labels] = await Promise.all([
        document.getMetadata().catch(() => null),
        document.getPageLabels().catch(() => null),
      ])
      assertNotAborted(options.signal)
      const data = metadata?.info as Record<string, unknown> | undefined
      return {
        action: input.action,
        file,
        truncated: false,
        result: {
          title: stringLimit(data?.Title),
          author: stringLimit(data?.Author),
          subject: stringLimit(data?.Subject),
          creator: stringLimit(data?.Creator),
          producer: stringLimit(data?.Producer),
          pageLabels: Array.isArray(labels) ? labels.slice(0, 50) : null,
          pageLabelsTruncated: Array.isArray(labels) && labels.length > 50,
          guidance:
            "PDF text order is heuristic. For tables, math, diagrams or image-only pages, inspect rendered pages before making exact claims.",
        },
      }
    }
    if (input.action === "outline") {
      const outline = await document.getOutline()
      const offset = input.offset ?? 0
      const limit = input.limit ?? 80
      const entries: Array<{
        depth: number
        title: string
        page?: number
        destination?: string
        unresolvedDestination?: boolean
      }> = []
      let visited = 0
      let limitReached = false
      let depthLimited = false
      const walk = async (items: any[], depth: number): Promise<void> => {
        for (const item of items) {
          if (limitReached) return
          assertNotAborted(options.signal)
          const include = visited >= offset
          if (include && entries.length >= limit) {
            limitReached = true
            return
          }
          visited++
          let resolvedPage: number | undefined
          if (include && item.dest) {
            try {
              const dest = typeof item.dest === "string" ? await document.getDestination(item.dest) : item.dest
              if (Array.isArray(dest) && dest[0] != null) {
                const ref = dest[0]
                const index =
                  typeof ref === "number"
                    ? ref
                    : await document.getPageIndex(ref as Parameters<typeof document.getPageIndex>[0])
                if (Number.isSafeInteger(index) && index >= 0 && index < document.numPages) resolvedPage = index + 1
              }
            } catch {
              // Broken PDF outlines remain inspectable as titles; a bad
              // destination is not silently invented as a page number.
            }
          }
          if (include)
            entries.push({
              depth,
              title: stringLimit(item.title, 240),
              ...(typeof item.dest === "string" ? { destination: item.dest } : {}),
              ...(resolvedPage ? { page: resolvedPage } : item.dest ? { unresolvedDestination: true } : {}),
            })
          if (Array.isArray(item.items) && item.items.length) {
            if (depth < 12) await walk(item.items, depth + 1)
            else depthLimited = true
          }
        }
      }
      await walk(outline ?? [], 0)
      assertNotAborted(options.signal)
      return {
        action: input.action,
        file,
        truncated: limitReached || depthLimited,
        ...(limitReached ? { continuation: { offset: offset + entries.length } } : {}),
        result: { entries, hasOutline: Boolean(outline?.length), offset, depthLimited },
      }
    }
    if (input.action === "read") {
      const pageStart = integer(input.page, 1, document.numPages, "page")
      const pageEnd = Math.min(input.endPage ?? pageStart, document.numPages)
      let remaining = input.limit ?? 12_000
      let offset = input.offset ?? 0
      const pages: Array<Record<string, unknown>> = []
      let continuation: Record<string, number> | undefined
      for (let page = pageStart; page <= pageEnd; page++) {
        const result = await extractPage(document, page, options.signal)
        const text = result.text
        if (offset > text.length) throw new Error("offset exceeds extracted page text; restart from offset=0")
        const begin = offset
        const end = Math.min(text.length, begin + remaining)
        pages.push({
          page,
          text: text.slice(begin, end),
          startOffset: begin,
          endOffset: end,
          totalExtractedChars: text.length,
          noExtractableText: result.noExtractableText,
          renderRecommended: result.renderRecommended,
          possibleOCR: result.possibleOCR,
          textOverflow: result.textOverflow,
          widthPt: result.widthPt,
          heightPt: result.heightPt,
          citation: `${fingerprint}:p${page}`,
        })
        remaining -= end - begin
        if (end < text.length) {
          continuation = { page, offset: end }
          break
        }
        offset = 0
        if (remaining === 0 && page < pageEnd) {
          continuation = { page: page + 1, offset: 0 }
          break
        }
      }
      assertNotAborted(options.signal)
      return {
        action: input.action,
        file,
        truncated: Boolean(continuation) || pages.some((p) => p.textOverflow),
        ...(continuation ? { continuation } : {}),
        result: { pages },
      }
    }
    const start = integer(input.page ?? 1, 1, document.numPages, "page")
    const stop = Math.min(document.numPages, input.endPage ?? document.numPages, start + MAX_SEARCH_PAGES - 1)
    if (stop < start) throw new Error("endPage must not precede page")
    const queries = input.queries!
    const maxHits = input.maxHits ?? 30
    const hits: Array<{ page: number; query: string; offset: number; excerpt: string; citation: string }> = []
    let pagesWithoutExtractableText = 0
    let truncated = false
    let continuation: Record<string, number> | undefined
    let through = start - 1
    for (let page = start; page <= stop; page++) {
      assertNotAborted(options.signal)
      through = page
      const data = await extractPage(document, page, options.signal)
      if (data.noExtractableText) pagesWithoutExtractableText++
      let ordinal = 0
      for (let i = 0; i < queries.length; i++) {
        const needle = queries[i]!
        for (const index of literalMatches(data.text, needle, input.caseSensitive === true)) {
          ordinal++
          if (page !== start || ordinal > (input.skipHits ?? 0)) {
            hits.push({
              page,
              query: queries[i]!,
              offset: index,
              excerpt: data.text.slice(
                Math.max(0, index - 95),
                Math.min(data.text.length, index + needle.length + 110),
              ),
              citation: `${fingerprint}:p${page}`,
            })
          }
          if (hits.length >= maxHits) {
            // Resume on the SAME page, skipping only the exact hits emitted
            // previously. Advancing to page+1 loses matches after the cap.
            continuation = { page, skipHits: ordinal }
            truncated = true
            break
          }
        }
        if (continuation) break
      }
      if (page === start && (input.skipHits ?? 0) > ordinal) {
        throw new Error("Search continuation is stale: skipHits exceeds matches on the starting page")
      }
      if (continuation) break
    }
    if (!continuation && stop < (input.endPage ?? document.numPages)) {
      truncated = true
      continuation = { page: stop + 1, skipHits: 0 }
    }
    assertNotAborted(options.signal)
    return {
      action: input.action,
      file,
      truncated,
      ...(continuation ? { continuation } : {}),
      result: {
        hits,
        scannedPages: { from: start, through },
        pagesWithoutExtractableText,
        queries,
        caseSensitive: input.caseSensitive ?? false,
      },
    }
  } finally {
    await task.destroy()
  }
}
