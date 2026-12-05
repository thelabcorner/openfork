import { describe, test, expect } from "bun:test"
import { AUTH_OVERRIDE_ENV_KEYS, MCP_DESCRIPTION_LIMIT, buildChildEnv, homeDir, claudeConfigDir } from "../../src/claude/env"

describe("ClaudeEnv", () => {
  test("buildChildEnv removes credential overrides and preserves everything else", () => {
    const base = {
      PATH: "/usr/bin",
      ANTHROPIC_API_KEY: "sk-ant-secret",
      ANTHROPIC_AUTH_TOKEN: "token-secret",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret",
      HOME: "/home/u",
    }
    const child = buildChildEnv(base)
    for (const key of AUTH_OVERRIDE_ENV_KEYS) expect(child[key]).toBeUndefined()
    expect(child.PATH).toBe("/usr/bin")
    expect(child.HOME).toBe("/home/u")
  })

  test("always disables CLI auto-compaction, overriding inherited settings without mutating them", () => {
    const base = { DISABLE_AUTO_COMPACT: "0", PATH: "/usr/bin" }
    const child = buildChildEnv(base)
    expect(child.DISABLE_AUTO_COMPACT).toBe("1")
    expect(base.DISABLE_AUTO_COMPACT).toBe("0")
    expect(buildChildEnv({}).DISABLE_AUTO_COMPACT).toBe("1")
  })

  test("native Claude subscription isolates hidden memory, hooks, routing and CLI side effects", () => {
    const base = {
      DISABLE_AUTO_COMPACT: "0",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0",
      CLAUDE_CODE_ENABLE_AWAY_SUMMARY: "1",
      ENABLE_TOOL_SEARCH: "true",
      CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "0",
      CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "0",
      CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "0",
      MAX_MCP_OUTPUT_TOKENS: "4096",
      ANTHROPIC_BASE_URL: "https://unapproved-gateway.invalid",
      ANTHROPIC_CUSTOM_HEADERS: "Authorization: secret",
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_USE_VERTEX: "1",
      CLAUDE_CODE_USE_FOUNDRY: "1",
      CLAUDE_CODE_EFFORT_LEVEL: "max",
      CLAUDE_CODE_SIMPLE: "1",
      MCP_TOOL_TIMEOUT: "20",
      CLAUDE_CONFIG_DIR: "/account-b",
      PATH: "/usr/bin",
    }
    const child = buildChildEnv(base)
    expect(child.DISABLE_AUTO_COMPACT).toBe("1")
    expect(child.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1")
    expect(child.CLAUDE_CODE_ENABLE_AWAY_SUMMARY).toBe("0")
    expect(child.ENABLE_TOOL_SEARCH).toBe("false")
    expect(child.CLAUDE_CODE_DISABLE_ADVISOR_TOOL).toBe("1")
    expect(child.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK).toBe("1")
    expect(child.CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK).toBe("1")
    expect(child.MAX_MCP_OUTPUT_TOKENS).toBe("200000")
    for (const name of AUTH_OVERRIDE_ENV_KEYS) expect(child[name]).toBeUndefined()
    expect(child.CLAUDE_CONFIG_DIR).toBe("/account-b")
    expect(child.PATH).toBe("/usr/bin")
    expect(base.ANTHROPIC_BASE_URL).toBe("https://unapproved-gateway.invalid")
    expect(base.CLAUDE_CODE_USE_BEDROCK).toBe("1")
    expect(base.DISABLE_AUTO_COMPACT).toBe("0")
  })

  test("buildChildEnv raises Claude's MCP description limit unless explicitly set", () => {
    const child = buildChildEnv({ PATH: "/usr/bin", CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: "  " })
    expect(child.CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH).toBe(String(MCP_DESCRIPTION_LIMIT))
    const custom = buildChildEnv({ PATH: "/usr/bin", CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: "4096" })
    expect(custom.CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH).toBe("4096")
  })

  test("buildChildEnv does not mutate the base env", () => {
    const base = { ANTHROPIC_API_KEY: "sk-ant-secret", PATH: "/bin" }
    buildChildEnv(base)
    expect(base.ANTHROPIC_API_KEY).toBe("sk-ant-secret")
  })

  test("homeDir prefers USERPROFILE then HOME then undefined", () => {
    expect(homeDir({ USERPROFILE: "C:\\Users\\u", HOME: "/home/u" })).toBe("C:\\Users\\u")
    expect(homeDir({ HOME: "/home/u" })).toBe("/home/u")
    expect(homeDir({ USERPROFILE: "  " })).toBeUndefined()
    expect(homeDir({})).toBeUndefined()
  })

  test("claudeConfigDir passes through explicit override only", () => {
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: "/custom/claude" })).toBe("/custom/claude")
    expect(claudeConfigDir({})).toBeUndefined()
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: "   " })).toBeUndefined()
  })
})
