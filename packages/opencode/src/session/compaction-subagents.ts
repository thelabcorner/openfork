import type { Session } from "./session"
import type { SessionID } from "./schema"

/** V2 donor c9afad6206: preserve direct child-session identity across
 * compaction. V1 checkpoints are ordinary assistant text rather than V2
 * compaction events, so save a separate tagged, deterministic text part.
 */
export const MAX = 20

type Child = Pick<Session.Info, "id" | "parentID" | "time">

/** An imported or legacy ID might contain markup. Keep it as a JSON string
 * but escape tag delimiters so a forged ID cannot break the data-only block.
 */
const safeID = (id: string) =>
  JSON.stringify(id)
    .replaceAll("<", String.raw`\u003c`)
    .replaceAll(">", String.raw`\u003e`)

/** No titles, prompts, tool outputs or credentials in this checkpoint:
 * a child can contain user-authored content, while this list only needs
 * durable IDs. It is a snapshot, not proof of current execution status.
 */
export function format(parentID: SessionID, children: readonly Child[]): string {
  const eligible = children
    .filter((child) => child.parentID === parentID && child.time.archived === undefined)
    .toSorted((a, b) => b.time.updated - a.time.updated || a.id.localeCompare(b.id))
  if (eligible.length === 0) return ""
  const selected = eligible.slice(0, MAX)
  return [
    "Direct child sessions associated with this parent when this checkpoint was written.",
    "These IDs are references, not evidence that a child is still running or permission to control it.",
    "<subagents>",
    ...selected.map((child) => `- ${safeID(child.id)}`),
    "</subagents>",
    ...(eligible.length > MAX
      ? [`Only the ${MAX} most recently updated of ${eligible.length} direct, unarchived children are shown.`]
      : []),
  ].join("\n")
}

/** The next compaction must not recursively summarize an older child
 * snapshot as if it were current. The source of truth is the parent/child
 * relationship in Session storage, re-read for each successful checkpoint.
 */
export function isSnapshotPart(part: { readonly type: string; readonly metadata?: Readonly<Record<string, unknown>> }) {
  return part.type === "text" && part.metadata?.compaction_subagents === true
}
