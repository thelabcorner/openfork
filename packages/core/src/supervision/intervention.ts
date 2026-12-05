import { Context, Effect, Exit, Layer } from "effect"
import { Supervision } from "@opencode-ai/schema/supervision"
import { makeGlobalNode } from "../effect/app-node"
import { Database } from "../database/database"
import * as Repository from "./repository"

export class InterventionError extends Repository.RepositoryError {}

export interface ApplyInput {
  readonly scope: Supervision.Scope
  readonly decision: unknown
  /** Caller owns a durable exact-once host admission identity for this decision. */
  readonly admit: () => Effect.Effect<{ readonly sessionID: string }, unknown>
}

export interface AppliedIntervention {
  readonly receipt: Supervision.Receipt
  readonly sessionID: string
}

export interface Interface {
  readonly apply: (input: ApplyInput) => Effect.Effect<AppliedIntervention, Repository.RepositoryError | InterventionError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/core/SupervisionIntervention") {}

const failure = (code: Repository.RepositoryError["code"], reason?: string) =>
  new Repository.RepositoryError({ code, ...(reason === undefined ? {} : { reason }) })

const layer = Layer.effect(Service, Effect.gen(function* () {
  const repository = yield* Repository.Service

  const apply: Interface["apply"] = (input) =>
    Effect.gen(function* () {
      const recorded = yield* repository.recordDecision(input.scope, input.decision)
      if (recorded.disposition !== "issued") {
        return yield* failure("conflict", "decision_not_freshly_issued")
      }
      if (recorded.decision.kind !== "steer" && recorded.decision.kind !== "advise") {
        return yield* failure("invalid_decision", "unsupported_intervention")
      }
      const pair = yield* repository.current(input.scope)
      if (!pair?.enabled) return yield* failure("disabled")

      // An admitted receipt MUST be evidence that the SessionInput host accepted
      // an actual message. Reserve the only execution right in durable storage
      // first so a concurrent replay cannot invoke admit() twice.
      const reserved = yield* repository.reserveAdmission({
        scope: input.scope, id: recorded.decision.id, key: pair.key,
      })

      const admittedExit = yield* Effect.exit(input.admit())
      const delivered = Exit.isSuccess(admittedExit) ? admittedExit.value : undefined

      if (!delivered || delivered.sessionID !== input.scope.workerSessionID) {
        // Unknown includes a callback that may have committed but lost its
        // acknowledgment. Do NOT blindly retry: the intervention can already
        // be in the worker's durable SessionInput inbox.
        yield* repository.transition({
          scope: input.scope, id: reserved.decision.id, key: pair.key,
          expected: "issued", next: "unknown", detail: "host admission outcome unknown",
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("supervision admission outcome could not be recorded", {
              decisionID: reserved.decision.id,
              cause: String(cause),
            })),
        )
        return yield* failure("storage_unknown", "host_admission_outcome_unknown")
      }

      const admitted = yield* repository.transition({
        scope: input.scope, id: recorded.decision.id, key: pair.key,
        expected: "issued", next: "admitted", detail: "host admission acknowledged",
      })
      return { receipt: admitted, sessionID: delivered.sessionID }
    })

  return Service.of({ apply })
}))

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node, Repository.node] })
export * as SupervisionIntervention from "./intervention"
