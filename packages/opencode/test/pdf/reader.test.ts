import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execute, literalMatches, textFromItems, validate } from "@/pdf/reader"
import { makePdfFixture } from "./fixture"
import { makeRasterOnlyPdf } from "./raster-fixture"
import { loadImage, createCanvas } from "@napi-rs/canvas"

const folder = mkdtempSync(join(tmpdir(), "openfork-pdf-read-"))
const pdfPath = join(folder, "manual.pdf")
const bogus = join(folder, "not-a-pdf.pdf")

beforeAll(() => {
  writeFileSync(pdfPath, makePdfFixture())
  writeFileSync(bogus, "not a PDF\n")
})
afterAll(() => rmSync(folder, { force: true, recursive: true }))

describe("PDF readonly owner (real PDF.js)", () => {
  test("preserves glyph-run word joins, explicit spaces, and page line boundaries", () => {
    expect(
      textFromItems([{ str: "Cry" }, { str: "stal" }, { str: " " }, { str: "form", hasEOL: true }, { str: "next" }])
        .text,
    ).toBe("Crystal form\nnext")
  })
  test("literal matching preserves offsets with Unicode casefold expansions and regex punctuation", () => {
    const sample = "İ alpha [A].? ALPHA"
    expect([...literalMatches(sample, "alpha")]).toEqual([sample.indexOf("alpha"), sample.indexOf("ALPHA")])
    expect([...literalMatches(sample, "[A].?")]).toEqual([sample.indexOf("[A].?")])
    expect([...literalMatches(sample, "ALPHA", true)]).toEqual([sample.indexOf("ALPHA")])
  })

  test("inspects exact page count, fingerprint and leaves original bytes untouched", async () => {
    const before = createHash("sha256").update(readFileSync(pdfPath)).digest("hex")
    const result = await execute({ action: "inspect", path: pdfPath })
    expect(result.file.pageCount).toBe(2)
    expect(result.file.fingerprint).toBe(before.slice(0, 24))
    expect(result.truncated).toBe(false)
    expect(createHash("sha256").update(readFileSync(pdfPath)).digest("hex")).toBe(before)
  })

  test("extracts real text and reports image-only pages without pretending OCR", async () => {
    const result = await execute({ action: "read", path: pdfPath, page: 1, endPage: 2 })
    const pages = (
      result.result as {
        pages: Array<{ text: string; noExtractableText: boolean; possibleOCR: boolean; citation: string }>
      }
    ).pages
    expect(pages).toHaveLength(2)
    expect(pages[0]!.text).toContain("Crystalline morphology")
    expect(pages[0]!.citation).toBe(result.file.fingerprint + ":p1")
    expect(pages[1]!.noExtractableText).toBe(true)
    expect(pages[1]!.possibleOCR).toBe(true)
  })

  test("renders actual PDF pages as bounded PNGs without changing source bytes", async () => {
    const original = createHash("sha256").update(readFileSync(pdfPath)).digest("hex")
    const result = await execute({ action: "render", path: pdfPath, page: 1, endPage: 2 })
    expect(result.media).toHaveLength(2)
    expect(JSON.stringify(result.result)).not.toContain("iVBOR")
    expect(result.media![0]).toMatchObject({
      width: 918,
      height: 1188,
      mimeType: "image/png",
      citation: `${original.slice(0, 24)}:p1`,
    })
    expect(Buffer.from(result.media![0]!.data, "base64").subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a")
    const pixels = await loadImage(Buffer.from(result.media![0]!.data, "base64"))
    const canvas = createCanvas(pixels.width, pixels.height)
    const context = canvas.getContext("2d")
    context.drawImage(pixels, 0, 0)
    const textArea = context.getImageData(95, 100, 600, 70).data
    let darkPixels = 0
    for (let i = 0; i < textArea.length; i += 4) {
      if (textArea[i]! < 160 && textArea[i + 1]! < 160 && textArea[i + 2]! < 160) darkPixels++
    }
    expect(darkPixels).toBeGreaterThan(15) // Standard fonts must render actual visible glyphs.
    expect(result.media![1]!.page).toBe(2)
    expect(createHash("sha256").update(readFileSync(pdfPath)).digest("hex")).toBe(original)
  })

  test("renders cropped PDF regions and JPEG and enforces image limits", async () => {
    const jpeg = await execute({ action: "render", path: pdfPath, page: 1, format: "jpeg", quality: 75 })
    expect(Buffer.from(jpeg.media![0]!.data, "base64").subarray(0, 2).toString("hex")).toBe("ffd8")
    const clipped = await execute({
      action: "render",
      path: pdfPath,
      page: 1,
      scale: 2,
      region: { x: 60, y: 65, width: 250, height: 90 },
    })
    expect(clipped.media![0]).toMatchObject({ width: 500, height: 180, scale: 2 })
    await expect(execute({ action: "render", path: pdfPath, page: 1, scale: 3 })).rejects.toThrow("pixel budget")
    await expect(
      execute({ action: "render", path: pdfPath, page: 1, region: { x: 610, y: 10, width: 40, height: 40 } }),
    ).rejects.toThrow("page bounds")
    expect(() => validate({ action: "render", path: pdfPath, page: 1, endPage: 4 })).toThrow("two pages")
    expect(() => validate({ action: "render", path: pdfPath, page: 1, format: "png", quality: 80 })).toThrow("quality")
    expect(() => validate({ action: "read", path: pdfPath, page: 1, scale: 1.5 })).toThrow("render")
  })

  test("renders a true raster-only PDF for a vision model without doing OCR", async () => {
    const file = join(folder, "raster-only.pdf")
    writeFileSync(file, makeRasterOnlyPdf())
    const read = await execute({ action: "read", path: file, page: 1 })
    expect(
      (read.result as { pages: Array<{ noExtractableText: boolean; renderRecommended: boolean }> }).pages[0],
    ).toMatchObject({ noExtractableText: true, renderRecommended: true })
    const rendered = await execute({ action: "render", path: file, page: 1, scale: 1, format: "png" })
    const image = await loadImage(Buffer.from(rendered.media![0]!.data, "base64"))
    const canvas = createCanvas(612, 792)
    const context = canvas.getContext("2d")
    context.drawImage(image, 0, 0)
    const red = context.getImageData(125, 180, 1, 1).data
    const blue = context.getImageData(235, 180, 1, 1).data
    expect(red[0]).toBeGreaterThan(240)
    expect(red[2]).toBeLessThan(20)
    expect(blue[2]).toBeGreaterThan(240)
    expect(blue[0]).toBeLessThan(20)
    const crop = await execute({
      action: "render",
      path: file,
      page: 1,
      scale: 2,
      region: { x: 190, y: 110, width: 75, height: 100 },
    })
    const croppedImage = await loadImage(Buffer.from(crop.media![0]!.data, "base64"))
    const croppedCanvas = createCanvas(croppedImage.width, croppedImage.height)
    const croppedContext = croppedCanvas.getContext("2d")
    croppedContext.drawImage(croppedImage, 0, 0)
    const croppedBlue = croppedContext.getImageData(80, 80, 1, 1).data
    expect(croppedBlue[2]).toBeGreaterThan(240)
    expect(croppedBlue[0]).toBeLessThan(20)
    expect(JSON.stringify(rendered.result)).not.toContain(rendered.media![0]!.data)
  })

  test("resolves real PDF bookmarks to 1-based page numbers", async () => {
    const result = await execute({ action: "outline", path: pdfPath })
    expect((result.result as { entries: Array<{ title: string; page: number }> }).entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ title: "Introduction", page: 1 }),
        expect.objectContaining({ title: "Empty page", page: 2 }),
      ]),
    )
  })

  test("pages outline by bookmark index without dropping entries", async () => {
    const first = await execute({ action: "outline", path: pdfPath, limit: 1 })
    expect((first.result as { entries: Array<{ title: string }> }).entries).toHaveLength(1)
    expect(first.truncated).toBe(true)
    expect(first.continuation).toEqual({ offset: 1 })
    const second = await execute({
      action: "outline",
      path: pdfPath,
      offset: first.continuation!.offset,
      limit: 1,
      expectedFingerprint: first.file.fingerprint,
    })
    expect((second.result as { entries: Array<{ title: string }> }).entries).toEqual([
      expect.objectContaining({ title: "Empty page" }),
    ])
    expect(second.truncated).toBe(false)
  })

  test("searches literal multi-term phrases with one-based page citations", async () => {
    const result = await execute({ action: "search", path: pdfPath, queries: ["morphology", "measurements"] })
    const hits = (result.result as { hits: Array<{ page: number; excerpt: string }> }).hits
    expect(hits).toHaveLength(2)
    expect(hits.map((h) => h.page)).toEqual([1, 1])
    expect(hits[0]!.excerpt).toContain("morphology")
  })

  test("search limit resumes on the same page without dropping, duplicating or capping matches", async () => {
    const frequent = join(folder, "frequent.pdf")
    writeFileSync(frequent, makePdfFixture("alpha ".repeat(40)))
    const found: Array<{ offset: number; page: number }> = []
    let page = 1
    let skipHits = 0
    for (let i = 0; i < 12; i++) {
      const next = await execute({
        action: "search",
        path: frequent,
        page,
        skipHits,
        queries: ["alpha"],
        maxHits: 5,
      })
      const hits = (next.result as { hits: Array<{ page: number; offset: number }> }).hits
      found.push(...hits)
      if (!next.continuation) break
      page = next.continuation.page!
      skipHits = next.continuation.skipHits ?? 0
    }
    expect(found).toHaveLength(40)
    expect(found.every((x) => x.page === 1)).toBe(true)
    expect(new Set(found.map((x) => x.offset)).size).toBe(40)
    expect(found.map((x) => x.offset)).toEqual([...found.map((x) => x.offset)].sort((a, b) => a - b))
  })

  test("document fingerprint locks read/search continuations to the same source bytes", async () => {
    const reference = await execute({ action: "inspect", path: pdfPath })
    const read = await execute({
      action: "read",
      path: pdfPath,
      page: 1,
      expectedFingerprint: reference.file.fingerprint,
    })
    expect(read.file.fingerprint).toBe(reference.file.fingerprint)
    await expect(
      execute({ action: "search", path: pdfPath, queries: ["morphology"], expectedFingerprint: "a".repeat(24) }),
    ).rejects.toThrow("fingerprint changed")
    expect(() => validate({ action: "inspect", path: pdfPath, expectedFingerprint: "g".repeat(24) })).toThrow(
      "expectedFingerprint",
    )
  })

  test("rejects malformed continuation coordinates instead of skipping unseen material", async () => {
    await expect(
      execute({ action: "search", path: pdfPath, queries: ["morphology"], page: 1, skipHits: 500 }),
    ).rejects.toThrow("continuation is stale")
    await expect(execute({ action: "read", path: pdfPath, page: 1, offset: 500 })).rejects.toThrow("offset exceeds")
  })

  test("read offset/limit exposes a resumable continuation, not an invisible truncation", async () => {
    const first = await execute({ action: "read", path: pdfPath, page: 1, limit: 16 })
    expect(first.truncated).toBe(true)
    expect(first.continuation).toEqual({ page: 1, offset: 16 })
    const second = await execute({ action: "read", path: pdfPath, page: 1, offset: 16 })
    expect((second.result as any).pages[0].text).toContain("measurements")
  })

  test("rejects dangerous or ambiguous requests before opening files", () => {
    expect(() => validate({ action: "search", path: bogus })).toThrow("queries")
    expect(() => validate({ action: "read", path: bogus, page: 0 })).toThrow("page")
    expect(() => validate({ action: "read", path: bogus, page: 1, endPage: 5 })).toThrow("four pages")
    expect(() => validate({ action: "search", path: bogus, queries: ["x".repeat(161)] })).toThrow("queries")
    expect(() => validate({ action: "read", path: bogus, page: 1, limit: 18001 })).toThrow("limit")
  })

  test("rejects non-PDF bytes and a pre-aborted operation", async () => {
    await expect(execute({ action: "inspect", path: bogus })).rejects.toThrow("signature")
    const controller = new AbortController()
    controller.abort()
    await expect(execute({ action: "inspect", path: pdfPath }, { signal: controller.signal })).rejects.toThrow(
      "cancelled",
    )
  })
})
