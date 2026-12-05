import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import { TaskForegroundGroup } from "@/session/task-foreground-group"

const parent = "ses_task_yield_parent"
const other = "ses_task_yield_other"
const turn = "msg_shared_assistant_group"

describe("TaskForegroundGroup: host-scoped cooperative barrier (not Swarm)", () => {
  it("isolates colliding assistant group labels across parents and rejects forged child/parent yields", async () => {
    const group = TaskForegroundGroup.make()
    const promoted: string[] = []
    const register = (owner: string, child: string) => group.register({
      parentSessionID: owner, assistantMessageID: turn, childSessionID: child,
      promote: () => Effect.sync(() => { promoted.push(child); return true }),
    })
    const first = await Effect.runPromise(register(parent, "ses_group_child_a"))
    const second = await Effect.runPromise(register(parent, "ses_group_child_b"))
    const foreign = await Effect.runPromise(register(other, "ses_foreign_child"))
    expect(first).toBeNumber()
    expect(second).toBeNumber()
    expect(foreign).toBeNumber()

    const mismatched = await Effect.runPromise(group.requestYield({
      parentSessionID: other, childSessionID: "ses_group_child_a", questionID: "tfs_wrong",
    }))
    const unknown = await Effect.runPromise(group.requestYield({
      parentSessionID: parent, childSessionID: "ses_not_a_task_worker", questionID: "tfs_guess",
    }))
    expect(mismatched.state).toBe("no_active_foreground_group")
    expect(unknown.state).toBe("no_active_foreground_group")
    expect(promoted).toEqual([])

    const signal = await Effect.runPromise(group.requestYield({
      parentSessionID: parent, childSessionID: "ses_group_child_a", questionID: "tfs_original_question",
    }))
    expect(signal).toEqual({ state: "cooperative_group_yielded", promoted: 2, groupSize: 2 })
    expect(promoted.sort()).toEqual(["ses_group_child_a", "ses_group_child_b"])
    expect(await Effect.runPromise(group.current({ parentSessionID: other, assistantMessageID: turn })))
      .toBeUndefined()
    expect((await Effect.runPromise(group.current({ parentSessionID: parent, assistantMessageID: turn })))?.questionID)
      .toBe("tfs_original_question")

    await Effect.runPromise(group.unregister(first!))
    await Effect.runPromise(group.unregister(second!))
    await Effect.runPromise(group.unregister(foreign!))
    await Effect.runPromise(group.close({ parentSessionID: parent, assistantMessageID: turn }))
    expect(await Effect.runPromise(group.current({ parentSessionID: parent, assistantMessageID: turn })))
      .toBeUndefined()
  })

  it("replays the group decision for late Task siblings without refiring the original two callbacks", async () => {
    const group = TaskForegroundGroup.make()
    const calls: string[] = []
    const bind = (child: string) => group.register({
      parentSessionID: parent, assistantMessageID: turn, childSessionID: child,
      promote: () => Effect.sync(() => { calls.push(child); return true }),
    })
    const leader = await Effect.runPromise(bind("ses_leader"))
    const initial = await Effect.runPromise(group.requestYield({
      parentSessionID: parent, childSessionID: "ses_leader", questionID: "tfs_late_group",
    }))
    expect(initial.state).toBe("cooperative_group_yielded")
    expect(calls).toEqual(["ses_leader"])
    const late = await Effect.runPromise(bind("ses_late_sibling"))
    expect(calls).toEqual(["ses_leader", "ses_late_sibling"])
    // A simultaneous second call must not register the SAME child twice.
    const duplicate = await Effect.runPromise(bind("ses_leader"))
    expect(duplicate).toBeUndefined()
    expect(calls).toEqual(["ses_leader", "ses_late_sibling"])
    const secondQuestion = await Effect.runPromise(group.requestYield({
      parentSessionID: parent, childSessionID: "ses_late_sibling", questionID: "tfs_another",
    }))
    expect(secondQuestion.state).toBe("already_yielded")
    expect(calls).toHaveLength(2)
    // A concurrent call for the same child from another parent cannot hijack
    // the foreground Session or its pending promotion callback.
    const hostileRegistration = await Effect.runPromise(group.register({
      parentSessionID: other, assistantMessageID: turn, childSessionID: "ses_leader",
      promote: () => Effect.sync(() => { calls.push("hostile"); return true }),
    }))
    expect(hostileRegistration).toBeUndefined()
    await Effect.runPromise(group.unregister(leader!))
    await Effect.runPromise(group.unregister(late!))
    await Effect.runPromise(group.close({ parentSessionID: parent, assistantMessageID: turn }))
    const fresh = await Effect.runPromise(bind("ses_leader"))
    expect(fresh).toBeNumber()
    expect(await Effect.runPromise(group.current({ parentSessionID: parent, assistantMessageID: turn })))
      .toBeUndefined()
    expect(calls).toHaveLength(2)
    await Effect.runPromise(group.unregister(fresh!))
  })

  it("bounds one provider tool-call group and reclaims admission after a Task settles", async () => {
    const group = TaskForegroundGroup.make()
    const tokens: number[] = []
    const admission = (i: number) => group.register({
      parentSessionID: parent, assistantMessageID: turn,
      childSessionID: "ses_bounded_task_" + i,
      promote: () => Effect.succeed(true),
    })
    for (let i = 0; i < 64; i++) {
      const admitted = await Effect.runPromise(admission(i))
      expect(admitted).toBeNumber()
      tokens.push(admitted!)
    }
    expect(await Effect.runPromise(admission(64))).toBeUndefined()
    await Effect.runPromise(group.unregister(tokens[0]!))
    const accepted = await Effect.runPromise(admission(64))
    expect(accepted).toBeNumber()
    await Effect.runPromise(group.close({ parentSessionID: parent, assistantMessageID: turn }))
    expect(await Effect.runPromise(group.current({ parentSessionID: parent, assistantMessageID: turn })))
      .toBeUndefined()
  })

  it("never evicts a completed Task call's unresolved provider-group question just to admit another group", async () => {
    const group = TaskForegroundGroup.make()
    const keep = await Effect.runPromise(group.register({
      parentSessionID: parent, assistantMessageID: "msg_preserve_pending_question",
      childSessionID: "ses_preserve_pending_question",
      promote: () => Effect.succeed(true),
    }))
    await Effect.runPromise(group.requestYield({
      parentSessionID: parent, childSessionID: "ses_preserve_pending_question",
      questionID: "tfs_keep_until_provider_step_closes",
    }))
    await Effect.runPromise(group.unregister(keep!))
    for (let i = 0; i < 255; i++) {
      expect(await Effect.runPromise(group.register({
        parentSessionID: other,
        assistantMessageID: "msg_saturated_" + i,
        childSessionID: "ses_saturated_" + i,
        promote: () => Effect.succeed(true),
      }))).toBeNumber()
    }
    const denied = await Effect.runPromise(group.register({
      parentSessionID: other, assistantMessageID: "msg_over_capacity",
      childSessionID: "ses_over_capacity", promote: () => Effect.succeed(true),
    }))
    expect(denied).toBeUndefined()
    expect((await Effect.runPromise(group.current({
      parentSessionID: parent, assistantMessageID: "msg_preserve_pending_question",
    })))?.questionID).toBe("tfs_keep_until_provider_step_closes")
  })

  it("isolates one failed promotion, keeps the durable decision and never falsely reports full group release", async () => {
    const group = TaskForegroundGroup.make()
    const first = await Effect.runPromise(group.register({
      parentSessionID: parent, assistantMessageID: turn, childSessionID: "ses_failed_promote",
      promote: () => Effect.fail(new Error("synthetic promotion failure")),
    }))
    const second = await Effect.runPromise(group.register({
      parentSessionID: parent, assistantMessageID: turn, childSessionID: "ses_good_promote",
      promote: () => Effect.succeed(true),
    }))
    const result = await Effect.runPromise(group.requestYield({
      parentSessionID: parent, childSessionID: "ses_failed_promote", questionID: "tfs_partial",
    }))
    expect(result).toEqual({ state: "partial_group_yield", promoted: 1, groupSize: 2 })
    expect((await Effect.runPromise(group.current({ parentSessionID: parent, assistantMessageID: turn })))?.questionID)
      .toBe("tfs_partial")
    await Effect.runPromise(group.unregister(first!))
    await Effect.runPromise(group.unregister(second!))
    await Effect.runPromise(group.close({ parentSessionID: parent, assistantMessageID: turn }))
  })
})
