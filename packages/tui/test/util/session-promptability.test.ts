import { describe, expect, test } from "bun:test"
import {
  canComposeSession,
  isInteractiveChildSession,
  promptRequestIdentity,
} from "../../src/util/session-promptability"

describe("TUI child promptability follows the server's verified capability", () => {
  test("primary Sessions keep a composer when unblocked", () => {
    expect(isInteractiveChildSession({})).toBe(false)
    expect(canComposeSession({}, false)).toBe(true)
    expect(canComposeSession({}, true)).toBe(false)
  })

  test("ordinary Task children are promptable during and after delegation", () => {
    const general = { parentID: "ses_parent", humanInterjection: true }
    const explore = { parentID: "ses_parent", humanInterjection: true }
    expect(isInteractiveChildSession(general)).toBe(true)
    expect(canComposeSession(general, false)).toBe(true)
    expect(canComposeSession(explore, false)).toBe(true)
    expect(canComposeSession(explore, true)).toBe(false)
  })

  test("special, malformed and unsupported children remain read-only", () => {
    for (const child of [
      { parentID: "ses_parent" },
      { parentID: "ses_parent", humanInterjection: false },
      { parentID: "ses_parent", humanInterjection: undefined },
    ]) {
      expect(isInteractiveChildSession(child)).toBe(false)
      expect(canComposeSession(child, false)).toBe(false)
    }
    expect(canComposeSession(undefined, false)).toBe(true)
  })

  test("ordinary children use their own agent and the backend-bound model, not the terminal's primary model", () => {
    const foreign = { providerID: "foreign", modelID: "primary-model" }
    const worker = { parentID: "ses_parent", humanInterjection: true, agent: "explore" }
    expect(promptRequestIdentity({
      session: worker,
      agent: "build",
      model: foreign,
      variant: "fast",
    })).toEqual({ agent: "explore" })
    expect(promptRequestIdentity({
      session: { ...worker, humanInterjection: false },
      agent: "build",
      model: foreign,
      variant: "fast",
    })).toEqual({ agent: "build", ...foreign, model: foreign, variant: "fast" })
    expect(promptRequestIdentity({
      agent: "build",
      model: foreign,
      variant: "fast",
    })).toEqual({ agent: "build", ...foreign, model: foreign, variant: "fast" })
  })
})
