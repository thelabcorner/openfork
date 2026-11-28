import { describe, expect, test } from "bun:test"
import {
  delegatedWorkerGroup,
  isSyntheticDelegationTitle,
  meaningfulDelegationTitle,
} from "@opencode-ai/core/oxp-activity/delegation-group"

describe("OXP worker navigation ownership (pure Core projection)", () => {
  const group = (ref?: string, title?: string, rootRef = "root-a", workerTitle = "Inspect Silica fidelity") =>
    delegatedWorkerGroup({
      principalRef: "oxp:connector-a",
      rootRef,
      workerTitle,
      ...(ref ? { parentSession: { ref, ...(title ? { title } : {}) } } : {}),
    })

  test("uses source-session identity, never its mutable display title or root", () => {
    const first = group("conversation-a", "Silica Fidelity")!
    const renamed = group("conversation-a", "Silica Accuracy", "root-b")!
    expect(first.id).toBe(renamed.id)
    expect(first.ownerRef).toBe(renamed.ownerRef)
    expect(first.name).toBe("Silica Fidelity")
    expect(renamed.name).toBe("Silica Accuracy")
    expect(first.authoritativeTitle).toBe(true)
  })

  test("identical titles in unrelated conversations cannot combine groups", () => {
    expect(group("conversation-a", "Research")!.id).not.toBe(group("conversation-b", "Research")!.id)
  })

  test("missing source title uses the model-supplied worker title provisionally", () => {
    const unknown = group("conversation-a")!
    expect(unknown.name).toBe("Inspect Silica fidelity")
    expect(unknown.authoritativeTitle).toBe(false)
    expect(group("conversation-a", "Named conversation")!.id).toBe(unknown.id)
  })

  test("unattributed workers are standalone, not packed into a connector/root group", () => {
    expect(group()).toBeUndefined()
    expect(group(undefined, undefined, "another-root")).toBeUndefined()
  })

  test("synthetic OXP labels cannot become navigation group titles", () => {
    for (const title of ["OXP delegated workers", "OXP delegated worker", "OXP delegated batch", "OXP session"]) {
      expect(isSyntheticDelegationTitle(title)).toBe(true)
      expect(meaningfulDelegationTitle(" " + title + " ")).toBeUndefined()
      expect(group("conversation-a", title)!.name).toBe("Inspect Silica fidelity")
    }
    expect(group("conversation-a", undefined, "root-a", "")).toBeUndefined()
  })
})
