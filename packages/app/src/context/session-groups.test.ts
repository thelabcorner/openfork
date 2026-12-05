import { describe, expect, test } from "bun:test"
import { eventInvalidatesSessionGroupNavigation } from "./session-group-event-filter"

describe("SessionGroup navigation invalidation", () => {
  test("refreshes both virtual Swarms and native group changes when a special-agent child is attached", () => {
    for (const type of [
      "swarm.created", "swarm.updated", "swarm.member.updated",
      "session_group.created", "session_group.updated", "session_group.deleted",
      "session_group.session.added", "session_group.session.removed",
    ]) {
      expect(eventInvalidatesSessionGroupNavigation(type)).toBe(true)
    }
    for (const type of [
      "swarm.task.updated",
      "swarm.task.dependencies.updated",
      "swarm.task.run.updated",
      "swarm.message.created",
      "swarm.delivery.updated",
      "swarm.blackboard.updated",
      "swarm.claim.updated",
      "swarm.deliverable.updated",
      "session.updated",
      "session.status",
      "session.supervision.changed",
      "session.message.part.updated",
    ]) {
      expect(eventInvalidatesSessionGroupNavigation(type)).toBe(false)
    }
  })
})
