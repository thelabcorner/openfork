import { MoveSession } from "@opencode-ai/core/control-plane/move-session"
import { SessionV2 } from "@opencode-ai/core/session"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { RootHttpApi } from "../api"
import { ApiMoveSessionError, MoveSessionPayload } from "../groups/control-plane"

function message(error: MoveSession.Error) {
  if (error instanceof SessionV2.NotFoundError) return `Session not found: ${error.sessionID}`
  if (error instanceof MoveSession.DestinationProjectMismatchError)
    return "Cannot transfer uncommitted changes across projects. Move without transferring changes to change the session's project."
  if (error instanceof MoveSession.DestinationNotFoundError)
    return "Destination directory does not exist. Select an existing project directory."
  if (error instanceof MoveSession.DestinationNotDirectoryError) return "Destination path is not a directory."
  if (error instanceof MoveSession.DestinationAccessError) return "Destination directory could not be accessed."
  if (error instanceof MoveSession.DestinationInvalidPathError) return "Destination directory must be an absolute path."
  if (error instanceof MoveSession.ApplyChangesError)
    return "Unable to apply your changes in the destination directory. The files may conflict with existing changes."
  return error.message
}

export const controlPlaneHandlers = HttpApiBuilder.group(RootHttpApi, "controlPlane", (handlers) =>
  Effect.gen(function* () {
    const service = yield* MoveSession.Service

    const moveSession = Effect.fn("ControlPlaneHttpApi.moveSession")(function* (ctx: {
      payload: typeof MoveSessionPayload.Type
    }) {
      yield* service.moveSession(ctx.payload).pipe(
        Effect.mapError(
          (error) =>
            new ApiMoveSessionError({
              name: "MoveSessionError",
              data: { message: message(error) },
            }),
        ),
      )
    })

    return handlers.handle("moveSession", moveSession)
  }),
)
