/**
 * Runtime environment isolation.
 *
 * Two distinct jobs, deliberately kept apart:
 *
 *  1. `createRuntimeEnv` (host side) builds the *child's* environment. It never
 *     touches `process.env`. OpenFork Desktop learned this the hard way:
 *     per-instance values such as `OPENCODE_INSTANCE_ID` must not leak into a
 *     WSL sidecar or any sibling child, or two servers claim one identity.
 *
 *  2. `prepareRuntimeProcessEnv` (runtime-child side) writes the loopback
 *     listener's own credentials and state root into the child process.
 */

export type RuntimeEnvPolicy = {
  /** Dedicated state root for this runtime instance. Mapped to XDG_STATE_HOME. */
  stateRoot?: string
  /** Extra environment for the runtime process only. Never merged into process.env. */
  env?: Record<string, string>
  /** Unpackaged/dev host: ask the runtime to mirror logs to stderr. */
  development?: boolean
  /** Additional keys to strip, on top of the built-in deny list. */
  deny?: readonly string[]
  /** Base environment to inherit. Defaults to `process.env`. Injected in tests. */
  baseEnv?: Record<string, string | undefined>
  /** Platform for platform-specific rules. Defaults to `process.platform`. */
  platform?: NodeJS.Platform | string
}

/**
 * Keys never inherited by a runtime child.
 *
 * - `DEBUG`: a host debug switch must not re-enable the runtime's own noisy
 *   transports as a side effect of being launched.
 * - `OPENCODE_PORT`: the host picks its own ephemeral loopback port; inheriting a
 *   stale one would collide with `openfork serve` or an ACP launcher.
 * - `LD_PRELOAD`: an injected library in the host environment is not something a
 *   separately-versioned runtime should silently load.
 * - `OPENCODE_INSTANCE_ID`: this is the load-bearing one. A host process that is
 *   itself an OpenFork-family app already has an instance identity in its own
 *   environment. Inheriting it would hand the child the *host's* identity, and
 *   two servers would then claim one identity — the exact leak the desktop
 *   sidecar's `SpawnLocalServerOptions.env` comment warns about. Identity must
 *   therefore be explicit (`identity`, or `env`) or absent, never silently
 *   inherited. Verified against a real environment where the host's
 *   `OPENCODE_INSTANCE_ID` is a live UUID.
 */
export const RUNTIME_ENV_DENYLIST = ["DEBUG", "OPENCODE_PORT", "LD_PRELOAD", "OPENCODE_INSTANCE_ID"] as const

export const RUNTIME_CLIENT_ENV_KEYS = {
  identity: "OPENCODE_INSTANCE_ID",
  client: "OPENCODE_CLIENT",
  stateHome: "XDG_STATE_HOME",
  printLogs: "OPENCODE_PRINT_LOGS",
} as const

function sanitizeEnv(source: Record<string, string | undefined>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue
    result[key] = String(value)
  }
  return result
}

/**
 * Build the runtime child's environment. Pure: returns a new object and never
 * mutates `policy.baseEnv` or `process.env`.
 */
export function createRuntimeEnv(policy: RuntimeEnvPolicy = {}): Record<string, string> {
  const platform = policy.platform ?? process.platform
  const base = sanitizeEnv(policy.baseEnv ?? process.env)
  const deny = new Set<string>([...RUNTIME_ENV_DENYLIST, ...(policy.deny ?? [])])
  for (const key of deny) delete base[key]
  // LD_PRELOAD only leaks meaningfully on Linux; keep the rule explicit rather
  // than relying on it being absent elsewhere.
  if (platform !== "linux") delete base.LD_PRELOAD

  if (policy.stateRoot) base[RUNTIME_CLIENT_ENV_KEYS.stateHome] = policy.stateRoot
  // Explicit host env wins over anything inherited or defaulted below.
  Object.assign(base, policy.env ?? {})
  if (policy.development && base[RUNTIME_CLIENT_ENV_KEYS.printLogs] === undefined) {
    base[RUNTIME_CLIENT_ENV_KEYS.printLogs] = "1"
  }
  return base
}

/** Arguments for the runtime child process. Currently only the identity hint. */
export function createRuntimeArgs(identity?: string): string[] {
  return identity ? ["--openfork-runtime-identity", identity] : []
}

/**
 * Runtime-child side: install this runtime's own credentials and state root.
 *
 * Mutates `process.env` because it runs *inside* the already-isolated child,
 * which is the only process that is allowed to hold the loopback password.
 */
export function prepareRuntimeProcessEnv(input: {
  password: string
  stateRoot: string
  username?: string
}): void {
  Object.assign(process.env, {
    OPENCODE_SERVER_USERNAME: input.username ?? "opencode",
    OPENCODE_SERVER_PASSWORD: input.password,
    // A desktop/embedded build is not a channel-managed distribution. Keeping
    // channel naming disabled also prevents an implicit database choice.
    OPENCODE_DISABLE_CHANNEL_DB: "1",
    [RUNTIME_CLIENT_ENV_KEYS.stateHome]: input.stateRoot,
  })
}

const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "::1"]

/**
 * Ensure loopback traffic bypasses any inherited proxy. Without this a
 * corporate `HTTP_PROXY` can swallow the runtime's own health and event calls.
 */
export function ensureLoopbackNoProxy(target: Record<string, string | undefined> = process.env): void {
  for (const key of ["NO_PROXY", "no_proxy"]) {
    const items = (target[key] ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean)
    for (const host of LOOPBACK_HOSTS) {
      if (items.some((value) => value.toLowerCase() === host)) continue
      items.push(host)
    }
    target[key] = items.join(",")
  }
}
