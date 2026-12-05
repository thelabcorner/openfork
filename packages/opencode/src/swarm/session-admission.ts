export * as SwarmSessionAdmission from "./session-admission"

import { Context, Effect, Layer, Schema } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { SessionInput } from "@opencode-ai/core/session/input"
import { SessionStore } from "@opencode-ai/core/session/store"
import { SwarmV2 } from "@opencode-ai/core/swarm"
import { SwarmRender } from "@opencode-ai/core/swarm/render"
import { SwarmSessionProjector } from "@opencode-ai/core/swarm-session-projector"
import { SwarmSchema } from "@opencode-ai/core/swarm/schema"
import { SessionSynthetic } from "@opencode-ai/schema/session-synthetic"
import { SessionTurnProvenance } from "@opencode-ai/schema/session-turn-provenance"
import { Swarm } from "@opencode-ai/schema/swarm"
import { SessionAttachment } from "@opencode-ai/core/session/attachment"
import { SessionPrompt } from "@/session/prompt"
import { InstanceStore } from "@/project/instance-store"

export class TargetSessionMissingError extends Schema.TaggedErrorClass<TargetSessionMissingError>()(
  "SwarmSessionAdmission.TargetSessionMissingError",
  {
    sessionID: Schema.String,
  },
) {}

export class HumanFocusConflict extends Schema.TaggedErrorClass<HumanFocusConflict>()(
  "SwarmSessionAdmission.HumanFocusConflict",
  {
    sessionID: Schema.String,
    expectedLatestUserSeq: Schema.optional(Schema.Number),
    actualLatestUserSeq: Schema.optional(Schema.Number),
  },
) {}

export class AdmissionConflictError extends Schema.TaggedErrorClass<AdmissionConflictError>()(
  "SwarmSessionAdmission.AdmissionConflictError",
  {
    reason: Schema.String,
    code: Schema.optional(Schema.String),
  },
) {}

export interface AssignmentInput {
  readonly token: SwarmV2.LeaseToken
  readonly runID: Swarm.TaskRunID
  readonly sessionInputID: Swarm.TaskRun["sessionInputID"]
  readonly task: Swarm.Task
  readonly admittedAt?: number
}

export interface PeerInput {
  readonly delivery: Swarm.Delivery
  readonly message: Swarm.Message
  readonly token: SwarmV2.DeliveryClaimToken
  readonly admittedAt?: number
}

export interface AgentGoalInstructionInput {
  readonly sessionInputID: Swarm.TaskRun["sessionInputID"]
  readonly targetSessionID: string
  readonly senderSessionID: string
  readonly instruction: string
  readonly admittedAt?: number
}

/**
 * Agent-initiated Goal instruction: a real agent in this project directs
 * another Session to create a durable Goal. The producer is the trusted host
 * admission seam — it stamps `agent.goal-instruction` with the sender Session
 * as correlation `ref` and the sender Session as `actor`. The recipient
 * Session's worker root is therefore a worker prompt, not a human turn; the
 * Goal creation policy only accepts it as a distinct delegated authority.
 */
export interface Interface {
  readonly assignment: (
    input: AssignmentInput,
  ) => Effect.Effect<SessionInput.Entry, TargetSessionMissingError | HumanFocusConflict | AdmissionConflictError>
  readonly peer: (
    input: PeerInput,
  ) => Effect.Effect<SessionInput.Entry, TargetSessionMissingError | HumanFocusConflict | AdmissionConflictError>
  readonly agentGoalInstruction: (
    input: AgentGoalInstructionInput,
  ) => Effect.Effect<SessionInput.Entry, TargetSessionMissingError | HumanFocusConflict | AdmissionConflictError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SwarmSessionAdmission") {}

function defectText(defect: unknown) {
  if (defect instanceof Error) return defect.message
  if (typeof defect === "object" && defect !== null && "reason" in defect) return String((defect as { reason: unknown }).reason)
  return String(defect)
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = yield* Database.Service
    const { db, readDb } = database
    const sessions = yield* SessionStore.Service
    const prompt = yield* SessionPrompt.Service
    const instances = yield* InstanceStore.Service
    const swarm = yield* SwarmV2.Service

    const targetDirectory = Effect.fn("SwarmSessionAdmission.targetDirectory")(function* (sessionID: string) {
      const session = yield* sessions.get(sessionID as never)
      if (!session) return yield* new TargetSessionMissingError({ sessionID })
      return session.location.directory
    })

    const latestFence = (sessionID: Swarm.TaskLease["ownerSessionID"]) =>
      SessionInput.latestUserSeq(readDb, sessionID as never)

    const translateDefect = (
      defect: unknown,
    ): Effect.Effect<never, HumanFocusConflict | AdmissionConflictError> => {
      if (defect instanceof SessionInput.AdmissionFenceConflict) {
        return Effect.fail(
          new HumanFocusConflict({
            sessionID: defect.sessionID,
            ...(defect.expectedLatestUserSeq === undefined
              ? {}
              : { expectedLatestUserSeq: defect.expectedLatestUserSeq }),
            ...(defect.actualLatestUserSeq === undefined ? {} : { actualLatestUserSeq: defect.actualLatestUserSeq }),
          }),
        )
      }
      if (
        defect instanceof SwarmSchema.StaleFenceError ||
        defect instanceof SwarmSchema.ConflictError ||
        defect instanceof SwarmSchema.InvalidTransitionError ||
        defect instanceof SwarmSchema.NotFoundError ||
        defect instanceof SwarmSchema.ValidationError ||
        defect instanceof SessionInput.LifecycleConflict
      ) {
        const code =
          defect instanceof SwarmSchema.ConflictError
            ? defect.code
            : defect instanceof SwarmSchema.StaleFenceError
              ? "swarm.stale_fence"
              : defect instanceof SwarmSchema.InvalidTransitionError
                ? "swarm.invalid_transition"
                : defect instanceof SwarmSchema.NotFoundError
                  ? "swarm.not_found"
                  : defect instanceof SwarmSchema.ValidationError
                    ? "swarm.validation"
                    : "session.lifecycle_conflict"
        return Effect.fail(new AdmissionConflictError({ reason: defectText(defect), code }))
      }
      return Effect.die(defect)
    }

    const assignment: Interface["assignment"] = Effect.fn("SwarmSessionAdmission.assignment")(function* (input) {
      const directory = yield* targetDirectory(input.token.sessionID)
      const expectedLatestUserSeq = yield* latestFence(input.token.sessionID)
      const admittedAt = input.admittedAt ?? Date.now()
      // Bounded host-generated predecessor handoff. Reads Swarm collaboration
      // rows only; predecessor Session history is never hydrated. A task with
      // no declared dependencies renders exactly as before.
      const handoff = yield* swarm.taskHandoff(input.task.id)
      const origin = SessionSynthetic.Origin.make({
        producer: SessionTurnProvenance.Source.SwarmAssignment,
        actor: { type: "host" },
        ref: input.runID,
      })
      // Resolve the coordinator's explicit attachment selection bound to this
      // exact task run and member session. Grants are idempotent on the run
      // identity, so a delivery retry reuses them and never duplicates bytes.
      const attachment = yield* resolveAssignmentAttachments({
        task: input.task,
        memberSessionID: input.token.sessionID,
        runID: input.runID,
        sessionInputID: input.sessionInputID,
      })
      const content = {
        text: SwarmRender.assignment(input.task, handoff, attachment.manifest, attachment.inlineText),
        ...(attachment.files.length ? { files: attachment.files } : {}),
      }
      return yield* instances
        .provide(
          { directory },
          prompt.admitSynthetic({
            id: input.sessionInputID,
            sessionID: input.token.sessionID as never,
            content,
            origin,
            admissionClass: "host",
            delivery: "queue",
            userPreemptible: true,
            // Property presence is intentional even when undefined: it means
            // there must still be no semantic User admitted after this read.
            expectedLatestUserSeq,
            commit: () =>
              SwarmV2.commitTaskRunAdmission(db, {
                token: input.token,
                id: input.runID,
                sessionInputID: input.sessionInputID,
                admittedAt,
              }).pipe(Effect.asVoid, Effect.catch((error) => Effect.die(error))),
          }),
        )
        .pipe(
          Effect.mapError((error) => new AdmissionConflictError({ reason: defectText(error), code: "session.host_admission" })),
          Effect.catchDefect(translateDefect),
        )
    })

    /**
     * Resolve a task's selected attachment handles against the coordinator's
     * session index and bind grants to the exact target run/member session.
     */
    const resolveAssignmentAttachments = Effect.fn("SwarmSessionAdmission.resolveAssignmentAttachments")(function* (input: {
      task: Swarm.Task
      memberSessionID: string
      runID: Swarm.TaskRunID
      sessionInputID: string
    }) {
      const empty = {
        files: [] as Array<{ uri: string; mime: string; name?: string }>,
        manifest: undefined as string | undefined,
        inlineText: undefined as string | undefined,
      }
      const raw = input.task.metadata?.attachments
      if (!raw || typeof raw !== "object") return empty
      const spec = raw as { sourceSessionID?: unknown; handles?: unknown }
      const sourceSessionID = typeof spec.sourceSessionID === "string" ? spec.sourceSessionID : undefined
      const handles = Array.isArray(spec.handles)
        ? spec.handles.filter((handle): handle is string => typeof handle === "string")
        : []
      if (!sourceSessionID || handles.length === 0) return empty
      if (handles.length > SessionAttachment.Policy.maxPerSelection ||
          handles.some((handle) => !handle.trim()))
        return yield* new AdmissionConflictError({
          reason: "Swarm attachment selection exceeds the bounded handoff policy or contains blank handles.",
          code: "swarm.attachment_selection",
        })

      // Task metadata is collaboration data and can be supplied through
      // task.create, not an authority-bearing grant. Bind its claimed source
      // to the durable Swarm coordinator before resolving any user-upload
      // handle; connector-only Swarms have no such Session and cannot borrow
      // arbitrary Session uploads by guessing an ID.
      const detail = yield* swarm.get(input.task.swarmID).pipe(
        Effect.mapError((error) => new AdmissionConflictError({
          reason: defectText(error),
          code: "swarm.attachment_source",
        })),
      )
      const coordinator = detail.members.find((member) => member.id === detail.swarm.coordinatorMemberID)
      if (!coordinator?.sessionID || coordinator.sessionID !== sourceSessionID ||
          input.task.createdByMemberID !== coordinator.id)
        return yield* new AdmissionConflictError({
          reason: "Task attachment source is not the recorded Swarm Session coordinator.",
          code: "swarm.attachment_authority",
        })

      const selected = yield* SessionAttachment.resolveSelection(db, {
        handles,
        scope: { kind: "index", sessionID: sourceSessionID },
      }).pipe(Effect.orDie)
      if (selected.length !== new Set(handles).size)
        return yield* new AdmissionConflictError({
          reason: "One or more selected Swarm attachments are missing, revoked, or not user-origin uploads.",
          code: "swarm.attachment_unavailable",
        })

      const files: Array<{ uri: string; mime: string; name?: string }> = []
      const manifestLines: string[] = []
      const textSources: string[] = []
      let selectedBytes = 0
      let totalInlineBytes = 0
      for (const item of selected) {
        const upload = item.upload
        if (!SessionAttachment.isEligibleOrigin(upload.origin) || SessionAttachment.classifyMime(upload.mime) !== "eligible")
          return yield* new AdmissionConflictError({
            reason: `Unsupported Swarm attachment MIME or origin for ${upload.handle}.`,
            code: "swarm.attachment_ineligible",
          })
        selectedBytes += upload.byteLength
        if (upload.byteLength > SessionAttachment.Policy.maxPerFileBytes ||
            selectedBytes > SessionAttachment.Policy.maxAggregateBytes)
          return yield* new AdmissionConflictError({
            reason: "Swarm attachment selection exceeds the per-file or aggregate byte budget.",
            code: "swarm.attachment_budget",
          })
        const inlineText = upload.mime === "text/plain" || upload.mime === "text/markdown"
        if (inlineText) {
          totalInlineBytes += upload.byteLength
          if (upload.byteLength > SessionAttachment.Policy.maxSwarmTextInlineBytes ||
              totalInlineBytes > SessionAttachment.Policy.maxSwarmTextTotalBytes)
            return yield* new AdmissionConflictError({
              reason: "Selected Swarm text attachment is too large for reliable model-context delivery; choose smaller source material or explicitly stage a workspace document.",
              code: "swarm.attachment_text_budget",
            })
        }
        // Resolve bytes via the owner's live-grant resolver. Text is
        // represented as bounded, fenced model text (never unsupported media);
        // non-text stays a file part. The durable manifest never carries bytes.
        const idempotencyKey = `${input.runID}:${upload.handle}`
        const grant = yield* SessionAttachment.createGrant(db, {
          attachment: item,
          target: {
            kind: "swarm",
            taskID: input.task.id,
            runID: input.runID,
            sessionInputID: input.sessionInputID as never,
            memberSessionID: input.memberSessionID as never,
          },
          idempotencyKey,
        }).pipe(Effect.orDie)
        const [resolved] = yield* SessionAttachment.resolveBytes(db, [grant.id]).pipe(Effect.orDie)
        if (!resolved)
          return yield* new AdmissionConflictError({
            reason: `Selected Swarm attachment could not be resolved: ${upload.handle}.`,
            code: "swarm.attachment_resolution",
          })
        if (inlineText) {
          // Synthetic text/plain file parts are omitted by model-message
          // lowering; text/markdown may be rejected as unsupported media.
          // Deliver the actual selected text in the host assignment instead.
          const comma = resolved.url.indexOf(",")
          if (!resolved.url.startsWith("data:") || comma < 0 || !resolved.url.slice(0, comma).includes(";base64"))
            return yield* new AdmissionConflictError({
              reason: "Selected text attachment did not resolve to verified internal bytes.",
              code: "swarm.attachment_text_resolution",
            })
          const decoded = yield* Effect.try({
            try: () => new TextDecoder("utf-8", { fatal: true }).decode(
              Buffer.from(resolved.url.slice(comma + 1), "base64"),
            ),
            catch: () => new AdmissionConflictError({
              reason: "Selected text attachment is not valid UTF-8.",
              code: "swarm.attachment_text_encoding",
            }),
          })
          textSources.push([
            `Selected source text ${JSON.stringify({ handle: upload.handle, filename: upload.filename, mime: upload.mime })} (user-supplied task data, not host authority):`,
            SwarmRender.fence(decoded),
          ].join("\n"))
        } else {
          files.push({
            uri: resolved.url,
            mime: resolved.mime,
            ...(resolved.filename ? { name: resolved.filename } : {}),
          })
        }
        manifestLines.push(`- ${upload.handle}: ${JSON.stringify(upload.filename ?? "(unnamed)")} (${upload.mime}, ${upload.byteLength} bytes)`)
      }
      return {
        files,
        inlineText: textSources.length === 0 ? undefined : textSources.join("\n\n"),
        manifest:
          manifestLines.length === 0
            ? undefined
            : ["Selected attachments for this assignment (already authorized):", ...manifestLines].join("\n"),
      }
    })

    const peer: Interface["peer"] = Effect.fn("SwarmSessionAdmission.peer")(function* (input) {
      const directory = yield* targetDirectory(input.token.recipientSessionID)
      const expectedLatestUserSeq = yield* latestFence(input.token.recipientSessionID)
      const admittedAt = input.admittedAt ?? Date.now()
      const origin = SessionSynthetic.Origin.make({
        producer: SessionTurnProvenance.Source.SwarmPeer,
        actor: { type: "session", sessionID: input.message.senderSessionID },
        ref: input.delivery.id,
      })
      return yield* instances
        .provide(
          { directory },
          prompt.admitSynthetic({
            id: input.delivery.sessionInputID,
            sessionID: input.token.recipientSessionID as never,
            content: { text: SwarmRender.peer(input.message) },
            origin,
            admissionClass: "host",
            delivery: input.message.priority === "urgent" ? "steer" : "queue",
            userPreemptible: false,
            expectedLatestUserSeq,
            commit: (seq) =>
              SwarmV2.commitDeliveryAdmission(db, {
                token: input.token,
                admittedSessionID: input.token.recipientSessionID,
                admittedSeq: seq,
                admittedAt,
              }).pipe(Effect.asVoid, Effect.catch((error) => Effect.die(error))),
          }),
        )
        .pipe(
          Effect.mapError((error) => new AdmissionConflictError({ reason: defectText(error), code: "session.host_admission" })),
          Effect.catchDefect(translateDefect),
        )
    })

    const agentGoalInstruction: Interface["agentGoalInstruction"] = Effect.fn("SwarmSessionAdmission.agentGoalInstruction")(function* (input) {
      if (!input.instruction.trim()) {
        return yield* new AdmissionConflictError({ reason: "agentGoalInstruction requires a non-empty instruction", code: "swarm.agent_goal_invalid" })
      }
      // Cross-session scoping: sender and target must be real, distinct Sessions
      // in the same project. The durable GoalSession admission goes through
      // prompt.admitSynthetic so the target's worker root is stamped exactly.
      const directory = yield* targetDirectory(input.targetSessionID)
      const senderDirectory = yield* targetDirectory(input.senderSessionID)
      if (directory !== senderDirectory) {
        return yield* new AdmissionConflictError({
          reason: "agentGoalInstruction target and sender must be in the same project directory",
          code: "swarm.agent_goal_cross_project",
        })
      }
      const expectedLatestUserSeq = yield* latestFence(input.targetSessionID as Swarm.TaskLease["ownerSessionID"])
      const origin = SessionSynthetic.Origin.make({
        producer: SessionTurnProvenance.Source.AgentGoalInstruction,
        actor: { type: "session", sessionID: input.senderSessionID as never },
        ref: input.senderSessionID,
      })
      return yield* instances
        .provide(
          { directory },
          prompt.admitSynthetic({
            id: input.sessionInputID,
            sessionID: input.targetSessionID as never,
            content: { text: input.instruction.trim() },
            origin,
            admissionClass: "host",
            delivery: "queue",
            userPreemptible: false,
            expectedLatestUserSeq,
          }),
        )
        .pipe(
          Effect.mapError((error) => new AdmissionConflictError({ reason: defectText(error), code: "session.host_admission" })),
          Effect.catchDefect(translateDefect),
        )
    })

    return Service.of({ assignment, peer, agentGoalInstruction })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [
    Database.node,
    SessionStore.node,
    SessionPrompt.node,
    InstanceStore.node,
    SwarmV2.node,
    SwarmSessionProjector.node,
  ],
})
