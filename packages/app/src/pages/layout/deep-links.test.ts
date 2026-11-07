import { describe, expect, test } from "bun:test"
import {
  collectOpenSessionDeepLinks,
  createOpenSessionDeepLink,
  parseOpenSessionDeepLink,
} from "./deep-links"

describe("native notification session deep links", () => {
  test("round-trips Windows paths, spaces, ampersands, and opaque session ids", () => {
    const directory = String.raw`C:\Users\slooshied\WebstormProjects\A & B`
    const target = createOpenSessionDeepLink(directory, "ses_c1-2_3")
    expect(parseOpenSessionDeepLink(target)).toEqual({ directory, sessionID: "ses_c1-2_3" })
    const routed = createOpenSessionDeepLink(directory, "ses_c1-2_3", "sidecar")
    expect(parseOpenSessionDeepLink(routed)).toEqual({ directory, sessionID: "ses_c1-2_3", serverKey: "sidecar" })
    expect(collectOpenSessionDeepLinks(["https://other.test", target, "opencode://open-project?directory=x"]))
      .toEqual([{ directory, sessionID: "ses_c1-2_3" }])
  })

  test("rejects empty, malformed, or non-session deep links", () => {
    for (const value of [
      "https://example.com",
      "opencode://open-project?directory=/a",
      "opencode://open-session?directory=/a",
      "opencode://open-session?directory=/a&session=../escape",
      "opencode://open-session?directory=/a&session=bad",
      "opencode://open-session?directory=relative&session=ses_1",
      "opencode://open-session?directory=/a&session=ses_1&unexpected=x",
    ]) expect(parseOpenSessionDeepLink(value)).toBeUndefined()
  })
})
