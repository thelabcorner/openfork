/**
 * Launch descriptor for the certified ACP child (`openfork acp`).
 *
 * Canonical §22 makes ACP stdio the host<->runtime conversation plane. The real
 * entry is `packages/opencode/src/cli/cmd/acp.ts`: `command: "acp"`, NDJSON over
 * stdin/stdout, with its internal `Server.listen` hidden behind the child.
 *
 * This module produces a LAUNCH DESCRIPTOR and nothing else. It does not spawn,
 * supervise, restart, health-check, or expose a conversation channel — Electron
 * process supervision is DR02's, and conversation/session/permission/event
 * semantics belong to ACP. Building a second supervisor here is the duplication
 * this swarm keeps paying for.
 */
import { createRuntimeEnv, RUNTIME_CLIENT_ENV_KEYS } from "./env.ts"

export type AcpLaunchDescriptor = {
  /**
   * Absolute path to (or resolvable name of) the certified OpenFork executable.
   * Host-resolved: fs authority stays with the host.
   */
  executable: string
  /**
   * ACP working directory, passed as `--cwd`.
   *
   * SECURITY-RELEVANT, not a convenience. Per DR13's and DR15's executed
   * findings, OpenFork's MCP state is scoped by DIRECTORY, and ACP's `cwd` is
   * that directory. Two ACP sessions launched with the same cwd therefore share
   * one MCP registry, which is why ACP-MCP-ISO is red today. A host must treat
   * this value as an isolation boundary to be established later, never as a
   * default it can freely reuse across sessions.
   */
  cwd: string
  /** Dedicated state root. Required: two embedders must never share one. */
  stateRoot: string
  /** Extra environment for the child only; never merged into `process.env`. */
  env?: Record<string, string>
  /** Subcommand, defaulting to the ACP entry. */
  command?: string
}

export type AcpLaunchSpec = {
  executable: string
  args: string[]
  cwd: string
  env: Record<string, string>
}

/** The certified ACP subcommand. Kept as a constant so host and test agree. */
export const ACP_SUBCOMMAND = "acp"

/**
 * Build the argv/env for an ACP child.
 *
 * Note what is deliberately absent: no endpoint, no port, no password, no token.
 * The ACP child owns its own loopback listener behind the process boundary, so a
 * host never needs — and must never be handed — those values. That is the whole
 * point of ACP being the conversation plane: there is no privileged loopback
 * surface to leak into a renderer capability list.
 */
export function acpLaunchSpec(descriptor: AcpLaunchDescriptor, baseEnv?: Record<string, string | undefined>): AcpLaunchSpec {
  if (!descriptor.executable || descriptor.executable.length === 0) {
    throw new Error("acpLaunchSpec requires an executable")
  }
  if (!descriptor.cwd || descriptor.cwd.length === 0) {
    throw new Error("acpLaunchSpec requires a cwd; ACP cwd scopes the runtime's directory state")
  }
  if (!descriptor.stateRoot || descriptor.stateRoot.length === 0) {
    throw new Error("acpLaunchSpec requires a dedicated stateRoot")
  }
  return {
    executable: descriptor.executable,
    args: [descriptor.command ?? ACP_SUBCOMMAND, "--cwd", descriptor.cwd],
    cwd: descriptor.cwd,
    env: createRuntimeEnv({
      stateRoot: descriptor.stateRoot,
      ...(baseEnv ? { baseEnv } : {}),
      env: {
        // The ACP entry sets OPENCODE_CLIENT="acp" itself; we do not claim to be
        // the client, and we never inject an identity we were not given.
        [RUNTIME_CLIENT_ENV_KEYS.client]: "acp",
        ...descriptor.env,
      },
    }),
  }
}

/**
 * Fields an ACP host must never receive.
 *
 * Exported so the prohibition is checkable rather than a convention: a test
 * asserts this list, and a renderer-facing capability surface that grows any of
 * these names is a leak.
 */
export const ACP_FORBIDDEN_HOST_FIELDS = [
  "endpoint",
  "origin",
  "port",
  "password",
  "token",
  "userDataPath",
  "serverUrl",
] as const