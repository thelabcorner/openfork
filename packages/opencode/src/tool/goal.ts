import { Effect } from "effect"
import { GoalAgent } from "@opencode-ai/core/goal/agent"
import * as Tool from "./tool"
import { currentWithHistory as currentUserActionTurn } from "./user-action-turn"

type Metadata = {
  action: string
  goalID?: string
  revision?: number
  status?: string
}

export const GoalTool = Tool.define<
  typeof GoalAgent.ObjectiveInput,
  Metadata,
  GoalAgent.Service
>(
  "goal",
  Effect.gen(function* () {
    const goal = yield* GoalAgent.Service
    return {
      description: [
        "Create or explicitly revise a durable autonomous Goal using only an objective.",
        "You may create a Goal on your own initiative when it helps complete assigned work; no human request or confirmation is required. Respect explicit instructions not to create or start a Goal. Changing an existing focused objective still requires fresh explicit authorization.",
        "The host owns starting, progress, independent auditing, and completion. Never call this tool for criteria, status, evidence, steps, verification, or routine bookkeeping.",
      ].join(" "),
      parameters: GoalAgent.ObjectiveInput,
      execute: (input, ctx) =>
        goal.submit(ctx.sessionID, input, currentUserActionTurn(ctx.messages), ctx.messageID).pipe(
          Effect.map((result) => ({
            title: `Goal ${result.action}`,
            output: JSON.stringify({ goalID: result.goal.goal.id, objective: result.goal.goal.objective, status: result.goal.goal.status }),
            metadata: {
              action: result.action,
              goalID: result.goal.goal.id,
              revision: result.goal.goal.revision,
              status: result.goal.goal.status,
            },
          })),
          Effect.orDie,
        ),
    }
  }),
)
