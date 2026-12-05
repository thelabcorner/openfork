export * as GoalSchema from "./schema"

import { Schema } from "effect"
import { Goal } from "@opencode-ai/schema/goal"
import { SessionSchema } from "../session/schema"

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("Goal.NotFoundError", {
  goalID: Goal.ID,
}) {
  override get message() {
    return `Goal not found: ${this.goalID}`
  }
}

export class StaleRevisionError extends Schema.TaggedErrorClass<StaleRevisionError>()("Goal.StaleRevisionError", {
  goalID: Goal.ID,
  expectedRevision: Schema.Number,
  actualRevision: Schema.Number,
}) {
  override get message() {
    return `Goal ${this.goalID} changed concurrently (expected revision ${this.expectedRevision}, current revision ${this.actualRevision}).`
  }
}

export class InvalidTransitionError extends Schema.TaggedErrorClass<InvalidTransitionError>()(
  "Goal.InvalidTransitionError",
  {
    goalID: Goal.ID,
    status: Goal.Status,
    action: Schema.String,
  },
) {
  override get message() {
    return `Goal ${this.goalID} cannot apply ${this.action} while ${this.status}.`
  }
}

export class ValidationError extends Schema.TaggedErrorClass<ValidationError>()("Goal.ValidationError", {
  reason: Schema.String,
}) {
  override get message() {
    return `Goal operation rejected: ${this.reason}`
  }
}

/**
 * A previously authenticated external Session no longer owns the same native
 * identity/focus at the instant BEGIN IMMEDIATE obtained the WAL writer.
 * Distinct from Goal revision staleness: never treat a prior grant as a new
 * grant to mutate a rehomed/recreated Session's release state.
 */
export class OwnerChangedError extends Schema.TaggedErrorClass<OwnerChangedError>()("Goal.OwnerChangedError", {
  sessionID: SessionSchema.ID,
}) {
  override get message() {
    return `Native Goal owner changed before the revision-fenced writer transaction: ${this.sessionID}`
  }
}

export type Error = NotFoundError | StaleRevisionError | InvalidTransitionError | ValidationError | OwnerChangedError
