import { ExchangeProcessEnvironment } from "@/exchange/process-environment"

// These are host process variables, not model arguments. Docker/Compose
// selectors and credential/injection channels must not silently change a
// scoped observation's destination or execution semantics.
const OVERRIDE = /^(?:DOCKER(?:_|$)|COMPOSE(?:_|$)|BUILDKIT(?:_|$)|BUILDX(?:_|$)|CONTAINER_(?:HOST|CONNECTION)$)/i
const INJECTION = /^(?:SSH_AUTH_SOCK|SSH_AGENT_PID|SSH_ASKPASS|GIT_SSH|GIT_SSH_COMMAND|GIT_ASKPASS|BASH_ENV|ENV|NODE_OPTIONS|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_.*|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)$/i

/** Names only: callers can explain ignored selectors without exposing values. */
export function dockerAmbientOverrides(source: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set(Object.keys(source).filter((key) => source[key] !== undefined && OVERRIDE.test(key)).map((key) => key.toUpperCase()))].sort()
}

/**
 * Preserve ordinary host toolchain state, never model-supplied environment.
 * The caller must resolve a trusted CLI executable and verify/pin a local
 * context after removing these ambient overrides. This is not authorization
 * to read the daemon, and does not guarantee arbitrary process output is
 * free of secrets.
 */
export function dockerChildEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = ExchangeProcessEnvironment.childEnvironment(source)
  for (const key of Object.keys(env)) {
    if (OVERRIDE.test(key) || INJECTION.test(key)) delete env[key]
  }
  return env
}
