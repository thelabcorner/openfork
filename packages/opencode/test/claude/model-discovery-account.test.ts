import { describe, expect, test } from "bun:test"
import {
  refreshClaudeSubscriptionModelsFromHandle,
  resetClaudeModelDiscoveryForTest,
} from "../../src/claude/model-discovery"
import {
  bindClaudeSubscriptionAccount,
  getClaudeSubscriptionModelMetadata,
  resetClaudeSubscriptionModelCacheForTest,
} from "../../src/claude/models"

const a = "a".repeat(24)
const b = "b".repeat(24)

function reset() {
  resetClaudeSubscriptionModelCacheForTest()
  resetClaudeModelDiscoveryForTest()
}

describe("Claude SDK catalog account isolation", () => {
  test("a new CLI account bypasses another account's ten-minute discovery throttle", async () => {
    reset()
    try {
      bindClaudeSubscriptionAccount({ loggedIn: true, fingerprint: a })
      const first = await refreshClaudeSubscriptionModelsFromHandle({
        supportedModels: async () => [{ value: "opus", resolvedModel: "claude-opus-5-5" }],
      }, a)
      expect(first).toBe(true)
      expect(getClaudeSubscriptionModelMetadata()["claude-opus-5-5"]).toBeDefined()

      bindClaudeSubscriptionAccount({ loggedIn: true, fingerprint: b })
      const second = await refreshClaudeSubscriptionModelsFromHandle({
        supportedModels: async () => [{ value: "sonnet", resolvedModel: "claude-sonnet-5-5" }],
      }, b)
      expect(second).toBe(true)
      const catalog = getClaudeSubscriptionModelMetadata()
      expect(catalog["claude-sonnet-5-5"]).toBeDefined()
      expect(catalog["claude-opus-5-5"]).toBeUndefined()
    } finally {
      reset()
    }
  })

  test("a slow old-account SDK result cannot overwrite the account selected after the query began", async () => {
    reset()
    try {
      bindClaudeSubscriptionAccount({ loggedIn: true, fingerprint: a })
      let finish!: (value: Array<{ value: string; resolvedModel: string }>) => void
      const deferred = new Promise<Array<{ value: string; resolvedModel: string }>>((resolve) => {
        finish = resolve
      })
      const old = refreshClaudeSubscriptionModelsFromHandle({ supportedModels: () => deferred }, a)
      bindClaudeSubscriptionAccount({ loggedIn: true, fingerprint: b })
      finish([{ value: "opus", resolvedModel: "claude-opus-5-5" }])
      expect(await old).toBe(false)

      const newer = await refreshClaudeSubscriptionModelsFromHandle({
        supportedModels: async () => [{ value: "haiku", resolvedModel: "claude-haiku-5-5" }],
      }, b)
      expect(newer).toBe(true)
      const catalog = getClaudeSubscriptionModelMetadata()
      expect(catalog["claude-haiku-5-5"]).toBeDefined()
      expect(catalog["claude-opus-5-5"]).toBeUndefined()
    } finally {
      reset()
    }
  })
})
