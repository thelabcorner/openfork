/**
 * Child-process driver for the test-only atomic-boundary reference.
 * Not production code. One line of JSON is emitted per phase.
 */
import { admittedAtomicEvent, beginAtomic, settleAtomic, settledAtomicEvent } from "./oxp-atomic-boundary-reference"

type Input = {
  readonly mode: "begin" | "crash-after-commit" | "settle"
  readonly db: string
  readonly activityID: string
  readonly invocationID: string
  readonly hostRunID: string
  readonly plane: string
  readonly tool: string
  readonly value: string
}

const raw = process.argv[2]
if (raw === undefined || raw.length === 0) {
  process.stderr.write("missing atomic boundary child input\n")
  process.exit(2)
}
const input = JSON.parse(raw) as Input
const emit = (payload: Record<string, unknown>) => {
  process.stdout.write(JSON.stringify(payload) + "\n")
}

const event = (kind: "admitted" | "settled") =>
  kind === "admitted"
    ? admittedAtomicEvent(
        "evt_atomic_admitted",
        input.activityID,
        input.invocationID,
        input.hostRunID,
        input.plane,
        input.tool,
        input.value,
        "owner-atomic",
      )
    : settledAtomicEvent("evt_atomic_settled", input.activityID, input.invocationID, input.value, "owner-atomic")

try {
  if (input.mode === "begin" || input.mode === "crash-after-commit") {
    const result = await beginAtomic({
      db: input.db,
      activityID: input.activityID,
      invocationID: input.invocationID,
      hostRunID: input.hostRunID,
      plane: input.plane,
      tool: input.tool,
      event: event("admitted"),
    })
    emit({ type: "result", mode: input.mode, status: result.status, seq: result.seq, eventID: result.eventID })
    if (input.mode === "crash-after-commit") {
      // Exit after COMMIT but before the caller invokes result.notify.
      process.exit(0)
    }
  } else {
    const result = await settleAtomic({
      db: input.db,
      activityID: input.activityID,
      invocationID: input.invocationID,
      event: event("settled"),
    })
    emit({ type: "result", mode: input.mode, status: result.status, seq: result.seq, eventID: result.eventID })
  }
  process.exit(0)
} catch (cause) {
  emit({
    type: "error",
    message: cause instanceof Error ? cause.message : String(cause),
    tag: cause !== null && typeof cause === "object" && "_tag" in cause ? String((cause as { _tag?: unknown })._tag) : undefined,
  })
  process.exit(1)
}
