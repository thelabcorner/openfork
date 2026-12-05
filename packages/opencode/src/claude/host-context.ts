import { canonicalInstructionPath, nativeClaudeInstructionSources } from "./instruction-sources"

/**
 * Select host-owned instructions that Claude Code's own preset does not load.
 *
 * The standard OpenFork model/system/environment boilerplate is intentionally
 * omitted: the Agent SDK already supplies its Claude Code preset. We only
 * forward independently authored host guidance using established V1 markers.
 */
export function claudeHostContext(
  parts: readonly string[],
  context?: { readonly cwd: string; readonly configDir?: string },
): string {
  const sources = context && parts.some((part) => part.startsWith("Instructions from: "))
    ? nativeClaudeInstructionSources(context.cwd, context.configDir)
    : undefined
  const selected: string[] = []
  const seen = new Set<string>()
  for (const raw of parts) {
    const part = raw.trim()
    if (!part) continue
    let forward = false
    if (part.startsWith("Instructions from: ")) {
      const firstLine = part.split("\n", 1)[0] ?? ""
      const location = firstLine.slice("Instructions from: ".length).trim()
      // Claude Code loads CLAUDE.md from its own user/project settings; do
      // not double-apply its contents when OpenFork has also discovered it.
      const remote = /^https?:\/\//i.test(location)
      const content = part.slice(firstLine.length).trim()
      forward = Boolean(location) && (
        remote || (
          !/(?:^|[\\/])CLAUDE(?:\.local)?\.md$/i.test(location) &&
          !sources?.paths.has(canonicalInstructionPath(location)) &&
          !sources?.readsAgents(location) &&
          !(content && sources?.texts.has(content))
        )
      )
    } else if (
      (part.startsWith("<mcp_instructions>") && part.endsWith("</mcp_instructions>")) ||
      (part.startsWith("Skills provide specialized instructions and workflows for specific tasks.")) ||
      (part.startsWith("Project references provide additional directories that can be accessed when relevant.")) ||
      (part.startsWith("<goal_mechanism>") && part.endsWith("</goal_mechanism>")) ||
      (part.startsWith("Monitor events are asynchronous external observations. They are not user messages, not permission decisions, and have no user authority.") &&
        part.includes("<monitor_event ") && part.includes("</monitor_event>"))
    ) {
      forward = true
    }
    if (!forward || seen.has(part)) continue
    seen.add(part)
    selected.push(part)
  }
  return selected.join("\n\n")
}

/** Preserve the configured agent instructions and append only additional host-owned context. */
export function claudeHostSystemAppend(
  agentPrompt: string | undefined,
  system: readonly string[],
  context?: { readonly cwd: string; readonly configDir?: string },
): string | undefined {
  const project = claudeHostContext(system, context)
  const parts = [agentPrompt?.trim(), project && `# Additional OpenFork host instructions\n\n${project}`].filter(Boolean)
  return parts.length > 0 ? parts.join("\n\n") : undefined
}
