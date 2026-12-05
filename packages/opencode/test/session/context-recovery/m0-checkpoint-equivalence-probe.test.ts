/**
 * M0 probe: canonical admitted/pending/failed/legacy checkpoint equivalence
 * against the production effective-history selector (MessageV2.filterCompacted)
 * and the canonical admission predicate (hasUsableCompactionCheckpoint), with
 * no Core->opencode import cycle (both modules here depend only on core types).
 *
 * Core's packages/core/src/session/v1-compaction-checkpoint.ts duplicates the
 * admission rule privately (usableCheckpoint); that duplication is audited in
 * the M0 baseline rather than imported, because that file is concurrently
 * edited untracked work.
 */
import { describe, expect, test } from "bun:test"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { hasUsableCompactionCheckpoint } from "@/session/compaction-checkpoint"
import { MessageV2 } from "@/session/message-v2"

type Fake = SessionV1.WithParts
const message = (id: string, role: "user" | "assistant", extras: object = {}, parts: object[] = []) =>
  ({ info: { id, role, ...extras }, parts }) as Fake

const olderUser = message("u0", "user", {}, [{ type: "text", text: "M0-CONSTRAINT-SENTINEL: keep the rules." }])
const olderAssistant = message("a0", "assistant", { parentID: "u0", finish: "end_turn" }, [
  { type: "text", text: "Working." },
])
const legacyMarker = message("c0", "user", {}, [{ type: "compaction" }])
const pendingMarker = message("c0", "user", {}, [{ type: "compaction", pending: true }])
const promotedMarker = message("c0", "user", {}, [{ type: "compaction", pending: false }])
const mismatchedMarker = message("c0", "user", {}, [{ type: "compaction", pending: false, checkpoint_message_id: "other" }])
const tailUser = message("u1", "user", {}, [{ type: "text", text: "Continue." }])

const summary = (id: string, parts: object[], extra: object = {}) =>
  message(id, "assistant", { parentID: "c0", summary: true, finish: "end_turn", ...extra }, parts)

const boundaryIDs = (history: Fake[]) => MessageV2.filterCompacted(history).map((item) => String(item.info.id))

describe("M0 checkpoint admission equivalence", () => {
  test("admitted summaries truncate at the marker; every non-admitted form keeps full history", () => {
    const cases: Array<{ name: string; checkpoint: Fake; usable: boolean }> = [
      { name: "admitted end_turn custom text", checkpoint: summary("s0", [{ type: "text", text: "Keep authorization rules." }]), usable: true },
      { name: "admitted stop legacy format", checkpoint: summary("s0", [{ type: "text", text: "Provider terminal success" }], { finish: "stop" }), usable: true },
      { name: "blank summary", checkpoint: summary("s0", [{ type: "text", text: " \n\t " }]), usable: false },
      { name: "reasoning-only summary", checkpoint: summary("s0", [{ type: "reasoning", text: "internal" }]), usable: false },
      { name: "tool continuation summary", checkpoint: summary("s0", [{ type: "text", text: "summary" }, { type: "tool", tool: "bash", state: { status: "completed" } }]), usable: false },
      { name: "failed length finish", checkpoint: summary("s0", [{ type: "text", text: "partial" }], { finish: "length" }), usable: false },
      { name: "errored summary", checkpoint: summary("s0", [{ type: "text", text: "failed" }], { error: { name: "failed" } }), usable: false },
      { name: "summary flag false", checkpoint: summary("s0", [{ type: "text", text: "ordinary" }], { summary: false }), usable: false },
    ]
    for (const item of cases) {
      // admission predicate and production selector must agree on the summary
      expect(hasUsableCompactionCheckpoint(item.checkpoint)).toBe(item.usable)
      const effective = boundaryIDs([tailUser, item.checkpoint, legacyMarker, olderAssistant, olderUser])
      if (item.usable) {
        expect(effective).toEqual(["c0", "s0", "u1"])
      } else {
        expect(effective).toEqual(["u0", "a0", "c0", "s0", "u1"])
      }
    }
  })

  test("pending, mismatched and orphan forms never conceal older durable data", () => {
    const admitted = summary("s0", [{ type: "text", text: "Summary text." }])
    expect(boundaryIDs([tailUser, admitted, pendingMarker, olderAssistant, olderUser])).toEqual([
      "u0",
      "a0",
      "c0",
      "s0",
      "u1",
    ])
    // A promoted marker referencing a different/missing candidate never truncates
    // AND excludes the unpaired stale summary from the effective output; the older
    // durable history stays fully accessible (R-04: never mistake a stale
    // candidate for promoted history).
    expect(boundaryIDs([tailUser, admitted, mismatchedMarker, olderAssistant, olderUser])).toEqual([
      "u0",
      "a0",
      "c0",
      "u1",
    ])
    const orphan = message("s0", "assistant", { parentID: "unrelated", summary: true, finish: "end_turn" }, [
      { type: "text", text: "Another summary." },
    ])
    expect(hasUsableCompactionCheckpoint(orphan)).toBe(true)
    expect(boundaryIDs([tailUser, orphan, legacyMarker, olderAssistant, olderUser])).toEqual([
      "u0",
      "a0",
      "c0",
      "s0",
      "u1",
    ])
  })

  test("promoted and legacy markers both truncate exactly at the admitted summary", () => {
    const admitted = summary("s0", [{ type: "text", text: "Summary text." }])
    expect(boundaryIDs([tailUser, admitted, promotedMarker, olderAssistant, olderUser])).toEqual(["c0", "s0", "u1"])
    expect(boundaryIDs([tailUser, admitted, legacyMarker, olderAssistant, olderUser])).toEqual(["c0", "s0", "u1"])
  })

  test("two admitted compaction generations recover from before either checkpoint", () => {
    const c1 = message("c1", "user", {}, [{ type: "compaction", pending: false, checkpoint_message_id: "s1" }])
    const s1 = message("s1", "assistant", { parentID: "c1", summary: true, finish: "stop" }, [
      { type: "text", text: "Generation one." },
    ])
    const c2 = message("c2", "user", {}, [{ type: "compaction", pending: false, checkpoint_message_id: "s2" }])
    const s2 = message("s2", "assistant", { parentID: "c2", summary: true, finish: "end_turn" }, [
      { type: "text", text: "Generation two." },
    ])
    const mid = message("m1", "user", {}, [{ type: "text", text: "Middle turn." }])
    const chronological = [olderUser, olderAssistant, c1, s1, mid, c2, s2, tailUser]
    // production selector keeps only the newest admitted boundary onward
    expect(boundaryIDs([...chronological].reverse())).toEqual(["c2", "s2", "u1"])
    // but the STORED chronological order still reaches pre-boundary evidence
    expect(chronological.map((item) => String(item.info.id))).toEqual([
      "u0",
      "a0",
      "c1",
      "s1",
      "m1",
      "c2",
      "s2",
      "u1",
    ])
  })
})
