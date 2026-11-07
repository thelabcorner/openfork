import { describe, expect, test } from "bun:test"
import { commitSessionModelChoice } from "./session-model-picker-commit"

describe("shared model selector commit modes", () => {
  test("one-shot title model choice never changes composer state or recent history", () => {
    const selected = { providerID: "opencode-go", modelID: "deepseek-v4.1-flash" }
    const selectedActions: unknown[] = []
    const persisted: unknown[] = []
    const recent: unknown[] = []
    commitSessionModelChoice({
      selected,
      onActionSelect: (model) => selectedActions.push(model),
      persist: (model) => persisted.push(model),
      onPersist: (model) => recent.push(model),
    })
    expect(selectedActions).toEqual([selected])
    expect(persisted).toHaveLength(0)
    expect(recent).toHaveLength(0)
  })

  test("normal composer selection still writes and emits the existing callback", () => {
    const selected = { providerID: "test", modelID: "model" }
    const writes: unknown[] = []
    const callbacks: unknown[] = []
    commitSessionModelChoice({
      selected,
      persist: (model) => writes.push(model),
      onPersist: (model) => callbacks.push(model),
    })
    expect(writes).toEqual([selected])
    expect(callbacks).toEqual([selected])
  })

  test("a dismissed one-shot selector never issues a title retry", () => {
    let requests = 0
    commitSessionModelChoice({
      selected: undefined,
      onActionSelect: () => requests++,
      persist: () => { throw new Error("Must not persist on a one-shot dismissal") },
    })
    expect(requests).toBe(0)
  })
})
