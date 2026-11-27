import { executionSessionID, BackgroundJob } from "./job"
import type { ShellJobEntry } from "./shell-jobs"

export const DEFAULT_LIST_LIMIT = 20
export const MAX_LIST_LIMIT = 50
export const LIST_TEXT_BYTES = 6 * 1024
export const LIST_METADATA_BYTES = 12 * 1024
export const RECENT_TERMINAL_MS = 15 * 60 * 1000
export const MAX_GLOBAL_SCAN_FILES = 256
export const MAX_CURSOR_OFFSET = 10_000

export type ListScope = "project" | "session" | "global"
export type ListStatus = "operational" | "active" | "terminal" | "all" | "unknown"
export type ListKind = "all" | "shell" | "monitor" | "task" | "delegated-worker"

export type Row = {
  id: string
  status: string
  kind: string
  description?: string
  command: string
  startedAt?: number
  completedAt?: number
  timeoutMs?: number
  logPath?: string
  exit?: number | null
  ownerSessionID?: string
  recordedState?: string
  sourceKey?: string
}

type Cursor = {
  v: 1
  q: string
  o?: number
  k?: string
}

export type Query = {
  scope: ListScope
  status: ListStatus
  kind: ListKind
  sessionID?: string
  limit: number
}

const active = new Set(["running", "queued", "stopping"])
const terminal = new Set(["completed", "error", "cancelled"])

export function clipUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ""
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text
  if (maxBytes <= 3) return "…".slice(0, maxBytes)
  let bytes = 0
  let end = 0
  for (const character of text) {
    const size = Buffer.byteLength(character, "utf8")
    if (bytes + size > maxBytes - 3) break
    bytes += size
    end += character.length
  }
  return `${text.slice(0, end)}…`
}

function oneLine(text: string, maxBytes: number): string {
  return clipUtf8(text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim(), maxBytes)
}

export function validID(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(id) && Buffer.byteLength(id, "utf8") <= 128
}

export function kindOf(info: BackgroundJob.Info): string {
  const kind = info.metadata?.kind
  if (typeof kind === "string" && kind.length > 0) return kind
  return info.type === "shell" ? "shell" : info.type
}

export function ownerOf(info: BackgroundJob.Info): string | undefined {
  const direct = info.metadata?.ownerSessionID
  if (typeof direct === "string" && direct.length > 0) return direct
  const delivery = info.metadata?.delivery
  if (delivery && typeof delivery === "object" && "ownerSessionID" in delivery) {
    const value = delivery.ownerSessionID
    if (typeof value === "string" && value.length > 0) return value
  }
  return undefined
}

export function matchesSession(info: BackgroundJob.Info, sessionID: string): boolean {
  return executionSessionID(info.metadata) === sessionID ||
    info.metadata?.parentSessionId === sessionID ||
    ownerOf(info) === sessionID
}

export function matchesEntrySession(entry: ShellJobEntry, sessionID: string): boolean {
  return entry.delivery.mode !== "none" && entry.delivery.ownerSessionID === sessionID
}

export function matchesKind(info: BackgroundJob.Info, query: Query): boolean {
  return query.kind === "all" || kindOf(info) === query.kind
}

export function matchesEntryKind(entry: ShellJobEntry, query: Query): boolean {
  return query.kind === "all" || entry.kind === query.kind
}

export function includeInfo(info: BackgroundJob.Info, query: Query, now: number): boolean {
  if (!validID(info.id) || !matchesKind(info, query)) return false
  if (query.scope === "session" && (!query.sessionID || !matchesSession(info, query.sessionID))) return false
  if (query.status === "active") return info.status === "running"
  if (query.status === "terminal") return info.status !== "running"
  if (query.status === "unknown") return false
  if (query.status === "operational" && info.status !== "running") {
    return typeof info.completed_at === "number" && info.completed_at >= now - RECENT_TERMINAL_MS
  }
  return true
}

export function compareRows(left: Row, right: Row): number {
  const leftRank = active.has(left.status) ? 0 : terminal.has(left.status) ? 1 : 2
  const rightRank = active.has(right.status) ? 0 : terminal.has(right.status) ? 1 : 2
  if (leftRank !== rightRank) return leftRank - rightRank
  const leftTime = leftRank === 1 ? left.completedAt ?? left.startedAt ?? 0 : left.startedAt ?? 0
  const rightTime = rightRank === 1 ? right.completedAt ?? right.startedAt ?? 0 : right.startedAt ?? 0
  if (leftTime !== rightTime) return rightTime - leftTime
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

export function rowFromInfo(info: BackgroundJob.Info, admitted: ReadonlySet<string>): Row {
  const kind = kindOf(info)
  const status = info.status === "running" && kind === "monitor" && !admitted.has(info.id)
    ? "queued"
    : admitted.has(info.id) && info.status !== "running"
      ? "stopping"
      : info.status
  const error = info.status === "error" ? /exited with code (\d+)/.exec(info.error ?? "") : null
  return {
    id: info.id,
    status,
    kind,
    description: typeof info.metadata?.description === "string" ? info.metadata.description : undefined,
    command: info.title ?? info.id,
    startedAt: info.started_at,
    completedAt: info.completed_at,
    timeoutMs: typeof info.metadata?.timeoutMs === "number" ? info.metadata.timeoutMs : undefined,
    logPath: typeof info.metadata?.logPath === "string" ? info.metadata.logPath : undefined,
    exit: info.status === "completed" ? 0 : error ? Number(error[1]) : null,
    ownerSessionID: ownerOf(info),
  }
}

export function rowFromEntry(entry: ShellJobEntry): Row {
  return {
    id: entry.id,
    status: "running",
    kind: entry.kind,
    description: entry.description,
    command: entry.command,
    startedAt: entry.startedAt,
    timeoutMs: entry.timeoutMs,
    logPath: entry.logPath,
    exit: null,
    ownerSessionID: entry.delivery.mode === "none" ? undefined : entry.delivery.ownerSessionID,
  }
}

export function rowFromArtifact(input: {
  id: string
  command?: string
  startedAt?: number
  terminalAt?: number
  kind?: string
  description?: string
  timeoutMs?: number
  ownerSessionID?: string
  state?: string
  exitCode?: number
  logPath?: string
  sourceKey?: string
}): Row | undefined {
  if (!validID(input.id) || input.state === "deleting") return undefined
  const recordedState = input.state ?? "unknown"
  const status = recordedState === "completed" || recordedState === "error" || recordedState === "cancelled"
    ? recordedState
    : "unknown"
  return {
    id: input.id,
    status,
    kind: input.kind ?? "shell",
    description: input.description,
    command: input.command ?? input.id,
    startedAt: input.startedAt,
    completedAt: input.terminalAt,
    timeoutMs: input.timeoutMs,
    logPath: input.logPath,
    exit: input.exitCode ?? (status === "completed" ? 0 : null),
    ownerSessionID: input.ownerSessionID,
    recordedState,
    ...(input.sourceKey ? { sourceKey: input.sourceKey } : {}),
  }
}

export function fingerprint(query: Query): string {
  return Buffer.from(JSON.stringify([query.scope, query.status, query.kind, query.sessionID ?? null, query.limit])).toString("base64url")
}

export function encodeCursor(query: Query, offset: number): string {
  const cursor: Cursor = { v: 1, q: fingerprint(query), o: offset }
  return Buffer.from(JSON.stringify(cursor)).toString("base64url")
}

export function encodeGlobalCursor(query: Query, key: string): string {
  const cursor: Cursor = { v: 1, q: fingerprint(query), k: key }
  return Buffer.from(JSON.stringify(cursor)).toString("base64url")
}

export function decodeCursor(value: string | undefined, query: Query): { offset: number; key?: string } {
  if (!value) return { offset: 0 }
  if (value.length > 512) throw new Error("Invalid background list cursor")
  try {
    const cursor = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Partial<Cursor>
    if (cursor.v !== 1 || cursor.q !== fingerprint(query)) throw new Error("Invalid background list cursor")
    if (typeof cursor.k === "string" && cursor.k.length > 0 && cursor.k.length <= 512) return { offset: 0, key: cursor.k }
    if (!Number.isSafeInteger(cursor.o) || (cursor.o ?? -1) < 0 || (cursor.o ?? 0) > MAX_CURSOR_OFFSET) {
      throw new Error("Invalid background list cursor")
    }
    return { offset: cursor.o! }
  } catch {
    throw new Error("Invalid background list cursor")
  }
}

function normalizeRow(row: Row): Row {
  const { sourceKey: _sourceKey, ...value } = row
  return {
    ...value,
    status: oneLine(row.status, 24),
    kind: oneLine(row.kind, 24),
    description: row.description ? oneLine(row.description, 128) : undefined,
    command: oneLine(row.command, 192),
    logPath: row.logPath ? oneLine(row.logPath, 320) : undefined,
    ownerSessionID: row.ownerSessionID ? oneLine(row.ownerSessionID, 128) : undefined,
    recordedState: row.recordedState ? oneLine(row.recordedState, 24) : undefined,
  }
}

function renderRow(row: Row): string {
  const status = row.exit !== null && row.exit !== undefined ? `${row.status} (exit ${row.exit})` : row.status
  const command = row.description ? `${row.command} — ${row.description}` : row.command
  return `${row.id}  ${status}  ${row.kind}  ${command}`
}

export type ProjectionInput = {
  candidates: Row[]
  total: number | null
  offset: number
  query: Query
  nextOffset?: number
  sourceHasMore?: boolean
  fallbackSourceKey?: string
  sort?: boolean
  limit?: number
}

export type ProjectedList = {
  rows: Row[]
  output: string
  metadata: {
    action: "list"
    count: number
    total: number | null
    omitted: number | null
    hasMore: boolean
    nextCursor?: string
    scope: ListScope
    status: ListStatus
    kind: ListKind
    jobs: Row[]
  }
  nextSourceKey?: string
}

export function projectList(input: ProjectionInput): ProjectedList {
  const sorted = input.sort === false ? input.candidates : input.candidates.toSorted(compareRows)
  const rowLimit = Math.max(0, Math.floor(input.limit ?? input.query.limit))
  const page = sorted.slice(0, rowLimit)
  const rows: Row[] = []
  const sourceKeys: string[] = []
  let textBytes = Buffer.byteLength("Job  Status  Kind  Command\n", "utf8")
  let metadataBytes = 2
  let hasMore = false
  for (const candidate of page) {
    const row = normalizeRow(candidate)
    const line = renderRow(row)
    const rowBytes = Buffer.byteLength(JSON.stringify(row), "utf8")
    const nextText = textBytes + Buffer.byteLength(`${line}\n`, "utf8")
    const nextMetadata = metadataBytes + rowBytes + (rows.length > 0 ? 1 : 0)
      if (rows.length > 0 && rows.length >= rowLimit) {
        hasMore = true
        break
      }
      if (rows.length > 0 && (nextText > LIST_TEXT_BYTES || nextMetadata > LIST_METADATA_BYTES)) {
      hasMore = true
      break
    }
    rows.push(row)
    if (candidate.sourceKey) sourceKeys.push(candidate.sourceKey)
    textBytes = nextText
    metadataBytes = nextMetadata
  }
  while (true) {
    const consumed = input.nextOffset ?? input.offset + rows.length
    const nextSourceKey = sourceKeys[sourceKeys.length - 1] ?? input.fallbackSourceKey
    const more = hasMore || page.length < sorted.length || rows.length < sorted.length || input.sourceHasMore === true || (input.total !== null && consumed < input.total)
    const globalKey = input.fallbackSourceKey ?? nextSourceKey
    const cursor = more && globalKey
      ? encodeGlobalCursor(input.query, globalKey)
      : more
        ? encodeCursor(input.query, consumed)
        : encodeCursor(input.query, consumed)
    const footer = more
      ? `More jobs are available. Continue with background({ action: "list", cursor: ${JSON.stringify(cursor)} }).`
      : "Use an explicit job id with status/read/wait/send/kill."
    const output = rows.length === 0
      ? "No background jobs match this view."
      : [`Job  Status  Kind  Command`, ...rows.map(renderRow), "", footer].join("\n")
    const omitted = input.total === null ? null : Math.max(0, input.total - consumed)
    const metadata: ProjectedList["metadata"] = {
      action: "list",
      count: rows.length,
      total: input.total,
      omitted,
      hasMore: more,
      ...(more ? { nextCursor: cursor } : {}),
      scope: input.query.scope,
      status: input.query.status,
      kind: input.query.kind,
      jobs: rows,
    }
    if (Buffer.byteLength(output, "utf8") <= LIST_TEXT_BYTES && Buffer.byteLength(JSON.stringify(metadata), "utf8") <= LIST_METADATA_BYTES) {
      return { rows, output, metadata, nextSourceKey }
    }
    if (rows.length === 0) throw new Error("Background list projection exceeded its budget")
    rows.pop()
    sourceKeys.pop()
  }
}

export * as BackgroundList from "./list"
