export * as DurableEventManifest from "./durable-event-manifest"

import { Event } from "./event"
import { SessionContext } from "./session-context"
import { SessionEvent } from "./session-event"
import { SessionV1 } from "./session-v1"
import { OxpActivity } from "./oxp-activity"

export const SessionDurable = {
  definitions: Event.durable(SessionEvent.DurableDefinitions),
  schema: SessionEvent.Durable,
} as const

export const Durable = Event.durable([
  Event.Compacted,
  ...SessionV1.Event.Definitions.filter((definition) => definition.durable !== undefined),
  ...SessionEvent.DurableDefinitions,
  ...SessionContext.DurableDefinitions,
  ...OxpActivity.HistoryEvent.DurableDefinitions,
])
