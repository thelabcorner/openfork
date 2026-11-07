/**
 * A compact group roster is owned by the selected server. OXP delegation and
 * Swarm group members must be navigable independently from the root-session
 * index: the server deliberately omits grouped OXP workers from that index,
 * and Swarm roots can belong to the server-global project. Requiring a visible
 * root member here creates a discovery cycle and hides entire delegations.
 *
 * Manual and structural/plugin groups retain their existing visible-root
 * anchoring, avoiding unrelated user groups appearing in opened projects.
 * A project's own section separately filters supplemental member Sessions by
 * project identity/directory; Recent/Status expose server-owned agent groups.
 */
export function visibleChatSidebarGroups<
  T extends {
    kind: string
    anchorSessionID?: string
    sessions: readonly { id: string; time?: { archived?: number } }[]
  },
>(roots: ReadonlySet<string>, groups: readonly T[]): T[] {
  const visible: T[] = []
  for (const group of groups) {
    if ((group.kind === "delegation" || group.kind === "swarm") &&
      group.sessions.some((member) => member.time?.archived == null)) {
      visible.push(group)
      continue
    }
    if ((group.kind === "subagent" || group.kind === "plugin") &&
      group.anchorSessionID && roots.has(group.anchorSessionID)) {
      visible.push(group)
      continue
    }
    if (group.kind === "subagent") continue
    for (const member of group.sessions) {
      if (!roots.has(member.id)) continue
      visible.push(group)
      break
    }
  }
  return visible
}