import { describe, expect, test } from "bun:test"
import {
  checkClaudeSubscriptionTurn,
  resetClaudeSubscriptionPreflightForTest,
  isClaudeVerbatimCliCompatible,
} from "../../src/claude/auth-preflight"
import { resetClaudeSubscriptionModelCacheForTest } from "../../src/claude/models"
import type { ClaudeProcessPort } from "../../src/claude/process"

function fixture(outcomes: unknown[]) {
  const calls: Array<{ args: readonly string[]; env?: Record<string, string | undefined> }> = []
  const port: ClaudeProcessPort = {
    async exec(_file, args, options) {
      calls.push({ args, env: options?.env })
      if (args[0] === "--version") return { code: 0, signal: null, stdout: "2.1.316", stderr: "" }
      const next = outcomes.shift()
      if (next === undefined) {
        return { code: 1, signal: null, stdout: "", stderr: "unavailable", error: "unavailable" }
      }
      return { code: 0, signal: null, stdout: JSON.stringify(next), stderr: "" }
    },
    async spawn() { throw new Error("auth preflight must never spawn an interactive login") },
  }
  return { port, calls }
}

describe("Claude Subscription turn-boundary admission", () => {
  test("admits a first-party plan, coalesces simultaneous probes, and strips authentication overrides", async () => {
    resetClaudeSubscriptionPreflightForTest()
    resetClaudeSubscriptionModelCacheForTest()
    const { port, calls } = fixture([
      { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty",
        email: "a@example.org", orgId: "org_a" },
      { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty",
        email: "a@example.org", orgId: "org_a" },
    ])
    const opts = {
      resolve: () => "/usr/bin/claude",
      process: port,
      env: { CLAUDE_CONFIG_DIR: "/tmp/config-a", ANTHROPIC_API_KEY: "sk-ant-inert" },
      now: 100,
    }
    const [a, b] = await Promise.all([
      checkClaudeSubscriptionTurn(opts),
      checkClaudeSubscriptionTurn(opts),
    ])
    expect(a).toEqual(b)
    expect(a.allowed).toBe(true)
    if (!a.allowed) throw new Error("not admitted")
    expect(a.accountFingerprint).toMatch(/^[a-f0-9]{24}$/)
    expect(calls).toHaveLength(2)
    expect(calls[0]?.args).toEqual(["--version"])
    expect(calls[1]?.args).toEqual(["auth", "status", "--json"])
    expect(calls[0]?.env?.ANTHROPIC_API_KEY).toBeUndefined()
    expect(calls[1]?.env?.ANTHROPIC_API_KEY).toBeUndefined()
    expect(calls[1]?.env?.CLAUDE_CONFIG_DIR).toBe("/tmp/config-a")
    // Even one millisecond later a new physical turn must query CLI auth,
    // because an in-place account swap does not change config-path identity.
    expect(await checkClaudeSubscriptionTurn({ ...opts, now: 101 })).toEqual(a)
    expect(calls).toHaveLength(3)
    expect(calls[2]?.args).toEqual(["auth", "status", "--json"])
    resetClaudeSubscriptionPreflightForTest()
    resetClaudeSubscriptionModelCacheForTest()
  })

  test("rejects cloud-routed accounts, API keys, absent CLI, and unavailable auth status", async () => {
    resetClaudeSubscriptionPreflightForTest()
    resetClaudeSubscriptionModelCacheForTest()
    const { port, calls } = fixture([
      { loggedIn: true, authMethod: "oauth", apiProvider: "bedrock" },
      { loggedIn: true, authMethod: "api_key" },
    ])
    const resolve = () => "/usr/bin/claude"
    expect(await checkClaudeSubscriptionTurn({
      resolve, process: port, env: { CLAUDE_CONFIG_DIR: "/different-a" }, now: 0,
    })).toEqual({ allowed: false, reason: "not-subscribed" })
    expect(await checkClaudeSubscriptionTurn({
      resolve, process: port, env: { CLAUDE_CONFIG_DIR: "/different-b" }, now: 0,
    })).toEqual({ allowed: false, reason: "not-subscribed" })
    expect(calls).toHaveLength(3)
    expect(await checkClaudeSubscriptionTurn({
      resolve: () => undefined, process: port, env: {}, now: 0,
    })).toEqual({ allowed: false, reason: "missing-cli" })
    expect(await checkClaudeSubscriptionTurn({
      resolve, process: port, env: { CLAUDE_CONFIG_DIR: "/different-c" }, now: 0,
    })).toEqual({ allowed: false, reason: "auth-status-unavailable" })
    resetClaudeSubscriptionPreflightForTest()
    resetClaudeSubscriptionModelCacheForTest()
  })

  test("refreshes a previously accepted account instead of retaining stale identity", async () => {
    resetClaudeSubscriptionPreflightForTest()
    resetClaudeSubscriptionModelCacheForTest()
    const { port, calls } = fixture([
      { loggedIn: true, authMethod: "claude.ai", email: "a@example.org" },
      { loggedIn: true, authMethod: "claude.ai", email: "b@example.org" },
    ])
    const opts = { resolve: () => "/usr/bin/claude", process: port, env: {}, now: 20 }
    const first = await checkClaudeSubscriptionTurn(opts)
    const second = await checkClaudeSubscriptionTurn({ ...opts, now: 21 })
    expect(first.allowed).toBe(true)
    expect(second.allowed).toBe(true)
    if (!first.allowed || !second.allowed) throw new Error("invalid fixture")
    expect(first.accountFingerprint).not.toBe(second.accountFingerprint)
    expect(calls).toHaveLength(3)
    resetClaudeSubscriptionPreflightForTest()
    resetClaudeSubscriptionModelCacheForTest()
  })
})


describe("native Claude CLI literal-prompt compatibility", () => {
  test("requires 2.1.248 or newer, matching OpenCode's native provider", () => {
    expect(isClaudeVerbatimCliCompatible(undefined)).toBe(false)
    expect(isClaudeVerbatimCliCompatible("2.1.247")).toBe(false)
    expect(isClaudeVerbatimCliCompatible("2.1.248")).toBe(true)
    expect(isClaudeVerbatimCliCompatible("2.1.316+win32")).toBe(true)
    expect(isClaudeVerbatimCliCompatible("2.2.3")).toBe(true)
    expect(isClaudeVerbatimCliCompatible("broken")).toBe(false)
  })

  test("refuses outdated Claude Code without sending either auth or a model prompt", async () => {
    resetClaudeSubscriptionPreflightForTest()
    const calls: string[] = []
    const port: ClaudeProcessPort = {
      exec: async (_binary, args) => {
        calls.push(args.join(" "))
        return { code: 0, signal: null, stdout: "2.1.247", stderr: "" }
      },
      spawn: async () => { throw new Error("must not start login") },
    }
    const blocked = await checkClaudeSubscriptionTurn({
      resolve: () => "/old/bin/claude",
      env: {},
      process: port,
      now: 1,
    })
    expect(blocked).toEqual({ allowed: false, reason: "unsupported-cli" })
    expect(calls).toEqual(["--version"])
    resetClaudeSubscriptionPreflightForTest()
  })
})


describe("Claude subscription CLI version probe recovery", () => {
  test("a transient unreadable CLI version is retryable and does not masquerade as an outdated binary", async () => {
    resetClaudeSubscriptionPreflightForTest()
    let versions = 0
    let authChecks = 0
    const port: ClaudeProcessPort = {
      async exec(_file, args) {
        if (args[0] === "--version") {
          versions++
          return versions === 1
            ? { code: 1, signal: null, stdout: "", stderr: "process unavailable" }
            : { code: 0, signal: null, stdout: "2.1.316", stderr: "" }
        }
        authChecks++
        return { code: 0, signal: null, stdout: JSON.stringify({
          loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty",
        }), stderr: "" }
      },
      async spawn() { throw new Error("unexpected interactive spawn") },
    }
    const opts = { resolve: () => "/bin/claude", process: port, env: {}, now: 100 }
    expect(await checkClaudeSubscriptionTurn(opts)).toEqual({
      allowed: false, reason: "cli-version-unavailable",
    })
    expect(authChecks).toBe(0)
    expect(await checkClaudeSubscriptionTurn({ ...opts, now: 101 })).toEqual({
      allowed: false, reason: "cli-version-unavailable",
    })
    expect(versions).toBe(1)
    expect((await checkClaudeSubscriptionTurn({ ...opts, now: 3200 })).allowed).toBe(true)
    expect(versions).toBe(2)
    expect(authChecks).toBe(1)
    resetClaudeSubscriptionPreflightForTest()
  })
})
