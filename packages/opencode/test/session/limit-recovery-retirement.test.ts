import { describe, expect, test } from "bun:test"
import { isRecoveryContinuationFor } from "../../src/session/limit-recovery-retirement"

const active = {
  id: "msg_limit_recovery_generation_1",
  role: "user",
  provenance: { owner: "host", source: "recovery.continuation", lifetime: "current" },
}

describe("generation-scoped continuation retirement", () => {
  test("matches only the cancelled generation's explicit host recovery input", () => {
    expect(isRecoveryContinuationFor(active, active.id)).toBe(true)
    expect(isRecoveryContinuationFor(active, "msg_limit_recovery_generation_2")).toBe(false)
    expect(isRecoveryContinuationFor({ ...active, role: "assistant" }, active.id)).toBe(false)
    expect(isRecoveryContinuationFor({ ...active, provenance: { ...active.provenance, owner: "user" } }, active.id)).toBe(false)
    expect(isRecoveryContinuationFor({ ...active, provenance: { ...active.provenance, source: "oxp.delegation" } }, active.id)).toBe(false)
    expect(isRecoveryContinuationFor({ ...active, provenance: { ...active.provenance, lifetime: "historical" } }, active.id)).toBe(false)
  })
})
