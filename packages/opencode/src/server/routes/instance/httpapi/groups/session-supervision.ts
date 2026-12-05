import { SessionID } from "@/session/schema"
import { Supervision } from "@opencode-ai/schema/supervision"
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiError, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { Authorization } from "../middleware/authorization"
import { ApiNotFoundError, ConflictError } from "../errors"
import { described } from "./metadata"

const root = "/session/:sessionID/supervision"

export const SessionSupervisionPaths = {
  get: root,
  enable: `${root}/enable`,
  disable: `${root}/disable`,
  repair: `${root}/repair`,
} as const

// Wire shape for the auditor route: the handler maps it onto Model.Ref
// ({ id, providerID, accountID? }) at the Core policy owner.
const ModelRef = Schema.Struct({
  providerID: Schema.String.check(Schema.isMinLength(1)),
  modelID: Schema.String.check(Schema.isMinLength(1)),
  accountID: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
})
const Policy = Schema.Struct({
  tier: Schema.Literals(["guidance", "enforced"]),
  model: ModelRef,
  allowCrossRoute: Schema.Boolean,
})
const Consent = Schema.Struct({
  experimentalOptIn: Schema.Boolean,
  dataSharing: Schema.Boolean,
})
export const SupervisionEnablePayload = Schema.Struct({
  policy: Policy,
  expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  consent: Schema.optional(Consent),
})
export const SupervisionDisablePayload = Schema.Struct({
  expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  key: Schema.optional(Schema.Struct({
    supervisionID: Schema.String.check(Schema.isMinLength(1)),
    epoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  })),
})
export const SupervisionRepairPayload = Schema.Struct({
  expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
const PairSummary = Schema.Struct({
  supervisionID: Schema.String,
  workerSessionID: SessionID,
  epoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  enabled: Schema.Boolean,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  objectiveRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  auditorSessionID: Schema.NullOr(SessionID),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
})
const Coverage = Schema.Struct({
  producedThrough: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  relayedThrough: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  observedThrough: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  reviewedThrough: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  gap: Schema.optional(Schema.Struct({
    from: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    to: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  })),
  availableReasoning: Schema.Literals(["exposed", "summary", "unavailable"]),
  bytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
const StatusResponse = Schema.Struct({
  workerSessionID: SessionID,
  enabled: Schema.Boolean,
  phase: Schema.Literals(["disabled", "starting", "observing", "reviewing", "degraded", "intervention_pending", "held", "paused", "recovery", "unknown"]),
  capabilities: Schema.Struct({
    observe: Schema.Boolean,
    softSteer: Schema.Boolean,
    hardSteer: Schema.Boolean,
    enforce: Schema.Boolean,
    completionReview: Schema.Boolean,
  }),
  latestDisposition: Schema.NullOr(Schema.String),
  coverage: Schema.NullOr(Coverage),
  blocked: Schema.NullOr(Schema.String),
  cursor: Schema.NullOr(Schema.String),
  pair: Schema.NullOr(PairSummary),
  completion: Schema.optionalKey(Supervision.CompletionStatus),
})

export const SessionSupervisionApi = HttpApi.make("session-supervision").add(
  HttpApiGroup.make("sessionSupervision")
    .add(
      HttpApiEndpoint.get("get", SessionSupervisionPaths.get, {
        params: { sessionID: SessionID },
        success: described(StatusResponse, "Durable supervision with process-local live phase only when an attached owner is verified"),
        error: [
          HttpApiError.BadRequest,
          ApiNotFoundError,
          ConflictError,
          HttpApiError.InternalServerError,
          HttpApiError.ServiceUnavailable,
        ],
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "session.supervision.get",
          summary: "Get supervision status",
          description:
            "Read durable supervision pairing status and optional process-local live coverage. No workspace instance is bootstrapped and a durable child alone never implies active review.",
        }),
      ),
      HttpApiEndpoint.post("enable", SessionSupervisionPaths.enable, {
        params: { sessionID: SessionID },
        payload: SupervisionEnablePayload,
        success: described(PairSummary, "Supervision pairing after enable"),
        error: [
          HttpApiError.BadRequest,
          ApiNotFoundError,
          ConflictError,
          HttpApiError.InternalServerError,
          HttpApiError.ServiceUnavailable,
        ],
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "session.supervision.enable",
          summary: "Enable supervision",
          description:
            "Opt a session into continuous supervision. Globally experimental: the config flag must be enabled and explicit consent supplied. Idempotent for identical policy.",
        }),
      ),
      HttpApiEndpoint.post("disable", SessionSupervisionPaths.disable, {
        params: { sessionID: SessionID },
        payload: SupervisionDisablePayload,
        success: described(PairSummary, "Supervision pairing after disable"),
        error: [
          HttpApiError.BadRequest,
          ApiNotFoundError,
          ConflictError,
          HttpApiError.InternalServerError,
          HttpApiError.ServiceUnavailable,
        ],
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "session.supervision.disable",
          summary: "Disable supervision",
          description:
            "Disable continuous supervision for a session. Cancels pending auditor scope; never stops the worker itself.",
        }),
      ),
      HttpApiEndpoint.post("repair", SessionSupervisionPaths.repair, {
        params: { sessionID: SessionID },
        payload: SupervisionRepairPayload,
        success: described(PairSummary, "Existing enabled supervision pair after explicit child setup reconciliation"),
        error: [
          HttpApiError.BadRequest,
          ApiNotFoundError,
          ConflictError,
          HttpApiError.InternalServerError,
          HttpApiError.ServiceUnavailable,
        ],
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "session.supervision.repair",
          summary: "Retry supervision auditor setup",
          description:
            "Explicitly reconcile an existing enabled pair's host-owned auditor child, fenced to the current revision. Never makes a model request, changes consent, enables the pair, or starts an attempt.",
        }),
      ),
    )
    .annotateMerge(
      OpenApi.annotations({ title: "sessionSupervision", description: "Bootstrap-free continuous supervision controls." })
    )
    .middleware(Authorization),
)
