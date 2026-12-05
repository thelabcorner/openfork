import { describe, expect, test } from "bun:test"
import { OxpLedgerExecutionIntent } from "@opencode-ai/core/oxp-activity/ledger-execution-intent"

const scope = {
  hostRunID: "verified-host",
  plane: "augmentation" as const,
  tool: "read",
  action: "read",
  rootID: "scoped-root",
}
describe("original executable tool intent is distinct from sanitized EventV2 history", () => {
  test("original arguments are canonical, independently copied, unredacted and scope-bound", () => {
    const args = { secret: "never-store-in-oxp-ledger", nested: { value: 2 }, items: ["a", 1] }
    const first = OxpLedgerExecutionIntent.prepare({ ...scope, args })
    const originalDigest = first.digest
    args.secret = "mutated-after-admission"
    args.nested.value = 999
    expect(first.readArgs()).toEqual({
      items: ["a", 1],
      nested: { value: 2 },
      secret: "never-store-in-oxp-ledger",
    })
    const replay = first.readArgs() as { nested: { value: number } }
    replay.nested.value = -1
    expect((first.readArgs() as { nested: { value: number } }).nested.value).toBe(2)
    expect(originalDigest).toMatch(/^[a-f0-9]{64}$/)
    expect(
      OxpLedgerExecutionIntent.prepare({
        ...scope,
        args: { items: ["a", 1], nested: { value: 2 }, secret: "never-store-in-oxp-ledger" },
      }).digest,
    ).toBe(first.digest)
    expect(OxpLedgerExecutionIntent.prove(first, scope).digest).toBe(first.digest)
    expect(Object.isFrozen(first)).toBe(true)
  })

  test("changes to any executable authority or raw argument alter the execution identity", () => {
    const args = { dangerousRawArg: true, nested: { path: "file" } }
    const baseline = OxpLedgerExecutionIntent.prepare({ ...scope, args }).digest
    const changes = [
      { ...scope, args: { ...args, dangerousRawArg: false } },
      { ...scope, args: { ...args, nested: { path: "other" } } },
      { ...scope, args, rootID: "different-root" },
      { ...scope, args, tool: "write" },
      { ...scope, args, action: "different-action" },
      { ...scope, args, hostRunID: "another-host" },
      { ...scope, args, plane: "delegation" as const },
    ]
    for (const input of changes) expect(OxpLedgerExecutionIntent.prepare(input).digest).not.toBe(baseline)
  })

  test("forged snapshots, accessors, cycles and ambiguous JSON reject before admission", () => {
    const good = OxpLedgerExecutionIntent.prepare({ ...scope, args: { original: true } })
    expect(() => OxpLedgerExecutionIntent.prove({ ...good })).toThrow("forged")
    expect(() => OxpLedgerExecutionIntent.prove(good, { ...scope, rootID: "different" })).toThrow("scope")
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(() => OxpLedgerExecutionIntent.prepare({ ...scope, args: cyclic })).toThrow("canonical JSON")
    expect(() => OxpLedgerExecutionIntent.prepare({ ...scope, args: { unsafe: Number.NaN } })).toThrow("canonical JSON")
    const getter = Object.defineProperty({}, "secret", {
      get() {
        return "hidden"
      },
      enumerable: true,
    })
    expect(() => OxpLedgerExecutionIntent.prepare({ ...scope, args: getter })).toThrow("canonical JSON")
    expect(() => OxpLedgerExecutionIntent.prepare({ ...scope, args: { no: undefined } })).toThrow("canonical JSON")
    expect(() => OxpLedgerExecutionIntent.prepare({ ...scope, args: [] as never })).toThrow("invalid")
  })
})
