import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { GoalAgent } from "@opencode-ai/core/goal/agent"
import { GoalCreationPolicy } from "@opencode-ai/core/goal/creation-policy"
import { GoalTool } from "../../src/tool/goal"
import { Tool } from "../../src/tool/tool"
import { Truncate } from "../../src/tool/truncate"
import { Agent } from "../../src/agent/agent"
import { SessionID, MessageID } from "../../src/session/schema"
import { testEffect } from "../lib/effect"

const captured: Array<Parameters<GoalAgent.Interface["execute"]>[2]> = []
const detail = {
  goal: {
    id: "goal_v1_provenance",
    revision: 1,
    status: "active",
  },
  criteria: [],
} as any

const goal = Layer.succeed(
  GoalAgent.Service,
  GoalAgent.Service.of({
    execute: (_sessionID, _input, turn) =>
      Effect.sync(() => {
        captured.push(turn)
        return { action: "create", goal: detail }
      }) as any,
    submit: (_sessionID, _input, turn) =>
      Effect.sync(() => {
        captured.push(turn)
        return { action: "create", goal: detail }
      }) as any,
  }),
)

const truncate = Layer.succeed(
  Truncate.Service,
  Truncate.Service.of({
    cleanup: () => Effect.void,
    write: () => Effect.succeed("unused"),
    writer: () =>
      Effect.succeed({
        outputPath: "unused.br",
        write: () => Effect.void,
        close: Effect.void,
        healthy: () => true,
        timelineHealthy: () => false,
      }),
    output: (text) => Effect.succeed({ content: text, truncated: false as const }),
    retainTimeline: () => Effect.succeed(false),
    limits: () => Effect.succeed({ maxLines: 2_000, maxBytes: 50 * 1024 }),
  }),
)

const agent = Layer.succeed(
  Agent.Service,
  Agent.Service.of({
    get: () => Effect.succeed({ name: "build", mode: "primary", permission: [], options: {} } as any),
    list: () => Effect.succeed([]),
    defaultInfo: () => Effect.succeed({ name: "build", mode: "primary", permission: [], options: {} } as any),
    defaultAgent: () => Effect.succeed("build"),
    generate: () => Effect.die("unused"),
  }),
)

const it = testEffect(Layer.mergeAll(goal, truncate, agent))

describe("tool.goal", () => {
  it.effect("exposes exactly one model input: objective", () =>
    Effect.gen(function* () {
      const info = yield* GoalTool
      const tool = yield* info.init()
      expect(Object.keys((tool.parameters as { fields: Record<string, unknown> }).fields)).toEqual(["objective"])
      expect(tool.description).not.toContain("criterionID")
      expect(tool.description).not.toContain("add_evidence")
    }),
  )

  it.effect("passes trusted V1 user-turn provenance to GoalAgent creation", () =>
    Effect.gen(function* () {
      captured.length = 0
      const info = yield* GoalTool
      const tool = yield* info.init()
      const ctx: Tool.Context = {
        sessionID: SessionID.make("ses_goal_v1"),
        messageID: MessageID.make("msg_goal_v1_assistant"),
        callID: "call_goal_create",
        agent: "build",
        abort: AbortSignal.any([]),
        messages: [
          {
            info: { id: MessageID.make("msg_goal_proposal"), role: "assistant" },
            parts: [{ type: "text", text: "This is multi-step work. Should I create a Goal and start it for you?" }],
          },
          {
            info: { id: MessageID.make("msg_goal_confirm"), role: "user" },
            parts: [{ type: "text", text: "Yes, do it." }],
          },
        ] as any,
        metadata: () => Effect.void,
        ask: () => Effect.void,
      }

      yield* tool.execute(
        { objective: "Finish the work" },
        ctx,
      )

      expect(captured).toEqual([
        {
          userMessageID: "msg_goal_confirm",
          userText: "Yes, do it.",
          previousAssistantText: "This is multi-step work. Should I create a Goal and start it for you?",
        },
      ])
    }),
  )

  it.effect("passes an @goal mention human request through the bounded history guard", () =>
    Effect.gen(function* () {
      captured.length = 0
      const info = yield* GoalTool
      const tool = yield* info.init()
      const ctx: Tool.Context = {
        sessionID: SessionID.make("ses_goal_v1"),
        messageID: MessageID.make("msg_goal_v1_assistant_mention"),
        callID: "call_goal_create_mention",
        agent: "build",
        abort: AbortSignal.any([]),
        messages: [
          {
            info: { id: MessageID.make("msg_goal_mention_request"), role: "user" },
            parts: [{ type: "text", text: "create a @goal and start working on implementing the plan e2e." }],
          },
        ] as any,
        metadata: () => Effect.void,
        ask: () => Effect.void,
      }

      yield* tool.execute(
        { objective: "Implement the plan end to end" },
        ctx,
      )

      expect(captured).toHaveLength(1)
      expect(captured[0]).toMatchObject({
        userMessageID: "msg_goal_mention_request",
        userText: "create a @goal and start working on implementing the plan e2e.",
      })
      expect(GoalCreationPolicy.authorize(captured[0]).allowed).toBe(true)
    }),
  )

  it.effect("passes a trusted agent-originated Goal instruction as delegated provenance", () =>
    Effect.gen(function* () {
      captured.length = 0
      const info = yield* GoalTool
      const tool = yield* info.init()
      const ctx: Tool.Context = {
        sessionID: SessionID.make("ses_goal_v1"),
        messageID: MessageID.make("msg_goal_v1_assistant_agent"),
        callID: "call_goal_agent",
        agent: "build",
        abort: AbortSignal.any([]),
        messages: [
          {
            info: {
              id: MessageID.make("msg_agent_instruction"),
              role: "user",
              provenance: { owner: "host", source: "agent.goal-instruction", ref: "ses_parent_peer" },
            },
            parts: [{ type: "text", text: "Create a Goal to implement the agent-directed plan", synthetic: true }],
          },
        ] as any,
        metadata: () => Effect.void,
        ask: () => Effect.void,
      }

      yield* tool.execute(
        { objective: "Implement the agent-directed plan" },
        ctx,
      )

      expect(captured).toHaveLength(1)
      expect(captured[0]).toMatchObject({
        userMessageID: "msg_agent_instruction",
        delegated: {
          source: { kind: "agent", actorRef: "ses_parent_peer", instructionMessageID: "msg_agent_instruction" },
          instructionText: "Create a Goal to implement the agent-directed plan",
        },
      })
      expect(GoalCreationPolicy.authorize(captured[0]).allowed).toBe(true)
    }),
  )

  it.effect("allows an explicit objective revision without exposing criterion actions", () =>
    Effect.gen(function* () {
      captured.length = 0
      const info = yield* GoalTool
      const tool = yield* info.init()
      const ctx: Tool.Context = {
        sessionID: SessionID.make("ses_goal_v1"),
        messageID: MessageID.make("msg_goal_v1_assistant_update"),
        callID: "call_goal_update",
        agent: "build",
        abort: AbortSignal.any([]),
        messages: [
          {
            info: { id: MessageID.make("msg_goal_update"), role: "user" },
            parts: [
              {
                type: "text",
                text: "Update the goal and add stress-test corpuses plus 1:1 bitmap parity.",
              },
            ],
          },
        ] as any,
        metadata: () => Effect.void,
        ask: () => Effect.void,
      }

      yield* tool.execute(
        { objective: "Add stress-test corpuses and 1:1 bitmap parity." },
        ctx,
      )

      expect(captured).toEqual([
        {
          userMessageID: "msg_goal_update",
          userText: "Update the goal and add stress-test corpuses plus 1:1 bitmap parity.",
        },
      ])
    }),
  )
})
