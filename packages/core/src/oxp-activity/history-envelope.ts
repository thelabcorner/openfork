export * as OxpHistoryEnvelope from "./history-envelope"

import { createHash } from "node:crypto"
import { Schema } from "effect"
import { Event } from "@opencode-ai/schema/event"
import { OxpActivity } from "@opencode-ai/schema/oxp-activity"
import type { OxpActivitySchema } from "./schema"

const CANONICAL_VERSION = 1
const ENVELOPE_PREFIX = "openfork:oxp-history-envelope:v1\0"
const PAYLOAD_PREFIX = "openfork:oxp-history-payload:v1\0"
export const MAX_CANONICAL_BYTES = 1024 * 1024
const MAX_DEPTH = 32
const MAX_NODES = 200_000

export type ErrorCode =
  | "INVALID_EVENT_ID"
  | "NON_DURABLE"
  | "WRONG_EVENT_TYPE"
  | "INVALID_DATA"
  | "NON_JSON"
  | "DEPTH_EXCEEDED"
  | "NODE_LIMIT"
  | "PAYLOAD_TOO_LARGE"
  | "DIGEST_MISMATCH"
  | "VERSION_MISMATCH"

export class HistoryEnvelopeError extends Error {
  readonly _tag = "OXP_HISTORY_ENVELOPE_ERROR"
  constructor(readonly code: ErrorCode) {
    super(`OXP history envelope rejected: ${code}`)
  }
}

export interface AdmitInput {
  readonly activityID: OxpActivitySchema.ActivityID
  readonly invocationID: OxpActivitySchema.InvocationID
  readonly hostRunID: string
  readonly observedEpoch?: number
  readonly plane: OxpActivitySchema.Plane
  readonly tool: string
  readonly action?: string
  readonly rootID?: string
  readonly rootAlias?: string
  readonly request?: Readonly<Record<string, unknown>>
  readonly turnKind: "attributed" | "unattributed"
  readonly startedAt?: number
  readonly truncated?: boolean
  readonly redacted?: boolean
  readonly mediaOmitted?: number | boolean
}

export interface SettleInput {
  readonly activityID: OxpActivitySchema.ActivityID
  readonly invocationID: OxpActivitySchema.InvocationID
  readonly status: Exclude<OxpActivitySchema.Status, "running">
  readonly errorCode?: string
  readonly mutationAttempted?: boolean
  readonly mutationCommitted?: boolean
  readonly outcome?: Readonly<Record<string, unknown>>
  readonly truncated?: boolean
  readonly redacted?: boolean
  readonly mediaOmitted?: number | boolean
  readonly payloadState?: "inline" | "unavailable"
  readonly completedAt?: number
}

export interface EnvelopeInput<T> {
  readonly eventID: string
  readonly data: T
}

export interface CanonicalEnvelope<T> {
  readonly canonicalVersion: typeof CANONICAL_VERSION
  readonly eventID: string
  readonly eventType: string
  readonly eventVersion: number
  readonly data: T
  readonly canonicalBytes: Uint8Array
  readonly canonicalText: string
  readonly digest: string
  readonly payloadDigest: string
  readonly bytes: number
}

function fail(code: ErrorCode): never {
  throw new HistoryEnvelopeError(code)
}

function hasLoneSurrogate(value: string) {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      index++
    } else if (code >= 0xdc00 && code <= 0xdfff) return true
  }
  return false
}

function canonicalize(value: unknown, depth: number, seen: WeakSet<object>, counter: { nodes: number }): unknown {
  if (++counter.nodes > MAX_NODES) fail("NODE_LIMIT")
  if (depth > MAX_DEPTH) fail("DEPTH_EXCEEDED")
  if (value === null || typeof value === "boolean") return value
  if (typeof value === "string") {
    if (hasLoneSurrogate(value)) fail("NON_JSON")
    return value
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0)) fail("NON_JSON")
    return value
  }
  if (typeof value !== "object") fail("NON_JSON")
  if (Array.isArray(value)) {
    if (seen.has(value)) fail("NON_JSON")
    seen.add(value)
    const keys = Object.keys(value)
    if (keys.length !== value.length || keys.some((key, index) => key !== String(index))) fail("NON_JSON")
    const result = value.map((entry) => canonicalize(entry, depth + 1, seen, counter))
    seen.delete(value)
    return result
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) fail("NON_JSON")
  if (seen.has(value)) fail("NON_JSON")
  seen.add(value)
  // A null prototype preserves JSON keys such as "__proto__" instead of
  // invoking Object.prototype's setter and silently dropping hashed fields.
  const result: Record<string, unknown> = Object.create(null)
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    if (hasLoneSurrogate(key)) fail("NON_JSON")
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor || !("value" in descriptor)) fail("NON_JSON")
    if (descriptor.value === undefined) fail("NON_JSON")
    result[key] = canonicalize(descriptor.value, depth + 1, seen, counter)
  }
  seen.delete(value)
  return result
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value, 0, new WeakSet(), { nodes: 0 }))
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const entry of Object.values(value)) deepFreeze(entry)
  }
  return value
}

function cloneWithoutGetters<T>(value: T): T {
  return deepFreeze(JSON.parse(canonicalJson(value)) as T)
}

function validateEventID(eventID: string): string {
  try {
    return Schema.decodeUnknownSync(Event.ID)(eventID)
  } catch {
    return fail("INVALID_EVENT_ID")
  }
}

function encodeDefinition(definition: unknown, data: unknown): unknown {
  const durable = (definition as { durable?: { version?: number } }).durable
  if (!durable || typeof durable.version !== "number") fail("NON_DURABLE")
  try {
    return Schema.encodeUnknownSync((definition as unknown as { data: Schema.Encoder<unknown, never> }).data)(data)
  } catch {
    return fail("INVALID_DATA")
  }
}

export function buildEnvelope<T>(
  definition: { readonly type: string; readonly durable?: { readonly version: number }; readonly data: Schema.Top },
  input: EnvelopeInput<T>,
): CanonicalEnvelope<T> {
  if (!definition.durable) fail("NON_DURABLE")
  if (definition.type !== OxpActivity.HistoryEvent.InvocationAdmitted.type &&
      definition.type !== OxpActivity.HistoryEvent.InvocationSettled.type) {
    fail("WRONG_EVENT_TYPE")
  }
  const eventID = validateEventID(input.eventID)
  const encoded = encodeDefinition(definition, input.data)
  const envelope = {
    canonicalVersion: CANONICAL_VERSION,
    eventID,
    eventType: definition.type,
    eventVersion: definition.durable.version,
    data: encoded,
  }
  const envelopeJson = canonicalJson(envelope)
  const canonicalText = ENVELOPE_PREFIX + envelopeJson
  const canonicalBytes = new TextEncoder().encode(canonicalText)
  if (canonicalBytes.byteLength > MAX_CANONICAL_BYTES) fail("PAYLOAD_TOO_LARGE")
  const payloadJson = canonicalJson({
    canonicalVersion: CANONICAL_VERSION,
    eventType: definition.type,
    eventVersion: definition.durable.version,
    data: encoded,
  })
  return {
    canonicalVersion: CANONICAL_VERSION,
    eventID,
    eventType: definition.type,
    eventVersion: definition.durable.version,
    data: deepFreeze(structuredClone(input.data)),
    canonicalBytes,
    canonicalText,
    digest: createHash("sha256").update(canonicalBytes).digest("hex"),
    payloadDigest: createHash("sha256").update(PAYLOAD_PREFIX + payloadJson).digest("hex"),
    bytes: canonicalBytes.byteLength,
  }
}

export function verifyEnvelope<T>(envelope: CanonicalEnvelope<T>): true {
  const definition =
    envelope.eventType === OxpActivity.HistoryEvent.InvocationAdmitted.type
      ? OxpActivity.HistoryEvent.InvocationAdmitted
      : envelope.eventType === OxpActivity.HistoryEvent.InvocationSettled.type
        ? OxpActivity.HistoryEvent.InvocationSettled
        : fail("WRONG_EVENT_TYPE")
  if (definition.durable?.version !== envelope.eventVersion) fail("VERSION_MISMATCH")
  if (createHash("sha256").update(envelope.canonicalBytes).digest("hex") !== envelope.digest) {
    fail("DIGEST_MISMATCH")
  }
  if (envelope.canonicalBytes.byteLength !== envelope.bytes) fail("DIGEST_MISMATCH")
  if (!envelope.canonicalText.startsWith(ENVELOPE_PREFIX)) fail("DIGEST_MISMATCH")
  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(envelope.canonicalBytes)
  if (decoded !== envelope.canonicalText) fail("DIGEST_MISMATCH")
  const rebuilt = buildEnvelope(definition, { eventID: envelope.eventID, data: envelope.data })
  if (rebuilt.digest !== envelope.digest || rebuilt.payloadDigest !== envelope.payloadDigest) {
    fail("DIGEST_MISMATCH")
  }
  if (rebuilt.canonicalText !== envelope.canonicalText || rebuilt.canonicalBytes.byteLength !== envelope.canonicalBytes.byteLength) {
    fail("DIGEST_MISMATCH")
  }
  for (let index = 0; index < rebuilt.canonicalBytes.byteLength; index++) {
    if (rebuilt.canonicalBytes[index] !== envelope.canonicalBytes[index]) fail("DIGEST_MISMATCH")
  }
  return true
}

export interface BuildAdmittedInput extends AdmitInput {
  readonly eventID: string
  readonly startedAt: number
}

/**
 * Pure default-producer data for the normal EventV2 history publish path.
 *
 * This deliberately performs no canonicalization, hashing, deep clone, or
 * payload cap. Jumbo sanitized transcripts (16MiB+) must keep publishing with
 * exactly the historical object shape, and the caller's request/outcome
 * references are preserved so the writer permit never holds a duplicate copy.
 * Use buildAdmittedSnapshot (or the deprecated buildAdmitted alias) only for
 * bounded outbox snapshots. */
export function admittedData(input: AdmitInput, startedAt: number) {
  return {
    activityID: input.activityID,
    invocationID: input.invocationID,
    hostRunID: input.hostRunID,
    ...(input.observedEpoch === undefined ? {} : { observedEpoch: input.observedEpoch }),
    plane: input.plane,
    tool: input.tool,
    ...(input.action === undefined ? {} : { action: input.action }),
    ...(input.rootID === undefined ? {} : { rootID: input.rootID }),
    ...(input.rootAlias === undefined ? {} : { rootAlias: input.rootAlias }),
    ...(input.request === undefined ? {} : { request: input.request }),
    requestProvenance: "original",
    requestPayloadState: "inline",
    ...(input.truncated === undefined ? {} : { truncated: input.truncated }),
    ...(input.redacted === undefined ? {} : { redacted: input.redacted }),
    ...(input.mediaOmitted === undefined ? {} : { mediaOmitted: Boolean(input.mediaOmitted) }),
    startedAt,
    turnKind: input.turnKind,
  }
}

/**
 * Bounded outbox-only immutable snapshot. NOT the normal publisher.
 * Canonicalizes, digests, clones/freezes, and enforces MAX_CANONICAL_BYTES.
 */
export function buildAdmittedSnapshot(input: AdmitInput, options: { readonly eventID: string; readonly startedAt: number }) {
  if (!Number.isFinite(options.startedAt)) fail("INVALID_DATA")
  return buildEnvelope(OxpActivity.HistoryEvent.InvocationAdmitted, {
    eventID: options.eventID,
    data: admittedData(input, options.startedAt),
  })
}

/** @deprecated Use buildAdmittedSnapshot; this alias exists only for S0/S1 compatibility. */
export const buildAdmitted = buildAdmittedSnapshot

export interface BuildSettledInput extends SettleInput {
  readonly eventID: string
  readonly completedAt: number
}

/** Pure default-producer settled data; no canonicalization, hash, clone, or cap. */
export function settledData(input: SettleInput, completedAt: number) {
  return {
    activityID: input.activityID,
    invocationID: input.invocationID,
    status: input.status,
    ...(input.errorCode === undefined ? {} : { errorCode: input.errorCode }),
    ...(input.mutationAttempted === undefined ? {} : { mutationAttempted: input.mutationAttempted }),
    ...(input.mutationCommitted === undefined ? {} : { mutationCommitted: input.mutationCommitted }),
    ...(input.outcome === undefined ? {} : { outcome: input.outcome }),
    outcomeProvenance: "original",
    outcomePayloadState: input.payloadState ?? "inline",
    ...(input.truncated === undefined ? {} : { truncated: input.truncated }),
    ...(input.redacted === undefined ? {} : { redacted: input.redacted }),
    ...(input.mediaOmitted === undefined ? {} : { mediaOmitted: Boolean(input.mediaOmitted) }),
    completedAt,
  }
}

/**
 * Bounded outbox-only immutable snapshot. NOT the normal publisher.
 * Canonicalizes, digests, clones/freezes, and enforces MAX_CANONICAL_BYTES.
 */
export function buildSettledSnapshot(input: SettleInput, options: { readonly eventID: string; readonly completedAt: number }) {
  if (!Number.isFinite(options.completedAt)) fail("INVALID_DATA")
  return buildEnvelope(OxpActivity.HistoryEvent.InvocationSettled, {
    eventID: options.eventID,
    data: settledData(input, options.completedAt),
  })
}

/** @deprecated Use buildSettledSnapshot; this alias exists only for S0/S1 compatibility. */
export const buildSettled = buildSettledSnapshot
