/**
 * T10 production-dispatch refusal. This tests the safety of *not* advertising
 * enforced mode when native/Code/MCP/formatter coverage is still incomplete.
 * It does NOT prove an approved tool can run in enforced mode.
 */
import { describe, expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import { Supervision } from "@opencode-ai/schema/supervision"
import { SessionID } from "@opencode-ai/schema/session-id"
import { ProjectID } from "@opencode-ai/schema/project-id"
import { WorkspaceID } from "@opencode-ai/schema/workspace-id"
import { Provider } from "@opencode-ai/schema/provider"
import { Model } from "@opencode-ai/schema/model"
import type { Interface as Repository } from "@opencode-ai/core/supervision/repository"
import { makeSupervisionDispatchFence, SupervisionDispatchRefused } from "../../src/supervision/dispatch-fence"

const workerSessionID = SessionID.make("ses_dispatch_quarantine_worker")
const scope: Supervision.Scope = {
  workerSessionID, projectID: ProjectID.make("prj_dispatch_quarantine"),
  workspaceID: WorkspaceID.make("wrk_dispatch_quarantine"),
  directory: "/disposable/dispatch/quarantine",
}
const pair: Supervision.Pair = {
  key: { workerSessionID, supervisionID: Supervision.ID.create(), epoch: 1 },
  scope, auditorSessionID: null, enabled: true, revision: 1,
  objectiveRevision: 1,
  policy: {
    tier: "guidance", allowCrossRoute: false,
    model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("test-model") }),
  },
  createdAt: 1, updatedAt: 1,
}
function fixture() {
  let current: Supervision.Pair | undefined
  let storageUnavailable = false
  let reads = 0
  const repository = {
    current: (requested: Supervision.Scope) => {
      reads++
      if (requested !== scope) throw new Error("test fixture scope pointer changed")
      if (storageUnavailable) return Effect.fail(new Error("injected storage fault"))
      return Effect.succeed(current)
    },
  } as unknown as Pick<Repository, "current">
  return {
    fence: makeSupervisionDispatchFence({ scope, repository }),
    setPair: (next: Supervision.Pair | undefined) => { current = next },
    breakStorage: () => { storageUnavailable = true },
    reads: () => reads,
  }
}
const provider = { source: "provider_tool", name: "write", callID: "call_one" } as const
const nested = { source: "nested_capability", name: "code.native_write", callID: "call_nested" } as const

describe("CSM T10 pre-execution route quarantine", () => {
  test("unpaired or disabled/guidance workers remain dispatchable, no spurious enforcement", async () => {
    const f = fixture()
    expect(Exit.isSuccess(await Effect.runPromiseExit(f.fence.preflight))).toBe(true)
    f.setPair({ ...pair, enabled: false, policy: { ...pair.policy, tier: "enforced" } })
    expect(Exit.isSuccess(await Effect.runPromiseExit(f.fence.allow(provider)))).toBe(true)
    f.setPair(pair)
    expect(Exit.isSuccess(await Effect.runPromiseExit(f.fence.allow(nested)))).toBe(true)
    expect(f.reads()).toBe(3)
  })

  test("synthetic enforced row must refuse the provider request before tools are exposed", async () => {
    const f = fixture()
    f.setPair({ ...pair, policy: { ...pair.policy, tier: "enforced" } })
    const result = await Effect.runPromiseExit(f.fence.preflight)
    expect(Exit.isFailure(result)).toBe(true)
    expect(result.toString()).toContain("enforcement_not_implemented_for_route")
  })

  test("policy promoted after provider tool manifest was created is rechecked on each invocation", async () => {
    const f = fixture()
    f.setPair(pair)
    expect(Exit.isSuccess(await Effect.runPromiseExit(f.fence.preflight))).toBe(true)
    f.setPair({ ...pair, policy: { ...pair.policy, tier: "enforced" } })
    expect(Exit.isFailure(await Effect.runPromiseExit(f.fence.allow(provider)))).toBe(true)
    expect(Exit.isFailure(await Effect.runPromiseExit(f.fence.allow(nested)))).toBe(true)
  })

  test("durable DB failure cannot turn unknown enforced status into authorization", async () => {
    const f = fixture()
    f.breakStorage()
    const result = await Effect.runPromiseExit(f.fence.allow(provider))
    expect(Exit.isFailure(result)).toBe(true)
    expect(result.toString()).toContain("supervision_state_unavailable")
  })
})
