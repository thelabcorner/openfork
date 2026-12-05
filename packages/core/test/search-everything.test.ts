import { describe, expect, test } from "bun:test"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Effect } from "effect"
import {
  certifyCandidateTopK,
  compareShadow,
  normalizeCandidate,
  resetShadowSchedulerForTests,
  setShadowExecutorForTests,
  searchCandidatePage,
  searchCandidates,
  searchCandidatesExhaustive,
} from "../src/search/everything"
import { basenameContainsQuerySubsequence, omittedSingleTokenScoreUpperBound, searchFileMentionsFast } from "../src/search/mention-fast"
import type { Matcher } from "../src/search/matcher"
import { MAX_MENTION_RECENCY_BOOST } from "../src/search/mention-ranking"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")

/** Drive the pure certificate directly - no live Everything index required. */
function certify(input: {
  query: string
  pageScores: readonly number[]
  pageLimit: number
  basenameSubsequenceComplete?: boolean
  discardedPaths?: readonly string[]
  corpus?: readonly Matcher.PathEntry[]
}) {
  return certifyCandidateTopK({
    query: input.query,
    pageScores: input.pageScores,
    pageLimit: input.pageLimit,
    basenameSubsequenceComplete: input.basenameSubsequenceComplete ?? true,
    discardedPaths: input.discardedPaths ?? [],
    corpus: input.corpus,
    root: ROOT,
  })
}

describe("Everything candidate provider", () => {
  test("never returns absolute or escaped candidates", async () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")
    const rows = await Effect.runPromise(searchCandidates({ root, query: "src", count: 200 }))
    for (const row of rows) {
      expect(path.isAbsolute(row.path)).toBe(false)
      expect(row.path.startsWith("../")).toBe(false)
      expect(row.path.split("/").some((segment) => segment.startsWith("."))).toBe(false)
    }
  })

  test("shadow comparison reports top-k coverage and preserves native order without a live index", async () => {
    const root = ROOT
    const corpus = [
      { path: "src/filesystem/search.ts", isDir: false },
      { path: "src/search/mention-fast.ts", isDir: false },
    ]
    const input = { query: "search", limit: 2, offset: 0 }
    const native = searchFileMentionsFast(corpus, input)
    // The original test required an installed Everything index and failed
    // with nativeTopK: undefined when transport was unavailable. Drive the
    // real shadow rerank+proof with the existing offline test-only executor.
    // Reverse provider order to prove the native corpus owns tie-break order.
    resetShadowSchedulerForTests()
    setShadowExecutorForTests(async () => ({
      status: "measured",
      paths: [...corpus].reverse(),
      discardedPaths: [],
      basenameSubsequenceComplete: true,
      complete: true,
      requiredCount: corpus.length,
      exhaustible: true,
    }))
    try {
      const result = await Effect.runPromise(
        compareShadow({
          root,
          query: input.query,
          count: 200,
          native: native.results,
          corpus,
          limit: input.limit,
          offset: input.offset,
        }),
      )
      expect(result.measured).toBe(true)
      expect(result.nativeTopK).toBe(2)
      expect(result.coveredTopK).toBe(2)
      expect(result.recall).toBe(1)
      expect(result.missing).toEqual([])
      expect(result.orderedExact).toBe(true)
      if (result.provenTopK) expect(result.orderedExact).toBe(true)
    } finally {
      setShadowExecutorForTests(undefined)
      resetShadowSchedulerForTests()
    }
  })

  test("concurrent provider calls expose busy/unavailable state instead of cross-wiring", async () => {
    if (process.platform !== "win32") return
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")
    const [left, right] = await Promise.all([
      Effect.runPromise(searchCandidatePage({ root, query: "search", count: 50 })),
      Effect.runPromise(searchCandidatePage({ root, query: "session", count: 50 })),
    ])
    expect(["measured", "busy", "unavailable"]).toContain(left.status)
    expect(["measured", "busy", "unavailable"]).toContain(right.status)
    for (const result of [left, right]) {
      for (const entry of result.paths) {
        expect(path.isAbsolute(entry.path)).toBe(false)
        expect(entry.path.startsWith("../")).toBe(false)
      }
    }
  })

  test("detailed and exhaustive APIs distinguish a true empty result from provider failure", async () => {
    if (process.platform !== "win32") return
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")
    const query = "zzqvopenforknomatch47291zzqv"
    const page = await Effect.runPromise(searchCandidatePage({ root, query, count: 8 }))
    if (page.status === "measured") {
      expect(page.paths).toEqual([])
      expect(page.complete).toBe(true)
      expect(page.requiredCount).toBe(0)
      expect(page.exhaustible).toBe(true)
    } else if (page.status === "unavailable") {
      expect(["unsupported", "database-loading", "transport", "protocol"]).toContain(page.reason)
    } else {
      expect(page.status).toBe("busy")
    }

    const exhaustive = await Effect.runPromise(searchCandidatesExhaustive({ root, query, initialCount: 1 }))
    if (exhaustive.status === "measured") {
      expect(exhaustive.paths).toEqual([])
      expect(exhaustive.complete).toBe(true)
      expect(exhaustive.requiredCount).toBe(0)
    }
  })

  test("shadow scheduler discards stale generations and preserves the latest request", async () => {
    if (process.platform !== "win32") return
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")
    const native = [
      { kind: "file" as const, path: "src/filesystem/search.ts", type: "file" as const, score: 100, positions: [], baseOffset: 15 },
    ]
    const [first, middle, latest] = await Promise.all([
      Effect.runPromise(compareShadow({ root, query: "search", count: 512, native })),
      Effect.runPromise(compareShadow({ root, query: "session", count: 512, native })),
      Effect.runPromise(compareShadow({ root, query: "project explorer", count: 512, native })),
    ])
    expect(first.measured).toBe(false)
    expect(first.skippedReason).toBe("stale")
    expect(middle.measured).toBe(false)
    expect(middle.skippedReason).toBe("stale")
    expect(latest.skippedReason).not.toBe("stale")
  })

  test("normalization rejects relative and out-of-root paths", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")
    const inside = normalizeCandidate(root, { fullPath: path.join(root, "src", "search", "everything.ts"), isDir: false })
    const outside = normalizeCandidate(root, { fullPath: path.resolve(root, "..", "outside.ts"), isDir: false })
    const relative = normalizeCandidate(root, { fullPath: "src/search/everything.ts", isDir: false })
    expect(inside?.path).toBe("src/search/everything.ts")
    expect(outside).toBeUndefined()
    expect(relative).toBeUndefined()
  })
})

describe("top-K certificate refuses to certify", () => {
  // 1. FLOOR EQUALITY IS UNPROVEN. This is not theoretical: the equality is
  //    reachable by an ordinary path the scorer ranks above its own bound.
  test("a floor exactly equal to the bound is UNPROVEN, never a pass", () => {
    const query = "ab"
    const ceiling = omittedSingleTokenScoreUpperBound(query, "path-substring+basename-subsequence")!
    const adversarial = searchFileMentionsFast([{ path: "aB/x.ts", isDir: false }], { query, limit: 1, offset: 0 })
    const score = adversarial.results[0]!.score
    // Pin the premise: equality is genuinely reachable.
    expect(score).toBe(ceiling)
    const equal = certify({ query, pageScores: [score], pageLimit: 1 })
    expect(equal.omittedScoreUpperBound).toBe(ceiling)
    expect(equal.proofFloor).toBe(ceiling)
    expect(equal.provenTopK).toBe(false)
    // The strict margin is derived from the same ranking table as the
    // native visible recency prior; ties at that margin remain unproven.
    expect(certify({ query, pageScores: [ceiling + 1], pageLimit: 1 }).provenTopK).toBe(false)
    expect(certify({ query, pageScores: [ceiling + MAX_MENTION_RECENCY_BOOST], pageLimit: 1 }).provenTopK).toBe(false)
    expect(certify({ query, pageScores: [ceiling + MAX_MENTION_RECENCY_BOOST + 1], pageLimit: 1 }).provenTopK).toBe(true)
    expect(certify({ query, pageScores: [ceiling - 1], pageLimit: 1 }).provenTopK).toBe(false)
  })

  // 2. OMITTED CANDIDATES. The regression this closes: a row the provider
  //    enumerated but candidate filtering discarded is an UNBOUNDED member of
  //    the omitted set. Before the gate it could outrank the floor and the
  //    certificate still passed.
  test("discarded rows without same-generation corpus provenance refuse certification", () => {
    const query = "ab"
    const ceiling = omittedSingleTokenScoreUpperBound(query, "path-substring+basename-subsequence")!
    const floor = ceiling + 40
    // A row dropped by normalization is enumerated-but-unscored. Without
    // authoritative same-generation membership there is no way to prove
    // whether it could outrank the page, regardless of its basename.
    const highScoring = searchFileMentionsFast([{ path: "x/ab.ts", isDir: false }], { query, limit: 1, offset: 0 })
    expect(highScoring.results[0]!.score).toBeGreaterThan(floor)
    expect(normalizeCandidate(ROOT, { fullPath: path.join(ROOT, ".openfork", "ab.ts"), isDir: false })).toBeUndefined()

    expect(certify({ query, pageScores: [floor], pageLimit: 1 }).provenTopK).toBe(true)
    const blocked = certify({
      query,
      pageScores: [floor],
      pageLimit: 1,
      discardedPaths: [path.join(ROOT, ".openfork", "ab.ts")],
    })
    expect(blocked.discardedCoverageSafe).toBe(false)
    expect(blocked.provenTopK).toBe(false)
  })

  test("out-of-corpus discarded rows do not veto the same-generation certificate", () => {
    const query = "ab"
    const ceiling = omittedSingleTokenScoreUpperBound(query, "path-substring+basename-subsequence")!
    const floor = ceiling + 40
    // A same-generation snapshot proves these are outside the native
    // corpus; their basename shapes are irrelevant. This keeps the
    // accelerator usable without treating an ignored-but-tracked row
    // as a harmless omission.
    const result = certify({
      query,
      pageScores: [floor],
      pageLimit: 1,
      discardedPaths: [
        path.join(ROOT, "node_modules", "pkg", "readme.md"),
        path.join(ROOT, ".openfork", "state.json"),
        path.join(ROOT, "dist", "chunk.js"),
        path.join(ROOT, "zz.ts"),
      ],
      corpus: [{ path: "src/ab.ts", isDir: false }],
    })
    expect(result.discardedCoverageSafe).toBe(true)
    expect(result.provenTopK).toBe(true)
  })

  test("one in-corpus unscored row among out-of-corpus discards still vetoes", () => {
    const query = "ab"
    const ceiling = omittedSingleTokenScoreUpperBound(query, "path-substring+basename-subsequence")!
    const result = certify({
      query,
      pageScores: [ceiling + 40],
      pageLimit: 1,
      discardedPaths: [path.join(ROOT, "a", "zz.ts"), path.join(ROOT, "src", "a-b.ts")],
      corpus: [{ path: "src/a-b.ts", isDir: false }],
    })
    expect(result.discardedCoverageSafe).toBe(false)
    expect(result.provenTopK).toBe(false)
  })

  test("a tracked ignored path cannot evade the membership veto", () => {
    const query = "ab"
    const ceiling = omittedSingleTokenScoreUpperBound(query, "path-substring+basename-subsequence")!
    const discarded = path.join(ROOT, ".openfork", "zz.ts")
    const floor = ceiling + MAX_MENTION_RECENCY_BOOST + 20
    const inCorpus = certify({
      query, pageScores: [floor], pageLimit: 1,
      discardedPaths: [discarded], corpus: [{ path: ".openfork/zz.ts", isDir: false }],
    })
    const outOfCorpus = certify({
      query, pageScores: [floor], pageLimit: 1,
      discardedPaths: [discarded], corpus: [{ path: "src/unrelated.ts", isDir: false }],
    })
    expect(inCorpus.discardedCoverageSafe).toBe(false)
    expect(inCorpus.provenTopK).toBe(false)
    expect(outOfCorpus.discardedCoverageSafe).toBe(true)
    expect(outOfCorpus.provenTopK).toBe(true)
  })

  test("invalid relative discard and absent root fail closed, even with a dominant floor", () => {
    const corpus = [{ path: "src/a-b.ts", isDir: false }]
    const floor = 10_000
    expect(certify({
      query: "ab", pageScores: [floor], pageLimit: 1,
      discardedPaths: ["src/a-b.ts"], corpus,
    }).discardedCoverageSafe).toBe(false)
    expect(certifyCandidateTopK({
      query: "ab", pageScores: [floor], pageLimit: 1,
      basenameSubsequenceComplete: true, discardedPaths: [path.join(ROOT, "src", "a-b.ts")],
      corpus,
    }).provenTopK).toBe(false)
  })

  test("outside-root discards cannot veto files belonging to another project", () => {
    const query = "ab"
    const floor = 10_000
    const outside = path.resolve(ROOT, "..", "unrelated-project", "a-b.ts")
    const proof = certify({
      query, pageScores: [floor], pageLimit: 1,
      discardedPaths: [outside],
      corpus: [{ path: "src/a-b.ts", isDir: false }],
    })
    expect(proof.discardedCoverageSafe).toBe(true)
    expect(proof.provenTopK).toBe(true)
  })

  // 3. PAGE / LIMIT VARIATION.
  test("a short page never certifies because it has no floor", () => {
    const query = "ab"
    const ceiling = omittedSingleTokenScoreUpperBound(query, "path-substring+basename-subsequence")!
    const short = certify({ query, pageScores: [ceiling + 500, ceiling + 400], pageLimit: 10 })
    expect(short.proofFloor).toBeUndefined()
    expect(short.provenTopK).toBe(false)
    // The floor is the LAST row of the page, never the first.
    const full = certify({ query, pageScores: [ceiling + 900, ceiling + 40], pageLimit: 2 })
    expect(full.proofFloor).toBe(ceiling + 40)
    expect(full.provenTopK).toBe(true)
    // Deep pages are held to the same strict rule at their own floor.
    expect(certify({ query, pageScores: [ceiling + 900, ceiling - 1], pageLimit: 2 }).provenTopK).toBe(false)
  })

  test("the floor tracks the requested page, so offset paging is judged on its own rows", () => {
    const query = "ab"
    const ceiling = omittedSingleTokenScoreUpperBound(query, "path-substring+basename-subsequence")!
    // Simulate page two of three: only the returned page's floor is known.
    const laterPage = certify({ query, pageScores: [ceiling + 30, ceiling + 20], pageLimit: 2 })
    expect(laterPage.proofFloor).toBe(ceiling + 20)
    expect(laterPage.provenTopK).toBe(true)
    expect(certify({ query, pageScores: [ceiling + 30, ceiling], pageLimit: 2 }).provenTopK).toBe(false)
  })

  // 4. INCOMPLETE ENUMERATION.
  test("an incomplete certifying source refuses even with a dominant floor", () => {
    const query = "ab"
    const ceiling = omittedSingleTokenScoreUpperBound(query, "path-substring+basename-subsequence")!
    const result = certify({
      query,
      pageScores: [ceiling + 5000],
      pageLimit: 1,
      basenameSubsequenceComplete: false,
    })
    expect(result.proofFloor).toBe(ceiling + 5000)
    expect(result.provenTopK).toBe(false)
  })

  // 5. PUNCTUATION.
  test("punctuation queries are unprovable rather than mis-scored", () => {
    for (const query of ["a-b", "a_b", "a.b", "ab.", ".ab", "a/b", "a\\b", "a+b", "a&b"]) {
      expect(omittedSingleTokenScoreUpperBound(query, "path-substring+basename-subsequence")).toBeUndefined()
      const result = certify({ query, pageScores: [100_000], pageLimit: 1 })
      expect(result.omittedScoreUpperBound).toBeUndefined()
      expect(result.provenTopK).toBe(false)
    }
  })

  // 6. UNICODE.
  test("non-ASCII queries are unprovable, never silently folded", () => {
    for (const query of ["éab", "abé", "aéb", "日本", "ab日"]) {
      expect(omittedSingleTokenScoreUpperBound(query, "path-substring+basename-subsequence")).toBeUndefined()
      expect(certify({ query, pageScores: [100_000], pageLimit: 1 }).provenTopK).toBe(false)
    }
  })

  // 7. MULTI-TOKEN.
  test("multi-token queries are unprovable, including the historical counterexamples", () => {
    for (const query of ["server session", "proj exp", "filesystem search", "dialog select"]) {
      expect(omittedSingleTokenScoreUpperBound(query, "path-substring+basename-subsequence")).toBeUndefined()
      const result = certify({ query, pageScores: [10_000], pageLimit: 1 })
      expect(result.omittedScoreUpperBound).toBeUndefined()
      expect(result.provenTopK).toBe(false)
    }
  })

  // 8. DIRECTORY MODE. Its score space is disjoint from the token bound, and
  //    the bound is undefined for every directory-mode query, so directory
  //    completion can never be certified.
  test("directory mode is unprovable by construction", () => {
    for (const query of ["src/", "src\\", "ab/", "a\\", "ab//"]) {
      expect(omittedSingleTokenScoreUpperBound(query, "path-substring+basename-subsequence")).toBeUndefined()
      const result = certify({ query, pageScores: [2_000], pageLimit: 1 })
      expect(result.omittedScoreUpperBound).toBeUndefined()
      expect(result.provenTopK).toBe(false)
    }
  })

  // 9. LENGTH SHAPE.
  test("token length outside the 2-8 shape is unprovable", () => {
    for (const query of ["a", "abcdefghi", "a".repeat(64), "a".repeat(200)]) {
      expect(omittedSingleTokenScoreUpperBound(query, "path-substring+basename-subsequence")).toBeUndefined()
      expect(certify({ query, pageScores: [100_000], pageLimit: 1 }).provenTopK).toBe(false)
    }
    expect(omittedSingleTokenScoreUpperBound("abcdefgh", "path-substring+basename-subsequence")).toBe(337)
  })
})

describe("coverage precondition mirrors the scorer", () => {
  test("basename containment is reported for exactly the rows the broad source enumerates", () => {
    // Row the basename-subsequence source enumerates.
    expect(basenameContainsQuerySubsequence("ab", "src/ab.ts")).toBe(true)
    expect(basenameContainsQuerySubsequence("ab", "src/a-b.ts")).toBe(true)
    expect(basenameContainsQuerySubsequence("abc", "x/abc.ts")).toBe(true)
    // Everything's `name:` property is the FILE NAME, not the relative path, so
    // a query satisfied only by directory segments is NOT enumerated even
    // though the scorer matches it. The precondition must agree with the
    // provider's field or the omitted set is miscomputed.
    expect(basenameContainsQuerySubsequence("abc", "x/a/b/c.ts")).toBe(false)
    expect(basenameContainsQuerySubsequence("abc", "a/b/c.ts")).toBe(false)
    // Rows it does not: the basename lacks the subsequence even though the full
    // path matches through the directory portion.
    expect(basenameContainsQuerySubsequence("ab", "ab/x.ts")).toBe(false)
    expect(basenameContainsQuerySubsequence("abc", "aB/c.ts")).toBe(false)
    expect(basenameContainsQuerySubsequence("ab", "src/x.ts")).toBe(false)
  })

  test("the precondition lowercases like the scorer, so casing cannot hide a row", () => {
    // A mixed-case query must be compared against the lowercased path exactly
    // as searchFileMentionsFast does. Comparing raw "aA" against "aa" would
    // wrongly declare a high-scoring basename row uncovered.
    expect(basenameContainsQuerySubsequence("aA", "src/aA.ts")).toBe(true)
    expect(basenameContainsQuerySubsequence("aA", "src/aa.ts")).toBe(true)
    expect(basenameContainsQuerySubsequence("AB", "src/ab.ts")).toBe(true)
    expect(basenameContainsQuerySubsequence("aA", "src/x.ts")).toBe(false)
    // Whitespace-padded input trims exactly like the scorer's raw query.
    expect(basenameContainsQuerySubsequence("  ab  ", "src/ab.ts")).toBe(true)
  })

  test("basename boundaries handle separators, trailing separators and Windows roots", () => {
    expect(basenameContainsQuerySubsequence("ab", "C:\\repo\\src\\ab.ts")).toBe(true)
    expect(basenameContainsQuerySubsequence("ab", "C:\\ab\\x.ts")).toBe(false)
    expect(basenameContainsQuerySubsequence("x", "src/x")).toBe(true)
    expect(basenameContainsQuerySubsequence("x", "src/x/")).toBe(true)
    // No separator at all: the whole relative path is the basename.
    expect(basenameContainsQuerySubsequence("ab", "ab.ts")).toBe(true)
    expect(basenameContainsQuerySubsequence("zz", "ab.ts")).toBe(false)
  })

  test("every precondition-covered row is genuinely enumerated and every covered row is bounded", () => {
    // Cross-check the precondition against brute force over a small corpus so
    // the helper cannot silently drift from the scorer.
    const corpus: Matcher.PathEntry[] = [
      "src/ab.ts", "src/a-b.ts", "ab/x.ts", "aB/c.ts", "a/b/c.ts", "src/x.ts",
      "C:\\repo\\src\\ab.ts", "ab.ts", "src/ab", "x/y/ab/z.ts", "packages/core/src/ab.ts",
    ].map((p) => ({ path: p, isDir: false }))
    // Every token here must be inside the 2-8 shape, otherwise the bound is
    // undefined and there is nothing to partition against.
    for (const token of ["ab", "abc", "abg"]) {
      const ceiling = omittedSingleTokenScoreUpperBound(token, "path-substring+basename-subsequence")!
      for (const row of corpus) {
        const covered = basenameContainsQuerySubsequence(token, row.path)
        const score = searchFileMentionsFast([row], { query: token, limit: 1, offset: 0 }).results[0]?.score
        if (score === undefined) continue
        if (covered) {
          // A covered row is enumerated as a candidate, so it is in the corpus
          // and never needs the bound to cover it.
          expect(score).toBeGreaterThan(ceiling)
        } else {
          // An uncovered row is exactly the population the bound must cover.
          expect(score).toBeLessThanOrEqual(ceiling)
        }
      }
    }
  })

  test("camel-boundary equality case is covered by the precondition, not the bound", () => {
    // aB/x.ts: basename "x.ts" has no "ab" subsequence, so it is an omitted row
    // whose score equals the bound exactly. The strict comparison is what
    // keeps it UNPROVEN.
    expect(basenameContainsQuerySubsequence("ab", "aB/x.ts")).toBe(false)
    const score = searchFileMentionsFast([{ path: "aB/x.ts", isDir: false }], { query: "ab", limit: 1, offset: 0 }).results[0]!.score
    const bound = omittedSingleTokenScoreUpperBound("ab", "path-substring+basename-subsequence")
    expect(bound).toBeDefined()
    expect(score).toBe(bound!)
  })
})