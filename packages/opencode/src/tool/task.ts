import { Effect, Schema } from "effect"
import { Tool } from "./tool"
import DESCRIPTION from "./task.txt"
import { ToolJsonSchema } from "./json-schema"
import { TaskFeedback } from "@opencode-ai/core/session/task-feedback"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { renderTaskFeedbackAttention } from "../session/task-feedback-attention"
import * as SubagentDelegation from "../session/subagent-delegation"
import type { SessionPromptOps } from "../session/prompt-contract"

const BaseParameterFields = {
  description: Schema.String.annotate({
    description: "A short (3-5 words) description. Use a distinct description for each parallel subagent.",
  }),
  prompt: Schema.optional(Schema.String).annotate({
    description:
      "A complete standalone task for this subagent. Required for new work. Omit only when task_id names a currently running task and you only want to attach/foreground/background that existing run.",
  }),
  subagent_type: Schema.String.annotate({
    description:
      "The specialized agent type. For independent work, call this tool multiple times in the same assistant message, once per subagent, so they run in parallel.",
  }),
  task_id: Schema.optional(Schema.String).annotate({
    description:
      "Resume an existing child session instead of spawning a duplicate. If task_id was lost after compaction, first recover it with session(action=children, order=created) and follow nextCursor; never invent an ID.",
  }),
  command: Schema.optional(Schema.String).annotate({ description: "The command that triggered this task" }),
  goalInstruction: Schema.optional(Schema.String).annotate({
    description:
      "Optional explicit agent Goal instruction to deliver to the spawned worker through the trusted host seam, so the worker's `goal` tool sees it as delegated `agent.goal-instruction` authority, never as a human turn. Must be an explicit Goal creation or update directive (for example `Create a Goal to <objective>.` or `Update the focused Goal to <change>.`); a bare objective without an explicit Goal directive does not delegate authority.",
  }),
  attachments: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      "Optional symbolic handles for user uploads to deliver to this subagent's first model request. Only handles shown in the current attachment manifest, returned by an explicit session-index lookup, or already granted to a resumed worker are accepted; omitted or empty means no attachments.",
  }),
  model: Schema.optional(
    Schema.Struct({
      providerID: Schema.String.annotate({ description: "Provider ID exactly as shown in the model selector." }),
      modelID: Schema.String.annotate({ description: "Model ID exactly as shown in the model selector." }),
      accountID: Schema.optional(Schema.String).annotate({
        description: "Optional connected account ID when this provider has multiple accounts.",
      }),
      variant: Schema.optional(Schema.String).annotate({ description: "Optional model variant, such as high." }),
    }).annotate({
      description:
        "Optional model override for this subagent. Omit to inherit the model currently running the parent session turn.",
    }),
  ),
}

export const Parameters = Schema.Struct({
  ...BaseParameterFields,
  mode: Schema.optional(Schema.Literals(["foreground", "background", "supervisor"])).annotate({
    description:
      'Execution mode. "foreground" (default) blocks until the subagent finishes. "background" detaches and returns immediately; you are notified on completion and should not poll. "supervisor" also detaches but you REMAIN RESPONSIBLE: inspect progress and meaningful state changes, audit evidence rather than trusting final responses, steer blocked/drifting/duplicating workers, then own final integration and verification. Do not combine with `background`.',
  }),
  background: Schema.optional(Schema.Boolean).annotate({
    description:
      "Legacy compatibility alias for mode. Omit/false to block in foreground; true to detach in background. Do not pass together with `mode`; prefer `mode`. This never creates a different kind of session.",
  }),
})

export const TaskTool = Tool.define(
  SubagentDelegation.ID,
  Effect.gen(function* () {
    const delegation = yield* SubagentDelegation.make
    const feedback = yield* TaskFeedback.Service

    return {
      description: [DESCRIPTION, SubagentDelegation.BACKGROUND_DESCRIPTION].join("\n\n"),
      parameters: Parameters,
      jsonSchema: ToolJsonSchema.fromSchema(Parameters),
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) => {
        const promptOps = ctx.extra?.promptOps as SessionPromptOps | undefined
        if (!promptOps) {
          return Effect.die(new Error("TaskTool requires Session prompt control in ctx.extra"))
        }
        const rawAuthorized = ctx.extra?.authorizedAgentNames
        const authorizedAgentNames =
          rawAuthorized instanceof Set && [...rawAuthorized].every((value) => typeof value === "string")
            ? (rawAuthorized as ReadonlySet<string>)
            : undefined

        return delegation
          .execute(
            {
              description: params.description,
              prompt: params.prompt,
              subagentType: params.subagent_type,
              taskID: params.task_id,
              command: params.command,
              goalInstruction: params.goalInstruction,
              attachments: params.attachments,
              model: params.model,
              background: params.background,
              mode: params.mode,
            },
            {
              parentSessionID: ctx.sessionID,
              assistantMessageID: ctx.messageID,
              toolCallID: ctx.callID,
              parentAgent: ctx.agent,
              abort: ctx.abort,
              messages: ctx.messages,
              authorizedAgentNames,
              promptOps,
              metadata: ctx.metadata,
              ask: ctx.ask,
              // Host-derived scope only. Background completion may read the
              // same bounded Core attention projection; it cannot wake anyone.
              taskFeedbackAttention: (childSessionID) => feedback.attention({
                callerSessionID: SessionSchema.ID.make(String(ctx.sessionID)),
                childSessionID: SessionSchema.ID.make(String(childSessionID)),
                limit: 3,
              }),
            },
          )
          .pipe(
            Effect.flatMap((result) => {
              // Only settled foreground Task results can surface questions
              // without requiring the parent to poll or create a Swarm inbox.
              // Running/detached Task results remain untouched; their host
              // already owns separate completion/notification semantics.
              const child = result.metadata?.sessionId
              if (result.metadata?.background !== false || typeof child !== "string") {
                return Effect.succeed(result)
              }
              return feedback.attention({
                callerSessionID: SessionSchema.ID.make(String(ctx.sessionID)),
                childSessionID: SessionSchema.ID.make(child),
                limit: 3,
              }).pipe(
                Effect.map((attention) => {
                  const revisions = attention.findingRevisionIDs ?? []
                  const hasQuestions = attention.questionIDs.length > 0
                  if (!hasQuestions && revisions.length === 0) return result
                  const notice = renderTaskFeedbackAttention(child, attention)
                  return {
                    ...result,
                    metadata: {
                      ...result.metadata,
                      ...(hasQuestions ? {
                        childQuestionsNeedAttention: true,
                        childQuestionIDs: attention.questionIDs,
                        childQuestionsMore: attention.more,
                      } : {}),
                      ...(revisions.length > 0 ? {
                        childFindingRevisionsNeedAttention: true,
                        childFindingRevisionIDs: revisions,
                        childFindingRevisionsMore: attention.moreFindingRevisions ?? false,
                      } : {}),
                    },
                    // Host-generated machine-readable notice carries ZERO
                    // child-authored text: no second prompt injection vector.
                    output: result.output + notice,
                  }
                }),
                // An auxiliary read must never convert a completed Task into
                // a failed Task. Log uncertainty rather than fabricating "no
                // outstanding questions" or retrying child execution.
                Effect.catch((error) => Effect.logWarning("Task feedback attention unavailable", {
                  childSessionID: child,
                  reason: String(error),
                }).pipe(Effect.as(result))),
                // Optional SQL inspection can fail as a defect, not just as a
                // typed Rejected. Preserve the SETTLED Task result in either
                // case while propagating real interruption.
                Effect.catchDefect((defect) => Effect.logWarning("Task feedback attention defect", {
                  childSessionID: child,
                  reason: String(defect),
                }).pipe(Effect.as(result))),
              )
            }),
            Effect.orDie,
          )
      },
    }
  }),
)
