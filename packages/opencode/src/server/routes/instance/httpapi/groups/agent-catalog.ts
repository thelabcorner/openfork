import { Agent } from "@/agent/agent"
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { Authorization } from "../middleware/authorization"
import { WorkspaceRoutingMiddleware, WorkspaceRoutingQuery } from "../middleware/workspace-routing"
import { described } from "./metadata"

/**
 * Narrow picker projection of the complete `Agent.Info` contract. Field
 * schemas are borrowed from the authoritative V1 agent schema so identity,
 * exposure, and model selection cannot drift from `/agent`; only the
 * executable payload (system prompt, request options, permission ruleset) is
 * absent.
 */
export const AgentSummary = Schema.Struct({
  name: Agent.Info.fields.name,
  description: Agent.Info.fields.description,
  mode: Agent.Info.fields.mode,
  native: Agent.Info.fields.native,
  hidden: Agent.Info.fields.hidden,
  color: Agent.Info.fields.color,
  model: Agent.Info.fields.model,
  variant: Agent.Info.fields.variant,
  steps: Agent.Info.fields.steps,
}).annotate({ identifier: "AgentSummary" })

/** The retained V1 agent catalog contract, served without InstanceContext. */
export const AgentCatalogApi = HttpApi.make("agent-catalog").add(
  HttpApiGroup.make("agent-catalog")
    .add(
      HttpApiEndpoint.get("list", "/agent", {
        query: WorkspaceRoutingQuery,
        success: described(Schema.Array(Agent.Info), "List of configured agents"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "app.agents",
          summary: "List agents",
          description: "Get the resolved OpenFork agent catalog for an explicit workspace location.",
        }),
      ),
    )
    .add(
      HttpApiEndpoint.get("summary", "/agent/summary", {
        query: WorkspaceRoutingQuery,
        success: described(Schema.Array(AgentSummary), "Narrow picker projection of configured agents"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "app.agentSummaries",
          summary: "List agents (picker projection)",
          description:
            "Narrow, producer-owned picker projection of the resolved OpenFork agent catalog for an explicit workspace location. Omits system prompts, request options, and permission rulesets; use /agent when full agent detail is required.",
        }),
      ),
    )
    .middleware(WorkspaceRoutingMiddleware)
    // The catalog carries resolved system prompts, permission rulesets, and
    // model identity, so it is a protected API surface like every other
    // InstanceHttpApi group. It was previously mounted without the shared
    // Authorization middleware even though the route exerciser classified it
    // as protected.
    .middleware(Authorization),
)
