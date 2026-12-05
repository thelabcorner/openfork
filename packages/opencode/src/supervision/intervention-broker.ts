import { Effect } from "effect"
import type { Interface as SessionPromptInterface } from "@/session/prompt"
import type { SessionID } from "@/session/schema"
import { Supervision } from "@opencode-ai/schema/supervision"
import type { Interface as SupervisionInterventionInterface } from "@opencode-ai/core/supervision/intervention"

export class SupervisionInterventionError extends Error {
  readonly _tag = "SupervisionInterventionError"
}

export interface SupervisionInterventionInput {
  readonly scope: Supervision.Scope
  readonly workerSessionID: SessionID
  readonly verdict: Supervision.Decision
  readonly prompt: Pick<SessionPromptInterface, "steer">
  readonly intervention: Pick<SupervisionInterventionInterface, "apply">
}

export function applySupervisionDecision(input: SupervisionInterventionInput) {
  return Effect.gen(function* () {
    if (!("guidance" in input.verdict)) {
      return yield* Effect.fail(new SupervisionInterventionError("Supervision intervention is missing bounded guidance."))
    }
    const applied = yield* input.intervention.apply({
      scope: input.scope,
      decision: input.verdict,
      admit: () => input.prompt.steer({
        sessionID: input.workerSessionID,
        parts: [{ type: "text", text: (input.verdict as { readonly guidance: string }).guidance }],
      }, {
        source: "host.prompt" as never,
        ref: `csm:${input.verdict.id}`,
      }).pipe(Effect.map((admitted) => ({ sessionID: admitted.info.sessionID }))),
    }).pipe(Effect.mapError((error) => new SupervisionInterventionError(`Supervision intervention failed: ${(error as { readonly _tag?: unknown; readonly code?: unknown })?._tag} ${(error as { readonly code?: unknown })?.code} ${String(error)}`)))
    return { delivery: "steer" as const, sessionID: applied.sessionID, receipt: applied.receipt }
  })
}
