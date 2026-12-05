/**
 * M2 proof matrix for SessionSourceRead: bounded paging with exact
 * concatenation, explicit fidelity labels, policy denials, $cdbRef size cap,
 * pruning-is-not-deletion, deleted/missing records, and restart durability.
 */
import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { randomUUID } from "crypto"
import { Effect } from "effect"
import { eq, sql } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { EventValueTable } from "@opencode-ai/core/event/sql"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionSourceRead } from "@opencode-ai/core/session/source-read"
import * as SessionToolOutput from "@opencode-ai/core/session/tool-output"
import { MessageTable, PartTable, SessionMessageTable, SessionTable } from "@opencode-ai/core/session/sql"

const run = <A, E>(effect: Effect.Effect<A, E, Database.Service>) =>
  Effect.runPromise(effect.pipe(Effect.provide(Database.layerFromPath(":memory:")), Effect.scoped))

const sessionID = SessionSchema.ID.make("ses_m2_read")

const seedBase = Effect.gen(function* () {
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
      slug: "m2-read",
      directory: "/project",
      title: "m2 read",
      version: "test",
    })
    .run()
    .pipe(Effect.orDie)
})

const insertMessage = (id: string, data: Record<string, unknown>, t: number) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db
      .insert(MessageTable)
      .values({ id: id as never, session_id: sessionID as never, time_created: t, data: data as never })
      .run()
      .pipe(Effect.orDie)
  })

const insertPart = (id: string, messageID: string, data: Record<string, unknown>, t: number) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db
      .insert(PartTable)
      .values({
        id: id as never,
        message_id: messageID as never,
        session_id: sessionID as never,
        time_created: t,
        data: data as never,
        search_text: "",
      })
      .run()
      .pipe(Effect.orDie)
  })

const insertV2 = (id: string, type: string, data: Record<string, unknown>, t: number, seq: number) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db
      .insert(SessionMessageTable)
      .values({
        id: id as never,
        session_id: sessionID as never,
        type: type as never,
        seq,
        time_created: t,
        data: data as never,
        search_text: "",
      })
      .run()
      .pipe(Effect.orDie)
  })

const read = (input: Partial<SessionSourceRead.ReadSourceInput> & { messageID: string }) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    return yield* SessionSourceRead.read(db, { sessionID, maxBytes: 8192, ...input })
  })

describe("SessionSourceRead bounded original reads", () => {
  test("5 KiB mixed-UTF8 text pages concatenate exactly and full reads carry a digest", async () => {
    const text = ("M2-NEEDLE " + "alpha\u4e2d\u6587".repeat(400) + "\ud83d\ude80").slice(0, 5 * 1024)
    await run(
      Effect.gen(function* () {
        yield* seedBase
        yield* insertMessage("msg_m2_text", { role: "user", time: { created: 10 } }, 10)
        yield* insertPart("prt_m2_text", "msg_m2_text", { type: "text", text, time: { start: 10 } }, 10)

        const full = yield* read({ messageID: "msg_m2_text", partID: "prt_m2_text", maxBytes: 65536 })
        expect(full.fidelity).toBe("original")
        expect(full.text).toBe(text)
        expect(full.hasMore).toBe(false)
        expect(full.truncated).toBe(false)
        expect(full.digest).toBe(createHash("sha256").update(text, "utf8").digest("hex"))

        const collected: string[] = []
        let cursor: string | undefined
        for (let page = 0; page < 64; page++) {
          const result = yield* read({
            messageID: "msg_m2_text",
            partID: "prt_m2_text",
            maxBytes: 512,
            ...(cursor ? { cursor } : {}),
          })
          expect(result.fidelity).toBe("original")
          expect(result.bytesReturned).toBeLessThanOrEqual(512)
          expect(Buffer.byteLength(result.text ?? "", "utf8")).toBe(result.bytesReturned)
          collected.push(result.text ?? "")
          if (!result.hasMore) {
            expect(result.nextCursor).toBeUndefined()
            break
          }
          expect(typeof result.nextCursor).toBe("string")
          cursor = result.nextCursor
        }
        expect(collected.join("")).toBe(text)
      }),
    )
  })

  test("byte budgets never split UTF-8 characters", async () => {
    const text = "\u4e2d\u6587\ud83d\ude80abc\u00e9".repeat(200)
    await run(
      Effect.gen(function* () {
        yield* seedBase
        yield* insertMessage("msg_m2_utf8", { role: "user", time: { created: 11 } }, 11)
        yield* insertPart("prt_m2_utf8", "msg_m2_utf8", { type: "text", text, time: { start: 11 } }, 11)
        const collected: string[] = []
        let cursor: string | undefined
        for (let page = 0; page < 256; page++) {
          const result = yield* read({
            messageID: "msg_m2_utf8",
            partID: "prt_m2_utf8",
            maxBytes: 64,
            ...(cursor ? { cursor } : {}),
          })
          collected.push(result.text ?? "")
          if (!result.hasMore) break
          cursor = result.nextCursor
        }
        expect(collected.join("")).toBe(text)
      }),
    )
  })

  test("10 MiB tool output pages are memory-bounded and truthful about size", async () => {
    const output = "M2-TOOL-SENTINEL " + "p".repeat(10 * 1024 * 1024)
    await run(
      Effect.gen(function* () {
        yield* seedBase
        yield* insertMessage("msg_m2_huge", { role: "assistant", time: { created: 12 } }, 12)
        yield* insertPart(
          "prt_m2_huge",
          "msg_m2_huge",
          {
            type: "tool",
            tool: "bash",
            callID: "c1",
            state: { status: "completed", input: { command: "huge" }, output, title: "t", metadata: {}, time: { start: 1, end: 2 } },
          },
          12,
        )
        Bun.gc(true)
        const before = process.memoryUsage().heapUsed
        const first = yield* read({ messageID: "msg_m2_huge", partID: "prt_m2_huge", maxBytes: 8192 })
        const delta = process.memoryUsage().heapUsed - before
        expect(first.fidelity).toBe("original")
        expect(first.bytesReturned).toBeLessThanOrEqual(8192)
        expect(first.hasMore).toBe(true)
        expect(first.text?.startsWith("M2-TOOL-SENTINEL ")).toBe(true)
        // M0 gate: an 8 KiB read must not materialize the 10 MiB payload in JS
        expect(delta).toBeLessThan(6 * 1024 * 1024)
        const capped = yield* read({ messageID: "msg_m2_huge", partID: "prt_m2_huge", maxBytes: 1024 * 1024 * 1024 })
        expect(capped.bytesReturned).toBeLessThanOrEqual(64 * 1024)
        // non-read tool output carries no file-coverage claim
        expect(first.witness).toEqual({ tool: "bash", coverage: "unknown", reasons: ["non-read-tool"] })
        // Warmed paging distribution over the 10 MiB producer output. This is a
        // measured receipt (median/p95 logged), NOT a wall-clock CI invariant;
        // the deterministic bounds are the byte budget and the JS heap cap above.
        const pageLatency: number[] = []
        let pageCursor: string | undefined
        for (let round = 0; round < 3; round++) {
          for (let page = 0; page < 8; page++) {
            const startedAt = performance.now()
            const served = yield* read({
              messageID: "msg_m2_huge",
              partID: "prt_m2_huge",
              maxBytes: 8192,
              ...(pageCursor ? { cursor: pageCursor } : {}),
            })
            pageLatency.push(performance.now() - startedAt)
            expect(served.bytesReturned).toBeLessThanOrEqual(8192)
            pageCursor = served.hasMore ? served.nextCursor : pageCursor
          }
        }
        const sorted = [...pageLatency].toSorted((a, b) => a - b)
        const median = sorted[Math.floor(sorted.length / 2)] ?? 0
        const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? 0
        console.log("M2_10MIB_PAGING", JSON.stringify({
          pages: pageLatency.length,
          medianMs: Math.round(median * 100) / 100,
          p95Ms: Math.round(p95 * 100) / 100,
          maxMs: Math.round((sorted.at(-1) ?? 0) * 100) / 100,
        }))
      }),
    )
  })

  test("policy and storage matrix reports explicit unavailable reasons", async () => {
    await run(
      Effect.gen(function* () {
        yield* seedBase
        yield* insertMessage("msg_m2_policy", { role: "assistant", time: { created: 13 } }, 13)
        yield* insertPart("prt_m2_reasoning", "msg_m2_policy", { type: "reasoning", text: "private chain of thought", time: { start: 13 } }, 13)
        yield* insertPart("prt_m2_synthetic", "msg_m2_policy", { type: "text", text: "host plumbing", synthetic: true, time: { start: 13 } }, 13)
        yield* insertPart("prt_m2_ignored", "msg_m2_policy", { type: "text", text: "ignored text", ignored: true, time: { start: 13 } }, 13)
        yield* insertPart("prt_m2_compaction", "msg_m2_policy", { type: "compaction", pending: false }, 13)
        yield* insertPart("prt_m2_file", "msg_m2_policy", { type: "file", mime: "image/png" }, 13)
        yield* insertPart("prt_m2_nooutput", "msg_m2_policy", {
          type: "tool",
          tool: "bash",
          callID: "c2",
          state: { status: "completed", input: { command: "x" }, title: "t", metadata: {}, time: { start: 1, end: 2 } },
        }, 13)
        yield* insertPart("prt_m2_pruned_kept", "msg_m2_policy", {
          type: "tool",
          tool: "bash",
          callID: "c3",
          state: { status: "completed", input: { command: "y" }, output: "M2-PRUNED-BUT-STORED", title: "t", metadata: {}, time: { start: 1, end: 2, compacted: 999 } },
        }, 13)
        yield* insertPart("prt_m2_authored", "msg_m2_policy", { type: "text", text: "M2-MESSAGE-LEVEL-TEXT", time: { start: 13 } }, 13)

        for (const [partID, reason] of [
          ["prt_m2_reasoning", "not-authorized"],
          ["prt_m2_synthetic", "not-authorized"],
          ["prt_m2_ignored", "not-authorized"],
          ["prt_m2_compaction", "non-text"],
          ["prt_m2_file", "non-text"],
          ["prt_m2_nooutput", "not-stored"],
        ] as const) {
          const denied = yield* read({ messageID: "msg_m2_policy", partID })
          expect(denied.fidelity).toBe("unavailable")
          expect(denied.text).toBeUndefined()
          expect(denied.reasonIfUnavailable).toBe(reason)
        }

        // pruning is not deletion: bytes physically present stay readable
        const pruned = yield* read({ messageID: "msg_m2_policy", partID: "prt_m2_pruned_kept" })
        expect(pruned.fidelity).toBe("original")
        expect(pruned.text).toBe("M2-PRUNED-BUT-STORED")

        const missingPart = yield* read({ messageID: "msg_m2_policy", partID: "prt_m2_absent" })
        expect(missingPart.fidelity).toBe("unavailable")
        expect(missingPart.reasonIfUnavailable).toBe("not-stored")
        const missingMessage = yield* read({ messageID: "msg_m2_absent" })
        expect(missingMessage.fidelity).toBe("unavailable")
        expect(missingMessage.reasonIfUnavailable).toBe("not-stored")

        // V1 message-level: readable authored text parts concatenate in id
        // order; denied parts and part-addressed tool outputs never leak here
        const whole = yield* read({ messageID: "msg_m2_policy" })
        expect(whole.fidelity).toBe("original")
        expect(whole.text).toBe("M2-MESSAGE-LEVEL-TEXT")
        expect(whole.text).not.toContain("private chain of thought")
        expect(whole.text).not.toContain("host plumbing")
      }),
    )
  })

  test("$cdbRef values resolve only under the size cap and fail closed otherwise", async () => {
    await run(
      Effect.gen(function* () {
        yield* seedBase
        yield* insertMessage("msg_m2_ref", { role: "user", time: { created: 14 } }, 14)
        const { db } = yield* Database.Service
        const small = { type: "text", text: "M2-RESOLVED-REF-TEXT", time: { start: 14 } }
        const smallBytes = new TextEncoder().encode(JSON.stringify(small))
        yield* db
          .insert(EventValueTable)
          .values({
            aggregate_id: String(sessionID),
            value_id: "val_m2_small",
            sha256: createHash("sha256").update(smallBytes).digest("hex"),
            raw_len: smallBytes.length,
            bytes: smallBytes,
            refs: 1,
            time_promoted: Date.now(),
          })
          .run()
          .pipe(Effect.orDie)
        yield* insertPart("prt_m2_ref_small", "msg_m2_ref", { $cdbRef: "val_m2_small" }, 14)
        yield* db
          .insert(EventValueTable)
          .values({
            aggregate_id: String(sessionID),
            value_id: "val_m2_huge_ref",
            sha256: "00",
            raw_len: 12 * 1024 * 1024,
            bytes: new Uint8Array([1, 2, 3]),
            refs: 1,
            time_promoted: Date.now(),
          })
          .run()
          .pipe(Effect.orDie)
        yield* insertPart("prt_m2_ref_huge", "msg_m2_ref", { $cdbRef: "val_m2_huge_ref" }, 14)
        yield* insertPart("prt_m2_ref_dangling", "msg_m2_ref", { $cdbRef: "val_m2_missing" }, 14)

        const resolved = yield* read({ messageID: "msg_m2_ref", partID: "prt_m2_ref_small" })
        expect(resolved.fidelity).toBe("original")
        expect(resolved.text).toBe("M2-RESOLVED-REF-TEXT")

        const huge = yield* read({ messageID: "msg_m2_ref", partID: "prt_m2_ref_huge" })
        expect(huge.fidelity).toBe("unavailable")
        expect(huge.reasonIfUnavailable).toBe("unsupported")

        const dangling = yield* read({ messageID: "msg_m2_ref", partID: "prt_m2_ref_dangling" })
        expect(dangling.fidelity).toBe("unavailable")
        expect(dangling.reasonIfUnavailable).toBe("not-stored")
      }),
    )
  })

  test("current-host messages read by message identity with the same policy", async () => {
    await run(
      Effect.gen(function* () {
        yield* seedBase
        yield* insertV2("msg_m2_v2_user", "user", { text: "M2-V2-USER-TEXT", time: { created: 20 } }, 20, 1)
        yield* insertV2("msg_m2_v2_synth", "synthetic", { text: "host synthetic", time: { created: 21 } }, 21, 2)
        yield* insertV2("msg_m2_v2_shell", "shell", { command: "echo hi", output: "hi", time: { created: 22 } }, 22, 3)

        const user = yield* read({ messageID: "msg_m2_v2_user" })
        expect(user.fidelity).toBe("original")
        expect(user.text).toBe("M2-V2-USER-TEXT")
        expect(user.ref.source).toBe("current-message")

        const synthetic = yield* read({ messageID: "msg_m2_v2_synth" })
        expect(synthetic.fidelity).toBe("unavailable")
        expect(synthetic.reasonIfUnavailable).toBe("not-authorized")

        const shell = yield* read({ messageID: "msg_m2_v2_shell" })
        expect(shell.text).toBe("echo hi\nhi")
      }),
    )
  })

  test("stale and malformed read cursors fail closed; deleted sources go unavailable", async () => {
    await run(
      Effect.gen(function* () {
        yield* seedBase
        yield* insertMessage("msg_m2_cursor", { role: "user", time: { created: 30 } }, 30)
        yield* insertPart("prt_m2_cursor", "msg_m2_cursor", { type: "text", text: "abcdefghij".repeat(100), time: { start: 30 } }, 30)
        const first = yield* read({ messageID: "msg_m2_cursor", partID: "prt_m2_cursor", maxBytes: 100 })
        expect(first.hasMore).toBe(true)
        const stale = yield* read({ messageID: "msg_m2_cursor", partID: "prt_m2_other", cursor: first.nextCursor! }).pipe(Effect.flip)
        expect(String((stale as { message?: string }).message)).toContain("stale")
        const malformed = yield* read({ messageID: "msg_m2_cursor", partID: "prt_m2_cursor", cursor: "!!bad!!" }).pipe(Effect.flip)
        expect(String((malformed as { message?: string }).message)).toContain("cursor")
        const { db } = yield* Database.Service
        yield* db.delete(PartTable).where(sql`id = 'prt_m2_cursor'`).run().pipe(Effect.orDie)
        const gone = yield* read({ messageID: "msg_m2_cursor", partID: "prt_m2_cursor", cursor: first.nextCursor! })
        expect(gone.fidelity).toBe("unavailable")
        expect(gone.text).toBeUndefined()
      }),
    )
  })

  test("original bytes survive a database reopen (restart-equivalent)", async () => {
    const dir = path.join(os.tmpdir(), `openfork-m2-read-${randomUUID()}`)
    await fs.mkdir(dir, { recursive: true })
    const file = path.join(dir, "m2.sqlite")
    try {
      const layer = () => Database.layerFromPath(file)
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* seedBase
          yield* insertMessage("msg_m2_restart", { role: "user", time: { created: 40 } }, 40)
          yield* insertPart("prt_m2_restart", "msg_m2_restart", { type: "text", text: "M2-RESTART-SURVIVOR", time: { start: 40 } }, 40)
        }).pipe(Effect.scoped, Effect.provide(layer())),
      )
      const reopened = await Effect.runPromise(
        Effect.gen(function* () {
          const { db } = yield* Database.Service
          return yield* SessionSourceRead.read(db, {
            sessionID,
            messageID: "msg_m2_restart",
            partID: "prt_m2_restart",
          })
        }).pipe(Effect.scoped, Effect.provide(layer())),
      )
      expect(reopened.fidelity).toBe("original")
      expect(reopened.text).toBe("M2-RESTART-SURVIVOR")
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  })
})

  test("retained full tool-output stream is served byte-exactly when the part projection was capped", async () => {
    await run(
      Effect.gen(function* () {
        yield* seedBase
        yield* insertMessage("msg_m2_retained", { role: "assistant", time: { created: 50 } }, 50)
        const projection = "1: head\n2: head\n\n(Output capped at 50 KB. Showing lines 1-2. Use offset=3 to continue.)"
        const full = Array.from({ length: 1200 }, (_, i) => `${i + 1}: retained line ${i + 1}`).join("\n")
        yield* insertPart("prt_m2_retained", "msg_m2_retained", {
          type: "tool",
          tool: "read",
          callID: "call_m2_retained",
          state: {
            status: "completed",
            input: { filePath: "/p/a.sh" },
            output: projection,
            title: "read",
            metadata: {},
            time: { start: 1, end: 2 },
          },
        }, 50)
        yield* SessionToolOutput.persist(
          { sessionID, messageID: "msg_m2_retained" as never, toolCallID: "call_m2_retained" },
          full,
        )
        const first = yield* read({ messageID: "msg_m2_retained", partID: "prt_m2_retained", maxBytes: 8192 })
        expect(first.fidelity).toBe("original")
        expect(first.source).toBe("retained-tool-output")
        expect(first.text).not.toContain("Output capped")
        expect(first.text?.startsWith("1: retained line 1")).toBe(true)
        const pages: string[] = []
        let cursor: string | undefined
        for (let i = 0; i < 64; i++) {
          const page = yield* Effect.gen(function* () {
            const { db } = yield* Database.Service
            return yield* SessionSourceRead.read(db, {
              sessionID,
              messageID: "msg_m2_retained",
              partID: "prt_m2_retained",
              maxBytes: 65536,
              ...(cursor ? { cursor } : {}),
            })
          })
          pages.push(page.text ?? "")
          if (!page.hasMore) break
          cursor = page.nextCursor
        }
        expect(pages.join("")).toBe(full)
        // the part projection remains addressable for the small-output path
        yield* insertMessage("msg_m2_projection", { role: "assistant", time: { created: 51 } }, 51)
        yield* insertPart("prt_m2_projection", "msg_m2_projection", {
          type: "tool",
          tool: "bash",
          callID: "call_m2_projection",
          state: { status: "completed", input: { command: "x" }, output: "small output", title: "bash", metadata: {}, time: { start: 1, end: 2 } },
        }, 51)
        const projected = yield* read({ messageID: "msg_m2_projection", partID: "prt_m2_projection" })
        expect(projected.source).toBe("part-output")
        expect(projected.text).toBe("small output")
      }),
    )
  })

  // ---- P0 correctness gates (2026-11-18 engineering pass) ----

  test("digest is emitted only when this call returned the ENTIRE source (never for a later page)", async () => {
    await run(
      Effect.gen(function* () {
        yield* seedBase
        const text = "0123456789".repeat(500) // 5000 chars
        yield* insertMessage("msg_p0_digest", { role: "user", time: { created: 60 } }, 60)
        yield* insertPart("prt_p0_digest", "msg_p0_digest", { type: "text", text, time: { start: 60 } }, 60)
        const whole = yield* read({ messageID: "msg_p0_digest", partID: "prt_p0_digest", maxBytes: 65536 })
        expect(whole.digest).toBeString()
        // paginate: only the FIRST call from offset 0 may carry a digest, and
        // only when it alone is complete; any later page must not.
        const pages: string[] = []
        let cursor: string | undefined
        for (let i = 0; i < 64; i++) {
          const page = yield* Effect.gen(function* () {
            const { db } = yield* Database.Service
            return yield* SessionSourceRead.read(db, {
              sessionID,
              messageID: "msg_p0_digest",
              partID: "prt_p0_digest",
              maxBytes: 1000,
              ...(cursor ? { cursor } : {}),
            })
          })
          expect(page.digest).toBeUndefined()
          pages.push(page.text ?? "")
          if (!page.hasMore) break
          cursor = page.nextCursor
        }
        expect(pages.join("")).toBe(text)
        // $cdbRef path uses the same assembler and the same rule
        const small = { type: "text", text: "ref-text-".repeat(30), time: { start: 1 } }
        const bytes = new TextEncoder().encode(JSON.stringify(small))
        const { db } = yield* Database.Service
        yield* db
          .insert(EventValueTable)
          .values({
            aggregate_id: String(sessionID),
            value_id: "val_p0_digest",
            sha256: createHash("sha256").update(bytes).digest("hex"),
            raw_len: bytes.length,
            bytes,
            refs: 1,
            time_promoted: Date.now(),
          })
          .run()
          .pipe(Effect.orDie)
        yield* insertPart("prt_p0_ref", "msg_p0_digest", { $cdbRef: "val_p0_digest" }, 60)
        let refCursor: string | undefined
        for (let i = 0; i < 64; i++) {
          const page = yield* Effect.gen(function* () {
            const { db } = yield* Database.Service
            return yield* SessionSourceRead.read(db, {
              sessionID,
              messageID: "msg_p0_digest",
              partID: "prt_p0_ref",
              maxBytes: 64,
              ...(refCursor ? { cursor: refCursor } : {}),
            })
          })
          expect(page.digest).toBeUndefined()
          if (!page.hasMore) break
          refCursor = page.nextCursor
        }
      }),
    )
  })

  test("UTF-8 budgets never emit a non-advancing cursor; sub-4-byte budgets fail closed", async () => {
    await run(
      Effect.gen(function* () {
        yield* seedBase
        const text = "\u{1F600}\u{1F600}\u{1F600}\u{00E9}\u4E2D" // 4+4+4+2+3 bytes
        yield* insertMessage("msg_p0_utf8", { role: "user", time: { created: 61 } }, 61)
        yield* insertPart("prt_p0_utf8", "msg_p0_utf8", { type: "text", text, time: { start: 61 } }, 61)
        // sub-4 budgets cannot guarantee progress for a 4-byte code point
        const rejected = yield* read({ messageID: "msg_p0_utf8", partID: "prt_p0_utf8", maxBytes: 3 }).pipe(Effect.flip)
        expect(String((rejected as { message?: string }).message)).toContain("maxBytes")
        // exactly 4 bytes admits the first astral code point and advances
        const first = yield* read({ messageID: "msg_p0_utf8", partID: "prt_p0_utf8", maxBytes: 4 })
        expect(first.text).toBe("\u{1F600}")
        expect(first.hasMore).toBe(true)
        expect(first.nextCursor).toBeString()
        const pages = [first.text ?? ""]
        let cursor = first.nextCursor
        for (let i = 0; i < 16 && cursor; i++) {
          const page = yield* Effect.gen(function* () {
            const { db } = yield* Database.Service
            return yield* SessionSourceRead.read(db, {
              sessionID,
              messageID: "msg_p0_utf8",
              partID: "prt_p0_utf8",
              maxBytes: 4,
              cursor,
            })
          })
          pages.push(page.text ?? "")
          cursor = page.hasMore ? page.nextCursor : undefined
        }
        expect(pages.join("")).toBe(text)
      }),
    )
  })

  test("V2 shell history stays readable (command+output); hidden tool inputs stay excluded", async () => {
    await run(
      Effect.gen(function* () {
        yield* seedBase
        // V2 Shell is a TOP-LEVEL conversational message: to-llm-message.ts already
        // projects it as `Shell command: <command>\n\n<output>` and search-text.ts
        // indexes both, so command+output are model-visible history. AC-11's
        // "secret tool input" exclusion targets hidden AssistantTool state.input.
        yield* insertV2("msg_p0_shell", "shell", {
          command: 'curl -H "Authorization: Bearer secret-token-123" https://example.test',
          output: "ok: 200",
          time: { created: 62 },
        }, 62, 1)
        const shell = yield* read({ messageID: "msg_p0_shell" })
        expect(shell.fidelity).toBe("original")
        expect(shell.text).toBe('curl -H "Authorization: Bearer secret-token-123" https://example.test\nok: 200')

        // Negative contract: hidden tool INPUT stays excluded; only the output
        // is readable evidence.
        yield* insertMessage("msg_p0_tool", { role: "assistant", time: { created: 63 } }, 63)
        yield* insertPart("prt_p0_tool", "msg_p0_tool", {
          type: "tool",
          tool: "bash",
          callID: "call_p0_tool",
          state: { status: "completed", input: { command: "cat /secret/token" }, output: "safe-output" },
          time: { start: 63 },
        }, 63)
        const toolPart = yield* read({ messageID: "msg_p0_tool", partID: "prt_p0_tool" })
        expect(toolPart.fidelity).toBe("original")
        expect(toolPart.text).toBe("safe-output")
        expect(toolPart.text).not.toContain("/secret/token")
      }),
    )
  })

  test("a source mutated between pages fails the cursor closed instead of splicing versions", async () => {
    await run(
      Effect.gen(function* () {
        yield* seedBase
        const original = "A".repeat(3000)
        yield* insertMessage("msg_p0_mutate", { role: "user", time: { created: 63 } }, 63)
        yield* insertPart("prt_p0_mutate", "msg_p0_mutate", { type: "text", text: original, time: { start: 63 } }, 63)
        const first = yield* read({ messageID: "msg_p0_mutate", partID: "prt_p0_mutate", maxBytes: 1000 })
        expect(first.hasMore).toBe(true)
        const { db } = yield* Database.Service
        // Deterministic producer version bump (+1) instead of relying on a
        // wall-clock millisecond rollover between two statements.
        const beforeVersion = yield* db
          .select({ v: PartTable.time_updated })
          .from(PartTable)
          .where(eq(PartTable.id, "prt_p0_mutate" as never))
          .get()
          .pipe(Effect.orDie)
        // Producer rewrite of the same durable part id.
        yield* db
          .update(PartTable)
          .set({
            data: { type: "text", text: "B".repeat(3000), time: { start: 63 } } as never,
            search_text: "B".repeat(3000),
            time_updated: beforeVersion!.v! + 1,
          })
          .where(eq(PartTable.id, "prt_p0_mutate" as never))
          .run()
          .pipe(Effect.orDie)
        const stale = yield* SessionSourceRead.read(db, {
          sessionID,
          messageID: "msg_p0_mutate",
          partID: "prt_p0_mutate",
          maxBytes: 1000,
          cursor: first.nextCursor!,
        }).pipe(Effect.flip)
        expect(String((stale as { message?: string }).message)).toContain("stale")
        // a fresh read of the mutated source works (no permanent lockout)
        const fresh = yield* read({ messageID: "msg_p0_mutate", partID: "prt_p0_mutate", maxBytes: 1000 })
        expect(fresh.text?.startsWith("B")).toBe(true)
      }),
    )
  })

  test("JSON1 cost attribution on a 10 MiB part (receipt only; no timing gates)", async () => {
    await run(
      Effect.gen(function* () {
        yield* seedBase
        const output = "p".repeat(10 * 1024 * 1024)
        yield* insertMessage("msg_p0_attr", { role: "assistant", time: { created: 64 } }, 64)
        yield* insertPart("prt_p0_attr", "msg_p0_attr", {
          type: "tool",
          tool: "bash",
          callID: "call_p0_attr",
          state: { status: "completed", input: { command: "x" }, output, title: "t", metadata: {}, time: { start: 1, end: 2 } },
        }, 64)
        const { db } = yield* Database.Service
        const expressions: Record<string, ReturnType<typeof sql>> = {
          lengthOnly: sql`SELECT length(json_extract(data, '$.state.output')) AS v FROM part WHERE id = 'prt_p0_attr'`,
          substrPage: sql`SELECT substr(json_extract(data, '$.state.output'), 1, 8192) AS v FROM part WHERE id = 'prt_p0_attr'`,
          jsonValid: sql`SELECT json_valid(data) AS v FROM part WHERE id = 'prt_p0_attr'`,
          topLevelKeys: sql`SELECT json_extract(data, '$.type') AS t, json_extract(data, '$.tool') AS tl, json_extract(data, '$.callID') AS c FROM part WHERE id = 'prt_p0_attr'`,
          unconditionalMeta: sql`SELECT json_extract(data, '$.state.metadata.action') AS a, json_extract(data, '$.state.metadata.display.lineStart') AS s FROM part WHERE id = 'prt_p0_attr'`,
          gatedMeta: sql`SELECT CASE WHEN json_extract(data, '$.type') = 'tool' AND json_extract(data, '$.tool') = 'read' THEN json_extract(data, '$.state.metadata.action') END AS a FROM part WHERE id = 'prt_p0_attr'`,
          likePrefix: sql`SELECT (data LIKE '{"$cdbRef":%') AS v FROM part WHERE id = 'prt_p0_attr'`,
        }
        const report: Record<string, unknown> = {}
        for (const [name, statement] of Object.entries(expressions)) {
          const samples: number[] = []
          for (let i = 0; i < 7; i++) {
            const startedAt = performance.now()
            yield* db.all(statement)
            samples.push(performance.now() - startedAt)
          }
          const sorted = [...samples].toSorted((a, b) => a - b)
          report[name] = {
            medianMs: Math.round((sorted[Math.floor(sorted.length / 2)] ?? 0) * 100) / 100,
            p95Ms: Math.round((sorted[Math.floor(sorted.length * 0.95)] ?? 0) * 100) / 100,
          }
        }

        const extra: Record<string, ReturnType<typeof sql>> = {
          lengthData: sql`SELECT length(data) AS v FROM part WHERE id = 'prt_p0_attr'`,
          combinedProbeChunk: sql`SELECT json_extract(p.data, '$.type') AS t, json_extract(p.data, '$.tool') AS tl, json_extract(p.data, '$.callID') AS c, p.time_updated AS ver, substr(json_extract(p.data, '$.state.output'), 1, 8193) AS chunk FROM part p WHERE p.id = 'prt_p0_attr'`,
          combinedGated: sql`SELECT CASE WHEN json_extract(p.data, '$.type') = 'tool' AND json_extract(p.data, '$.tool') = 'read' THEN json_extract(p.data, '$.state.metadata.action') END AS a, substr(json_extract(p.data, CASE json_extract(p.data, '$.type') WHEN 'text' THEN '$.text' ELSE '$.state.output' END), 1, 8193) AS chunk FROM part p WHERE p.id = 'prt_p0_attr'`,
          childAggregate: sql`SELECT max(time_updated) AS v, count(*) AS n FROM part WHERE session_id = ${sessionID} AND message_id = 'msg_p0_attr'`,
        }
        for (const [name, statement] of Object.entries(extra)) {
          const samples: number[] = []
          for (let i = 0; i < 7; i++) {
            const startedAt = performance.now()
            yield* db.all(statement)
            samples.push(performance.now() - startedAt)
          }
          const sorted = [...samples].toSorted((a, b) => a - b)
          report[name] = {
            medianMs: Math.round((sorted[Math.floor(sorted.length / 2)] ?? 0) * 100) / 100,
            p95Ms: Math.round((sorted[Math.floor(sorted.length * 0.95)] ?? 0) * 100) / 100,
          }
        }
        console.log("P0_JSON1_ATTRIBUTION", JSON.stringify(report))
      }),
    )
  })

  test("same-millisecond and forged cursors: documented residual vs typed rejection", async () => {
    await run(
      Effect.gen(function* () {
        yield* seedBase
        const text = "A".repeat(3000)
        yield* insertMessage("msg_p0_samems", { role: "user", time: { created: 65 } }, 65)
        yield* insertPart("prt_p0_samems", "msg_p0_samems", { type: "text", text, time: { start: 65 } }, 65)
        const { db } = yield* Database.Service
        // A) producer rewrite with a CHANGED producer version (time_updated+1):
        // typed stale rejection. Explicit +1 keeps this deterministic instead of
        // relying on wall-clock millisecond rollover between two statements.
        yield* insertMessage("msg_p0_samems_a", { role: "user", time: { created: 64 } }, 64)
        yield* insertPart("prt_p0_samems_a", "msg_p0_samems_a", { type: "text", text: "A".repeat(3000), time: { start: 64 } }, 64)
        const beforeA = yield* db.select({ v: PartTable.time_updated }).from(PartTable).where(eq(PartTable.id, "prt_p0_samems_a" as never)).get().pipe(Effect.orDie)
        const versioned = yield* read({ messageID: "msg_p0_samems_a", partID: "prt_p0_samems_a", maxBytes: 1000 })
        expect(versioned.hasMore).toBe(true)
        yield* db
          .update(PartTable)
          .set({
            data: { type: "text", text: "B".repeat(2000), time: { start: 64 } } as never,
            search_text: "B".repeat(2000),
            time_updated: beforeA!.v! + 1,
          })
          .where(eq(PartTable.id, "prt_p0_samems_a" as never))
          .run()
          .pipe(Effect.orDie)
        const stale = yield* SessionSourceRead.read(db, {
          sessionID,
          messageID: "msg_p0_samems_a",
          partID: "prt_p0_samems_a",
          maxBytes: 1000,
          cursor: versioned.nextCursor!,
        }).pipe(Effect.flip)
        expect(String((stale as { message?: string }).message)).toContain("stale")

        // B) same-millisecond rewrite pinned to an identical time_updated where
        // the old offset is now beyond the source: typed out-of-range rejection.
        const before = yield* db.select({ v: PartTable.time_updated }).from(PartTable).where(eq(PartTable.id, "prt_p0_samems" as never)).get().pipe(Effect.orDie)
        const first = yield* read({ messageID: "msg_p0_samems", partID: "prt_p0_samems", maxBytes: 1000 })
        expect(first.hasMore).toBe(true)
        yield* db
          .update(PartTable)
          .set({
            data: { type: "text", text: "B".repeat(400), time: { start: 65 } } as never,
            search_text: "B".repeat(400),
            time_updated: before!.v!,
          })
          .where(eq(PartTable.id, "prt_p0_samems" as never))
          .run()
          .pipe(Effect.orDie)
        const outOfRange = yield* SessionSourceRead.read(db, {
          sessionID,
          messageID: "msg_p0_samems",
          partID: "prt_p0_samems",
          maxBytes: 1000,
          cursor: first.nextCursor!,
        }).pipe(Effect.flip)
        expect(String((outOfRange as { message?: string }).message)).toContain("stale")

        // C) DOCUMENTED RESIDUAL: a same-millisecond rewrite that keeps the old
        // offset in range is undetectable because `time_updated` is the only
        // producer-owned version and has millisecond granularity. The read must
        // stay bounded and must not crash or loop; this is best-effort revision
        // matching, NOT absolute snapshot safety.
        yield* insertMessage("msg_p0_residual", { role: "user", time: { created: 66 } }, 66)
        yield* insertPart("prt_p0_residual", "msg_p0_residual", { type: "text", text: "C".repeat(3000), time: { start: 66 } }, 66)
        const residualFirst = yield* read({ messageID: "msg_p0_residual", partID: "prt_p0_residual", maxBytes: 1000 })
        const residualBefore = yield* db.select({ v: PartTable.time_updated }).from(PartTable).where(eq(PartTable.id, "prt_p0_residual" as never)).get().pipe(Effect.orDie)
        yield* db
          .update(PartTable)
          .set({
            data: { type: "text", text: "D".repeat(2000), time: { start: 66 } } as never,
            search_text: "D".repeat(2000),
            time_updated: residualBefore!.v!,
          })
          .where(eq(PartTable.id, "prt_p0_residual" as never))
          .run()
          .pipe(Effect.orDie)
        const residual = yield* SessionSourceRead.read(db, {
          sessionID,
          messageID: "msg_p0_residual",
          partID: "prt_p0_residual",
          maxBytes: 1000,
          cursor: residualFirst.nextCursor!,
        })
        expect(residual.fidelity).toBe("original")
        expect(Buffer.byteLength(residual.text ?? "", "utf8")).toBeLessThanOrEqual(1000)

        // forged cursors: unsafe integer offsets are malformed, never JS defects
        const forged = Buffer.from(JSON.stringify({ v: 1, f: "x".repeat(16), o: 1e20 }), "utf8").toString("base64url")
        const malformed = yield* SessionSourceRead.read(db, {
          sessionID,
          messageID: "msg_p0_samems",
          partID: "prt_p0_samems",
          maxBytes: 1000,
          cursor: forged,
        }).pipe(Effect.flip)
        expect(String((malformed as { message?: string }).message)).toContain("cursor")
      }),
    )
  })

  test("V1 message-level reads detect child-part mutation even when the parent timestamp is unchanged", async () => {
    await run(
      Effect.gen(function* () {
        yield* seedBase
        const text = "child-A".repeat(500) // 3500 chars in one text part
        yield* insertMessage("msg_p0_child", { role: "user", time: { created: 66 } }, 66)
        yield* insertPart("prt_p0_child", "msg_p0_child", { type: "text", text, time: { start: 66 } }, 66)
        const { db } = yield* Database.Service
        const first = yield* read({ messageID: "msg_p0_child", maxBytes: 1000 })
        expect(first.hasMore).toBe(true)
        const parentBefore = yield* db
          .select({ v: MessageTable.time_updated })
          .from(MessageTable)
          .where(eq(MessageTable.id, "msg_p0_child" as never))
          .get()
          .pipe(Effect.orDie)
        // child part rewrite; parent message row is NOT touched
        yield* db
          .update(PartTable)
          .set({
            data: { type: "text", text: "child-B".repeat(400), time: { start: 66 } } as never,
            search_text: "child-B".repeat(400),
          })
          .where(eq(PartTable.id, "prt_p0_child" as never))
          .run()
          .pipe(Effect.orDie)
        const parentAfter = yield* db
          .select({ v: MessageTable.time_updated })
          .from(MessageTable)
          .where(eq(MessageTable.id, "msg_p0_child" as never))
          .get()
          .pipe(Effect.orDie)
        expect(parentAfter!.v).toBe(parentBefore!.v)
        const stale = yield* SessionSourceRead.read(db, {
          sessionID,
          messageID: "msg_p0_child",
          maxBytes: 1000,
          cursor: first.nextCursor!,
        }).pipe(Effect.flip)
        expect(String((stale as { message?: string }).message)).toContain("stale")
      }),
    )
  })

  test("V1 message-level text-part concatenation is deterministic at larger part counts", async () => {
    await run(
      Effect.gen(function* () {
        yield* seedBase
        yield* insertMessage("msg_p0_order", { role: "user", time: { created: 67 } }, 67)
        const expected: string[] = []
        for (let i = 0; i < 20; i++) {
          const text = `part-${String(i).padStart(2, "0")}`
          expected.push(text)
          // interleave creation times so timestamp order differs from id order
          yield* insertPart(`prt_p0_order_${String(i).padStart(2, "0")}`, "msg_p0_order", { type: "text", text, time: { start: 1000 - i } }, 1000 - i)
        }
        const result = yield* read({ messageID: "msg_p0_order", maxBytes: 65536 })
        expect(result.fidelity).toBe("original")
        expect(result.text).toBe(expected.join("\n"))
      }),
    )
  })
