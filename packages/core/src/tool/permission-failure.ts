import { ToolFailure } from "@opencode-ai/llm"
import { PermissionV2 } from "../permission"

/**
 * Preserve the user's correction without disclosing internal policy rules,
 * denied resources or lower-level filesystem/process errors.
 * Donor behavior: OpenCode V2 9e65f320a0, adapted to OpenFork's Core ToolFailure.
 */
export function toolFailure(error: unknown, fallback: string): ToolFailure {
  if (error instanceof ToolFailure) return error
  if (error instanceof PermissionV2.CorrectedError) {
    const feedback = error.feedback.trim()
    return new ToolFailure({
      message: feedback ? feedback.slice(0, 4096) : "The user rejected this tool request.",
    })
  }
  if (error instanceof PermissionV2.BlockedError)
    return new ToolFailure({ message: "Tool request denied by permission policy." })
  return new ToolFailure({ message: fallback })
}
