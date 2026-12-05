import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { shouldEnableClaudeFirstParty } from "@/plugin/shared"
import { CliLoginRelay, installCli } from "@/claude/auth"
import { resolveCliPath } from "@/claude/availability"
import { refreshClaudeSubscriptionModels } from "@/claude/model-discovery"
import { nodeProcessPort } from "@/claude/process"

const PROVIDER_ID = "claude"

/**
 * A successful CLI-owned sign-in has no OpenFork credential material. This
 * value is exported so the auth-storage boundary can be regression-tested
 * without spawning a real Claude CLI.
 */
export const CLAUDE_AUTH_SUCCESS = { type: "success" as const, keyless: true as const }

let relay: CliLoginRelay | undefined
let relayDirectory: string | undefined

/**
 * Refresh the account-visible model catalog after an explicit CLI login.
 * This is deliberately fire-and-forget: the auth callback must not wait for a
 * Claude process. The CLI owns the account; OpenFork only records a non-secret
 * account fingerprint so one account's catalog cannot be reused for another.
 */
async function refreshAfterLogin() {
  const { checkAvailability } = await import("@/claude/availability")
  const report = await checkAvailability({ process: nodeProcessPort }).catch(() => undefined)
  await refreshClaudeSubscriptionModels({
    force: true,
    timeoutMs: 10_000,
    ...(report?.accountFingerprint ? { accountFingerprint: report.accountFingerprint } : {}),
  }).catch(() => false)
}

function signedIn() {
  void refreshAfterLogin().catch(() => {})
  // The CLI performed and stored the credential. Never return a placeholder
  // key here: ProviderAuth would persist it as an OpenFork API credential,
  // incorrectly connecting the native `claude` provider to Claude API-key auth.
  return CLAUDE_AUTH_SUCCESS
}

function relayFor(directory: string) {
  const binaryPath = resolveCliPath() ?? "claude"
  // A sign-in relay is bound to the CLI cwd that started it. Reusing a relay
  // from another project would carry that project's Claude settings into a
  // later login, so a directory change replaces the transient relay.
  if (!relay || relayDirectory !== directory) {
    relay?.cancel()
    relay = new CliLoginRelay({
      process: nodeProcessPort,
      binaryPath,
      cwd: directory,
    })
    relayDirectory = directory
  }
  return relay
}

function alreadySignedInResponse(report?: {
  account?: { email?: string; orgName?: string; orgId?: string }
}) {
  return {
    url: "",
    instructions: signedInInstructions(report?.account),
    method: "auto" as const,
    async callback() {
      return signedIn()
    },
  }
}

/**
 * Show the currently bound CLI account so users can confirm which subscription
 * the native provider will use. Only non-secret identity metadata is rendered.
 */
export function signedInInstructions(account?: { email?: string; orgName?: string; orgId?: string }): string {
  const identity = account?.email?.trim() || account?.orgName?.trim() || account?.orgId?.trim()
  if (!identity) {
    return "Claude Code CLI is already signed in. Click Complete — or sign in from a terminal instead with `claude auth login --claudeai`."
  }
  return `Claude Code CLI is already signed in as ${identity}. Click Complete — or sign in from a terminal instead with \`claude auth login --claudeai\`.`
}

function manualInstallResponse(launchMessage: string) {
  return {
    url: "",
    instructions: `${launchMessage}
Install Claude Code, sign in, then click Complete:

  npm install -g @anthropic-ai/claude-code
  claude auth login --claudeai

Or use the “Install Claude Code CLI and sign in” action here instead.`,
    method: "auto" as const,
    async callback() {
      const { checkAvailability } = await import("@/claude/availability")
      const deadline = Date.now() + 10 * 60_000
      while (Date.now() < deadline) {
        const report = await checkAvailability({ process: nodeProcessPort })
        if (report.loggedIn) return signedIn()
        await new Promise((resolve) => setTimeout(resolve, 1_000))
      }
      return { type: "failed" as const }
    },
  }
}

async function relayOrFallback(login: CliLoginRelay) {
  const state = await login.start()
  if (state.state === "awaiting-code") {
    return {
      url: state.url,
      instructions:
        "Sign in on the Claude page that opened and paste the code it shows here — or sign in from a terminal instead with `claude auth login --claudeai` and start this sign-in again. If the page did not open, use the sign-in link above.",
      method: "code" as const,
      async callback(code: string) {
        const submitted = await login.submitCode(code)
        if (submitted.ok) return signedIn()
        const { checkAvailability } = await import("@/claude/availability")
        const verified = await checkAvailability({ process: nodeProcessPort })
        if (verified.loggedIn) return signedIn()
        return { type: "failed" as const }
      },
    }
  }
  const message = state.state === "failed" ? state.message : "Claude Code CLI did not report a sign-in URL."
  return manualInstallResponse(message)
}

export function buildClaudeAuthMethods(cliPresent: boolean, directory: string) {
  if (!cliPresent) {
    return [
      {
        type: "oauth" as const,
        label: "Install Claude Code CLI and sign in",
        async authorize() {
          const { checkAvailability } = await import("@/claude/availability")
          const detection = await checkAvailability({ process: nodeProcessPort })
          if (detection.loggedIn) return alreadySignedInResponse(detection)
          if (detection.readiness === "missing-cli") {
            const install = await installCli({ process: nodeProcessPort, cwd: directory })
            if (!install.ok) return manualInstallResponse(install.message ?? "Claude CLI install failed")
          } else if (detection.readiness === "missing-sdk") {
            return manualInstallResponse(
              "The Claude Agent SDK is unavailable. Reinstall optional dependency @anthropic-ai/claude-agent-sdk, then sign in again.",
            )
          }
          return relayOrFallback(relayFor(directory))
        },
      },
    ]
  }

  return [
    {
      type: "oauth" as const,
      label: "Sign in with Claude Code CLI",
      async authorize() {
        const { checkAvailability } = await import("@/claude/availability")
        const detection = await checkAvailability({ process: nodeProcessPort })
        if (detection.loggedIn) return alreadySignedInResponse(detection)
        return relayOrFallback(relayFor(directory))
      },
    },
  ]
}

export async function ClaudeAuthPlugin(input: PluginInput): Promise<Hooks> {
  if (!shouldEnableClaudeFirstParty()) return {}
  const cliPresent = Boolean(resolveCliPath())
  return {
    auth: {
      provider: PROVIDER_ID,
      methods: buildClaudeAuthMethods(cliPresent, input.directory),
    },
  }
}
