import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import {
  bindingKey,
  createBinding,
  historyBoundary,
  makeMemoryStorage,
  matchTurnHistory,
  resolveResumeEffect,
} from "../../src/claude/sessions"

const owner = {
  projectID: "proj-1",
  worktree: "/repo/proj1",
  directory: "/repo/proj1",
  cwd: "/repo/proj1",
}

function ctxFor(binding: ReturnType<typeof createBinding>) {
  return {
    ...owner,
    modelFamily: binding.modelFamily,
    settingsDigest: binding.settingsDigest,
    transcriptExists: true,
  }
}

describe("Claude binding history replaced outside this provider", () => {
  test("a checkpoint that replaced the tracked history cannot resume the old Claude transcript", async () => {
    const storage = makeMemoryStorage()
    const binding = createBinding({
      openCodeSessionID: "sess-checkpoint",
      claudeSessionID: "claude-old",
      ...owner,
      modelID: "claude-sonnet-4-5",
      settings: { theme: "dark" },
      leafUuid: "leaf-old",
      turnBoundary: { count: 2, hash: "u2" },
    })
    await Effect.runPromise(storage.write(bindingKey(binding.projectID, binding.openCodeSessionID), binding))

    const checkpoint =
      "<conversation-checkpoint>\n<summary>Continue current work</summary>\n</conversation-checkpoint>"
    const decision = await Effect.runPromise(
      resolveResumeEffect({
        storage,
        projectID: binding.projectID,
        openCodeSessionID: binding.openCodeSessionID,
        ctx: ctxFor(binding),
        historyMessages: [{ role: "user", content: checkpoint }],
        historyFingerprints: ["checkpoint"],
        priorHistoryFingerprints: [],
        transcriptHasEntry: () => Effect.succeed(true),
      }),
    )

    expect(decision.strategy).toBe("historyTransfer")
    expect(decision.resumeSessionAt).toBeUndefined()
    expect(decision.binding?.invalidationReason).toBe("stale")
    expect(decision.historyTransfer?.messages).toEqual([{ role: "user", content: checkpoint }])

    const persisted = await Effect.runPromise(
      storage.read(bindingKey(binding.projectID, binding.openCodeSessionID)),
    )
    expect(persisted.invalidationReason).toBe("stale")
  })

  test("a retry whose full history still matches the newest boundary resumes", async () => {
    const storage = makeMemoryStorage()
    const binding = createBinding({
      openCodeSessionID: "sess-retry",
      claudeSessionID: "claude-retry",
      ...owner,
      modelID: "claude-sonnet-4-5",
      settings: {},
      leafUuid: "leaf-1",
      turnBoundary: historyBoundary(["u1"])!,
    })
    await Effect.runPromise(storage.write(bindingKey(binding.projectID, binding.openCodeSessionID), binding))

    const decision = await Effect.runPromise(
      resolveResumeEffect({
        storage,
        projectID: binding.projectID,
        openCodeSessionID: binding.openCodeSessionID,
        ctx: ctxFor(binding),
        historyFingerprints: ["u1"],
        priorHistoryFingerprints: [],
        transcriptHasEntry: (_binding, uuid) => Effect.succeed(uuid === "leaf-1"),
      }),
    )

    expect(decision.strategy).toBe("resume")
    expect(decision.resumeSessionAt).toBe("leaf-1")
    expect(decision.seenUserCount).toBe(1)
  })

  test("cross-provider compaction that keeps the newest user message at the same count still invalidates", async () => {
    const storage = makeMemoryStorage()
    const boundary = historyBoundary(["u1", "u2"])!
    const binding = createBinding({
      openCodeSessionID: "sess-same-tail",
      claudeSessionID: "claude-same-tail",
      ...owner,
      modelID: "claude-sonnet-4-5",
      settings: {},
      leafUuid: "leaf-2",
      turnBoundary: boundary,
    })
    await Effect.runPromise(storage.write(bindingKey(binding.projectID, binding.openCodeSessionID), binding))

    // The other provider's checkpoint replaced u1. u2 survives as retained
    // tail, so count and the final user hash still line up with the old
    // boundary; only the prefix digest proves the transcript is stale.
    expect(matchTurnHistory([binding.turns![0]!], ["checkpoint", "u2"])).toEqual({ kind: "diverged" })

    const decision = await Effect.runPromise(
      resolveResumeEffect({
        storage,
        projectID: binding.projectID,
        openCodeSessionID: binding.openCodeSessionID,
        ctx: ctxFor(binding),
        historyMessages: [
          { role: "user", content: "<conversation-checkpoint>summary</conversation-checkpoint>" },
          { role: "user", content: "u2" },
        ],
        historyFingerprints: ["checkpoint", "u2", "u3"],
        priorHistoryFingerprints: ["checkpoint", "u2"],
        transcriptHasEntry: () => Effect.succeed(true),
      }),
    )

    expect(decision.strategy).toBe("historyTransfer")
    expect(decision.resumeSessionAt).toBeUndefined()
    expect(decision.binding?.invalidationReason).toBe("stale")
  })

  test("resume reports the boundary Claude saw before another provider answered later turns", async () => {
    const storage = makeMemoryStorage()
    const binding = createBinding({
      openCodeSessionID: "sess-missed",
      claudeSessionID: "claude-missed",
      ...owner,
      modelID: "claude-sonnet-4-5",
      settings: {},
      leafUuid: "leaf-1",
      turnBoundary: historyBoundary(["u1"])!,
    })
    await Effect.runPromise(storage.write(bindingKey(binding.projectID, binding.openCodeSessionID), binding))

    const decision = await Effect.runPromise(
      resolveResumeEffect({
        storage,
        projectID: binding.projectID,
        openCodeSessionID: binding.openCodeSessionID,
        ctx: ctxFor(binding),
        historyMessages: [
          { role: "user", content: "u1" },
          { role: "assistant", content: "a1" },
          { role: "user", content: "u2" },
          { role: "assistant", content: "a2" },
        ],
        historyFingerprints: ["u1", "u2", "u3"],
        priorHistoryFingerprints: ["u1", "u2"],
        transcriptHasEntry: (_binding, uuid) => Effect.succeed(uuid === "leaf-1"),
      }),
    )

    expect(decision.strategy).toBe("resume")
    expect(decision.resumeSessionAt).toBe("leaf-1")
    // Claude saw u1 only; u2/a2 were answered by the other provider and must
    // be forwarded by the runtime before the current turn.
    expect(decision.seenUserCount).toBe(1)
  })
})
