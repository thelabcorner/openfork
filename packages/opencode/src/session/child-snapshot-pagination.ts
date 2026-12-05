/**
 * Durable-child snapshot pagination.
 *
 * "recent" is the existing supervisor-first view (mutable updatedAt order).
 * "created" is a stable exhaustive inventory: a child's creation key cannot
 * move between pages when the child publishes a new finding or is reprompted.
 *
 * Cursors are opaque position hints, NOT authorization tokens. The caller's
 * existing Session/parent access checks must still apply to every page.
 */
export type ChildPageOrder = "recent" | "created"

export interface ChildPageRow {
  readonly session: {
    readonly id: string
    readonly time: { readonly created: number; readonly updated?: number }
  }
}

interface PageCursor {
  readonly version: 1
  readonly parentId: string
  readonly groupId: string | null
  readonly order: ChildPageOrder
  readonly key: number
  readonly id: string
}

export interface ChildPageInput {
  readonly parentId: string
  readonly groupId?: string
  readonly order?: ChildPageOrder
  readonly limit: number
  readonly cursor?: string
}

const PREFIX = "children-v1:"
const MAX_CURSOR_LENGTH = 2048
const CURSOR_ERROR = "Invalid or out-of-scope children cursor"

function parseCursor(raw: string | undefined, input: ChildPageInput, order: ChildPageOrder): PageCursor | undefined {
  if (raw === undefined) return undefined
  if (!raw.startsWith(PREFIX) || raw.length > MAX_CURSOR_LENGTH) throw new Error(CURSOR_ERROR)
  try {
    const value: unknown = JSON.parse(Buffer.from(raw.slice(PREFIX.length), "base64url").toString("utf8"))
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(CURSOR_ERROR)
    const row = value as Record<string, unknown>
    if (
      row.version !== 1 ||
      row.parentId !== input.parentId ||
      row.groupId !== (input.groupId ?? null) ||
      row.order !== order ||
      typeof row.key !== "number" ||
      !Number.isSafeInteger(row.key) ||
      row.key < 0 ||
      typeof row.id !== "string" ||
      row.id.length === 0 ||
      row.id.length > 128
    ) throw new Error(CURSOR_ERROR)
    return row as unknown as PageCursor
  } catch {
    throw new Error(CURSOR_ERROR)
  }
}

function makeCursor(row: PageCursor): string {
  return PREFIX + Buffer.from(JSON.stringify(row), "utf8").toString("base64url")
}

export function paginateChildRows<T extends ChildPageRow>(
  rows: readonly T[],
  input: ChildPageInput,
): { readonly order: ChildPageOrder; readonly rows: T[]; readonly truncated: boolean; readonly nextCursor?: string } {
  const order = input.order ?? "recent"
  const after = parseCursor(input.cursor, input, order)
  const key = (entry: T) => order === "created" ? entry.session.time.created : (entry.session.time.updated ?? 0)
  const sorted = [...rows].sort((a, b) =>
    key(b) - key(a) || String(b.session.id).localeCompare(String(a.session.id)),
  )
  const eligible = after
    ? sorted.filter((entry) => {
        const k = key(entry)
        return k < after.key || (k === after.key && String(entry.session.id).localeCompare(after.id) < 0)
      })
    : sorted
  const page = eligible.slice(0, input.limit)
  const truncated = eligible.length > input.limit
  const last = page.at(-1)
  return {
    order,
    rows: page,
    truncated,
    ...(truncated && last ? {
      nextCursor: makeCursor({
        version: 1,
        parentId: input.parentId,
        groupId: input.groupId ?? null,
        order,
        key: key(last),
        id: String(last.session.id),
      }),
    } : {}),
  }
}
