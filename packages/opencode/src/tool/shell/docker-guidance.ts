/**
 * Conservative Docker tool-choice advice, not a shell parser or executor.
 * Do not translate arbitrary flags, explicit contexts, global operations,
 * mutations, pipelines, substitutions or scripts into a different authority.
 * The native Docker capability resolves and authorizes its own project.
 */
export type DockerGuidanceIntent = "environment" | "containers" | "services" | "logs" | "inspect"

export interface DockerGuidanceRoute {
  readonly tool: "docker"
  readonly intent: DockerGuidanceIntent
  readonly target?: string
  readonly tail?: number
}

const safeTarget = (value: string | undefined): value is string =>
  value !== undefined && /^(?!-)[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value)

export function shellDockerRoute(command: string, dialect: string): DockerGuidanceRoute | undefined {
  if (dialect === "unknown" || command.length > 4096 || /[\r\n\0]/.test(command)) return
  // Only a single unquoted literal command with a bare Docker executable.
  // Anything requiring interpreter semantics stays on the original shell path.
  if (!/^[ \t]*docker(?:\.exe)?(?:[ \t]+[A-Za-z0-9_.=-]+)+[ \t]*$/i.test(command)) return
  const [, ...args] = command.trim().split(/[ \t]+/)
  const matches = (...parts: string[]) => args.length === parts.length && parts.every((part, i) => args[i] === part)
  const route = (intent: DockerGuidanceIntent, target?: string, tail?: number): DockerGuidanceRoute =>
    ({ tool: "docker", intent, ...(target ? { target } : {}), ...(tail !== undefined ? { tail } : {}) })

  if (matches("version") || matches("compose", "version")) return route("environment")
  if (matches("ps") || matches("ps", "-a") || matches("ps", "--all") ||
      matches("container", "ls") || matches("container", "ls", "-a") || matches("container", "ls", "--all"))
    return route("containers")
  if (matches("compose", "ps") || matches("compose", "ps", "-a") || matches("compose", "ps", "--all"))
    return route("services")
  if (args[0] === "compose" && args[1] === "ps" && args.length === 3 && safeTarget(args[2]))
    return route("services", args[2])
  if (args[0] === "inspect" && args.length === 2 && safeTarget(args[1]))
    return route("inspect", args[1])
  if (args[0] === "container" && args[1] === "inspect" && args.length === 3 && safeTarget(args[2]))
    return route("inspect", args[2])

  // Scope to a named container/service and bounded tail if explicitly given.
  // Never intercept --follow, --since, arbitrary formatting or multi-target logs.
  const offset = args[0] === "compose" ? 1 : 0
  if (args[offset] !== "logs") return
  const rest = args.slice(offset + 1)
  if (rest.length === 1 && safeTarget(rest[0])) return route("logs", rest[0])
  const count = rest.length === 3 && rest[0] === "--tail" ? rest[1] :
    rest.length === 2 ? rest[0]?.match(/^--tail=(\d+)$/)?.[1] : undefined
  const target = rest.at(-1)
  if (count && /^\d{1,4}$/.test(count) && Number(count) >= 1 && Number(count) <= 500 && safeTarget(target))
    return route("logs", target, Number(count))
}

export function shellDockerGuidance(route: DockerGuidanceRoute) {
  return {
    title: "AX guidance: prefer docker",
    output: [
      "Tool-choice guidance (not a command result): the shell command was not executed. No Docker operation was performed.",
      'Prefer the native lazy docker tool for scoped Docker/Compose observation. First call tool({action:"describe",tool:"docker"}), unless its descriptor is already available via @docker; then use the exact returned contract and action schema.',
      `Requested intent: ${route.intent}${route.target ? `; target: ${route.target}` : ""}${route.tail !== undefined ? `; requested tail: ${route.tail}` : ""}.`,
      "Resolve the authorized context, project and service before inspection. The dedicated tool may be narrower than a daemon-wide CLI command; never infer that it covers other projects or remote contexts.",
      ...(route.intent === "logs" || route.intent === "inspect"
        ? ["For logs or inspect, use the scoped containers action to resolve one owned container and pass its full ID. A Compose service name may identify multiple containers; do not guess."]
        : []),
      "If the requested operation is unsupported, the capability is unavailable, or exact original shell semantics are necessary, retry with forceShell:true subject to normal permission and safety checks. Do not use shell to bypass permission denial or required confirmation.",
    ].join("\n"),
    metadata: { advisory: "docker-preferred", commandExecuted: false, recommendedTool: "docker", dockerIntent: route.intent },
  }
}
