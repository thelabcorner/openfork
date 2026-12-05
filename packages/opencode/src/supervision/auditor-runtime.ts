import { Effect } from "effect"
import * as Stream from "effect/Stream"
import { createHash } from "node:crypto"
import { LLMResponse } from "@opencode-ai/llm"
import { Agent } from "@/agent/agent"
import type { LLM as SessionLLM } from "@/session/llm"
import { makeV1SpecialAgentAnchor } from "@/special-agent/v1-anchor"
import { canonicalMessagesToModelMessages } from "@/special-agent/model-message-bridge"
import { inspectTerminalCompletion } from "@opencode-ai/core/special-agent-completion"
import { materializeDecision, type ReviewContext } from "@opencode-ai/core/supervision/decision"
import { Supervision } from "@opencode-ai/schema/supervision"
import { SessionID } from "@/session/schema"
import { ToolJsonSchema } from "@/tool/json-schema"
import { jsonSchema, tool, type Tool } from "ai"
import type { JSONSchema7 } from "@ai-sdk/provider"
import type { ModelV2 } from "@opencode-ai/core/model"
import type { ProviderV2 } from "@opencode-ai/core/provider"
import type { ProviderRouteResolution } from "@opencode-ai/core/provider-route-resolution"
import type { SessionSchema } from "@opencode-ai/core/session/schema"
import type { UsageRouteAttribution } from "@opencode-ai/core/usage/route-attribution"
import type { Message } from "@opencode-ai/llm"
import { Provider } from "@/provider/provider"
import { resolveMaintenanceModel } from "@/session/maintenance-route"

export class SupervisionAuditorRouteError extends Error {
  readonly _tag = "SupervisionAuditorRouteError"
}

export interface SupervisionAuditorModelInput {
  readonly model: ModelV2.Ref
  readonly crossRouteConsented: boolean
}

export interface SupervisionAuditorReviewInput {
  readonly sessionID: SessionID
  readonly model: { readonly model: Provider.Model; readonly route?: UsageRouteAttribution.Committed }
  readonly system: string
  readonly prompt: string
  readonly messages: ReadonlyArray<Message>
  readonly context: ReviewContext
  readonly publish: (event: unknown) => Effect.Effect<void>
  /** Host observes a validated provider response for durable special-agent settlement. */
  readonly onAcceptedResponse?: (response: LLMResponse) => Effect.Effect<void>
  readonly llm: SessionLLM.Interface
}

export interface SupervisionAuditorRuntime {
  readonly resolveModel: (
    input: SupervisionAuditorModelInput,
  ) => Effect.Effect<
    { readonly model: Provider.Model; readonly route?: UsageRouteAttribution.Committed },
    SupervisionAuditorRouteError
  >
  readonly generate: (input: SupervisionAuditorReviewInput) => Effect.Effect<Supervision.Decision, SupervisionAuditorRouteError>
}

export function makeSupervisionAuditorRuntime(
  provider: Provider.Interface,
  parentRoute?: { readonly sessionID: SessionSchema.ID; readonly route: ProviderRouteResolution.RouteAttribution },
): SupervisionAuditorRuntime {
  const resolveModel: SupervisionAuditorRuntime["resolveModel"] = (input) =>
    Effect.gen(function* () {
      const parentProviderID = parentRoute?.route.providerID
      const pinnedAccount = input.model.accountID
      const accountChangesRoute = !!pinnedAccount &&
        (parentRoute?.route.routeKind !== "account" || parentRoute.route.accountID !== pinnedAccount)
      const explicitOverride =
        parentProviderID === undefined ||
        parentProviderID !== input.model.providerID ||
        accountChangesRoute ||
        (parentRoute?.route.routeKind === "public" && Provider.isHostedZenProvider(input.model.providerID))
      // Same provider is not the same sharing boundary. Account changes and
      // hosted public-to-account maintenance overrides also need consent.
      if (explicitOverride && !input.crossRouteConsented) {
        return yield* Effect.fail(
          new SupervisionAuditorRouteError("Cross-route supervision review requires explicit sharing consent."),
        )
      }
      const resolved = yield* resolveMaintenanceModel(provider, Provider.isHostedZenProvider, {
        sessionID: (parentRoute?.sessionID ?? input.model.providerID) as SessionSchema.ID,
        providerID: input.model.providerID as ProviderV2.ID,
        modelID: input.model.id as ModelV2.ID,
        ...(input.model.accountID ? { accountID: input.model.accountID, explicitAccount: true } : {}),
        explicitOverride,
        ...(parentRoute ? { route: parentRoute.route } : {}),
      }).pipe(
        Effect.mapError((error) => new SupervisionAuditorRouteError(`Supervision auditor route unavailable: ${String(error)}`)),
      )
      if (!resolved) {
        return yield* Effect.fail(new SupervisionAuditorRouteError("Supervision auditor route unavailable; no dispatch attempted."))
      }
      // Even an explicitly consented override is not permission to ignore
      // the configured account. A missing/changed pin is not ambient fallback.
      if (resolved.model.providerID !== input.model.providerID ||
        (pinnedAccount && (resolved.route?.routeKind !== "account" || resolved.route.accountID !== pinnedAccount)) ||
        (!explicitOverride && (!parentRoute || !resolved.route ||
          resolved.route.routeKind !== parentRoute.route.routeKind ||
          resolved.route.accountID !== parentRoute.route.accountID)))
        return yield* Effect.fail(new SupervisionAuditorRouteError("Supervision auditor route does not match authorized provider/account."))
      return resolved
    })
  const generate: SupervisionAuditorRuntime["generate"] = (input) =>
    Effect.gen(function* () {
      // A host-owned special auditor must never be attributed to its worker:
      // doing so corrupts the worker transcript, usage and authority boundary,
      // and permits self-feed when a future stream observer is attached.
      if (input.sessionID === input.context.anchor.workerSessionID) {
        return yield* Effect.fail(new SupervisionAuditorRouteError(
          "Supervision auditor cannot use its own worker Session as the auditor transcript.",
        ))
      }
      const model = input.model.model
      const user = makeV1SpecialAgentAnchor({
        sessionID: input.sessionID,
        agent: "supervision_auditor",
        model: {
          providerID: model.providerID,
          modelID: model.id,
          ...(input.model.route?.routeKind === "account" ? { accountID: input.model.route.accountID } : {}),
        },
      })
      const agent: Agent.Info = {
        name: "supervision-auditor",
        description: "Read-only continuous supervision runtime",
        mode: "subagent",
        native: true,
        hidden: true,
        permission: [],
        options: {},
        prompt: input.system,
        temperature: 0,
      }
      const tools: Record<string, Tool> = {
        supervision_decision: tool({
          description: "Commit exactly one supervision verdict. Call once and end generation.",
          inputSchema: jsonSchema(ToolJsonSchema.fromJsonSchema({
            type: "object",
            properties: {
              kind: { type: "string" },
              confidence: { type: "string" },
              reason: { type: "string" },
              evidenceRefs: { type: "array", items: { type: "string" } },
              guidance: { type: "string" },
              targetID: { type: "string" },
            },
            required: ["kind", "confidence", "reason", "evidenceRefs"],
          } as JSONSchema7)),
        }),
      }
      const events = yield* input.llm.stream({
        user,
        sessionID: input.sessionID,
        model,
        ...(input.model.route ? { route: input.model.route } : {}),
        agent,
        system: [],
        messages: canonicalMessagesToModelMessages(input.messages),
        tools,
        retries: 0,
        toolChoice: "required",
        maxOutputTokens: 2048,
      }).pipe(
        // Publish through the same live stream consumer before awaiting its
        // terminal event. An auditor transcript that only appears after
        // Stream.runCollect is retrospective, not concurrent.
        Stream.tap((event) => input.publish(event as never).pipe(
          Effect.mapError((error) => new SupervisionAuditorRouteError(
            `Supervision review publish failed: ${String(error)}`,
          )),
        )),
        Stream.runCollect,
        Effect.map((chunk) => Array.from(chunk)),
        Effect.mapError((error) => error instanceof SupervisionAuditorRouteError
          ? error
          : new SupervisionAuditorRouteError(`Supervision review failed: ${String(error)}`)),
      )
      const response = LLMResponse.fromEvents(events)
      if (!response) {
        return yield* Effect.fail(new SupervisionAuditorRouteError("Supervision review ended without a terminal response."))
      }
      const inspection = inspectTerminalCompletion(response, "supervision_decision")
      if (!inspection.ok) {
        return yield* Effect.fail(new SupervisionAuditorRouteError(`Supervision review protocol violation: ${inspection.reason}.`))
      }
      const reviewDigest = createHash("sha256").update(JSON.stringify({
        anchor: input.context.anchor,
        report: inspection.call.input,
        evidenceRefs: input.context.evidenceRefs,
      })).digest("hex")
      const stableID = `csd_${reviewDigest.slice(0, 32)}`
      const verdict = materializeDecision(inspection.call.input, input.context, Date.now(), stableID)
      if (!verdict.ok) {
        return yield* Effect.fail(new SupervisionAuditorRouteError(`Invalid supervision verdict: ${verdict.reason}.`))
      }
      if (input.onAcceptedResponse) yield* input.onAcceptedResponse(response)
      return verdict.value
    })
  return { resolveModel, generate }
}
