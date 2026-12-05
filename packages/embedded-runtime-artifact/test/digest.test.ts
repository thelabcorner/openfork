import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"

import { canonicalContentDigest, sha256Hex, SHA256_HEX_PATTERN } from "../src/digest"

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"

describe("sha256Hex", () => {
  test("produces a lowercase 64-character hex digest", () => {
    expect(sha256Hex("openfork")).toMatch(SHA256_HEX_PATTERN)
  })

  test("matches the known SHA-256 of the empty input", () => {
    expect(sha256Hex("")).toBe(EMPTY_SHA256)
  })

  test("hashes bytes and strings identically for the same content", () => {
    expect(sha256Hex(Buffer.from("runtime", "utf8"))).toBe(sha256Hex("runtime"))
  })
})

describe("canonicalContentDigest", () => {
  const entries = [
    { path: "sidecar/sidecar.js", sizeBytes: 24, sha256: sha256Hex("a") },
    { path: "server/node.js", sizeBytes: 16, sha256: sha256Hex("b") },
  ]

  /** Independently reconstruct the documented encoding. */
  function referenceDigest(rows: readonly { path: string; sizeBytes: number; sha256: string }[]): string {
    const sorted = [...rows].sort((left, right) =>
      Buffer.compare(Buffer.from(left.path, "utf8"), Buffer.from(right.path, "utf8")),
    )
    const hash = createHash("sha256")
    for (const row of sorted) hash.update(`${row.path}\0${row.sha256}\0${row.sizeBytes}\n`, "utf8")
    return hash.digest("hex")
  }

  test("matches the documented pre-image exactly", () => {
    expect(canonicalContentDigest(entries)).toBe(referenceDigest(entries))
  })

  test("is independent of input order", () => {
    expect(canonicalContentDigest(entries)).toBe(canonicalContentDigest([...entries].reverse()))
  })

  test("sorts by UTF-8 byte order, not locale collation", () => {
    // Uppercase 'Z' (0x5A) precedes lowercase 'a' (0x61) in byte order, while a
    // locale-aware collation would place "a" first. The digest must not depend
    // on the host locale, so the byte-ordered pre-image is the contract.
    const mixed = [
      { path: "a.js", sizeBytes: 1, sha256: sha256Hex("1") },
      { path: "Z.js", sizeBytes: 1, sha256: sha256Hex("2") },
    ]
    const byteOrdered = createHash("sha256")
    byteOrdered.update(`Z.js\0${sha256Hex("2")}\0${1}\n`, "utf8")
    byteOrdered.update(`a.js\0${sha256Hex("1")}\0${1}\n`, "utf8")
    expect(canonicalContentDigest(mixed)).toBe(byteOrdered.digest("hex"))
  })

  test("changes when any individual field changes", () => {
    const base = canonicalContentDigest(entries)
    expect(canonicalContentDigest([{ ...entries[0]!, sizeBytes: 25 }, entries[1]!])).not.toBe(base)
    expect(canonicalContentDigest([{ ...entries[0]!, sha256: sha256Hex("z") }, entries[1]!])).not.toBe(base)
    expect(canonicalContentDigest([{ ...entries[0]!, path: "sidecar/other.js" }, entries[1]!])).not.toBe(base)
  })

  test("distinguishes file lists that differ only in field boundaries", () => {
    // The NUL separator is what makes the pre-image unambiguously decodable, so
    // concatenating one entry must not collide with a differently split list.
    const single = [{ path: "a", sizeBytes: 1, sha256: sha256Hex("b") }]
    const pair = [
      { path: "a", sizeBytes: 1, sha256: sha256Hex("b") },
      { path: "zz", sizeBytes: 2, sha256: sha256Hex("c") },
    ]
    expect(canonicalContentDigest(single)).not.toBe(canonicalContentDigest(pair))
  })

  test("is stable across repeated calls", () => {
    expect(canonicalContentDigest(entries)).toBe(canonicalContentDigest(entries))
  })
})