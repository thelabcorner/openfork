import { DirectoryCatalog } from "@/directory/catalog"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { DirectoryMetadataApi, DirectoryMetadataError } from "../groups/directory-metadata"
import { WorkspaceRouteContext } from "../middleware/workspace-routing"

export const directoryMetadataHandlers = HttpApiBuilder.group(
  DirectoryMetadataApi,
  "directoryMetadata",
  (handlers) =>
    handlers.handle(
      "get",
      Effect.fn("DirectoryMetadataHttpApi.get")(function* () {
        const route = yield* WorkspaceRouteContext
        const catalog = yield* DirectoryCatalog.Service
        const metadata = yield* catalog.get(route.directory).pipe(
          Effect.mapError(
            (error) =>
              new DirectoryMetadataError({
                name: "DirectoryMetadataError",
                data: {
                  message: error.safeMessage,
                  ...(error.service !== undefined ? { service: error.service } : {}),
                  ...(error.errorName !== undefined ? { errorName: error.errorName } : {}),
                },
              }),
          ),
        )
        return DirectoryCatalog.pickMetadata(metadata)
      }),
    ),
)
