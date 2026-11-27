/** A one-page raster-only PDF, deliberately with no selectable text layer.
 * Its blue/right and red/left image halves provide a pixel-level render test. */
import { deflateSync } from "node:zlib"

export function makeRasterOnlyPdf(): Buffer {
  const rgb = Buffer.alloc(16 * 16 * 3)
  for (let y = 0; y < 16; y++)
    for (let x = 0; x < 16; x++) {
      const i = (y * 16 + x) * 3
      if (x < 8) rgb[i] = 255
      else rgb[i + 2] = 255
    }
  const image = deflateSync(rgb)
  const content = Buffer.from("q 200 0 0 200 80 520 cm /Im0 Do Q")
  const objects: Buffer[] = [
    Buffer.from("<< /Type /Catalog /Pages 2 0 R >>"),
    Buffer.from("<< /Type /Pages /Count 1 /Kids [3 0 R] >>"),
    Buffer.from(
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>",
    ),
    Buffer.concat([Buffer.from(`<< /Length ${content.byteLength} >>\nstream\n`), content, Buffer.from("\nendstream")]),
    Buffer.concat([
      Buffer.from(
        `<< /Type /XObject /Subtype /Image /Width 16 /Height 16 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${image.byteLength} >>\nstream\n`,
      ),
      image,
      Buffer.from("\nendstream"),
    ]),
  ]
  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n")]
  const offsets = [0]
  let total = chunks[0]!.byteLength
  for (let i = 0; i < objects.length; i++) {
    offsets.push(total)
    const object = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), objects[i]!, Buffer.from("\nendobj\n")])
    chunks.push(object)
    total += object.byteLength
  }
  const xref = total
  const xrefParts = ["xref", `0 ${objects.length + 1}`, "0000000000 65535 f "]
  for (const offset of offsets.slice(1)) xrefParts.push(`${String(offset).padStart(10, "0")} 00000 n `)
  chunks.push(
    Buffer.from(
      `${xrefParts.join("\n")}\ntrailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`,
    ),
  )
  return Buffer.concat(chunks)
}
