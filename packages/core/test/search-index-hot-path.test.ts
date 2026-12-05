import { describe, expect, test } from "bun:test"
import { ancestorPaths, lineCountWithoutSplit } from "@opencode-ai/core/search/index-hot-path"

const legacyAncestors = (entryPath: string) => {
  const parts = entryPath.split("/")
  return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join("/"))
}

describe("search index hot-path equivalence", () => {
  test("ancestor scan preserves exact historical paths, including unusual separators", () => {
    const fixed = [
      "", "/", "//", "////", "a", "a/", "a/b", "a/b/", "a//b",
      "/a/b", "//a//b/", "src/components/buttons/icon.ts",
      "src/π/fixtures/🎯.ts", "C:/folder/file.ts", "a\\b\\c.ts",
    ]
    for (const p of fixed) expect(ancestorPaths(p)).toEqual(legacyAncestors(p))
    let seed = 0x5a3c0f19
    const random = () => ((seed ^= seed << 13, seed ^= seed >>> 17, seed ^= seed << 5) >>> 0)
    const segments = ["", "a", "src", "nested", "π", "😃", "000", "very-long-component"]
    for (let i = 0; i < 3_000; i++) {
      const depth = random() % 24
      const item = Array.from({ length: depth }, () => segments[random() % segments.length]!).join("/")
      expect(ancestorPaths(item)).toEqual(legacyAncestors(item))
    }
  })

  test("line counter matches split including empty, trailing newline, CRLF, and Unicode", () => {
    const samples = [
      "", "one", "\n", "\n\n", "one\n", "one\r\ntwo\r\n",
      "\r", "\r\r", "😃\n🙂\n", "a\0b\n\0", "🔖".repeat(15_000),
      ("x".repeat(50) + "\n").repeat(20_000),
    ]
    for (const text of samples) expect(lineCountWithoutSplit(text)).toBe(text.split("\n").length)
    let seed = 3
    for (let i = 0; i < 250; i++) {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0
      const step = seed % 11
      const value = ("alpha\r\nbeta\n🙂\r\n".repeat(step)).slice(0, 3 + step * 11)
      expect(lineCountWithoutSplit(value)).toBe(value.split("\n").length)
    }
  })
})
