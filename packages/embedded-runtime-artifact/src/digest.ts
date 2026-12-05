import { createHash } from "node:crypto"

export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export interface CanonicalContentEntry {
  path: string
  sizeBytes: number
  sha256: string
}

/**
 * Canonical `contentSha256` digest over the declared file list.
 *
 * The encoding is fixed here so an independent verifier never has to guess it:
 * entries are sorted ascending by the UTF-8 byte sequence of `path` (byte order,
 * never locale collation), then for each entry the UTF-8 bytes
 * `path + NUL + sha256 + NUL + sizeBytes + LF` are appended, and the result is
 * hashed with SHA-256.
 *
 * A NUL separator is used because it cannot occur in a validated
 * artifact-relative path, so the concatenation is unambiguously decodable and no
 * two distinct file lists can produce the same pre-image.
 *
 * This covers the manifest's `files` list only. The entrypoint digest is
 * cross-checked against `files[entrypoint].sha256` separately, so a manifest
 * cannot claim one entrypoint digest while hashing a different tree.
 */
export function canonicalContentDigest(entries: readonly CanonicalContentEntry[]): string {
  const sorted = [...entries].sort((left, right) =>
    Buffer.compare(Buffer.from(left.path, "utf8"), Buffer.from(right.path, "utf8")),
  )
  const hash = createHash("sha256")
  for (const entry of sorted) {
    hash.update(`${entry.path}\0${entry.sha256}\0${entry.sizeBytes}\n`, "utf8")
  }
  return hash.digest("hex")
}
