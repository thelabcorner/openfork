import { describe, expect, test } from "bun:test"
import { makeV1SpecialAgentAnchor } from "@/special-agent/v1-anchor"
import { isHostOwnedSpecialAgent } from "@/special-agent/hosted-route-policy"
import { SessionID } from "@/session/schema"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"

describe("CSM auditor routing identity", () => {
  test("supervision auditor is a request-local host-owned special agent", () => {
    expect(isHostOwnedSpecialAgent("supervision-auditor")).toBe(true)
  })

  test("supervision auditor anchor never carries human ownership", () => {
    const anchor = makeV1SpecialAgentAnchor({
      sessionID: SessionID.make("ses_supervision_anchor"),
      agent: "supervision_auditor",
      model: { providerID: ProviderV2.ID.make("provider"), modelID: ModelV2.ID.make("model") },
    })
    expect(anchor.provenance).toEqual({ owner: "host", source: "special-agent.supervision-auditor" })
    expect(anchor.agent).toBe("supervision-auditor")
  })
})
