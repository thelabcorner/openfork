/**
 * M2 original-source bounded read: exact immutable-ID retrieval of persisted
 * Session evidence with explicit fidelity labels and bounded memory.
 *
 * Invariants (M0 memory-probe gate): an 8 KiB response must never hydrate a
 * multi-MiB payload. Inline JSON text is sliced with SQL substr (only the page
 * crosses into JS); `$cdbRef`-collapsed projections resolve only under a hard
 * size cap because rehydration allocates the full original; oversized
 * ref-backed values fail closed as unavailable, never as a claimed bounded
 * read. Search projections (search_text) are never returned as "original".
 *
 * Policy (AC-11): model-private reasoning, hidden/ignored/synthetic plumbing,
 * and tool inputs are not exposed through this surface. Tool OUTPUT is the
 * recovery target; pruned markers (time.compacted) are not deletion - bytes
 * are returned whenever they are physically present.
 */
export * as SessionSourceRead from "./source-read"

import { createHash } from "node:crypto"
import { Effect } from "effect"
import { and, eq, sql } from "drizzle-orm"
import { Database } from "../database/database"
import { EventV2 } from "../event"
import { SessionSchema } from "./schema"
import { SessionSearch } from "./search"
import * as SessionToolOutput from "./tool-output"
import type { RecallHit } from "./recall"

export type SourceLocator = {
  readonly sessionID: SessionSchema.ID
  readonly messageID: string
  readonly partID?: string
  readonly source: "v1-message" | "v1-part" | "current-message" | "current-part"
  readonly createdAt: number
  readonly provenance: RecallHit["provenance"]
}

export type ReadFidelity = "original" | "bounded-index-projection" | "excerpt" | "unavailable"

export type UnavailableReason =
  | "not-stored"
  | "pruned"
  | "deleted"
  | "not-authorized"
  | "non-text"
  | "unsupported"

/**
 * Completeness of a tool-call output as a witness of FILE CONTENT (A -> B
 * distinction). Authority is PRODUCER-OWNED STRUCTURED METADATA on the tool
 * part (`metadata.action`, `metadata.clamped`, `metadata.truncated`,
 * `metadata.display.{lineStart,lineEnd,totalLines,truncated}`), never
 * substrings of the rendered text - file content is user-controlled and may
 * legitimately contain "(End of file - total ...)" or similar markers.
 *
 * "complete" means the read renderer observed line 1..totalLines of the file
 * with no truncation/clamp flags at that moment (B, as rendered - read output
 * is line-numbered and may normalize newlines/encoding). It never certifies
 * raw filesystem bytes (C). Rendered-text markers may only DOWNGRADE coverage
 * (for example per-line clipping that metadata does not flag); they can never
 * upgrade it. Service policy stays separate: the tool path still cannot
 * distinguish a bound/pruned producer row from deletion.
 */
export type ReadWitness = {
  readonly tool: string
  readonly coverage: "complete" | "partial" | "unknown"
  readonly reasons: readonly string[]
  /** Producer-declared line window (trusted metadata only). */
  readonly lines?: { readonly start: number; readonly end: number; readonly total: number }
}

const PER_LINE_TRUNCATION_HINT = "(line truncated to "

export type WitnessFacts = {
  readonly tool: string | null
  readonly action: string | null
  readonly truncated: boolean
  readonly truncatedPresent: boolean
  readonly clamped: boolean
  readonly displayType: string | null
  readonly lineStart: number | null
  readonly lineEnd: number | null
  readonly totalLines: number | null
  readonly displayTruncated: boolean
  readonly displayTruncatedPresent: boolean
  readonly inputOffset: number | null
  readonly lineTruncationHint: boolean
}

const finite = (value: number | null): value is number => value !== null && Number.isFinite(value)

export function classifyReadWitness(facts: WitnessFacts): ReadWitness {
  const tool = facts.tool ?? "unknown"
  if (tool !== "read") return { tool, coverage: "unknown", reasons: ["non-read-tool"] }
  const numbersPresent = finite(facts.lineStart) && finite(facts.lineEnd) && finite(facts.totalLines)
  // Fail closed on metadata-sparse historical parts: both truncation flags must
  // be genuinely present, not merely defaulted to false.
  const completeFlagsPresent =
    facts.truncatedPresent && facts.displayTruncatedPresent && facts.action !== null && facts.displayType !== null
  if (!numbersPresent || !completeFlagsPresent) {
    const reasons = ["metadata-missing"]
    if (facts.lineTruncationHint) reasons.push("line-truncated-hint")
    return { tool, coverage: "unknown", reasons }
  }
  const valid =
    Number.isInteger(facts.lineStart) &&
    Number.isInteger(facts.lineEnd) &&
    Number.isInteger(facts.totalLines) &&
    facts.lineStart! >= 1 &&
    facts.totalLines! >= 1 &&
    facts.lineEnd! >= facts.lineStart! &&
    facts.totalLines! >= facts.lineEnd!
  if (facts.displayType !== "file" || !valid || (facts.action !== "read" && facts.action !== "tail")) {
    return { tool, coverage: "unknown", reasons: ["metadata-invalid"] }
  }
  const reasons: string[] = []
  if (facts.action === "tail") reasons.push("tail-read")
  if (facts.truncated || facts.displayTruncated || facts.clamped) reasons.push("truncated")
  if ((facts.inputOffset ?? 1) > 1 || facts.lineStart! > 1) reasons.push("offset-window")
  if (facts.lineEnd! < facts.totalLines!) reasons.push("partial-range")
  // Per-line clipping (>2000-char lines) is not flagged by producer metadata;
  // the rendered-text hint can only downgrade, so a spoofed marker is safe.
  if (facts.lineTruncationHint) reasons.push("line-truncated")
  return {
    tool,
    coverage: reasons.length > 0 ? "partial" : "complete",
    reasons,
    lines: { start: facts.lineStart!, end: facts.lineEnd!, total: facts.totalLines! },
  }
}

function witnessFactsFromText(input: {
  tool: unknown
  metadata: unknown
  inputOffset: unknown
  output: string
}): WitnessFacts {
  const metadata = (input.metadata ?? {}) as {
    action?: unknown
    truncated?: unknown
    clamped?: unknown
    display?: {
      type?: unknown
      lineStart?: unknown
      lineEnd?: unknown
      totalLines?: unknown
      truncated?: unknown
    }
  }
  const display = (metadata.display ?? {}) as Record<string, unknown>
  const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null)
  return {
    tool: typeof input.tool === "string" ? input.tool : null,
    action: typeof metadata.action === "string" ? metadata.action : null,
    truncated: metadata.truncated === true,
    truncatedPresent: typeof metadata.truncated === "boolean",
    clamped: metadata.clamped === true,
    displayType: typeof display.type === "string" ? display.type : null,
    lineStart: num(display.lineStart),
    lineEnd: num(display.lineEnd),
    totalLines: num(display.totalLines),
    displayTruncated: display.truncated === true,
    displayTruncatedPresent: typeof display.truncated === "boolean",
    inputOffset: num(input.inputOffset),
    lineTruncationHint: input.output.includes(PER_LINE_TRUNCATION_HINT),
  }
}

export interface ReadSourceInput {
  readonly sessionID: SessionSchema.ID
  readonly messageID: string
  readonly partID?: string
  readonly cursor?: string
  readonly maxBytes?: number
}

export interface ReadSourceResult {
  readonly ref: SourceLocator
  readonly fidelity: ReadFidelity
  /** Which durable producer stream the bytes came from. */
  readonly source: "part-output" | "retained-tool-output"
  /** File-content witness classification for tool-call evidence (A -> B). */
  readonly witness?: ReadWitness
  readonly text?: string
  readonly bytesReturned: number
  readonly hasMore: boolean
  readonly nextCursor?: string
  readonly reasonIfUnavailable?: UnavailableReason
  /** The returned text is not the complete source (page or byte-budget cut). */
  readonly truncated: boolean
  /**
   * Whole-source SHA-256 in hex. Present only for a single-page read that
   * returned the complete original text (offset 0, no truncation): a page
   * digest would silently claim whole-source integrity.
   */
  readonly digest?: string
}

const DefaultMaxBytes = 8 * 1024
const MaxMaxBytes = 64 * 1024
const MinMaxBytes = 4
/**
 * Ref-backed projections larger than this are never rehydrated for a bounded
 * read: full-value decode would allocate the whole original (M0 probe measured
 * +25 MB JS heap / +85 MB RSS for a 12 MiB value).
 */
const CdbRehydrateMaxBytes = 1024 * 1024
// v2 added the locator identity hash `l`; v1 cursors lack it and must fail as
// unsupported rather than being decoded with an incompatible payload.
const CursorVersion = 2

type ReadCursor = {
  readonly v: number
  /** Locator identity hash: session|message|part (stable even if the row is gone). */
  readonly l: string
  /** Best-effort producer-version hash (`time_updated`-derived). */
  readonly f: string
  readonly o: number
}

function locatorID(input: { readonly sessionID: string; readonly messageID: string; readonly partID?: string }) {
  return createHash("sha256")
    .update(["loc", input.sessionID, input.messageID, input.partID ?? ""].join("|||"))
    .digest("hex")
    .slice(0, 16)
}

function readFingerprint(input: {
  readonly sessionID: string
  readonly messageID: string
  readonly partID?: string
  readonly version: string
}) {
  return createHash("sha256")
    .update([input.sessionID, input.messageID, input.partID ?? "", input.version].join("|||"))
    .digest("hex")
    .slice(0, 16)
}

function encodeReadCursor(state: ReadCursor) {
  return Buffer.from(JSON.stringify(state), "utf8").toString("base64url")
}

function decodeReadCursor(cursor: string): ReadCursor | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Partial<ReadCursor>
    if (
      parsed.v !== CursorVersion ||
      typeof parsed.l !== "string" ||
      typeof parsed.f !== "string" ||
      typeof parsed.o !== "number" ||
      !Number.isSafeInteger(parsed.o) ||
      parsed.o < 0 ||
      parsed.o > Number.MAX_SAFE_INTEGER / 2
    ) {
      return undefined
    }
    return { v: parsed.v, l: parsed.l, f: parsed.f, o: parsed.o }
  } catch {
    return undefined
  }
}

function normalizeMaxBytes(maxBytes: number | undefined) {
  if (maxBytes === undefined || !Number.isFinite(maxBytes)) return DefaultMaxBytes
  return Math.max(MinMaxBytes, Math.min(MaxMaxBytes, Math.floor(maxBytes)))
}

type ValueProbe = {
  readonly createdAt: number
  readonly totalChars: number | null
  readonly isRef: boolean
  readonly valueID: string | null
}

function unavailable(
  ref: SourceLocator,
  reason: UnavailableReason,
): ReadSourceResult {
  return {
    ref,
    fidelity: "unavailable",
    source: "part-output",
    bytesReturned: 0,
    hasMore: false,
    reasonIfUnavailable: reason,
    truncated: false,
  }
}

/**
 * Slice `text` to at most maxBytes UTF-8 bytes without splitting a character.
 * SQLite substr/length count Unicode code points, so cursors are code-point
 * offsets; the utf16 count is only for JS string slicing.
 */
function sliceToBytes(text: string, maxBytes: number) {
  let bytes = 0
  let utf16Used = 0
  let codePointsUsed = 0
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8")
    if (bytes + size > maxBytes) {
      return { slice: text.slice(0, utf16Used), codePointsUsed, cut: true }
    }
    bytes += size
    utf16Used += char.length
    codePointsUsed += 1
  }
  return { slice: text, codePointsUsed, cut: false }
}

type SourcePlan =
  | {
      readonly kind: "inline"
      readonly createdAt: number
      readonly provenance: RecallHit["provenance"]
      /** SQL expression yielding the full source text for this locator. */
      readonly textExpr: ReturnType<typeof sql>
      readonly label: SourceLocator["source"]
      readonly partID?: string
    }
  | {
      readonly kind: "resolved"
      readonly createdAt: number
      readonly provenance: RecallHit["provenance"]
      readonly text: string
      readonly label: SourceLocator["source"]
      readonly partID?: string
    }

const v1Provenance = (role: string | null, partType: string | null, owner: string | null): RecallHit["provenance"] => {
  if (partType === "tool") return "tool"
  if (partType === "compaction") return "compaction"
  if (owner === "host") return "host-synthetic"
  if (role === "assistant") return "assistant"
  if (role === "user") return "user"
  return "other"
}

type PolicyDenial = { readonly ok: false; readonly reason: UnavailableReason }

type Policy =
  | { readonly ok: true; readonly expr?: ReturnType<typeof sql> }
  | PolicyDenial

/**
 * Field-level policy for V1 part payloads. Only authored text and tool output
 * are readable source; reasoning (model-private), tool input (may carry
 * secrets), synthetic/ignored plumbing and structural/media parts are not.
 */
function v1PartPolicy(partType: string | null, data: Record<string, unknown>): Policy {
  switch (partType) {
    case "text": {
      if (data.synthetic === true || data.ignored === true) return { ok: false, reason: "not-authorized" }
      return { ok: true, expr: sql`json_extract(p.data, '$.text')` }
    }
    case "tool":
      // Original tool OUTPUT is the recovery target. Tool input is excluded by
      // policy (secret-bearing); pruned markers are irrelevant when bytes exist.
      return { ok: true, expr: sql`json_extract(p.data, '$.state.output')` }
    case "reasoning":
      return { ok: false, reason: "not-authorized" }
    default:
      return { ok: false, reason: "non-text" }
  }
}

function v2Policy(type: string | null, data: Record<string, unknown>): Policy {
  switch (type) {
    case "user":
      return { ok: true, expr: sql`json_extract(m.data, '$.text')` }
    case "shell":
      return {
        ok: true,
        expr: sql`coalesce(json_extract(m.data, '$.command'), '') || char(10) || coalesce(json_extract(m.data, '$.output'), '')`,
      }
    case "assistant":
      return {
        ok: true,
        expr: sql`(SELECT group_concat(coalesce(json_extract(je.value, '$.text'), ''), char(10)) FROM json_each(json_extract(m.data, '$.content')) AS je WHERE json_extract(je.value, '$.type') = 'text')`,
      }
    case "synthetic":
    case "system":
      return { ok: false, reason: "not-authorized" }
    default:
      return { ok: false, reason: "non-text" }
  }
}

function planFromResolvedValue(
  label: SourceLocator["source"],
  createdAt: number,
  provenance: RecallHit["provenance"],
  value: Record<string, unknown>,
  partID?: string,
): Extract<SourcePlan, { kind: "resolved" }> | PolicyDenial {
  const partType = typeof value.type === "string" ? value.type : null
  const policy = label === "v1-part" ? v1PartPolicy(partType, value) : v2Policy(partType, value)
  if (!policy.ok) return policy
  let text = ""
  if (label === "v1-part" && partType === "text") text = typeof value.text === "string" ? value.text : ""
  else if (label === "v1-part" && partType === "tool") {
    const state = (value.state ?? {}) as { output?: unknown }
    if (typeof state.output !== "string") return { ok: false, reason: "not-stored" }
    text = state.output
  } else if (partType === "user") text = typeof value.text === "string" ? value.text : ""
  else if (partType === "shell") {
    const command = typeof value.command === "string" ? value.command : ""
    const output = typeof value.output === "string" ? value.output : ""
    text = `${command}\n${output}`
  } else if (partType === "assistant") {
    const content = Array.isArray(value.content) ? (value.content as Array<Record<string, unknown>>) : []
    text = content
      .filter((entry) => entry.type === "text" && typeof entry.text === "string")
      .map((entry) => entry.text as string)
      .join("\n")
  }
  return { kind: "resolved", createdAt, provenance, text, label, ...(partID ? { partID } : {}) }
}

/**
 * Serve pages from the producer's durable retained OUTPUT stream (the rendered
 * tool response captured before provider projection). For a capped `read` tool
 * this is the capped rendered RESPONSE, not the underlying file: pair it with
 * `witness` to judge file completeness. It is still the producer's own bytes
 * (A), which is strictly better than the model-facing projection when that
 * projection was further reduced.
 */
function retainedToolOutput(
  db: Database.Interface["db"],
  input: ReadSourceInput,
  callID: string,
  projectionChars: number | null,
  ref: SourceLocator,
  charOffset: number,
  maxBytes: number,
  fingerprint: string,
): Effect.Effect<ReadSourceResult | undefined, SessionSearch.SearchError> {
  return Effect.gen(function* () {
    const owner = {
      sessionID: input.sessionID as never,
      messageID: input.messageID as never,
      toolCallID: callID,
    }
    let text = ""
    let offset = charOffset
    let totalChars = 0
    let streamComplete = false
    // Bounded accumulation: 32K-code-point pages up to the requested byte budget.
    for (let pageCount = 0; pageCount < 4; pageCount++) {
      const page = yield* SessionToolOutput.pageFrom(db, { ...owner, offset }).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
      )
      if (!page) return undefined
      if (pageCount === 0) {
        if (!page.complete) return undefined
        if (projectionChars !== null && page.totalChars < projectionChars) return undefined
        totalChars = page.totalChars
      }
      text += page.text
      if (page.nextOffset === undefined) {
        streamComplete = true
        break
      }
      if (page.nextOffset <= offset) return undefined
      if (Buffer.byteLength(text, "utf8") >= maxBytes) break
      offset = page.nextOffset
    }
    return assemble(ref, text, { completeSource: streamComplete }, charOffset, maxBytes, fingerprint, "retained-tool-output")
  })
}

export const read = Effect.fn("SessionSourceRead.read")(function* (
  db: Database.Interface["db"],
  input: ReadSourceInput,
) {
  const sessionID = String(input.sessionID)
  const locator = locatorID({ sessionID, messageID: input.messageID, ...(input.partID ? { partID: input.partID } : {}) })
  let decodedCursor: ReadCursor | undefined
  let charOffset = 0
  if (input.cursor) {
    decodedCursor = decodeReadCursor(input.cursor)
    if (!decodedCursor) {
      return yield* new SessionSearch.SearchError({ message: "unsupported or malformed read cursor" })
    }
    if (decodedCursor.l !== locator) {
      return yield* new SessionSearch.SearchError({ message: "stale read cursor (locator changed)" })
    }
    charOffset = decodedCursor.o
  }
  if (input.maxBytes !== undefined && (!Number.isFinite(input.maxBytes) || Math.floor(input.maxBytes) < MinMaxBytes)) {
    return yield* new SessionSearch.SearchError({ message: "maxBytes must be at least 4 (one UTF-8 code point)" })
  }
  const maxBytes = normalizeMaxBytes(input.maxBytes)
  // Continuation cursors are best-effort revision checks. `time_updated` is
  // millisecond-granular and producer-owned, so an in-range rewrite within the
  // same millisecond is undetectable; that residual is documented in the
  // cursor-version tests rather than hidden behind a stronger claim.
  const continuationError = (
    fingerprint: string,
    served: ReadSourceResult,
  ): SessionSearch.SearchError | undefined => {
    if (!decodedCursor) return undefined
    if (decodedCursor.f !== fingerprint) {
      return new SessionSearch.SearchError({ message: "stale read cursor (source changed or locator moved)" })
    }
    if (served.fidelity === "original" && (served.text ?? "").length === 0 && !served.hasMore) {
      return new SessionSearch.SearchError({ message: "stale read cursor (offset is beyond the current source)" })
    }
    return undefined
  }

  // ---- V1 part / message source -----------------------------------------
  if (input.partID) {
    const row = yield* db
      .all<{
        readonly created_at: number
        readonly row_version: number | null
        readonly part_type: string | null
        readonly role: string | null
        readonly owner: string | null
        readonly is_ref: number
        readonly value_id: string | null
        readonly total_chars: number | null
        readonly synthetic: number | null
        readonly ignored: number | null
        readonly call_id: string | null
        readonly tool_name: string | null
        readonly read_offset: number | null
        readonly meta_action: string | null
        readonly meta_truncated: number | null
        readonly meta_truncated_present: number
        readonly meta_clamped: number | null
        readonly display_type: string | null
        readonly display_start: number | null
        readonly display_end: number | null
        readonly display_total: number | null
        readonly display_truncated: number | null
        readonly display_truncated_present: number
        readonly m_ltrunc: number
      }>(sql`
        SELECT
          p.time_created AS created_at,
          p.time_updated AS row_version,
          json_extract(p.data, '$.type') AS part_type,
          json_extract(m.data, '$.role') AS role,
          json_extract(m.data, '$.provenance.owner') AS owner,
          CASE WHEN json_valid(p.data) AND json_extract(p.data, '$."$cdbRef"') IS NOT NULL THEN 1 ELSE 0 END AS is_ref,
          json_extract(p.data, '$."$cdbRef"') AS value_id,
          json_extract(p.data, '$.synthetic') AS synthetic,
          json_extract(p.data, '$.ignored') AS ignored,
          json_extract(p.data, '$.callID') AS call_id,
          json_extract(p.data, '$.tool') AS tool_name,
          json_extract(p.data, '$.state.input.offset') AS read_offset,
          json_extract(p.data, '$.state.metadata.action') AS meta_action,
          json_extract(p.data, '$.state.metadata.truncated') AS meta_truncated,
          CASE WHEN json_extract(p.data, '$.state.metadata.truncated') IS NOT NULL THEN 1 ELSE 0 END AS meta_truncated_present,
          json_extract(p.data, '$.state.metadata.clamped') AS meta_clamped,
          json_extract(p.data, '$.state.metadata.display.type') AS display_type,
          json_extract(p.data, '$.state.metadata.display.lineStart') AS display_start,
          json_extract(p.data, '$.state.metadata.display.lineEnd') AS display_end,
          json_extract(p.data, '$.state.metadata.display.totalLines') AS display_total,
          json_extract(p.data, '$.state.metadata.display.truncated') AS display_truncated,
          CASE WHEN json_extract(p.data, '$.state.metadata.display.truncated') IS NOT NULL THEN 1 ELSE 0 END AS display_truncated_present,
          CASE WHEN json_extract(p.data, '$.type') = 'tool' AND json_extract(p.data, '$.tool') = 'read'
            THEN coalesce(instr(json_extract(p.data, '$.state.output'), '(line truncated to '), 0)
            ELSE 0 END AS m_ltrunc,
          CASE json_extract(p.data, '$.type')
            WHEN 'text' THEN length(json_extract(p.data, '$.text'))
            WHEN 'tool' THEN length(json_extract(p.data, '$.state.output'))
            ELSE NULL
          END AS total_chars
        FROM part p
        JOIN message m ON m.id = p.message_id
        WHERE p.session_id = ${sessionID}
          AND p.message_id = ${input.messageID}
          AND p.id = ${input.partID}
      `)
      .pipe(Effect.mapError(() => new SessionSearch.SearchError({ message: "Source read could not be executed" })))
    const probe = row[0]
    const ref: SourceLocator = {
      sessionID: input.sessionID,
      messageID: input.messageID,
      partID: input.partID,
      source: "v1-part",
      createdAt: probe?.created_at ?? 0,
      provenance: v1Provenance(probe?.role ?? null, probe?.part_type ?? null, probe?.owner ?? null),
    }
    if (!probe) return unavailable(ref, "not-stored")
    const fingerprint = readFingerprint({
      sessionID,
      messageID: input.messageID,
      partID: input.partID,
      version: `part:${probe.row_version ?? probe.created_at}`,
    })
    const witnessFor = (): ReadWitness | undefined =>
      probe.part_type !== "tool"
        ? undefined
        : classifyReadWitness({
            tool: probe.tool_name,
            action: probe.meta_action,
            truncated: probe.meta_truncated === 1,
            truncatedPresent: probe.meta_truncated_present === 1,
            clamped: probe.meta_clamped === 1,
            displayType: probe.display_type,
            lineStart: probe.display_start,
            lineEnd: probe.display_end,
            totalLines: probe.display_total,
            displayTruncated: probe.display_truncated === 1,
            displayTruncatedPresent: probe.display_truncated_present === 1,
            inputOffset: probe.read_offset,
            lineTruncationHint: probe.m_ltrunc > 0,
          })
    if (probe.is_ref === 1 && probe.value_id) {
      const refValue = yield* readRefValue(db, sessionID, probe.value_id)
      if (refValue.kind === "unavailable") return unavailable(ref, refValue.reason)
      const planned = planFromResolvedValue("v1-part", probe.created_at, ref.provenance, refValue.value, input.partID)
      if (!("kind" in planned)) return unavailable(ref, planned.reason)
      const served = yield* finishResolved(planned, ref, charOffset, maxBytes, fingerprint)
      const resolvedContinuation = continuationError(fingerprint, served)
      if (resolvedContinuation) return yield* resolvedContinuation
      if (probe.part_type !== "tool") return served
      const state = (refValue.value.state ?? {}) as { output?: unknown; input?: { offset?: unknown } }
      const resolvedWitness = classifyReadWitness(
        witnessFactsFromText({
          tool: refValue.value.tool,
          metadata: (state as { metadata?: unknown }).metadata,
          inputOffset: state.input?.offset,
          output: typeof state.output === "string" ? state.output : "",
        }),
      )
      return { ...served, witness: resolvedWitness }
    }
    const partType = probe.part_type
    const policy = v1PartPolicy(partType, {
      synthetic: probe.synthetic === 1,
      ignored: probe.ignored === 1,
    })
    if (!policy.ok) return unavailable(ref, policy.reason)
    const witness = witnessFor()
    // Retained full-stream preference: the producer's durable output stream is
    // the producer's own bytes (A) when the model-facing part projection was
    // further reduced. It is NOT a complete-file certificate: `witness` judges
    // file coverage (B), and raw filesystem bytes (C) are never certified.
    if (probe.call_id) {
      const retained = yield* retainedToolOutput(db, input, probe.call_id, probe.total_chars, ref, charOffset, maxBytes, fingerprint)
      if (retained) {
        const retainedContinuation = continuationError(fingerprint, retained)
        if (retainedContinuation) return yield* retainedContinuation
        return witness ? { ...retained, witness } : retained
      }
    }
    if (probe.total_chars === null) {
      // text/tool with NULL payload: bytes are physically absent
      return unavailable(ref, "not-stored")
    }
    const served = yield* finishInline(db, ref, sql`
        SELECT substr(json_extract(p.data, CASE json_extract(p.data, '$.type') WHEN 'text' THEN '$.text' ELSE '$.state.output' END), ${charOffset + 1}, ${maxBytes + 1}) AS chunk,
               coalesce(p.time_updated, p.time_created) AS ver
        FROM part p
        WHERE p.session_id = ${sessionID}
          AND p.message_id = ${input.messageID}
          AND p.id = ${input.partID}
      `, charOffset, maxBytes, fingerprint, `part:${probe.row_version ?? probe.created_at}`)
    const inlineContinuation = continuationError(fingerprint, served)
    if (inlineContinuation) return yield* inlineContinuation
    return witness ? { ...served, witness } : served
  }

  // message-level locator: V1 message (text parts) or current-host message
  const v1Row = yield* db
    .all<{
      readonly created_at: number
      readonly row_version: number | null
      readonly role: string | null
      readonly owner: string | null
      readonly is_ref: number
      readonly value_id: string | null
    }>(sql`
      SELECT
        m.time_created AS created_at,
        m.time_updated AS row_version,
        json_extract(m.data, '$.role') AS role,
        json_extract(m.data, '$.provenance.owner') AS owner,
        CASE WHEN json_valid(m.data) AND json_extract(m.data, '$."$cdbRef"') IS NOT NULL THEN 1 ELSE 0 END AS is_ref,
        json_extract(m.data, '$."$cdbRef"') AS value_id
      FROM message m
      WHERE m.session_id = ${sessionID}
        AND m.id = ${input.messageID}
    `)
    .pipe(Effect.mapError(() => new SessionSearch.SearchError({ message: "Source read could not be executed" })))
  const v2Row = yield* db
    .all<{
      readonly created_at: number
      readonly row_version: number | null
      readonly type: string | null
      readonly is_ref: number
      readonly value_id: string | null
    }>(sql`
      SELECT
        m.time_created AS created_at,
        m.time_updated AS row_version,
        m.type AS type,
        CASE WHEN json_valid(m.data) AND json_extract(m.data, '$."$cdbRef"') IS NOT NULL THEN 1 ELSE 0 END AS is_ref,
        json_extract(m.data, '$."$cdbRef"') AS value_id
      FROM session_message m
      WHERE m.session_id = ${sessionID}
        AND m.id = ${input.messageID}
    `)
    .pipe(Effect.mapError(() => new SessionSearch.SearchError({ message: "Source read could not be executed" })))

  const v1 = v1Row[0]
  const v2 = v2Row[0]
  if (!v1 && !v2) {
    return unavailable(
      {
        sessionID: input.sessionID,
        messageID: input.messageID,
        source: "v1-message",
        createdAt: 0,
        provenance: "other",
      },
      "not-stored",
    )
  }

  if (v1) {
    const ref: SourceLocator = {
      sessionID: input.sessionID,
      messageID: input.messageID,
      source: "v1-message",
      createdAt: v1.created_at,
      provenance: v1Provenance(v1.role, null, v1.owner),
    }
    // A V1 message read concatenates child text parts, so the parent row's
    // time_updated does not move when a part is rewritten. Bind the cursor
    // revision to the child aggregate to catch those mutations.
    const childAggregate = yield* db
      .all<{ readonly maxUpdated: number | null; readonly n: number }>(sql`
        SELECT max(time_updated) AS maxUpdated, count(*) AS n
        FROM part
        WHERE session_id = ${sessionID} AND message_id = ${input.messageID}
      `)
      .pipe(Effect.orDie)
    const fingerprint = readFingerprint({
      sessionID,
      messageID: input.messageID,
      version: `v1-message:${v1.row_version ?? v1.created_at}:${childAggregate[0]?.maxUpdated ?? 0}:${childAggregate[0]?.n ?? 0}`,
    })
    if (v1.is_ref === 1 && v1.value_id) {
      const refValue = yield* readRefValue(db, sessionID, v1.value_id)
      if (refValue.kind === "unavailable") return unavailable(ref, refValue.reason)
      // message-level refs resolve to message payloads without readable text
      return unavailable(ref, "unsupported")
    }
    // V1 message-level read concatenates readable authored text parts in id order.
    const classes = yield* db
      .all<{ readonly cls: string; readonly n: number }>(sql`
        SELECT
          CASE
            WHEN json_extract(data, '$.type') = 'text' AND coalesce(json_extract(data, '$.ignored'), 0) NOT IN (1)
              AND coalesce(json_extract(data, '$.synthetic'), 0) NOT IN (1) THEN 'readable'
            WHEN json_extract(data, '$.type') IN ('text', 'reasoning') THEN 'denied'
            ELSE 'other'
          END AS cls,
          count(*) AS n
        FROM part
        WHERE session_id = ${sessionID} AND message_id = ${input.messageID}
        GROUP BY cls
      `)
      .pipe(Effect.mapError(() => new SessionSearch.SearchError({ message: "Source read could not be executed" })))
    const counts = Object.fromEntries(classes.map((row) => [row.cls, row.n]))
    if ((counts.readable ?? 0) === 0) {
      return unavailable(ref, (counts.denied ?? 0) > 0 ? "not-authorized" : "not-stored")
    }
    const served = yield* finishInline(db, ref, sql`
        SELECT substr((SELECT group_concat(json_extract(p.data, '$.text'), char(10)) FROM (
            SELECT data FROM part
            WHERE session_id = ${sessionID}
              AND message_id = ${input.messageID}
              AND json_extract(data, '$.type') = 'text'
              AND coalesce(json_extract(data, '$.ignored'), 0) NOT IN (1)
              AND coalesce(json_extract(data, '$.synthetic'), 0) NOT IN (1)
            ORDER BY id
          ) AS p), ${charOffset + 1}, ${maxBytes + 1}) AS chunk
      `, charOffset, maxBytes, fingerprint)
    const messageContinuation = continuationError(fingerprint, served)
    if (messageContinuation) return yield* messageContinuation
    return served
  }

  // current-host message
  const ref: SourceLocator = {
    sessionID: input.sessionID,
    messageID: input.messageID,
    source: "current-message",
    createdAt: v2!.created_at,
    provenance: v2!.type === "assistant" ? "assistant" : v2!.type === "user" ? "user" : v2!.type === "shell" ? "other" : "host-synthetic",
  }
  const fingerprint = readFingerprint({
    sessionID,
    messageID: input.messageID,
    version: `v2-message:${v2!.row_version ?? v2!.created_at}`,
  })
  if (v2!.is_ref === 1 && v2!.value_id) {
    const refValue = yield* readRefValue(db, sessionID, v2!.value_id)
    if (refValue.kind === "unavailable") return unavailable(ref, refValue.reason)
    const planned = planFromResolvedValue("current-message", v2!.created_at, ref.provenance, refValue.value)
    if (!("kind" in planned)) return unavailable(ref, planned.reason)
    const served = yield* finishResolved(planned, ref, charOffset, maxBytes, fingerprint)
    const resolvedContinuation = continuationError(fingerprint, served)
    if (resolvedContinuation) return yield* resolvedContinuation
    return served
  }
  const policy = v2Policy(v2!.type, {})
  if (!policy.ok) return unavailable(ref, policy.reason)
  const served = yield* finishInline(db, ref, sql`
      SELECT substr(${policy.expr}, ${charOffset + 1}, ${maxBytes + 1}) AS chunk
      FROM session_message m
      WHERE m.session_id = ${sessionID}
        AND m.id = ${input.messageID}
    `, charOffset, maxBytes, fingerprint)
  const inlineContinuation = continuationError(fingerprint, served)
  if (inlineContinuation) return yield* inlineContinuation
  return served
})

type RefValue =
  | { readonly kind: "value"; readonly value: Record<string, unknown> }
  | { readonly kind: "unavailable"; readonly reason: UnavailableReason }

function readRefValue(
  db: Database.Interface["db"],
  aggregateID: string,
  valueID: string,
): Effect.Effect<RefValue, SessionSearch.SearchError> {
  return Effect.gen(function* () {
    const size = yield* db
      .all<{ readonly raw_len: number }>(sql`
        SELECT raw_len FROM event_value
        WHERE aggregate_id = ${aggregateID} AND value_id = ${valueID}
      `)
      .pipe(Effect.mapError(() => new SessionSearch.SearchError({ message: "Source read could not be executed" })))
    const row = size[0]
    if (!row) return { kind: "unavailable", reason: "not-stored" }
    if (row.raw_len > CdbRehydrateMaxBytes) {
      // Full-value rehydration would allocate the whole original. Fail closed
      // instead of pretending an 8 KiB slice is memory-bounded (M0 probe gate).
      return { kind: "unavailable", reason: "unsupported" }
    }
    let resolved: unknown
    try {
      resolved = yield* EventV2.resolveCdbRef(db as never, aggregateID, valueID)
    } catch {
      return { kind: "unavailable", reason: "not-stored" }
    }
    if (resolved === null || typeof resolved !== "object") {
      return { kind: "unavailable", reason: "unsupported" }
    }
    return { kind: "value", value: resolved as Record<string, unknown> }
  })
}

function finishInline(
  db: Database.Interface["db"],
  ref: SourceLocator,
  query: ReturnType<typeof sql>,
  charOffset: number,
  maxBytes: number,
  fingerprint: string,
  expectedVersion?: string,
): Effect.Effect<ReadSourceResult, SessionSearch.SearchError> {
  return Effect.gen(function* () {
    const rows = yield* db
      .all<{ readonly chunk: string | null; readonly ver?: number | null }>(query)
      .pipe(Effect.mapError(() => new SessionSearch.SearchError({ message: "Source read could not be executed" })))
    const row = rows[0]
    // Intra-call consistency: probe metadata and page bytes are separate
    // statements, so re-read the producer version in the page statement and
    // fail closed if a writer changed the row between them. Cross-call revision
    // matching stays best-effort (documented same-millisecond residual).
    if (expectedVersion !== undefined && (rows.length === 0 || `part:${row?.ver ?? 0}` !== expectedVersion)) {
      return yield* new SessionSearch.SearchError({ message: "stale read cursor (source changed during read)" })
    }
    const chunk = row?.chunk ?? ""
    const complete = Array.from(chunk).length <= maxBytes
    return assemble(ref, chunk, { completeSource: complete }, charOffset, maxBytes, fingerprint)
  })
}

function finishResolved(
  plan: Extract<SourcePlan, { kind: "resolved" }>,
  ref: SourceLocator,
  charOffset: number,
  maxBytes: number,
  fingerprint: string,
): Effect.Effect<ReadSourceResult, SessionSearch.SearchError> {
  return Effect.sync(() => {
    const chars = Array.from(plan.text)
    const total = chars.length
    const chunk = chars.slice(charOffset, charOffset + maxBytes).join("")
    return assemble(ref, chunk, { completeSource: charOffset + maxBytes >= total }, charOffset, maxBytes, fingerprint)
  })
}

function assemble(
  ref: SourceLocator,
  chunk: string,
  options: { readonly completeSource: boolean },
  charOffset: number,
  maxBytes: number,
  fingerprint: string,
  source: ReadSourceResult["source"] = "part-output",
): ReadSourceResult {
  const { slice, codePointsUsed, cut } = sliceToBytes(chunk, maxBytes)
  const end = charOffset + codePointsUsed
  const complete = options.completeSource && !cut
  if (!complete && codePointsUsed === 0) {
    throw new Error("source read made no progress; refusing to emit a looping cursor")
  }
  const hasMore = !complete
  return {
    ref,
    fidelity: "original",
    source,
    text: slice,
    bytesReturned: Buffer.byteLength(slice, "utf8"),
    hasMore,
    ...(hasMore
      ? { nextCursor: encodeReadCursor({ v: CursorVersion, l: locatorID(ref), f: fingerprint, o: end }) }
      : {}),
    truncated: hasMore,
    ...(complete && charOffset === 0
      ? { digest: createHash("sha256").update(slice, "utf8").digest("hex") }
      : {}),
  }
}
