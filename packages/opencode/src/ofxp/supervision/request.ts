export * as OfxpRequestSupervision from "./request"

import { Effect } from "effect"
import { OfxpPeer } from "@opencode-ai/core/ofxp-peer"
import { SessionInspection } from "@opencode-ai/core/session/inspection"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionTurnProvenance } from "@opencode-ai/schema/session-turn-provenance"
import { Ofxp } from "@opencode-ai/schema/ofxp"
import { ExchangeRuntimeV1 } from "@/exchange/runtime-v1"
import { ExchangeError } from "@/exchange/error"
import { OfxpRoot } from "../root"

const MAX_REQUESTS = 6
const MAX_QUESTIONS = 3
const MAX_OPTIONS = 5
const MAX_FIELD_CHARS = 256

export interface Dependencies {
  readonly peers: OfxpPeer.Interface
  readonly roots: OfxpRoot.Interface
  readonly inspection: SessionInspection.Interface
  /** Test seam for exercising the real peer dispatcher without constructing a second host runtime. */
  readonly runSession?: <A>(
    target: ExchangeRuntimeV1.SessionTarget,
    build: () => Promise<Effect.Effect<A, unknown, any>>,
    failureMessage?: string,
  ) => Effect.Effect<A, Error>
}

export type Input =
  | { readonly action: "request.list"; readonly rootID: Ofxp.RootID; readonly sessionID: SessionSchema.ID }
  | {
      readonly action: "request.permission.reply"
      readonly rootID: Ofxp.RootID
      readonly sessionID: SessionSchema.ID
      readonly requestID: string
      readonly reply: "once" | "always" | "reject"
      readonly message?: string
    }
  | {
      readonly action: "request.question.answer"
      readonly rootID: Ofxp.RootID
      readonly sessionID: SessionSchema.ID
      readonly requestID: string
      readonly answers: readonly (readonly string[])[]
      readonly details?: readonly string[]
    }
  | {
      readonly action: "request.question.reject"
      readonly rootID: Ofxp.RootID
      readonly sessionID: SessionSchema.ID
      readonly requestID: string
    }

export interface Result {
  readonly title: string
  readonly output: string
  readonly metadata: Readonly<Record<string, unknown>>
  readonly grantRevision: number
}

async function runtimeModules() {
  const [{ Permission }, { PermissionV1 }, { Question }, { QuestionID }] = await Promise.all([
    import("@/permission"),
    import("@opencode-ai/core/v1/permission"),
    import("@/question"),
    import("@/question/schema"),
  ])
  return { Permission, PermissionV1, Question, QuestionID }
}

function cancelled(signal?: AbortSignal) {
  return signal?.aborted
    ? Effect.fail(new ExchangeError.Cancelled({ detail: "OFXP request supervision was cancelled" }))
    : Effect.void
}

const actor = (peerID: Ofxp.PeerID) => ({
  type: "external" as const,
  source: SessionTurnProvenance.Source.OfxpSupervisor,
  ref: `ofxp:${peerID}`,
})

export interface TargetAdmission {
  readonly row: SessionInspection.SessionRow
  readonly root: OfxpRoot.Resolved
  readonly virtualPath: string
  readonly grantRevision: number
  readonly revalidate: () => Effect.Effect<void, unknown>
}

export const authorizeTarget = Effect.fn("OfxpRequestSupervision.authorizeTarget")(function* (
  deps: Dependencies,
  peerID: Ofxp.PeerID,
  input: Input,
  signal?: AbortSignal,
) {
  yield* cancelled(signal)
  const initial = yield* deps.peers.authorize({
    peerID,
    capability: "requestSupervision",
    rootID: input.rootID,
  })
  yield* deps.peers.authorize({
    peerID,
    capability: "sessionSupervision",
    rootID: input.rootID,
    expectedGrantRevision: initial.grantRevision,
  })
  const root = yield* deps.roots.verify(initial)
  const row = yield* deps.inspection.get(input.sessionID)
  if (!row) return yield* new ExchangeError.NotFound({ detail: "Remote Session request is not available under this approved root" })
  let virtualPath: string
  try {
    virtualPath = OfxpRoot.toVirtualPath(root, row.directory)
  } catch {
    return yield* new ExchangeError.NotFound({ detail: "Remote Session request is not available under this approved root" })
  }

  const revalidate = Effect.fnUntraced(function* () {
    yield* cancelled(signal)
    const current = yield* deps.peers.authorize({
      peerID,
      capability: "requestSupervision",
      rootID: input.rootID,
      expectedGrantRevision: initial.grantRevision,
    })
    yield* deps.peers.authorize({
      peerID,
      capability: "sessionSupervision",
      rootID: input.rootID,
      expectedGrantRevision: initial.grantRevision,
    })
    yield* deps.roots.verify(current)
  })
  return { row, root, virtualPath, grantRevision: initial.grantRevision, revalidate } satisfies TargetAdmission
})

export const execute = Effect.fn("OfxpRequestSupervision.execute")(function* (
  deps: Dependencies,
  peerID: Ofxp.PeerID,
  input: Input,
  signal?: AbortSignal,
  beforeMutation?: () => Effect.Effect<void, unknown>,
) {
  yield* cancelled(signal)
  const admission = yield* authorizeTarget(deps, peerID, input, signal)
  const { row, root, virtualPath } = admission
  const revalidate = admission.revalidate

  const target = {
    sessionID: row.id,
    directory: row.directory,
    ...(row.workspaceID ? { workspaceID: row.workspaceID } : {}),
    ...(signal ? { signal } : {}),
    commitGuard: () => Effect.runPromise(revalidate()),
  }
  const runSession = deps.runSession ?? ExchangeRuntimeV1.enter
  const result = yield* runSession(
    target,
    async () => {
      const runtime = await runtimeModules()
      return Effect.gen(function* () {
        const permissions = yield* runtime.Permission.Service
        const questions = yield* runtime.Question.Service
        const principal = actor(peerID)
        if (input.action === "request.list") {
          const [permissionRows, questionRows] = yield* Effect.all(
            [permissions.list(), questions.list()],
            { concurrency: 2 },
          )
          const sessionPermissions = permissionRows.filter((item) => item.sessionID === row.id)
          const sessionQuestions = questionRows.filter((item) => item.sessionID === row.id)
          let truncated = sessionPermissions.length > MAX_REQUESTS || sessionQuestions.length > MAX_REQUESTS
          const clip = (value: string) => {
            if (value.length <= MAX_FIELD_CHARS) return value
            truncated = true
            return value.slice(0, MAX_FIELD_CHARS)
          }
          const permissionItems = sessionPermissions
            .slice(0, MAX_REQUESTS)
            .map((item) => ({
              type: "permission" as const,
              id: String(item.id),
              permission: clip(item.permission),
              patterns: item.permission === "external_directory" ? [] : item.patterns.slice(0, 8).map(clip),
              externalDirectory: item.permission === "external_directory",
              ...(item.tool ? { tool: { messageID: String(item.tool.messageID), callID: item.tool.callID } } : {}),
            }))
          const questionItems = sessionQuestions
            .slice(0, MAX_REQUESTS)
            .map((item) => ({
              type: "question" as const,
              id: String(item.id),
              questions: item.questions.slice(0, MAX_QUESTIONS).map((question) => ({
                question: clip(question.question),
                header: clip(question.header),
                options: question.options.slice(0, MAX_OPTIONS).map((option) => ({
                  label: clip(option.label),
                  description: clip(option.description),
                })),
                ...(question.multiple !== undefined ? { multiple: question.multiple } : {}),
                ...(question.custom !== undefined ? { custom: question.custom } : {}),
              })),
              ...(item.tool ? { tool: { messageID: String(item.tool.messageID), callID: item.tool.callID } } : {}),
            }))
          if (sessionQuestions.some((item) => item.questions.length > MAX_QUESTIONS || item.questions.some((question) => question.options.length > MAX_OPTIONS))) truncated = true
          return {
            permissions: permissionItems,
            questions: questionItems,
            truncated,
          }
        }

        if (input.action === "request.permission.reply") {
          const request = (yield* permissions.list()).find(
            (item) => String(item.id) === input.requestID && item.sessionID === row.id,
          )
          if (!request) return yield* new ExchangeError.NotFound({ detail: "Remote Permission request is no longer pending" })
          if (request.permission === "external_directory" && input.reply !== "reject") {
            return yield* new ExchangeError.AuthorityDenied({ detail: "An external-directory Permission request cannot be approved through OFXP" })
          }
          yield* revalidate()
          yield* cancelled(signal)
          if (beforeMutation) yield* beforeMutation()
          yield* revalidate()
          yield* cancelled(signal)
          yield* permissions.reply({
            requestID: runtime.PermissionV1.ID.make(input.requestID),
            reply: input.reply === "once" ? "once" : input.reply,
            ...(input.message ? { message: input.message } : {}),
            actor: principal,
          }).pipe(
            Effect.catchIf(
              (error) => error instanceof runtime.PermissionV1.NotFoundError,
              () => Effect.fail(new ExchangeError.NotFound({ detail: "Remote Permission request is no longer pending" })),
            ),
          )
          return { settled: true }
        }

        if (input.action === "request.question.answer") {
          const request = (yield* questions.list()).find(
            (item) => String(item.id) === input.requestID && item.sessionID === row.id,
          )
          if (!request) return yield* new ExchangeError.NotFound({ detail: "Remote Question request is no longer pending" })
          yield* revalidate()
          yield* cancelled(signal)
          if (beforeMutation) yield* beforeMutation()
          yield* revalidate()
          yield* cancelled(signal)
          yield* questions.reply({
            requestID: runtime.QuestionID.ascending(input.requestID),
            answers: input.answers.map((answer) => [...answer]),
            ...(input.details ? { details: [...input.details] } : {}),
            actor: principal,
          }).pipe(
            Effect.catchIf(
              (error) => error instanceof runtime.Question.NotFoundError,
              () => Effect.fail(new ExchangeError.NotFound({ detail: "Remote Question request is no longer pending" })),
            ),
          )
          return { settled: true }
        }

        const request = (yield* questions.list()).find(
          (item) => String(item.id) === input.requestID && item.sessionID === row.id,
        )
        if (!request) return yield* new ExchangeError.NotFound({ detail: "Remote Question request is no longer pending" })
        yield* revalidate()
        yield* cancelled(signal)
        if (beforeMutation) yield* beforeMutation()
        yield* revalidate()
        yield* cancelled(signal)
        yield* questions.reject(runtime.QuestionID.ascending(input.requestID), principal).pipe(
          Effect.catchIf(
            (error) => error instanceof runtime.Question.NotFoundError,
            () => Effect.fail(new ExchangeError.NotFound({ detail: "Remote Question request is no longer pending" })),
          ),
        )
        return { settled: true }
      })
    },
    "OFXP Permission/Question runtime is unavailable",
  )
  yield* revalidate()
  return {
    title: input.action === "request.list" ? "Remote Session requests" : "Remote Session request settled",
    output: JSON.stringify({ sessionID: row.id, location: { rootID: root.rootID, path: virtualPath }, ...result }),
    metadata: { sessionID: row.id, rootID: input.rootID, action: input.action },
    grantRevision: admission.grantRevision,
  } satisfies Result
})

export function executableActions() {
  return new Set<Input["action"]>([
    "request.list",
    "request.permission.reply",
    "request.question.answer",
    "request.question.reject",
  ])
}
