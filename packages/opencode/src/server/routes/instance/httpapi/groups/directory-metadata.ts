import { DirectoryCatalog } from "@/directory/catalog"
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiError, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { Authorization } from "../middleware/authorization"
import { WorkspaceRoutingMiddleware, WorkspaceRoutingQuery } from "../middleware/workspace-routing"
import { described } from "./metadata"

/**
 * Compact picker snapshot wire contract, shared with the ACP decoder. This is
 * intentionally not full `Provider.Info` metadata: providers contribute only
 * identity, language capability, context limit and variants, while command
 * templates, skill content, and MCP prompt content stay Tier-3.
 */
export const DirectoryMetadataResult = DirectoryCatalog.PickerSnapshotSchema

export class DirectoryMetadataError extends Schema.ErrorClass<DirectoryMetadataError>("DirectoryMetadataError")(
  {
    name: Schema.Literal("DirectoryMetadataError"),
    data: Schema.Struct({
      message: Schema.String,
      service: Schema.optional(Schema.String),
      errorName: Schema.optional(Schema.String),
    }),
  },
  { httpApiStatus: 500 },
) {}

export const DirectoryMetadataApi = HttpApi.make("directory-metadata").add(
  HttpApiGroup.make("directoryMetadata")
    .add(
      HttpApiEndpoint.get("get", "/directory/metadata", {
        query: WorkspaceRoutingQuery,
        success: described(DirectoryMetadataResult, "Tier-2 directory picker metadata"),
        error: [DirectoryMetadataError, HttpApiError.BadRequest],
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "directory.metadata",
          summary: "Read Tier-2 directory picker metadata",
          description:
            "Resolve compact provider/model/agent/command/skill picker metadata for an explicit workspace without materializing the execution Instance.",
        }),
      ),
    )
    .middleware(WorkspaceRoutingMiddleware)
    .middleware(Authorization),
)
