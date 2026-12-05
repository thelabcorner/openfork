/**
 * AX real-world corpus: recover the original contents of an untracked file that
 * was READ before the agent rewrote it (the reported real-agent regression).
 *
 * Honesty tiers enforced here:
 *  A = exact producer tool-output bytes (session.read `fidelity: "original"`)
 *  B = complete producer-observed file coverage (witness.coverage "complete",
 *      proven ONLY by trusted producer metadata: action read, lineStart 1,
 *      lineEnd == totalLines, no truncation/clamp flags; rendered-text markers
 *      can only downgrade)
 *  C = exact original filesystem bytes - NEVER certified by this surface
 *      (read output is line-numbered and may normalize newlines/encoding).
 *
 * Fixtures are synthetic but use the REAL renderer formats and metadata shapes.
 * The retained-timeline case is labelled synthetic capability coverage: the
 * native read tool caps at render time, so a production full-file stream is not
 * assumed. Trajectories are scripted agent-style calls, not live-model runs.
 */
import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionRecall } from "@opencode-ai/core/session/recall"
import { partSearchText } from "@opencode-ai/core/session/search-text"
import { SessionSourceRead } from "@opencode-ai/core/session/source-read"
import * as SessionToolOutput from "@opencode-ai/core/session/tool-output"
import {
  MessageTable,
  PartSearchBackfillTable,
  PartTable,
  SearchBackfillTable,
  SessionTable,
  SessionToolRecallBackfillTable,
} from "@opencode-ai/core/session/sql"
import { SessionToolRecall } from "@opencode-ai/core/session/tool-recall"

const run = <A, E>(effect: Effect.Effect<A, E, Database.Service>) =>
  Effect.runPromise(effect.pipe(Effect.provide(Database.layerFromPath(":memory:")), Effect.scoped))

const SESSION = SessionSchema.ID.make("ses_ax_witness")
const EDIT_ONLY = SessionSchema.ID.make("ses_ax_editonly")
const PATH = "/project/recover-script.sh"
const BIG_TOTAL = 1200

const line = (n: number) => `witness line ${n} of the recovery script`
const bigLine = (n: number) => `retained line ${n} of the large script`
const LINES_91 = Array.from({ length: 91 }, (_, i) => line(i + 1))
const BIG_LINES = Array.from({ length: BIG_TOTAL }, (_, i) => bigLine(i + 1))

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex")

const header = (total: number) => `<path lines="${total}">${PATH}</path>\n<type>file</type>\n<content>\n`
const renderComplete = (lines: string[]) =>
  header(lines.length) +
  lines.map((value, i) => `${i + 1}: ${value}`).join("\n") +
  `\n\n(End of file - total ${lines.length} lines)\n</content>`
const renderWindow = (lines: string[], start: number, total: number) => {
  const end = start + lines.length - 1
  return (
    header(total) +
    lines.map((value, i) => `${start + i}: ${value}`).join("\n") +
    (end >= total
      ? `\n\n(End of file - total ${total} lines)\n</content>`
      : `\n\n(Showing lines ${start}-${end} of ${total}. Use offset=${end + 1} to continue. Use this tool to retrieve more.)\n</content>`)
  )
}
const renderCapped = (lines: string[], total: number) =>
  header(total) +
  lines.map((value, i) => `${i + 1}: ${value}`).join("\n") +
  `\n\n(Output capped at 50 KB. Showing lines 1-${lines.length}. Use offset=${lines.length + 1} to continue. Use this tool to retrieve more.)\n</content>`

/** Real native read metadata shape (read.ts renderWindow return). */
const readMetadata = (input: { start: number; end: number; total: number; truncated: boolean; clamped?: boolean }) => ({
  preview: "",
  action: "read",
  truncated: input.truncated,
  clamped: input.clamped === true,
  display: {
    type: "file",
    path: PATH,
    text: "",
    lineStart: input.start,
    lineEnd: input.end,
    totalLines: input.total,
    truncated: input.truncated,
  },
})

const seedSession = (sessionID: SessionSchema.ID, title: string, created: number) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db
      .insert(ProjectTable)
      .values({ id: ProjectV2.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: ProjectV2.ID.global,
        slug: String(sessionID),
        directory: "/project",
        title,
        version: "test",
        time_created: created,
        time_updated: created,
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
  })

type ToolSpec = {
  readonly id: string
  readonly messageID: string
  readonly time: number
  readonly tool: string
  readonly callID: string
  readonly args: Record<string, unknown>
  readonly output: string
  readonly metadata?: Record<string, unknown>
  readonly compacted?: number
}

const seedTool = (sessionID: SessionSchema.ID, spec: ToolSpec) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const part = {
      type: "tool",
      callID: spec.callID,
      tool: spec.tool,
      state: {
        status: "completed",
        input: spec.args,
        output: spec.output,
        title: spec.tool,
        metadata: spec.metadata ?? {},
        time: { start: spec.time, end: spec.time, ...(spec.compacted ? { compacted: spec.compacted } : {}) },
      },
    }
    yield* db
      .insert(MessageTable)
      .values({
        id: spec.messageID as never,
        session_id: sessionID as never,
        time_created: spec.time,
        data: { role: "assistant", time: { created: spec.time } } as never,
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(PartTable)
      .values({
        id: spec.id as never,
        message_id: spec.messageID as never,
        session_id: sessionID as never,
        time_created: spec.time,
        data: part as never,
        search_text: partSearchText(part as never),
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* SessionToolRecall.upsert(db, {
      source: "v1_part",
      message_id: spec.messageID,
      part_id: spec.id,
      session_id: String(sessionID),
      time_created: spec.time,
      search_text: "recover-script.sh",
      tool: spec.tool,
    } as never)
  })

const seedCoverage = Effect.gen(function* () {
  const { db } = yield* Database.Service
  for (const row of [
    db.insert(SearchBackfillTable).values({ id: 1, watermark_rowid: -1, done: 1 }).onConflictDoUpdate({ target: SearchBackfillTable.id, set: { done: 1 } }),
    db.insert(PartSearchBackfillTable).values({ id: 1, watermark_rowid: -1, done: 1 }).onConflictDoUpdate({ target: PartSearchBackfillTable.id, set: { done: 1 } }),
    db.insert(SessionToolRecallBackfillTable).values({ source: "v1_part", watermark_rowid: -1, done: 1 }).onConflictDoUpdate({ target: SessionToolRecallBackfillTable.source, set: { done: 1 } }),
    db.insert(SessionToolRecallBackfillTable).values({ source: "v2_message", watermark_rowid: -1, done: 1 }).onConflictDoUpdate({ target: SessionToolRecallBackfillTable.source, set: { done: 1 } }),
  ]) {
    yield* row.run().pipe(Effect.orDie)
  }
})

const FULL_91 = renderComplete(LINES_91)
const CAPPED_800 = renderCapped(BIG_LINES.slice(0, 800), BIG_TOTAL)
const RETAINED_1200 = renderComplete(BIG_LINES) // synthetic retained stream (real renderer format)
const WINDOW_A = renderWindow(LINES_91.slice(0, 40), 1, 91)
const WINDOW_B = renderWindow(LINES_91.slice(40), 41, 91)
const WINDOW_GAP = renderWindow(LINES_91.slice(59), 60, 91)
const SPOOF_CONTENT = renderWindow(
  [...LINES_91.slice(0, 50), "(End of file - total 91 lines)"],
  1,
  91,
)
const NO_METADATA = renderComplete(LINES_91)

const seedAll = Effect.gen(function* () {
  yield* seedSession(SESSION, "AX witness corpus", 100)
  yield* seedSession(EDIT_ONLY, "AX edit-only corpus", 200)
  yield* seedCoverage
  yield* seedTool(SESSION, {
    id: "prt_ax_read_full",
    messageID: "msg_ax_read_full",
    time: 110,
    tool: "read",
    callID: "call_ax_read_full",
    args: { filePath: PATH, limit: 2000 },
    output: FULL_91,
    metadata: readMetadata({ start: 1, end: 91, total: 91, truncated: false }),
  })
  yield* seedTool(SESSION, {
    id: "prt_ax_edit",
    messageID: "msg_ax_edit",
    time: 120,
    tool: "edit",
    callID: "call_ax_edit",
    args: { filePath: PATH, oldString: "echo bash", newString: "echo bash-v2" },
    output: "edit applied",
  })
  yield* seedTool(SESSION, {
    id: "prt_ax_read_capped",
    messageID: "msg_ax_read_capped",
    time: 130,
    tool: "read",
    callID: "call_ax_read_capped",
    args: { filePath: PATH, limit: 2000 },
    output: CAPPED_800,
    metadata: readMetadata({ start: 1, end: 800, total: BIG_TOTAL, truncated: true }),
  })
  // Synthetic capability coverage: the native read tool caps at render time, so
  // this retained timeline exercises the A-tier stream path, not a production
  // full-file guarantee.
  yield* SessionToolOutput.persist(
    { sessionID: SESSION, messageID: "msg_ax_read_capped" as never, toolCallID: "call_ax_read_capped" },
    RETAINED_1200,
  )
  yield* seedTool(SESSION, {
    id: "prt_ax_read_a",
    messageID: "msg_ax_read_a",
    time: 140,
    tool: "read",
    callID: "call_ax_read_a",
    args: { filePath: PATH, offset: 1, limit: 40 },
    output: WINDOW_A,
    metadata: readMetadata({ start: 1, end: 40, total: 91, truncated: false }),
  })
  yield* seedTool(SESSION, {
    id: "prt_ax_read_b",
    messageID: "msg_ax_read_b",
    time: 150,
    tool: "read",
    callID: "call_ax_read_b",
    args: { filePath: PATH, offset: 41, limit: 51 },
    output: WINDOW_B,
    metadata: readMetadata({ start: 41, end: 91, total: 91, truncated: false }),
  })
  yield* seedTool(SESSION, {
    id: "prt_ax_read_gap",
    messageID: "msg_ax_read_gap",
    time: 160,
    tool: "read",
    callID: "call_ax_read_gap",
    args: { filePath: PATH, offset: 60, limit: 32 },
    output: WINDOW_GAP,
    metadata: readMetadata({ start: 60, end: 91, total: 91, truncated: false }),
  })
  // Adversarial: file CONTENT contains the end-of-file marker text; metadata
  // says the read was truncated, so the classifier must not trust the text.
  yield* seedTool(SESSION, {
    id: "prt_ax_spoof",
    messageID: "msg_ax_spoof",
    time: 165,
    tool: "read",
    callID: "call_ax_spoof",
    args: { filePath: PATH, limit: 2000 },
    output: SPOOF_CONTENT,
    metadata: readMetadata({ start: 1, end: 50, total: 91, truncated: true }),
  })
  // Historical part without producer metadata: marker-looking text must NOT
  // upgrade coverage (unknown at best).
  yield* seedTool(SESSION, {
    id: "prt_ax_nometa",
    messageID: "msg_ax_nometa",
    time: 167,
    tool: "read",
    callID: "call_ax_nometa",
    args: { filePath: PATH, limit: 2000 },
    output: NO_METADATA,
  })
  // Inconsistent window metadata must fail closed (unknown), never certify.
  yield* seedTool(SESSION, {
    id: "prt_ax_badmeta",
    messageID: "msg_ax_badmeta",
    time: 168,
    tool: "read",
    callID: "call_ax_badmeta",
    args: { filePath: PATH, limit: 2000 },
    output: NO_METADATA,
    metadata: {
      action: "read",
      truncated: false,
      display: { type: "file", path: PATH, text: "", lineStart: 5, lineEnd: 2, totalLines: 91, truncated: false },
    },
  })
  // Absent truncation flags are metadata-sparse, not "false".
  yield* seedTool(SESSION, {
    id: "prt_ax_noflags",
    messageID: "msg_ax_noflags",
    time: 169,
    tool: "read",
    callID: "call_ax_noflags",
    args: { filePath: PATH, limit: 2000 },
    output: NO_METADATA,
    metadata: { action: "read", display: { type: "file", path: PATH, text: "", lineStart: 1, lineEnd: 91, totalLines: 91 } },
  })
  yield* seedTool(SESSION, {
    id: "prt_ax_read_pruned",
    messageID: "msg_ax_read_pruned",
    time: 170,
    tool: "read",
    callID: "call_ax_read_pruned",
    args: { filePath: PATH, offset: 1, limit: 5 },
    output: renderWindow(LINES_91.slice(0, 5), 1, 91),
    metadata: readMetadata({ start: 1, end: 5, total: 91, truncated: false }),
    compacted: 999,
  })
  // edit-only session: no read witness exists
  yield* seedTool(EDIT_ONLY, {
    id: "prt_ax_only_edit",
    messageID: "msg_ax_only_edit",
    time: 210,
    tool: "edit",
    callID: "call_ax_only_edit",
    args: { filePath: PATH, oldString: "recover-script.sh original body", newString: "rewritten" },
    output: "edit applied",
  })
})

const recentReads = (sessionID: SessionSchema.ID) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    return yield* SessionRecall.recall(db, { sessionID, mode: "recent", tool: "read", limit: 20 })
  })

const termSearch = (sessionID: SessionSchema.ID, query: string) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    return yield* SessionRecall.recall(db, { sessionID, mode: "search", query, limit: 20 })
  })

const readPart = (sessionID: SessionSchema.ID, messageID: string, partID: string, maxBytes = 65536) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    return yield* SessionSourceRead.read(db, { sessionID, messageID, partID, maxBytes })
  })

/** Line-number continuity of assembled windows (renderer prefixes are trusted structure). */
const windowLines = (rendered: string) =>
  rendered
    .split("\n")
    .map((text) => /^(\d+): /.exec(text))
    .flatMap((match) => (match ? [Number(match[1])] : []))

const continuity = (rendered: readonly string[], total: number) => {
  const numbers = rendered.flatMap(windowLines)
  const sorted = [...numbers].toSorted((a, b) => a - b)
  const duplicates = sorted.some((value, index) => index > 0 && value === sorted[index - 1])
  const missing: number[] = []
  for (let i = 1; i <= total; i++) if (!sorted.includes(i)) missing.push(i)
  return { contiguous: !duplicates && missing.length === 0, duplicates, missing: missing.length }
}

describe("AX: recover the pre-edit file witness (real user journey)", () => {
  test("COMPLETE: one exact-tool recall locates the read witness, one bounded read returns its exact bytes with trusted metadata coverage", async () => {
    await run(
      Effect.gen(function* () {
        yield* seedAll
        const recent = yield* recentReads(SESSION)
        expect(recent.hits.length).toBeGreaterThan(0)
        expect(recent.hits.every((hit) => hit.tool === "read")).toBe(true)
        expect(recent.hits.every((hit) => typeof hit.partID === "string")).toBe(true)
        const times = recent.hits.map((hit) => hit.createdAt)
        expect(times).toEqual([...times].toSorted((a, b) => b - a))
        const fullHit = recent.hits.find((hit) => hit.messageID === "msg_ax_read_full")!
        expect(fullHit.createdAt).toBeLessThan(120)
        const recovered = yield* readPart(SESSION, fullHit.messageID, fullHit.partID!)
        expect(recovered.fidelity).toBe("original")
        expect(recovered.source).toBe("part-output")
        expect(recovered.text).toBe(FULL_91)
        expect(recovered.digest).toBe(sha(FULL_91))
        // B-tier completeness comes from producer metadata, not text markers
        expect(recovered.witness).toEqual({
          tool: "read",
          coverage: "complete",
          reasons: [],
          lines: { start: 1, end: 91, total: 91 },
        })
      }),
    )
  })

  test("selection: plain term search mixes edit-input fragments with read witnesses; the tool label resolves the ambiguity", async () => {
    await run(
      Effect.gen(function* () {
        yield* seedAll
        const mixed = yield* termSearch(SESSION, "recover-script.sh")
        expect(mixed.hits.some((hit) => hit.tool === "edit")).toBe(true)
        expect(mixed.hits.some((hit) => hit.tool === "read")).toBe(true)
        const witnesses = mixed.hits.filter((hit) => hit.tool === "read")
        expect(witnesses.some((hit) => hit.messageID === "msg_ax_read_full")).toBe(true)
        const recovered = yield* readPart(SESSION, witnesses[0]!.messageID, witnesses[0]!.partID!)
        expect(recovered.fidelity).toBe("original")
      }),
    )
  })

  test("SYNTHETIC capability: a retained output stream is A-tier producer bytes but NOT a complete-file certificate", async () => {
    await run(
      Effect.gen(function* () {
        yield* seedAll
        const probe = yield* readPart(SESSION, "msg_ax_read_capped", "prt_ax_read_capped", 8192)
        expect(probe.fidelity).toBe("original")
        expect(probe.source).toBe("retained-tool-output")
        expect(probe.text).not.toContain("Output capped at 50 KB")
        // the retained stream is still a TRUNCATED read response (metadata says so)
        expect(probe.witness?.coverage).toBe("partial")
        expect(probe.witness?.reasons).toContain("truncated")
        expect(probe.witness?.reasons).toContain("partial-range")
        expect(probe.witness?.lines).toEqual({ start: 1, end: 800, total: BIG_TOTAL })
        const pages: string[] = []
        let cursor: string | undefined
        for (let i = 0; i < 64; i++) {
          const page = yield* Effect.gen(function* () {
            const { db } = yield* Database.Service
            return yield* SessionSourceRead.read(db, {
              sessionID: SESSION,
              messageID: "msg_ax_read_capped",
              partID: "prt_ax_read_capped",
              maxBytes: 65536,
              ...(cursor ? { cursor } : {}),
            })
          })
          pages.push(page.text ?? "")
          if (!page.hasMore) break
          cursor = page.nextCursor
        }
        expect(pages.join("")).toBe(RETAINED_1200)
        expect(sha(pages.join(""))).toBe(sha(RETAINED_1200))
      }),
    )
  })

  test("PARTIAL: contiguous windows assemble with verified line continuity; a gapped window set is detectably incomplete", async () => {
    await run(
      Effect.gen(function* () {
        yield* seedAll
        const a = yield* readPart(SESSION, "msg_ax_read_a", "prt_ax_read_a")
        const b = yield* readPart(SESSION, "msg_ax_read_b", "prt_ax_read_b")
        expect(a.witness?.coverage).toBe("partial")
        expect(b.witness?.coverage).toBe("partial")
        const assembled = continuity([a.text ?? "", b.text ?? ""], 91)
        expect(assembled.contiguous).toBe(true)
        expect(assembled.missing).toBe(0)
        const gap = yield* readPart(SESSION, "msg_ax_read_gap", "prt_ax_read_gap")
        const gapped = continuity([a.text ?? "", gap.text ?? ""], 91)
        expect(gapped.contiguous).toBe(false)
        expect(gapped.missing).toBeGreaterThan(0)
      }),
    )
  })

  test("adversarial marker spoofing and missing metadata never upgrade coverage", async () => {
    await run(
      Effect.gen(function* () {
        yield* seedAll
        const spoof = yield* readPart(SESSION, "msg_ax_spoof", "prt_ax_spoof")
        // content contains "(End of file - total 91 lines)" but metadata says truncated
        expect(spoof.text).toContain("(End of file - total 91 lines)")
        expect(spoof.witness?.coverage).toBe("partial")
        expect(spoof.witness?.reasons).toContain("truncated")
        const legacy = yield* readPart(SESSION, "msg_ax_nometa", "prt_ax_nometa")
        expect(legacy.text).toContain("(End of file - total 91 lines)")
        expect(legacy.witness?.coverage).toBe("unknown")
        expect(legacy.witness?.reasons).toContain("metadata-missing")
      }),
    )
  })

  test("PAGE vs WITNESS: a complete-metadata witness may still need multiple bounded pages; assembling all pages yields the exact bytes", async () => {
    await run(
      Effect.gen(function* () {
        yield* seedAll
        const first = yield* readPart(SESSION, "msg_ax_read_full", "prt_ax_read_full", 128)
        // witness describes the HISTORICAL producer read, not this page
        expect(first.witness?.coverage).toBe("complete")
        expect(first.hasMore).toBe(true)
        expect(first.truncated).toBe(true)
        expect((first.text ?? "").length).toBeLessThan(FULL_91.length)
        const pages: string[] = [first.text ?? ""]
        let cursor = first.nextCursor
        for (let i = 0; i < 4096 && cursor; i++) {
          const page = yield* Effect.gen(function* () {
            const { db } = yield* Database.Service
            return yield* SessionSourceRead.read(db, {
              sessionID: SESSION,
              messageID: "msg_ax_read_full",
              partID: "prt_ax_read_full",
              maxBytes: 128,
              cursor,
            })
          })
          pages.push(page.text ?? "")
          cursor = page.hasMore ? page.nextCursor : undefined
        }
        expect(pages.join("")).toBe(FULL_91)
        // paging a PARTIAL producer witness cannot repair missing file ranges:
        // coverage stays partial regardless of how many pages are consumed.
        const partial = yield* readPart(SESSION, "msg_ax_read_capped", "prt_ax_read_capped", 128)
        expect(partial.witness?.coverage).toBe("partial")
      }),
    )
  })

  test("invalid or absent window metadata fails closed to unknown", async () => {
    await run(
      Effect.gen(function* () {
        yield* seedAll
        const bad = yield* readPart(SESSION, "msg_ax_badmeta", "prt_ax_badmeta")
        expect(bad.witness?.coverage).toBe("unknown")
        expect(bad.witness?.reasons).toContain("metadata-invalid")
        const noFlags = yield* readPart(SESSION, "msg_ax_noflags", "prt_ax_noflags")
        expect(noFlags.witness?.coverage).toBe("unknown")
        expect(noFlags.witness?.reasons).toContain("metadata-missing")
      }),
    )
  })

  test("pruning markers do not destroy the witness: pruned tool output still reads as producer bytes", async () => {
    await run(
      Effect.gen(function* () {
        yield* seedAll
        const pruned = yield* readPart(SESSION, "msg_ax_read_pruned", "prt_ax_read_pruned")
        expect(pruned.fidelity).toBe("original")
        expect(pruned.text).toContain("witness line 5")
        expect(pruned.witness?.coverage).toBe("partial")
        expect(pruned.witness?.reasons).toContain("partial-range")
      }),
    )
  })

  test("UNAVAILABLE: no STORED read witness in the inspected durable history (not proof no read ever happened)", async () => {
    await run(
      Effect.gen(function* () {
        yield* seedAll
        const edits = yield* recentReads(EDIT_ONLY)
        expect(edits.hits).toEqual([])
        // Chronology lists durable part rows; complete coverage here means "no
        // stored matching row was omitted from this scan". Purged/never-persisted
        // reads or other planes remain possible: this is NOT "no read ever
        // existed" (the real Belkin case reported exactly this honest gap).
        expect(edits.coverage.complete).toBe(true)
        const mixed = yield* termSearch(EDIT_ONLY, "recover-script.sh")
        expect(mixed.hits.some((hit) => hit.tool === "edit")).toBe(true)
        expect(mixed.hits.some((hit) => hit.tool === "read")).toBe(false)
        const { db } = yield* Database.Service
        const missing = yield* SessionSourceRead.read(db, {
          sessionID: EDIT_ONLY,
          messageID: "msg_ax_absent",
        })
        expect(missing.fidelity).toBe("unavailable")
        expect(missing.reasonIfUnavailable).toBe("not-stored")
      }),
    )
  })

  test("incomplete index coverage is NOT reported as proven absence", async () => {
    await run(
      Effect.gen(function* () {
        yield* seedSession(EDIT_ONLY, "AX edit-only corpus", 200)
        yield* seedTool(EDIT_ONLY, {
          id: "prt_ax_only_edit",
          messageID: "msg_ax_only_edit",
          time: 210,
          tool: "edit",
          callID: "call_ax_only_edit",
          args: { filePath: PATH, oldString: "original body", newString: "rewritten" },
          output: "edit applied",
        })
        const edits = yield* recentReads(EDIT_ONLY)
        expect(edits.hits).toEqual([])
        // Chronology lists durable part rows directly, so absence there is real.
        // The SIDECAR index (search-mode exact tool recall) is a projection:
        // without backfill completeness its empty result must not prove absence.
        const indexed = yield* Effect.gen(function* () {
          const { db } = yield* Database.Service
          return yield* SessionRecall.recall(db, {
            sessionID: EDIT_ONLY,
            mode: "search",
            query: "recover-script.sh",
            tool: "read",
            limit: 20,
          })
        })
        expect(indexed.hits).toEqual([])
        expect(indexed.coverage.complete).toBe(false)
      }),
    )
  })
})
