import { describe, expect, test } from "bun:test"
import { SpecialAgentSession } from "../../src/special-agent-session"

describe("CSM auditor identity", () => {
  test("supervision auditor has a closed durable identity", () => {
    expect(SpecialAgentSession.Kind.make("supervision_auditor")).toBe("supervision_auditor")
  })

  test("supervision auditor derives a distinct deterministic child identity", () => {
    const worker = SpecialAgentSession.sessionIDFor({ ownerKind: "session", ownerID: "worker-1", agent: "supervision_auditor" })
    const goal = SpecialAgentSession.sessionIDFor({ ownerKind: "goal", ownerID: "goal-1", agent: "goal_auditor" })
    expect(worker).not.toBe(goal)
    expect(SpecialAgentSession.sessionIDFor({ ownerKind: "session", ownerID: "worker-1", agent: "supervision_auditor" })).toBe(worker)
  })

  test("supervision auditor provenance is canonical host supervision provenance", () => {
    expect(SpecialAgentSession.SourceByKind.supervision_auditor).toBe("special-agent.supervision-auditor")
  })
})
