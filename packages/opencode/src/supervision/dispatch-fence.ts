/**
 * T10 defensive refusal for unsupported enforcement on real host tool routes.
 *
 * This is NOT an allow/approve-action broker. Normal Core enable(enforced)
 * remains disabled. If a stale or externally injected enforced pair exists,
 * this fence prevents a provider tool or nested capability from silently
 * executing without a complete pre-effect gate and validated route inventory.
 *
 * The host creates the scope from its canonical Session.Info, never from
 * provider args or a ModelDecision. Repo.current revalidates that scope against
 * the real session row. Every call re-reads the authoritative policy: a
 * previously-built tool manifest is not an authorization snapshot.
 */
import { Effect, Schema } from "effect"
import { Supervision } from "@opencode-ai/schema/supervision"
import type { Interface as Repository } from "@opencode-ai/core/supervision/repository"

export type ToolDispatchOrigin = "provider_tool" | "nested_capability" | "code_mode_child"
export interface ToolDispatchAttempt {
  readonly source: ToolDispatchOrigin
  readonly name: string
  readonly callID: string
}

export class SupervisionDispatchRefused extends Schema.TaggedErrorClass<SupervisionDispatchRefused>()(
  "Supervision.DispatchRefused",
  {
    reason: Schema.Literals(["enforcement_not_implemented_for_route", "supervision_state_unavailable"]),
  },
) {
  override get message() {
    return "CSM tool dispatch refused: " + this.reason
  }
}

export function makeSupervisionDispatchFence(input: {
  readonly scope: Supervision.Scope
  readonly repository: Pick<Repository, "current">
}) {
  const inspect = () =>
    input.repository.current(input.scope).pipe(
      Effect.catch(() =>
        Effect.fail(new SupervisionDispatchRefused({ reason: "supervision_state_unavailable" }))),
      Effect.flatMap((pair) =>
        pair?.enabled && pair.policy.tier === "enforced"
          ? Effect.fail(new SupervisionDispatchRefused({ reason: "enforcement_not_implemented_for_route" }))
          : Effect.void),
    )

  return {
    /** Before the provider can receive any manifest, native capability or tool. */
    preflight: Effect.suspend(inspect),
    /** Immediately before each real provider or nested invocation. */
    allow: (_attempt: ToolDispatchAttempt) => inspect(),
  }
}
