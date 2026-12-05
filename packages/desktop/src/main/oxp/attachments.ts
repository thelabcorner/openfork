import { randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import path from "node:path"

export const OXP_ATTACHMENTS_FILE_NAME = "oxp-attachments.json"
export const OXP_ATTACHMENTS_VERSION = 1
export const OXP_MAX_ATTACHMENTS = 32
export const OXP_OPENAI_PRIMARY_ATTACHMENT_ID = "openai-primary"
export const OXP_CLOUDFLARE_PRIMARY_ATTACHMENT_ID = "cloudflare-primary"

export type OxpConnectionState = "disconnected" | "starting" | "connected" | "offline" | "auth-failed" | "unavailable"

export type OxpOpenAIAttachmentConfig = {
  id: string
  kind: "openai"
  label: string
  tunnelID: string
  autoConnect: boolean
}

export type OxpCloudflareAttachmentConfig = {
  id: string
  kind: "cloudflare"
  label: string
  hostname: string
  autoConnect: boolean
}

export type OxpAttachmentConfig = OxpOpenAIAttachmentConfig | OxpCloudflareAttachmentConfig

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

export type OxpAttachmentCreate = DistributiveOmit<OxpAttachmentConfig, "id">

export type OxpAttachmentUpdate =
  | Partial<Omit<OxpOpenAIAttachmentConfig, "id" | "kind">>
  | Partial<Omit<OxpCloudflareAttachmentConfig, "id" | "kind">>

export type OxpAttachmentSaveInput = {
  id?: string
  kind: "openai" | "cloudflare"
  label: string
  autoConnect: boolean
  tunnelID?: string
  hostname?: string
  tunnelToken?: string
}

export type OxpOpenAIAttachmentView = OxpOpenAIAttachmentConfig & {
  state: OxpConnectionState
  credentialPresent: boolean
  lastHandshakeAt?: number
  detail?: string
}

export type OxpCloudflareAttachmentView = OxpCloudflareAttachmentConfig & {
  state: OxpConnectionState
  credentialPresent: boolean
  publicUrl?: string
  detail?: string
}

export type OxpAttachmentView = OxpOpenAIAttachmentView | OxpCloudflareAttachmentView

export type OxpAttachmentSeed = {
  tunnelID?: string
  cloudflareHostname?: string
  cloudflareAutoConnect?: boolean
  lifecycle?: { autoConnect?: boolean }
}

export type OxpAttachmentFile = {
  version: typeof OXP_ATTACHMENTS_VERSION
  attachments: OxpAttachmentConfig[]
}

export class OxpAttachmentValidationError extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = "OxpAttachmentValidationError"
  }
}

const ATTACHMENT_ID =
  /^(openai|cloudflare)-(primary|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/
const CONTROL_CHARACTER = /[\x00-\x1f\x7f-\x9f]/
// Secure MCP Tunnel v0.0.17+ accepts the original opaque ID and the
// four-character namespaced alias. A namespace does not grant authorization.
const TUNNEL_ID = /^tunnel_(?:[a-z0-9]{4}_)?[a-z0-9]{32}$/
const CLOUDFLARE_HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
const MAX_FILE_BYTES = 256 * 1024

export function isValidTunnelID(value: string) {
  return TUNNEL_ID.test(value)
}

export function isValidCloudflareHostname(value: string) {
  return CLOUDFLARE_HOSTNAME.test(value)
}

function fail(code: string): never {
  throw new OxpAttachmentValidationError(code)
}

function object(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("OXP_ATTACHMENT_INVALID")
  return value as Record<string, unknown>
}

function label(value: unknown) {
  if (typeof value !== "string") fail("OXP_ATTACHMENT_INVALID")
  const next = value.trim()
  if (!next || next.length > 80 || CONTROL_CHARACTER.test(next)) fail("OXP_ATTACHMENT_INVALID")
  return next
}

function transportString(value: unknown, maximum: number) {
  if (typeof value !== "string") fail("OXP_ATTACHMENT_INVALID")
  const next = value.trim()
  if (next.length > maximum || CONTROL_CHARACTER.test(next)) fail("OXP_ATTACHMENT_INVALID")
  return next
}

export function isOxpAttachmentID(value: unknown): value is string {
  return typeof value === "string" && ATTACHMENT_ID.test(value)
}

export function parseOxpAttachmentConfig(value: unknown): OxpAttachmentConfig {
  const raw = object(value)
  if (!isOxpAttachmentID(raw.id)) fail("OXP_ATTACHMENT_INVALID")
  const normalizedLabel = label(raw.label)
  if (typeof raw.autoConnect !== "boolean") fail("OXP_ATTACHMENT_INVALID")
  if (raw.kind === "openai") {
    if (!raw.id.startsWith("openai-")) fail("OXP_ATTACHMENT_KIND_MISMATCH")
    const tunnelID = transportString(raw.tunnelID, 128)
    if (tunnelID && !isValidTunnelID(tunnelID)) fail("OXP_ATTACHMENT_TUNNEL_ID_INVALID")
    return { id: raw.id, kind: "openai", label: normalizedLabel, tunnelID, autoConnect: raw.autoConnect }
  }
  if (raw.kind === "cloudflare") {
    if (!raw.id.startsWith("cloudflare-")) fail("OXP_ATTACHMENT_KIND_MISMATCH")
    const hostname = transportString(raw.hostname, 253).toLowerCase()
    if (hostname && !isValidCloudflareHostname(hostname)) fail("OXP_ATTACHMENT_HOSTNAME_INVALID")
    return { id: raw.id, kind: "cloudflare", label: normalizedLabel, hostname, autoConnect: raw.autoConnect }
  }
  return fail("OXP_ATTACHMENT_KIND_INVALID")
}

export function validateOxpAttachments(value: unknown): OxpAttachmentConfig[] {
  if (!Array.isArray(value) || value.length > OXP_MAX_ATTACHMENTS) fail("OXP_ATTACHMENTS_LIMIT")
  const attachments = value.map(parseOxpAttachmentConfig)
  const ids = new Set<string>()
  const tunnelIDs = new Set<string>()
  const hostnames = new Set<string>()
  for (const attachment of attachments) {
    if (ids.has(attachment.id)) fail("OXP_ATTACHMENT_DUPLICATE_ID")
    ids.add(attachment.id)
    if (attachment.kind === "openai" && attachment.tunnelID) {
      if (tunnelIDs.has(attachment.tunnelID)) fail("OXP_ATTACHMENT_DUPLICATE_TUNNEL_ID")
      tunnelIDs.add(attachment.tunnelID)
    }
    if (attachment.kind === "cloudflare" && attachment.hostname) {
      if (hostnames.has(attachment.hostname)) fail("OXP_ATTACHMENT_DUPLICATE_HOSTNAME")
      hostnames.add(attachment.hostname)
    }
  }
  return attachments
}

export function parseOxpAttachmentFile(value: unknown): OxpAttachmentFile {
  const raw = object(value)
  if (raw.version !== OXP_ATTACHMENTS_VERSION) fail("OXP_ATTACHMENTS_VERSION_UNSUPPORTED")
  return { version: OXP_ATTACHMENTS_VERSION, attachments: validateOxpAttachments(raw.attachments) }
}

export function oxpAttachmentsFromSeed(seed: OxpAttachmentSeed = {}): OxpAttachmentConfig[] {
  const attachments: OxpAttachmentCreate[] = []
  if (seed.tunnelID || seed.lifecycle?.autoConnect === true) {
    attachments.push({
      kind: "openai",
      label: "OpenAI",
      tunnelID: seed.tunnelID ?? "",
      autoConnect: seed.lifecycle?.autoConnect === true,
    })
  }
  if (seed.cloudflareHostname || seed.cloudflareAutoConnect === true) {
    attachments.push({
      kind: "cloudflare",
      label: "Cloudflare",
      hostname: seed.cloudflareHostname ?? "",
      autoConnect: seed.cloudflareAutoConnect === true,
    })
  }
  return validateOxpAttachments(
    attachments.map((attachment) => ({
      ...attachment,
      id: attachment.kind === "openai" ? OXP_OPENAI_PRIMARY_ATTACHMENT_ID : OXP_CLOUDFLARE_PRIMARY_ATTACHMENT_ID,
    })),
  )
}

export function primaryOxpAttachment(
  attachments: readonly OxpAttachmentConfig[],
  kind: "openai",
): OxpOpenAIAttachmentConfig | undefined
export function primaryOxpAttachment(
  attachments: readonly OxpAttachmentConfig[],
  kind: "cloudflare",
): OxpCloudflareAttachmentConfig | undefined
export function primaryOxpAttachment(
  attachments: readonly OxpAttachmentConfig[],
  kind: "openai" | "cloudflare",
): OxpAttachmentConfig | undefined {
  const primaryID = kind === "openai" ? OXP_OPENAI_PRIMARY_ATTACHMENT_ID : OXP_CLOUDFLARE_PRIMARY_ATTACHMENT_ID
  return (
    attachments.find((attachment) => attachment.id === primaryID && attachment.kind === kind) ??
    attachments.find((attachment) => attachment.kind === kind)
  )
}

function createdConfig(input: OxpAttachmentCreate, id: string): OxpAttachmentConfig {
  return parseOxpAttachmentConfig({ ...input, id })
}

export class OxpAttachmentStore {
  private readonly file: string
  private current: OxpAttachmentConfig[] = []
  private queue: Promise<void> = Promise.resolve()
  private initialization: Promise<OxpAttachmentConfig[]> | undefined

  constructor(userDataPath: string) {
    this.file = path.join(userDataPath, OXP_ATTACHMENTS_FILE_NAME)
  }

  async initialize(seed?: OxpAttachmentSeed): Promise<OxpAttachmentConfig[]> {
    if (this.initialization) return this.initialization
    const run = this.load(seed)
    this.initialization = run.catch((error) => {
      this.initialization = undefined
      throw error
    })
    return this.initialization
  }

  private async load(seed?: OxpAttachmentSeed) {
    let source: string
    try {
      const bytes = await fs.readFile(this.file)
      if (bytes.byteLength > MAX_FILE_BYTES) fail("OXP_ATTACHMENTS_FILE_TOO_LARGE")
      source = bytes.toString("utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      this.current = oxpAttachmentsFromSeed(seed)
      await this.persist(this.current)
      return this.get()
    }
    this.current = parseOxpAttachmentFile(JSON.parse(source)).attachments
    return this.get()
  }

  get(): OxpAttachmentConfig[] {
    return structuredClone(this.current)
  }

  private async persist(attachments: OxpAttachmentConfig[]) {
    const payload: OxpAttachmentFile = { version: OXP_ATTACHMENTS_VERSION, attachments }
    const temp = `${this.file}.${process.pid}.tmp`
    await fs.mkdir(path.dirname(this.file), { recursive: true })
    await fs.writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
    await fs.rename(temp, this.file)
  }

  private mutate<T>(mutator: (draft: OxpAttachmentConfig[]) => T): Promise<T> {
    const run = this.queue.then(async () => {
      if (!this.initialization) await this.initialize()
      const draft = this.get()
      const result = mutator(draft)
      const next = validateOxpAttachments(draft)
      await this.persist(next)
      this.current = next
      return result
    })
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  create(input: OxpAttachmentCreate): Promise<OxpAttachmentConfig> {
    return this.mutate((draft) => {
      if (draft.length >= OXP_MAX_ATTACHMENTS) fail("OXP_ATTACHMENTS_LIMIT")
      const attachment = createdConfig(input, `${input.kind}-${randomUUID()}`)
      draft.push(attachment)
      return attachment
    })
  }

  update(id: string, patch: OxpAttachmentUpdate): Promise<OxpAttachmentConfig> {
    return this.mutate((draft) => {
      const index = draft.findIndex((attachment) => attachment.id === id)
      if (index < 0) fail("OXP_ATTACHMENT_NOT_FOUND")
      const current = draft[index]!
      const next = parseOxpAttachmentConfig({ ...current, ...patch, id: current.id, kind: current.kind })
      draft[index] = next
      return next
    })
  }

  remove(id: string): Promise<OxpAttachmentConfig> {
    return this.mutate((draft) => {
      const index = draft.findIndex((attachment) => attachment.id === id)
      if (index < 0) fail("OXP_ATTACHMENT_NOT_FOUND")
      const removed = draft[index]!
      draft.splice(index, 1)
      return removed
    })
  }

  replace(next: readonly OxpAttachmentConfig[]): Promise<OxpAttachmentConfig[]> {
    return this.mutate((draft) => {
      draft.splice(0, draft.length, ...structuredClone(next))
      return draft
    })
  }

  ensurePrimaryCloudflare(): Promise<OxpCloudflareAttachmentConfig> {
    return this.mutate((draft) => {
      const primary = draft.find(
        (attachment): attachment is OxpCloudflareAttachmentConfig =>
          attachment.id === OXP_CLOUDFLARE_PRIMARY_ATTACHMENT_ID && attachment.kind === "cloudflare",
      )
      if (primary) return primary
      const existing = draft.find(
        (attachment): attachment is OxpCloudflareAttachmentConfig => attachment.kind === "cloudflare",
      )
      if (existing) return existing
      if (draft.length >= OXP_MAX_ATTACHMENTS) fail("OXP_ATTACHMENTS_LIMIT")
      const attachment: OxpCloudflareAttachmentConfig = {
        id: OXP_CLOUDFLARE_PRIMARY_ATTACHMENT_ID,
        kind: "cloudflare",
        label: "Cloudflare",
        hostname: "",
        autoConnect: false,
      }
      draft.push(attachment)
      return attachment
    })
  }
}
