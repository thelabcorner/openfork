import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiError, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { Authorization } from "../middleware/authorization"
import { described } from "./metadata"

/** Public benchmark reference data, never a provider's actual billed rate. */
export const ArtificialAnalysisPaths = {
  models: "/experimental/artificial-analysis-models",
  credential: "/experimental/artificial-analysis-credential",
} as const

export const ArtificialAnalysisModelSchema = Schema.Struct({
  slug: Schema.String,
  name: Schema.String,
  creator: Schema.String,
  intelligenceIndex: Schema.Number,
})

export const ArtificialAnalysisResponseSchema = Schema.Struct({
  status: Schema.Union([
    Schema.Literal("fresh"),
    Schema.Literal("cached"),
    Schema.Literal("stale"),
    Schema.Literal("unconfigured"),
    Schema.Literal("unavailable"),
  ]),
  indexVersion: Schema.NullOr(Schema.Number),
  fetchedAt: Schema.NullOr(Schema.Number),
  models: Schema.Array(ArtificialAnalysisModelSchema),
})

/** Never return any part of the API key, even a masked suffix. */
export const ArtificialAnalysisCredentialStatus = Schema.Struct({
  configured: Schema.Boolean,
  saved: Schema.Boolean,
  source: Schema.Literals(["none", "environment", "saved", "credential"]),
})
export const ArtificialAnalysisCredentialInput = Schema.Struct({ key: Schema.String })

export class ArtificialAnalysisKeyInvalid extends Schema.ErrorClass<ArtificialAnalysisKeyInvalid>(
  "ArtificialAnalysisKeyInvalid",
)({ message: Schema.String }, { httpApiStatus: 400 }) {}

export class ArtificialAnalysisCredentialFailure extends Schema.ErrorClass<ArtificialAnalysisCredentialFailure>(
  "ArtificialAnalysisCredentialFailure",
)({ message: Schema.String }, { httpApiStatus: 500 }) {}

export const ArtificialAnalysisApi = HttpApi.make("artificial-analysis-reference").add(
  HttpApiGroup.make("artificialAnalysisReference")
    .add(
      HttpApiEndpoint.get("models", ArtificialAnalysisPaths.models, {
        success: described(ArtificialAnalysisResponseSchema, "Artificial Analysis language model intelligence scores"),
        error: HttpApiError.InternalServerError,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.artificialAnalysisModels.get",
          summary: "Get model Intelligence Index scores",
          description:
            "Bootstrap-free, read-only Artificial Analysis benchmark reference scores. Provider pricing and execution remain authoritative elsewhere.",
        }),
      ),
    )
    .add(
      HttpApiEndpoint.get("credentialStatus", ArtificialAnalysisPaths.credential, {
        success: described(ArtificialAnalysisCredentialStatus, "AA key configuration without secrets"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.artificialAnalysisCredential.status",
          summary: "Read Artificial Analysis credential status",
        }),
      ),
    )
    .add(
      HttpApiEndpoint.put("credentialSet", ArtificialAnalysisPaths.credential, {
        payload: ArtificialAnalysisCredentialInput,
        success: described(ArtificialAnalysisCredentialStatus, "AA key status after save"),
        error: [ArtificialAnalysisKeyInvalid, ArtificialAnalysisCredentialFailure],
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.artificialAnalysisCredential.set",
          summary: "Save Artificial Analysis API key without echoing secret material",
        }),
      ),
    )
    .add(
      HttpApiEndpoint.delete("credentialRemove", ArtificialAnalysisPaths.credential, {
        success: described(ArtificialAnalysisCredentialStatus, "AA key status after removal"),
        error: [ArtificialAnalysisCredentialFailure],
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.artificialAnalysisCredential.remove",
          summary: "Remove saved Artificial Analysis API keys",
        }),
      ),
    )
    .middleware(Authorization)
    .annotateMerge(
      OpenApi.annotations({
        title: "artificial-analysis-reference",
        description: "Tier-0 process-global benchmark metadata; never starts a workspace Instance.",
      }),
    ),
)
