/** Deterministic two-page PDF for real PDF.js/authority tests.
 * Page 1 has selectable text, page 2 intentionally has no text layer. */
export function makePdfFixture(value = "Crystalline morphology requires precise measurements."): Buffer {
  if (/[()\\]/.test(value)) throw new Error("PDF fixture text cannot contain PDF literal string escape syntax")
  // Keep every text run within the visible page width: PDF.js intentionally
  // drops off-page glyphs. Several positioned lines exercise long-page search.
  const words = value.trim().split(/\s+/)
  const lines: string[] = []
  for (let i = 0; i < words.length; i += 7) lines.push(words.slice(i, i + 7).join(" "))
  const text = `BT /F1 12 Tf 70 720 Td ${lines
    .map((line, i) => `(${line}) Tj${i < lines.length - 1 ? " 0 -18 Td" : ""}`)
    .join(" ")} ET`
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R /Outlines 8 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`,
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 6 0 R >>",
    "<< /Length 0 >>\nstream\n\nendstream",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Outlines /First 9 0 R /Last 10 0 R /Count 2 >>",
    "<< /Title (Introduction) /Parent 8 0 R /Next 10 0 R /Dest [3 0 R /Fit] >>",
    "<< /Title (Empty page) /Parent 8 0 R /Prev 9 0 R /Dest [5 0 R /Fit] >>",
  ]
  let output = "%PDF-1.4\n"
  const offsets = [0]
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(output))
    output += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`
  }
  const startxref = Buffer.byteLength(output)
  output += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const n of offsets.slice(1)) output += `${String(n).padStart(10, "0")} 00000 n \n`
  output += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${startxref}\n%%EOF\n`
  return Buffer.from(output)
}
