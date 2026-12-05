import { describe, expect, test } from "bun:test"
import { SessionMetadataOwnership } from "@opencode-ai/core/session/metadata-ownership"

describe("Session metadata ownership", () => {
  test("legacy persisted auto routing does not lock the human out of an OXP worker", () => {
    const legacy = {
      workerDelegation: {
        producer: "oxp",
        principalRef: "oxp:existing-principal",
        invocationRef: "oxp-inv:original-turn",
        rootRef: "approved-root",
        agent: "yolo",
        model: { providerID: "openai", modelID: "gpt-6-luna", routeIntent: { kind: "auto" } },
        nestedDelegation: false,
      },
    }
    const resolved = SessionMetadataOwnership.workerDelegation(legacy)
    expect(resolved?.model.routeIntent).toEqual({ kind: "strategy" })
    expect(SessionMetadataOwnership.isHumanControllableWorker(legacy)).toBe(true)
    expect(SessionMetadataOwnership.isProducerOwned(legacy)).toBe(true)
    expect(SessionMetadataOwnership.sameWorkerDelegationModel(resolved!.model, {
      providerID: "openai", modelID: "gpt-6-luna", routeIntent: { kind: "strategy" },
    })).toBe(true)
    expect(SessionMetadataOwnership.isHumanControllableWorker({
      workerDelegation: { ...legacy.workerDelegation, model: {
        providerID: "openai", modelID: "gpt-6-luna", routeIntent: { kind: "malformed" },
      } },
    })).toBe(false)
  })

  test("human worker control does not transfer producer ownership or bypass mixed/malformed origins", () => {
    const metadata = SessionMetadataOwnership.delegatedWorker({
      producer: "oxp",
      principalRef: "principal",
      invocationRef: "invocation",
      rootRef: "root",
      agent: "build",
      model: { providerID: "test", modelID: "model" },
      nestedDelegation: false,
    })
    expect(SessionMetadataOwnership.isHumanControllableWorker(metadata)).toBe(true)
    expect(SessionMetadataOwnership.isProducerOwned(metadata)).toBe(true)
    for (const value of [
      undefined,
      {},
      { workerDelegation: {} },
      { ...metadata, specialAgent: "auditor" },
      { ...metadata, scheduledTaskID: "task" },
    ]) {
      expect(SessionMetadataOwnership.isHumanControllableWorker(value)).toBe(false)
    }
  })
  test("special-agent classification is string-only and fails closed for unknown kinds", () => {
    expect(SessionMetadataOwnership.isSpecialAgent({ specialAgent: "future_agent" })).toBe(true)
    expect(SessionMetadataOwnership.specialAgentKind({ specialAgent: "future_agent" })).toBe("future_agent")
    expect(
      SessionMetadataOwnership.specialAgentOwnerID({
        specialAgent: "future_agent",
        specialAgentOwnerID: "owner-1",
      }),
    ).toBe("owner-1")
    expect(
      SessionMetadataOwnership.specialAgentOwnerKind({
        specialAgent: "future_agent",
        specialAgentOwnerKind: "session",
      }),
    ).toBe("session")
    expect(SessionMetadataOwnership.isSpecialAgent({ specialAgent: 1 })).toBe(false)
    expect(SessionMetadataOwnership.specialAgentOwnerID({ specialAgentOwnerID: "spoof" })).toBeUndefined()
    expect(SessionMetadataOwnership.isSpecialAgent(undefined)).toBe(false)
  })

  test("scheduled-task aggregate ownership fails closed on partial protected metadata", () => {
    expect(SessionMetadataOwnership.hasScheduledTaskOrigin({ scheduledTaskID: "stk_real" })).toBe(true)
    expect(SessionMetadataOwnership.hasScheduledTaskOrigin({ scheduledTaskRunID: "str_real" })).toBe(true)
    expect(
      SessionMetadataOwnership.isProducerOwned({
        scheduledTaskID: "stk_real",
        scheduledTaskRunID: "str_real",
      }),
    ).toBe(true)
    expect(SessionMetadataOwnership.isProducerOwned({ ordinary: true })).toBe(false)
  })

  test("public creation cannot mint producer-owned Session identity", () => {
    expect(
      SessionMetadataOwnership.forPublicCreate({
        ordinary: "keep",
        scheduledTaskID: "stk_spoof",
        scheduledTaskRunID: "str_spoof",
        specialAgent: "goal_auditor",
        specialAgentOwnerKind: "goal",
        specialAgentOwnerID: "owner",
        workerDelegation: {
          producer: "oxp",
          principalRef: "principal",
          invocationRef: "invocation",
          rootRef: "root",
          agent: "build",
          model: { providerID: "p", modelID: "m" },
          nestedDelegation: false,
        },
        goalID: "goal_spoof",
        parentSessionID: "ses_spoof",
      }),
    ).toEqual({ ordinary: "keep" })
  })

  test("replacement stays replacement semantics for caller-owned keys while preserving scheduled origin", () => {
    expect(
      SessionMetadataOwnership.replaceCallerOwned(
        {
          ordinaryOld: true,
          scheduledTaskID: "stk_real",
          scheduledTaskRunID: "str_real",
        },
        {
          ordinaryNew: true,
          scheduledTaskID: "stk_spoof",
          scheduledTaskRunID: "str_spoof",
        },
      ),
    ).toEqual({
      ordinaryNew: true,
      scheduledTaskID: "stk_real",
      scheduledTaskRunID: "str_real",
    })
  })

  test("replacement cannot invent producer origin on an ordinary Session", () => {
    expect(
      SessionMetadataOwnership.replaceCallerOwned(
        { ordinaryOld: true },
        {
          ordinaryNew: true,
          scheduledTaskID: "stk_spoof",
          specialAgent: "goal_auditor",
          specialAgentOwnerID: "owner",
        },
      ),
    ).toEqual({ ordinaryNew: true })
  })

  test("special-agent relation metadata survives caller replacement", () => {
    expect(
      SessionMetadataOwnership.replaceCallerOwned(
        {
          specialAgent: "goal_auditor",
          specialAgentOwnerKind: "goal",
          specialAgentOwnerID: "ses_parent\u0000goal_real",
          goalID: "goal_real",
          parentSessionID: "ses_parent",
          ordinaryOld: true,
        },
        {
          specialAgent: "prompt_revisor",
          specialAgentOwnerID: "spoof",
          goalID: "goal_spoof",
          parentSessionID: "ses_spoof",
          ordinaryNew: true,
        },
      ),
    ).toEqual({
      specialAgent: "goal_auditor",
      specialAgentOwnerKind: "goal",
      specialAgentOwnerID: "ses_parent\u0000goal_real",
      goalID: "goal_real",
      parentSessionID: "ses_parent",
      ordinaryNew: true,
    })
  })

  test("derived Sessions retain caller metadata but drop producer origin", () => {
    const nested = { strictSubagentModelPolicy: true }
    const source = {
      ordinary: "keep",
      localMcp: nested,
      scheduledTaskID: "stk_real",
      scheduledTaskRunID: "str_real",
      workerDelegation: {
        producer: "oxp",
        principalRef: "principal",
        invocationRef: "invocation",
        rootRef: "root",
        agent: "build",
        model: { providerID: "p", modelID: "m" },
        nestedDelegation: false,
      },
    }
    const derived = SessionMetadataOwnership.forDerivedSession(source)
    expect(derived).toEqual({
      ordinary: "keep",
      localMcp: { strictSubagentModelPolicy: true },
    })
    expect((derived?.localMcp as typeof nested) === nested).toBe(false)

    expect(
      SessionMetadataOwnership.forDerivedSession({
        specialAgent: "goal_auditor",
        specialAgentOwnerKind: "goal",
        specialAgentOwnerID: "owner",
        goalID: "goal_real",
        parentSessionID: "ses_parent",
      }),
    ).toBeUndefined()
  })

  test("worker delegation origin is protected, parsed explicitly, and preserved across caller replacement", () => {
    const origin = {
      producer: "oxp",
      principalRef: "oxp:connector",
      invocationRef: "invocation-1",
      rootRef: "root-1",
      agent: "build",
      model: {
        providerID: "workbuddy",
        modelID: "deepseek-v4.1-flash",
        accountID: "wb-account",
        variant: "max",
      },
      nestedDelegation: false,
    } as const
    const metadata = SessionMetadataOwnership.delegatedWorker({
      ...origin,
      metadata: { ordinary: true, workerDelegation: { producer: "spoof" } },
    })
    expect(SessionMetadataOwnership.workerDelegation(metadata)).toEqual({
      ...origin,
      model: {
        ...origin.model,
        routeIntent: {
          kind: "account",
          accountID: "wb-account",
          pin: "hard",
        },
      },
    })
    expect(SessionMetadataOwnership.isProducerOwned(metadata)).toBe(true)
    expect(
      SessionMetadataOwnership.replaceCallerOwned(metadata, {
        ordinary: "next",
        workerDelegation: { producer: "spoof" },
      }),
    ).toEqual({
      ordinary: "next",
      workerDelegation: origin,
    })

    const rebound = SessionMetadataOwnership.rebindDelegatedWorkerModel(metadata, {
      providerID: "opencode-go",
      modelID: "deepseek-r2",
      accountID: "go-account",
      variant: "high",
    })
    expect(rebound?.ordinary).toBe(true)
    expect(SessionMetadataOwnership.workerDelegation(rebound)).toEqual({
      ...origin,
      model: {
        providerID: "opencode-go",
        modelID: "deepseek-r2",
        accountID: "go-account",
        variant: "high",
        routeIntent: {
          kind: "account",
          accountID: "go-account",
          pin: "hard",
        },
      },
    })
  })

  test("worker delegation route intent canonicalizes legacy, Public, and explicit account selections", () => {
    expect(
      SessionMetadataOwnership.normalizeWorkerDelegationModel({
        providerID: "opencode",
        modelID: "model-a",
      }),
    ).toEqual({
      providerID: "opencode",
      modelID: "model-a",
      routeIntent: { kind: "strategy" },
    })

    expect(
      SessionMetadataOwnership.normalizeWorkerDelegationModel({
        providerID: "opencode-go",
        modelID: "model-a",
        accountID: "acct-a",
      }),
    ).toEqual({
      providerID: "opencode-go",
      modelID: "model-a",
      accountID: "acct-a",
      routeIntent: { kind: "account", accountID: "acct-a", pin: "hard" },
    })

    expect(
      SessionMetadataOwnership.normalizeWorkerDelegationModel({
        providerID: "opencode",
        modelID: "model-a",
        routeIntent: { kind: "public" },
      }),
    ).toEqual({
      providerID: "opencode",
      modelID: "model-a",
      routeIntent: { kind: "public" },
    })

    expect(
      SessionMetadataOwnership.normalizeWorkerDelegationModel({
        providerID: "opencode-go",
        modelID: "model-a",
        routeIntent: { kind: "account", accountID: "acct-a" },
      }),
    ).toEqual({
      providerID: "opencode-go",
      modelID: "model-a",
      accountID: "acct-a",
      routeIntent: { kind: "account", accountID: "acct-a" },
    })
  })

  test("worker delegation route/account conflicts stay producer-owned but fail closed", () => {
    for (const routeIntent of [
      { kind: "public" } as const,
      { kind: "strategy" } as const,
      { kind: "account", accountID: "acct-b", pin: "hard" } as const,
    ]) {
      const metadata = {
        workerDelegation: {
          producer: "oxp",
          principalRef: "principal",
          invocationRef: "invocation",
          rootRef: "root",
          agent: "build",
          model: {
            providerID: "opencode-go",
            modelID: "model-a",
            accountID: "acct-a",
            routeIntent,
          },
          nestedDelegation: false,
        },
      }
      expect(SessionMetadataOwnership.hasWorkerDelegationOrigin(metadata)).toBe(true)
      expect(SessionMetadataOwnership.workerDelegation(metadata)).toBeUndefined()
    }
  })

  test("worker delegation model equality is route-aware and treats omitted explicit account pin as hard", () => {
    expect(
      SessionMetadataOwnership.sameWorkerDelegationModel(
        {
          providerID: "opencode-go",
          modelID: "model-a",
          accountID: "acct-a",
        },
        {
          providerID: "opencode-go",
          modelID: "model-a",
          routeIntent: { kind: "account", accountID: "acct-a" },
        },
      ),
    ).toBe(true)

    expect(
      SessionMetadataOwnership.sameWorkerDelegationModel(
        {
          providerID: "opencode",
          modelID: "model-a",
          routeIntent: { kind: "public" },
        },
        {
          providerID: "opencode",
          modelID: "model-a",
          routeIntent: { kind: "strategy" },
        },
      ),
    ).toBe(false)
  })

  test("malformed worker delegation metadata remains producer-owned but yields no executable policy", () => {
    const metadata = { workerDelegation: { producer: "oxp" } }
    expect(SessionMetadataOwnership.hasWorkerDelegationOrigin(metadata)).toBe(true)
    expect(SessionMetadataOwnership.isProducerOwned(metadata)).toBe(true)
    expect(SessionMetadataOwnership.workerDelegation(metadata)).toBeUndefined()
  })

  test("task child capability binds an ordinary child without transferring producer ownership", () => {
    const metadata = SessionMetadataOwnership.taskChild({
      parentSessionID: "ses_parent",
      agent: "build",
      model: { providerID: "test", modelID: "model" },
      supervised: false,
    })
    expect(SessionMetadataOwnership.taskChildCapability(metadata)).toEqual({
      parentSessionID: "ses_parent",
      agent: "build",
      model: {
        providerID: "test",
        modelID: "model",
        routeIntent: { kind: "strategy" },
      },
      supervised: false,
    })
    expect(SessionMetadataOwnership.isHumanControllableTaskChild(metadata)).toBe(true)
    expect(SessionMetadataOwnership.isHumanPromptableChild(metadata)).toBe(true)
    // An interactive capability is not producer identity.
    expect(SessionMetadataOwnership.isProducerOwned(metadata)).toBe(false)
    expect(SessionMetadataOwnership.isHumanControllableWorker(metadata)).toBe(false)
    expect(SessionMetadataOwnership.hasWorkerDelegationOrigin(metadata)).toBe(false)
    expect(SessionMetadataOwnership.hasTaskChildCapability(metadata)).toBe(true)
    expect(SessionMetadataOwnership.isHumanControllableTaskChildSession({
      parentID: "ses_parent", agent: "build", metadata,
    })).toBe(true)
    expect(SessionMetadataOwnership.isHumanControllableTaskChildSession({
      parentID: "ses_foreign", agent: "build", metadata,
    })).toBe(false)
    expect(SessionMetadataOwnership.isHumanControllableTaskChildSession({
      parentID: "ses_parent", agent: "explore", metadata,
    })).toBe(false)
    expect(SessionMetadataOwnership.isHumanControllableTaskChildSession({
      agent: "build", metadata,
    })).toBe(false)
  })

  test("task child capability fails closed for mixed, malformed, or forged envelopes", () => {
    const valid = SessionMetadataOwnership.taskChild({
      parentSessionID: "ses_parent",
      agent: "build",
      model: { providerID: "test", modelID: "model" },
      supervised: true,
    })
    expect(SessionMetadataOwnership.isHumanControllableTaskChild({ ...valid, specialAgent: "auditor" })).toBe(false)
    expect(SessionMetadataOwnership.isHumanControllableTaskChild({ ...valid, specialAgent: 12 })).toBe(false)
    expect(SessionMetadataOwnership.isHumanControllableTaskChild({ ...valid, specialAgentOwnerID: "spoof" })).toBe(false)
    expect(SessionMetadataOwnership.isHumanControllableTaskChildSession({
      parentID: "ses_parent", agent: "dreamer", metadata: { ...valid, taskChild: {
        ...SessionMetadataOwnership.taskChildCapability(valid), agent: "dreamer",
      } },
    })).toBe(false)
    expect(SessionMetadataOwnership.isHumanControllableTaskChild({ ...valid, scheduledTaskID: "stk_1" })).toBe(false)
    expect(
      SessionMetadataOwnership.isHumanControllableTaskChild({
        ...valid,
        workerDelegation: { producer: "oxp" },
      }),
    ).toBe(false)
    expect(SessionMetadataOwnership.isHumanPromptableChild({ ...valid, workerDelegation: { producer: "oxp" } })).toBe(
      false,
    )
    expect(SessionMetadataOwnership.taskChildCapability({ taskChild: {} })).toBeUndefined()
    expect(SessionMetadataOwnership.hasTaskChildCapability({ taskChild: {} })).toBe(true)
    expect(SessionMetadataOwnership.isHumanControllableTaskChild(undefined)).toBe(false)
    expect(SessionMetadataOwnership.isHumanControllableTaskChild({})).toBe(false)
  })

  test("task child capability cannot be minted through public creation", () => {
    const forged = SessionMetadataOwnership.taskChild({
      parentSessionID: "ses_parent",
      agent: "build",
      model: { providerID: "test", modelID: "model" },
      supervised: false,
    })
    expect(SessionMetadataOwnership.forPublicCreate(forged)).toEqual({})
  })

  test("special-agent producer identity wins over extra metadata", () => {
    expect(
      SessionMetadataOwnership.specialAgent({
        agent: "goal_auditor",
        ownerKind: "goal",
        ownerID: "real-owner",
        metadata: {
          specialAgent: "prompt_revisor",
          specialAgentOwnerKind: "session",
          specialAgentOwnerID: "spoof-owner",
          goalID: "goal_real",
        },
      }),
    ).toEqual({
      specialAgent: "goal_auditor",
      specialAgentOwnerKind: "goal",
      specialAgentOwnerID: "real-owner",
      goalID: "goal_real",
    })
  })
})
