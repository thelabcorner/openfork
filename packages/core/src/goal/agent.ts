export * as GoalAgent from "./agent"

import { Context, Effect, Layer, Schema } from "effect"
import { Goal as GoalModel } from "@opencode-ai/schema/goal"
import { SessionSchema } from "../session/schema"
import { makeGlobalNode } from "../effect/app-node"
import { Goal } from "./index"
import { GoalSchema } from "./schema"
import { GoalCreationPolicy } from "./creation-policy"
import { SessionStore } from "../session/store"

const Evidence = Schema.Struct({
  type: Schema.String,
  summary: Schema.String,
  verdict: Schema.optionalKey(Schema.String),
  checkpointID: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
  commitSHA: Schema.optionalKey(Schema.String),
})

export const Input = Schema.Struct({
  action: Schema.Literals([
    "status",
    "progress",
    "add_evidence",
    "block",
    "resume",
    "request_verification",
    "verify",
    "update",
    "create",
  ]),
  expectedRevision: Schema.optionalKey(Schema.Number),
  criterionID: Schema.optionalKey(GoalModel.CriterionID),
  criterionStatus: Schema.optionalKey(GoalModel.CriterionStatus),
  evidence: Schema.optionalKey(Evidence),
  blocker: Schema.optionalKey(Schema.String),
  verdict: Schema.optionalKey(Schema.Literals(["pass", "fail"])),
  title: Schema.optionalKey(Schema.String),
  objective: Schema.optionalKey(Schema.String),
  constraints: Schema.optionalKey(Schema.Array(Schema.String)),
  criteria: Schema.optionalKey(Schema.Array(Schema.String)),
  start: Schema.optionalKey(Schema.Boolean),
}).annotate({ parseOptions: { onExcessProperty: "error" } })
export type Input = typeof Input.Type

/** The only model-authored Goal input. Lifecycle and verification belong to the host. */
export const ObjectiveInput = Schema.Struct({ objective: Schema.String })
export type ObjectiveInput = typeof ObjectiveInput.Type

export const Output = Schema.Struct({
  action: Schema.String,
  goal: GoalModel.Detail,
  evidence: Schema.optionalKey(GoalModel.Evidence),
})
export type Output = typeof Output.Type

export interface Interface {
  readonly submit: (
    sessionID: SessionSchema.ID,
    input: ObjectiveInput,
    turn?: GoalCreationPolicy.TurnProvenance,
    agentMessageID?: string,
  ) => Effect.Effect<Output, GoalSchema.Error>
  /** Legacy/internal operations are not exposed in the model tool schema. */
  readonly execute: (
    sessionID: SessionSchema.ID,
    input: Input,
    turn?: GoalCreationPolicy.TurnProvenance,
    agentMessageID?: string,
    /** OXP-only authoritative native owner snapshot, checked inside the SQL writer. */
    expectedOwner?: Goal.TransitionOwner,
  ) => Effect.Effect<Output, GoalSchema.Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/GoalAgent") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const goals = yield* Goal.Service
    const sessions = yield* SessionStore.Service

    const focused = Effect.fn("GoalAgent.focused")(function* (sessionID: SessionSchema.ID) {
      const current = yield* goals.focused(sessionID)
      if (!current) return yield* new GoalSchema.ValidationError({ reason: "this Session has no focused Goal" })
      return current
    })

    const expected = (input: Input, actual: number) => input.expectedRevision ?? actual

    const execute = Effect.fn("GoalAgent.execute")(function* (
      sessionID: SessionSchema.ID,
      input: Input,
      turn?: GoalCreationPolicy.TurnProvenance,
      agentMessageID?: string,
      expectedOwner?: Goal.TransitionOwner,
    ) {
      if (input.action === "create") {
        const authorization = GoalCreationPolicy.authorizeAgentCreation(turn)
        if (!authorization.allowed) return yield* new GoalSchema.ValidationError({ reason: authorization.reason })
        const authorizingTurn = authorization.source
        const session = yield* sessions.get(sessionID)
        if (!session) return yield* new GoalSchema.ValidationError({ reason: `session does not exist: ${sessionID}` })
        if (session.parentID !== undefined) {
          return yield* new GoalSchema.ValidationError({
            reason: "child Sessions cannot create Goals; ask the parent Session to create and own the Goal",
          })
        }
        const objective = input.objective?.trim() || input.title?.trim()
        if (!objective) {
          return yield* new GoalSchema.ValidationError({
            reason: "create requires an objective or a descriptive title; do not invent work from an empty Goal",
          })
        }
        const criteria = (input.criteria ?? []).map((item) => item.trim()).filter(Boolean)
        const existing = yield* goals.focused(sessionID)
        // Draft wording has meaning only in a recognized Goal instruction.
        // Ordinary tasks may mention drafts or tell the agent not to start
        // an unrelated process; neither should disable a new autonomous Goal.
        // Supervisors specify lifecycle via the typed start field, not via
        // words embedded in the objective they supply.
        const delegatedSource = turn?.delegated?.source.kind
        const draftRequested = delegatedSource !== "oxp.supervisor" && delegatedSource !== "ofxp.supervisor" &&
          authorizingTurn !== undefined && GoalCreationPolicy.explicitlyRequestsDraft(authorizingTurn.userText)
        const shouldStart = (input.start ?? true) && !draftRequested
        if (existing) {
          if (existing.detail.goal.objective !== objective) {
            return yield* new GoalSchema.ValidationError({
              reason: "this Session already has a different focused Goal; do not replace it implicitly",
            })
          }
          if (["completed", "cancelled", "failed"].includes(existing.detail.goal.status)) {
            return yield* new GoalSchema.ValidationError({
              reason: `the matching focused Goal is already ${existing.detail.goal.status}; unfocus it before creating a new Goal`,
            })
          }
          let detail = existing.detail
          if (shouldStart && detail.goal.status === "draft") {
            detail = yield* goals.transition({
              id: detail.goal.id,
              expectedRevision: detail.goal.revision,
              action: "start",
              actor: "agent",
            })
          }
          return { action: input.action, goal: detail }
        }

        const quickTitle = () => {
          const supplied = input.title?.trim()
          if (supplied) return supplied
          const line = objective.split(/\r?\n/, 1)[0]?.trim() || "Goal"
          return line.length <= 72 ? line : `${line.slice(0, 69).trimEnd()}…`
        }
        let detail = yield* goals.create({
          projectID: session.projectID,
          workspaceID: session.location.workspaceID,
          title: quickTitle(),
          objective,
          constraints: input.constraints,
          criteria,
          sourceMessageID: authorizingTurn?.userMessageID ?? agentMessageID,
          actor: "agent",
        })
        yield* goals.focus({ goalID: detail.goal.id, sessionID, role: "owner", actor: "agent" })
        if (shouldStart) {
          detail = yield* goals.transition({
            id: detail.goal.id,
            expectedRevision: detail.goal.revision,
            action: "start",
            actor: "agent",
          })
        }
        return { action: input.action, goal: detail }
      }

      const current = yield* focused(sessionID)
      let detail = current.detail
      let evidence: GoalModel.Evidence | undefined

      if (input.action === "status") return { action: input.action, goal: detail }

      if (input.action === "update") {
        const authorization = GoalCreationPolicy.authorizeUpdate(turn)
        if (!authorization.allowed) return yield* new GoalSchema.ValidationError({ reason: authorization.reason })
        if (input.start !== undefined) {
          return yield* new GoalSchema.ValidationError({
            reason: "Goal update does not change start state; use only user-directed specification fields",
          })
        }
        if (
          input.title === undefined &&
          input.objective === undefined &&
          input.constraints === undefined &&
          input.criteria === undefined
        ) {
          return yield* new GoalSchema.ValidationError({
            reason: "update requires title, objective, constraints, and/or criteria",
          })
        }
        detail = yield* goals.amend({
          id: detail.goal.id,
          expectedRevision: expected(input, detail.goal.revision),
          title: input.title,
          objective: input.objective,
          appendConstraints: input.constraints,
          appendCriteria: input.criteria,
          sourceMessageID: authorization.source.userMessageID,
          actor: "agent",
        })
        return { action: input.action, goal: detail }
      }

      if (input.action === "resume") {
        // Goal lifecycle restoration is explicit, not a side effect of
        // changing the specification. This operation is invoked only from
        // an authenticated delegated supervisor (OXP/OFXP) whose Session
        // scope and permission were already verified by the transport.
        // Never let a model-authored objective/tool impersonate a user.
        if (
          turn?.delegated?.source.kind !== "oxp.supervisor" &&
          turn?.delegated?.source.kind !== "ofxp.supervisor"
        ) {
          return yield* new GoalSchema.ValidationError({
            reason: "Goal resume requires an authenticated, session-scoped supervisor instruction",
          })
        }
        if (input.expectedRevision === undefined) {
          return yield* new GoalSchema.ValidationError({ reason: "Goal resume requires expectedRevision" })
        }
        if (detail.goal.status !== "blocked") {
          return yield* new GoalSchema.ValidationError({
            reason: `Goal resume requires a blocked Goal; current status is ${detail.goal.status}`,
          })
        }
        detail = yield* goals.transition({
          id: detail.goal.id,
          expectedRevision: expected(input, detail.goal.revision),
          action: "resume",
          actor: "agent",
          auditContext: {
            source: turn.delegated.source.kind,
            actorRef: turn.delegated.source.actorRef,
          },
        })
        return { action: input.action, goal: detail }
      }

      if (input.action === "block") {
        if (!input.blocker?.trim()) return yield* new GoalSchema.ValidationError({ reason: "block requires blocker" })
        // Correcting a blocked Goal is a CAS-protected blocker amendment, never
        // an implicit resume. Require the caller to pin the observed revision so
        // a lost acknowledgment cannot be blindly replayed as a new correction.
        if (detail.goal.status === "blocked" && input.expectedRevision === undefined) {
          return yield* new GoalSchema.ValidationError({
            reason: "correcting an already blocked Goal requires expectedRevision; inspect its current state before retrying",
          })
        }
        detail = yield* goals.transition({
          id: detail.goal.id,
          expectedRevision: expected(input, detail.goal.revision),
          action: "block",
          blocker: input.blocker,
          actor: "agent",
          // Passed ONLY by the authenticated external Session supervisor.
          // Native Goal.transition verifies it after BEGIN IMMEDIATE, before
          // changing Goal revision, blocker or audit; an earlier commitGuard
          // alone cannot hold a Session ownership epoch across that gap.
          ...(expectedOwner ? { expectedOwner } : {}),
        })
        return { action: input.action, goal: detail }
      }

      if (input.action === "request_verification") {
        detail = yield* goals.transition({
          id: detail.goal.id,
          expectedRevision: expected(input, detail.goal.revision),
          action: "request_verification",
          actor: "agent",
        })
        return { action: input.action, goal: detail }
      }

      if (input.action === "verify") {
        if (current.focus.role !== "verifier") {
          return yield* new GoalSchema.ValidationError({ reason: "verify requires a verifier Goal focus role" })
        }
        if (!input.verdict) return yield* new GoalSchema.ValidationError({ reason: "verify requires verdict pass or fail" })
        detail = yield* goals.transition({
          id: detail.goal.id,
          expectedRevision: expected(input, detail.goal.revision),
          action: input.verdict === "pass" ? "verification_pass" : "verification_fail",
          actor: "agent",
        })
        return { action: input.action, goal: detail }
      }

      if (input.action === "add_evidence") {
        if (!input.evidence) return yield* new GoalSchema.ValidationError({ reason: "add_evidence requires evidence" })
        evidence = yield* goals.addEvidence({
          goalID: detail.goal.id,
          expectedRevision: expected(input, detail.goal.revision),
          criterionID: input.criterionID,
          sessionID,
          type: input.evidence.type,
          summary: input.evidence.summary,
          verdict: input.evidence.verdict,
          checkpointID: input.evidence.checkpointID,
          path: input.evidence.path,
          commitSHA: input.evidence.commitSHA,
          actor: "agent",
        })
        detail = yield* goals.get(detail.goal.id)
        return { action: input.action, goal: detail, evidence }
      }

      if (input.action !== "progress") return yield* new GoalSchema.ValidationError({ reason: "unsupported Goal action" })
      if (!input.criterionID && !input.evidence) {
        return yield* new GoalSchema.ValidationError({ reason: "progress requires a criterion and/or evidence update" })
      }
      if (input.criterionStatus === "passed" && !input.evidence) {
        const existing = yield* goals.evidence(detail.goal.id)
        if (!input.criterionID || !existing.some((item) => item.criterionID === input.criterionID)) {
          return yield* new GoalSchema.ValidationError({
            reason: "passing a criterion requires supporting evidence in this action or already attached to the criterion",
          })
        }
      }

      let revision = expected(input, detail.goal.revision)
      if (input.evidence) {
        evidence = yield* goals.addEvidence({
          goalID: detail.goal.id,
          expectedRevision: revision,
          criterionID: input.criterionID,
          sessionID,
          type: input.evidence.type,
          summary: input.evidence.summary,
          verdict: input.evidence.verdict,
          checkpointID: input.evidence.checkpointID,
          path: input.evidence.path,
          commitSHA: input.evidence.commitSHA,
          actor: "agent",
        })
        revision++
      }
      if (input.criterionID && input.criterionStatus) {
        detail = yield* goals.updateCriterion({
          goalID: detail.goal.id,
          criterionID: input.criterionID,
          expectedRevision: revision,
          status: input.criterionStatus,
          actor: "agent",
        })
      } else if (evidence) {
        detail = yield* goals.get(detail.goal.id)
      }
      return { action: input.action, goal: detail, ...(evidence ? { evidence } : {}) }
    })

    const submit = Effect.fn("GoalAgent.submit")(function* (
      sessionID: SessionSchema.ID,
      input: ObjectiveInput,
      turn?: GoalCreationPolicy.TurnProvenance,
      agentMessageID?: string,
    ) {
      const objective = input.objective.trim()
      if (!objective) return yield* new GoalSchema.ValidationError({ reason: "Goal objective cannot be empty" })
      const current = yield* goals.focused(sessionID)
      if (current && current.detail.goal.objective === objective) {
        return { action: "create", goal: current.detail }
      }
      if (current) {
        // Never replace the focused objective without a fresh, explicit
        // authorization. Delegated OXP/agent instructions are authorized
        // separately; the model cannot invent or silently broaden work.
        const authorization = GoalCreationPolicy.authorizeUpdate(turn)
        if (!authorization.allowed) return yield* new GoalSchema.ValidationError({ reason: authorization.reason })
        return yield* execute(sessionID, { action: "update", objective }, turn)
      }
      return yield* execute(sessionID, { action: "create", objective, title: objective, start: turn?.delegated ? true : undefined }, turn, agentMessageID)
    })

    return Service.of({ execute, submit })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Goal.node, SessionStore.node] })
