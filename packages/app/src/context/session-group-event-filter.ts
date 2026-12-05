/** Pure navigation invalidation classifier. Host special-agent children are
 * attached via ordinary session_group.session.added events; do not wait for
 * unrelated Swarm activity or a five-minute cache TTL to discover them.
 * Shared by selected-server and inactive-server tab hover previews. */
export function eventInvalidatesSessionGroupNavigation(type: string) {
  return type === "swarm.created" || type === "swarm.updated" || type === "swarm.member.updated" ||
    type === "session_group.created" || type === "session_group.updated" || type === "session_group.deleted" ||
    type === "session_group.session.added" || type === "session_group.session.removed"
}