/**
 * Private desktop-parent control. No HTTP, MCP, OFXP, OXP or model tool
 * registration. The preview digest is a consistency witness, NOT authentication.
 * The caller is the trusted sidecar parent following a native confirmation.
 */
import { randomUUID } from "node:crypto"
import { DateTime, Effect, Schema } from "effect"
import { SessionID } from "@opencode-ai/schema/session-id"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { Supervision } from "@opencode-ai/schema/supervision"
import * as Repository from "@opencode-ai/core/supervision/repository"
import { Session } from "@/session/session"
import { Config } from "@/config/config"
import { ConfigExperimental } from "@opencode-ai/core/config/experimental"
import { AppRuntime } from "@/effect/app-runtime"
import { EventV2 } from "@opencode-ai/core/event"
import { SessionEvent } from "@opencode-ai/core/session/event"
import { Prompt } from "@opencode-ai/schema/prompt"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SupervisionRuntimeGraph } from "./runtime-graph"

const requestFields = {
  workerSessionID: SessionID,
  supervisionID: Supervision.ID,
  epoch: Schema.Int.check(Schema.isGreaterThan(0)),
  expectedRevision: Schema.Int.check(Schema.isGreaterThan(0)),
}
const existingFields = { ...requestFields, rootMessageID: SessionMessage.ID }
const Request = Schema.Union([
  Schema.Struct({ ...existingFields, action: Schema.Literal("grant"),
    acceptanceCriteria: Schema.Array(Schema.String), allowOneCorrection: Schema.Boolean }),
  Schema.Struct({ ...existingFields, action: Schema.Literal("revoke") }),
  Schema.Struct({ ...existingFields, action: Schema.Literal("end"), decisionID: Supervision.DecisionID }),
  Schema.Struct({ ...requestFields, action: Schema.Literal("queue"), task: Schema.String,
    acceptanceCriteria: Schema.Array(Schema.String), allowOneCorrection: Schema.Boolean }),
])
export type OperatorRequest = typeof Request.Type
export type OperatorTicket = { readonly ticket: string; readonly expiresAt: number; readonly detail: string; readonly action: OperatorRequest["action"] }
export type OperatorReceipt = { readonly workerSessionID: string; readonly revision: number; readonly queuedRootMessageID?: string }
type Prepared =
  | { readonly kind: "existing"; readonly request: Repository.CompletionControlRequest; readonly preview: Repository.CompletionControlPreview }
  | { readonly kind: "queue"; readonly request: Repository.StagedCompletionRequest; readonly preview: Repository.StagedCompletionPreview }
const boundedRequest = (raw: unknown) => {
  const request = Schema.decodeUnknownSync(Request)(raw, { onExcessProperty: "error" })
  if ([request.workerSessionID, request.supervisionID, ...("rootMessageID" in request ? [request.rootMessageID] : [])].some(id => id.length > 128) ||
    !Number.isSafeInteger(request.epoch) || !Number.isSafeInteger(request.expectedRevision) ||
    ((request.action === "grant" || request.action === "queue") && (request.acceptanceCriteria.length < 1 || request.acceptanceCriteria.length > 4 ||
      request.acceptanceCriteria.some(c => c.length > 256))) ||
    (request.action === "queue" && new TextEncoder().encode(request.task).length > 1200) ||
    (request.action === "end" && request.decisionID.length > 80))
    throw new Error("completion_operator_request_invalid")
  return request
}

function confirmationDetail(prepared: Prepared) {
  // Quote untrusted data as data, not native button labels or dialog headings.
  // Reject rather than truncate the task, criteria, route, or objection.
  const p = prepared.preview
  const common = {
    session: p.scope.workerSessionID, directory: p.scope.directory,
    project: p.scope.projectID, workspace: p.scope.workspaceID, root: p.rootMessageID,
    pairing: p.key.supervisionID, epoch: p.key.epoch, revision: p.revision,
    objectiveRevision: p.objectiveRevision, executionGeneration: p.executionGeneration,
    task: p.task, acceptanceCriteria: p.acceptanceCriteria, allowCrossRoute: p.allowCrossRoute,
    automaticCorrection: p.allowOneCorrection,
  }
  const data = prepared.kind === "queue"
    ? { ...common, previousHumanSequence: prepared.preview.previousHumanSeq, workerAgent: prepared.preview.workerAgent,
        workerModel: prepared.preview.workerModel, reviewer: prepared.preview.reviewer }
    : { ...common, admittedSequence: prepared.preview.humanAdmittedSeq,
        promotedSequence: prepared.preview.humanPromotedSeq,
        objective: prepared.preview.objective === p.task ? undefined : prepared.preview.objective,
        reviewer: prepared.preview.model, objection: prepared.preview.objection }
  const detail = JSON.stringify(data, null, 2)
  if (new TextEncoder().encode(detail).length > 5500 || /[\p{Cc}\p{Cf}]/u.test(detail.replace(/[\r\n\t]/g, "")))
    throw new Error("completion_operator_preview_too_large")
  return detail
}

/** One pending request per private backend lifetime. Consume before dispatch:
 * no replay on timeout, lost receipt, concurrent commit, or runtime replacement.
 * The ticket is never returned to the renderer or accepted over HTTP. */
export function makeCompletionOperatorHost(deps: {
  readonly preview: (input: OperatorRequest) => Promise<Prepared>
  readonly apply: (prepared: Prepared) => Promise<OperatorReceipt>
  readonly now?: () => number
  readonly nonce?: () => string
}) {
  const now = deps.now ?? Date.now
  const nonce = deps.nonce ?? randomUUID
  let pending: { ticket: OperatorTicket; prepared: Prepared } | undefined
  let preparing = false
  let applying = false
  return {
    async prepare(raw: unknown): Promise<OperatorTicket> {
      const request = boundedRequest(raw)
      if (pending && now() >= pending.ticket.expiresAt) pending = undefined
      if (preparing || applying || pending) throw new Error("completion_operator_confirmation_pending")
      preparing = true
      try {
        const prepared = structuredClone(await deps.preview(request))
        const p = prepared.preview
        const sameTarget = p.scope.workerSessionID === request.workerSessionID &&
          p.key.workerSessionID === request.workerSessionID && p.key.supervisionID === request.supervisionID &&
          p.key.epoch === request.epoch && p.revision === request.expectedRevision
        const sameIntent = prepared.kind === "queue"
          ? request.action === "queue" && p.task === request.task &&
            p.allowOneCorrection === request.allowOneCorrection &&
            JSON.stringify(p.acceptanceCriteria) === JSON.stringify(request.acceptanceCriteria) &&
            prepared.request.task === request.task &&
            prepared.request.allowOneCorrection === request.allowOneCorrection &&
            JSON.stringify(prepared.request.acceptanceCriteria) === JSON.stringify(request.acceptanceCriteria)
          : request.action !== "queue" && prepared.preview.action === request.action &&
            prepared.request.action === request.action && p.rootMessageID === request.rootMessageID &&
            (request.action !== "grant" || (p.task === prepared.preview.objective && p.allowOneCorrection === request.allowOneCorrection &&
              JSON.stringify(p.acceptanceCriteria) === JSON.stringify(request.acceptanceCriteria))) &&
            (request.action !== "end" || prepared.preview.objection?.decisionID === request.decisionID)
        if (!sameTarget || !sameIntent ||
          prepared.request.scope.workerSessionID !== p.scope.workerSessionID ||
          prepared.request.expectedRevision !== p.revision ||
          prepared.request.rootMessageID !== p.rootMessageID ||
          prepared.request.key.supervisionID !== p.key.supervisionID ||
          prepared.request.key.epoch !== p.key.epoch)
          throw new Error("completion_operator_preview_mismatch")
        const ticket = Object.freeze({ ticket: nonce(), expiresAt: now() + 60_000,
          action: request.action, detail: confirmationDetail(prepared) })
        pending = { ticket, prepared }
        return ticket
      } finally {
        preparing = false
      }
    },
    async commit(ticket: string): Promise<OperatorReceipt> {
      if (!pending || pending.ticket.ticket !== ticket) throw new Error("completion_operator_confirmation_missing")
      const current = pending
      pending = undefined
      if (now() >= current.ticket.expiresAt) throw new Error("completion_operator_confirmation_expired")
      applying = true
      try {
        return await deps.apply(current.prepared)
      } finally {
        applying = false
      }
    },
    cancel(ticket: string): void {
      if (pending?.ticket.ticket === ticket) pending = undefined
    },
  }
}

const checkEnabled = (input: Repository.FenceInput) => Effect.gen(function* () {
  const config = yield* Config.Service
  const info = yield* config.getForLocation({ directory: input.scope.directory })
  if (!ConfigExperimental.continuousSupervisionAvailable(info.experimental))
    return yield* Effect.fail(new Error("completion_operator_feature_disabled"))
})

/** Private host effects also support the isolated real-service fixture. */
export const prepareOperatorControl = (raw: OperatorRequest) => Effect.gen(function* () {
    const sessions = yield* Session.Service
    const repo = yield* Repository.Service
    const session = yield* sessions.get(raw.workerSessionID)
    const scope = Schema.decodeUnknownSync(Supervision.Scope)({
      workerSessionID: session.id, projectID: session.projectID,
      workspaceID: session.workspaceID ?? null, directory: session.directory,
    })
    const target = { scope, key: { workerSessionID: scope.workerSessionID, supervisionID: raw.supervisionID, epoch: raw.epoch },
      expectedRevision: raw.expectedRevision }
    if (raw.action === "queue") {
      const request: Repository.StagedCompletionRequest = { ...target, rootMessageID: SessionMessage.ID.create(),
        task: raw.task, acceptanceCriteria: raw.acceptanceCriteria, allowOneCorrection: raw.allowOneCorrection }
      yield* checkEnabled(request)
      const preview = yield* repo.previewStagedCompletion(request)
      return { kind: "queue" as const, request, preview }
    }
    const fence = { ...target, rootMessageID: raw.rootMessageID }
    const request: Repository.CompletionControlRequest = raw.action === "grant"
      ? { ...fence, action: raw.action, acceptanceCriteria: raw.acceptanceCriteria, allowOneCorrection: raw.allowOneCorrection }
      : raw.action === "end" ? { ...fence, action: raw.action, decisionID: raw.decisionID }
      : { ...fence, action: raw.action }
    if (request.action === "grant") yield* checkEnabled(request)
    const preview = yield* repo.previewCompletionControl(request)
    return { kind: "existing" as const, request, preview }
})
/** Queue only, no automatic wake or resume. No task is visible to any owner
 * until its exact human consent commits with the canonical admission event. */
export const applyPreparedOperatorControl = (prepared: Prepared) => Effect.gen(function* () {
    if (prepared.kind === "queue") {
      yield* checkEnabled(prepared.request)
      const events = yield* EventV2.Service
      const { request, preview } = prepared
      const event = yield* events.publish(SessionEvent.PromptAdmitted, {
        sessionID: request.scope.workerSessionID, messageID: request.rootMessageID,
        timestamp: yield* DateTime.now, prompt: Prompt.make({ text: request.task }), execution: preview.execution,
        delivery: "queue", provenance: { owner: "user", source: "prompt" },
      }, { location: { directory: AbsolutePath.make(request.scope.directory), ...(request.scope.workspaceID ? { workspaceID: request.scope.workspaceID } : {}) },
        admit: (seq, tx) => Repository.admitStagedCompletionFrom(tx, request, preview.digest, seq, preview.execution).pipe(Effect.orDie) })
      if (!event.durable) return yield* Effect.fail(new Error("completion_staged_receipt_unavailable"))
      return { workerSessionID: request.scope.workerSessionID, revision: preview.revision + 1,
        queuedRootMessageID: request.rootMessageID }
    }
    if (prepared.request.action === "grant") yield* checkEnabled(prepared.request)
    const repo = yield* Repository.Service
    const runtime = yield* SupervisionRuntimeGraph.Service
    const pair = yield* repo.applyCompletionControl(prepared.request, prepared.preview.digest)
    if (prepared.request.action !== "grant") {
      // Commit first: stale/cancelled confirmations cannot affect live work.
      // Registration-before-fresh-read in the runtime closes the inverse race.
      yield* runtime.cancelCompletionReview({ pair: prepared.request.key,
        rootMessageID: prepared.request.rootMessageID, throughRevision: prepared.preview.revision }).pipe(
          Effect.catchCause(() => Effect.logWarning("completion reviewer cancellation signal unavailable after durable withdrawal", {
            workerSessionID: pair.scope.workerSessionID,
          })),
        )
    }
    return { workerSessionID: pair.scope.workerSessionID, revision: pair.revision }
})
export const CompletionOperatorHost = makeCompletionOperatorHost({
  preview: raw => AppRuntime.runPromise(prepareOperatorControl(raw)),
  apply: prepared => AppRuntime.runPromise(applyPreparedOperatorControl(prepared)),
})
