import { describe, expect, test } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import { OptionalCredentialAttribution } from "../../src/session/optional-credential-attribution"

const context = { sessionID: "ses_attribution", messageID: "msg_attribution" }

describe("optional credential attribution at session finalization", () => {
  test("allows a successful attribution to complete", async () => {
    let applied = false
    await Effect.runPromise(OptionalCredentialAttribution.settle(Effect.sync(() => { applied = true }), context))
    expect(applied).toBe(true)
  })

  test("does not terminate a session for a typed database failure", async () => {
    await expect(Effect.runPromise(OptionalCredentialAttribution.settle(Effect.fail(new Error("database locked")), context)))
      .resolves.toBeUndefined()
  })

  test("does not terminate a session for an orDie database defect", async () => {
    await expect(Effect.runPromise(OptionalCredentialAttribution.settle(Effect.die(new Error("storage defect")), context)))
      .resolves.toBeUndefined()
  })

  test("does not swallow Session interruption", async () => {
    const exit = await Effect.runPromiseExit(OptionalCredentialAttribution.settle(Effect.interrupt, context))
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(Cause.hasInterrupts(exit.cause)).toBe(true)
  })
})