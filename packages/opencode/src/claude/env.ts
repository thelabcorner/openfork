// Child-environment handling for Claude CLI/SDK subprocesses.
//
// The official CLI owns authentication: credential overrides are removed from
// the child environment so it uses its own login store. Values are never read,
// logged, or copied — this module only returns sanitized copies.

export const AUTH_OVERRIDE_ENV_KEYS = Object.freeze([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  // Subscription traffic must not be redirected to a separately billed API,
  // enterprise gateway, or cloud provider inherited from the host shell.
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  // A caller-selected Claude/host effort always wins over shell overrides.
  "CLAUDE_CODE_EFFORT_LEVEL",
  // These can alter login/tool timeout semantics outside the host's control.
  "CLAUDE_CODE_SIMPLE",
  "MCP_TOOL_TIMEOUT",
])

export type ChildEnv = Record<string, string | undefined>

/**
 * MCP tool descriptions Claude Code sends to the model, in characters. The
 * CLI cuts them at 2048 (4096 on newer builds), so OpenFork's longer tool
 * guidance loses its closing instructions unless this is raised.
 */
export const MCP_DESCRIPTION_LIMIT = 8192

/**
 * Build a child-process env for Claude subscription mode: starts from the
 * base env (never mutated), then deletes credential overrides so the CLI
 * exclusively owns authentication.
 */
export function buildChildEnv(baseEnv: ChildEnv = process.env): ChildEnv {
  const env: ChildEnv = { ...baseEnv }
  for (const key of AUTH_OVERRIDE_ENV_KEYS) {
    delete env[key]
  }
  // OpenFork owns the compaction lifecycle and can route its special-agent
  // summaries to a cheaper provider. Never let an inherited Claude setting
  // compact the SDK transcript independently and spend subscription limits.
  // Native OpenCode uses this same CLI-level isolation flag.
  env.DISABLE_AUTO_COMPACT = "1"
  // OpenFork owns the tool permissions, memory, summaries and visible MCP
  // registry. Follow native OpenCode's Claude Agent isolation: settings
  // inherited from the user's shell cannot re-enable hidden CLI behaviors.
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1"
  env.CLAUDE_CODE_ENABLE_AWAY_SUMMARY = "0"
  env.ENABLE_TOOL_SEARCH = "false"
  env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL = "1"
  env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK = "1"
  env.CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK = "1"
  // The host already bounds each result, rather than Claude Code arbitrarily
  // truncating it and losing tool provenance before OpenFork sees the output.
  env.MAX_MCP_OUTPUT_TOKENS = "200000"
  if (!env.CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH?.trim()) {
    env.CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH = String(MCP_DESCRIPTION_LIMIT)
  }
  return env
}

/** Home directory with Windows precedence (USERPROFILE) and POSIX fallback. */
export function homeDir(env: ChildEnv = process.env): string | undefined {
  const windows = typeof env.USERPROFILE === "string" && env.USERPROFILE.trim() ? env.USERPROFILE : undefined
  if (windows) return windows
  const posix = typeof env.HOME === "string" && env.HOME.trim() ? env.HOME : undefined
  return posix
}

/**
 * Explicit Claude config directory override. Only the path is surfaced —
 * never the credential files inside it.
 */
export function claudeConfigDir(env: ChildEnv = process.env): string | undefined {
  const value = env.CLAUDE_CONFIG_DIR
  return typeof value === "string" && value.trim() ? value : undefined
}

export * as ClaudeEnv from "./env"
