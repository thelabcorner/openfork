import { promises as fs } from "node:fs"
import path from "node:path"
import {
  OxpAttachmentStore,
  OXP_CLOUDFLARE_PRIMARY_ATTACHMENT_ID,
  OXP_OPENAI_PRIMARY_ATTACHMENT_ID,
  isValidCloudflareHostname,
  isValidTunnelID,
  primaryOxpAttachment,
  validateOxpAttachments,
  type OxpAttachmentConfig,
  type OxpAttachmentCreate,
  type OxpAttachmentUpdate,
} from "./attachments"

export { isValidCloudflareHostname, isValidTunnelID } from "./attachments"

export type OxpLifecycle = {
  autoConnect: boolean
  launchAtLogin: boolean
  startHidden: boolean
  closeToTray: boolean
}

export type OxpDesktopConfig = {
  version: 1
  tunnelID: string
  cloudflareHostname: string
  cloudflareAutoConnect: boolean
  attachments: OxpAttachmentConfig[]
  lifecycle: OxpLifecycle
  migration: {
    localMcpConfigPath?: string
    importedAt?: number
    retiredAt?: number
  }
}

const DEFAULT_CONFIG: OxpDesktopConfig = {
  version: 1,
  tunnelID: "",
  cloudflareHostname: "",
  cloudflareAutoConnect: false,
  attachments: [],
  lifecycle: {
    autoConnect: false,
    launchAtLogin: false,
    startHidden: false,
    closeToTray: false,
  },
  migration: {},
}

function parse(raw: unknown, attachments: OxpAttachmentConfig[] = []): OxpDesktopConfig {
  const value = raw && typeof raw === "object" ? (raw as Partial<OxpDesktopConfig>) : {}
  const lifecycle: Partial<OxpLifecycle> = value.lifecycle && typeof value.lifecycle === "object" ? value.lifecycle : {}
  const tunnelID = typeof value.tunnelID === "string" ? value.tunnelID.trim() : ""
  const cloudflareHostname =
    typeof value.cloudflareHostname === "string" ? value.cloudflareHostname.trim().toLowerCase() : ""
  const migrationRaw =
    value.migration && typeof value.migration === "object"
      ? (value.migration as Partial<OxpDesktopConfig["migration"]>)
      : {}
  const localMcpConfigPath =
    typeof migrationRaw.localMcpConfigPath === "string" &&
    migrationRaw.localMcpConfigPath.length > 0 &&
    migrationRaw.localMcpConfigPath.length <= 4096 &&
    path.isAbsolute(migrationRaw.localMcpConfigPath)
      ? migrationRaw.localMcpConfigPath
      : undefined
  const importedAt =
    typeof migrationRaw.importedAt === "number" &&
    Number.isSafeInteger(migrationRaw.importedAt) &&
    migrationRaw.importedAt >= 0
      ? migrationRaw.importedAt
      : undefined
  const retiredAt =
    typeof migrationRaw.retiredAt === "number" &&
    Number.isSafeInteger(migrationRaw.retiredAt) &&
    migrationRaw.retiredAt >= 0
      ? migrationRaw.retiredAt
      : undefined
  return {
    version: 1,
    tunnelID: tunnelID && isValidTunnelID(tunnelID) ? tunnelID : "",
    cloudflareHostname: isValidCloudflareHostname(cloudflareHostname) ? cloudflareHostname : "",
    cloudflareAutoConnect: value.cloudflareAutoConnect === true,
    attachments: structuredClone(attachments),
    lifecycle: {
      autoConnect: lifecycle.autoConnect === true,
      launchAtLogin: lifecycle.launchAtLogin === true,
      startHidden: lifecycle.startHidden === true,
      closeToTray: lifecycle.closeToTray === true,
    },
    migration: {
      ...(localMcpConfigPath ? { localMcpConfigPath } : {}),
      ...(importedAt !== undefined ? { importedAt } : {}),
      ...(retiredAt !== undefined ? { retiredAt } : {}),
    },
  }
}

function legacyFields(config: OxpDesktopConfig) {
  const { attachments: _attachments, ...legacy } = config
  return legacy
}

function sameLegacy(left: OxpDesktopConfig, right: OxpDesktopConfig) {
  return JSON.stringify(legacyFields(left)) === JSON.stringify(legacyFields(right))
}

export class OxpDesktopConfigStore {
  private readonly file: string
  private readonly attachmentStore: OxpAttachmentStore
  private current: OxpDesktopConfig = structuredClone(DEFAULT_CONFIG)
  private queue: Promise<void> = Promise.resolve()
  private initialization: Promise<OxpDesktopConfig> | undefined

  constructor(userDataPath: string) {
    this.file = path.join(userDataPath, "oxp-desktop.json")
    this.attachmentStore = new OxpAttachmentStore(userDataPath)
  }

  async initialize() {
    if (this.initialization) return this.initialization
    const run = this.initializeOnce()
    this.initialization = run.catch((error) => {
      this.initialization = undefined
      throw error
    })
    return this.initialization
  }

  private async initializeOnce() {
    let legacy: OxpDesktopConfig
    let validLegacy = false
    try {
      legacy = parse(JSON.parse(await fs.readFile(this.file, "utf8")))
      validLegacy = true
    } catch {
      legacy = structuredClone(DEFAULT_CONFIG)
    }
    const attachments = await this.attachmentStore.initialize({
      tunnelID: legacy.tunnelID,
      cloudflareHostname: legacy.cloudflareHostname,
      cloudflareAutoConnect: legacy.cloudflareAutoConnect,
      lifecycle: legacy.lifecycle,
    })
    const next = this.combine(legacy, attachments)
    if (validLegacy && !sameLegacy(legacy, next)) await this.writeLegacy(next)
    this.current = next
    return this.get()
  }

  get(): OxpDesktopConfig {
    return structuredClone(this.current)
  }

  private combine(legacy: OxpDesktopConfig, attachments: OxpAttachmentConfig[]) {
    const validated = validateOxpAttachments(attachments)
    const openai = primaryOxpAttachment(validated, "openai")
    const cloudflare = primaryOxpAttachment(validated, "cloudflare")
    return parse(
      {
        ...legacy,
        tunnelID: openai?.tunnelID ?? "",
        cloudflareHostname: cloudflare?.hostname ?? "",
        cloudflareAutoConnect: cloudflare?.autoConnect ?? false,
        lifecycle: { ...legacy.lifecycle, autoConnect: openai?.autoConnect ?? false },
      },
      validated,
    )
  }

  private async writeLegacy(config: OxpDesktopConfig) {
    const payload = `${JSON.stringify(legacyFields(config), null, 2)}\n`
    const temp = `${this.file}.${process.pid}.tmp`
    await fs.mkdir(path.dirname(this.file), { recursive: true })
    await fs.writeFile(temp, payload, { encoding: "utf8", mode: 0o600 })
    await fs.rename(temp, this.file)
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation, operation)
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private async commitAttachments(
    legacy: OxpDesktopConfig,
    previous: OxpAttachmentConfig[],
    next: OxpAttachmentConfig[],
  ) {
    const combined = this.combine(legacy, next)
    const attachmentsChanged = JSON.stringify(previous) !== JSON.stringify(next)
    const legacyChanged = !sameLegacy(this.current, combined)
    if (attachmentsChanged) await this.attachmentStore.replace(next)
    try {
      if (legacyChanged) await this.writeLegacy(combined)
    } catch (error) {
      if (!attachmentsChanged) throw error
      try {
        await this.attachmentStore.replace(previous)
      } catch (compensationError) {
        throw new AggregateError([error, compensationError], "OXP_ATTACHMENT_CONFIG_COMPENSATION_FAILED")
      }
      throw error
    }
    this.current = combined
  }

  private syncLegacyToAttachments(config: OxpDesktopConfig, previous: OxpDesktopConfig) {
    if (config.tunnelID !== previous.tunnelID) {
      const openai = primaryOxpAttachment(config.attachments, "openai")
      if (openai) openai.tunnelID = config.tunnelID
      else if (config.tunnelID) {
        config.attachments.push({
          id: OXP_OPENAI_PRIMARY_ATTACHMENT_ID,
          kind: "openai",
          label: "OpenAI",
          tunnelID: config.tunnelID,
          autoConnect: config.lifecycle.autoConnect,
        })
      }
    }
    if (config.lifecycle.autoConnect !== previous.lifecycle.autoConnect) {
      const openai = primaryOxpAttachment(config.attachments, "openai")
      if (openai) openai.autoConnect = config.lifecycle.autoConnect
      else if (config.lifecycle.autoConnect) {
        config.attachments.push({
          id: OXP_OPENAI_PRIMARY_ATTACHMENT_ID,
          kind: "openai",
          label: "OpenAI",
          tunnelID: config.tunnelID,
          autoConnect: true,
        })
      }
    }
    if (
      config.cloudflareHostname !== previous.cloudflareHostname ||
      config.cloudflareAutoConnect !== previous.cloudflareAutoConnect
    ) {
      const cloudflare = primaryOxpAttachment(config.attachments, "cloudflare")
      if (cloudflare) {
        cloudflare.hostname = config.cloudflareHostname
        cloudflare.autoConnect = config.cloudflareAutoConnect
      } else if (config.cloudflareHostname || config.cloudflareAutoConnect) {
        config.attachments.push({
          id: OXP_CLOUDFLARE_PRIMARY_ATTACHMENT_ID,
          kind: "cloudflare",
          label: "Cloudflare",
          hostname: config.cloudflareHostname,
          autoConnect: config.cloudflareAutoConnect,
        })
      }
    }
  }

  async update(mutator: (draft: OxpDesktopConfig) => void) {
    return this.enqueue(async () => {
      if (!this.initialization) await this.initialize()
      const previous = this.get()
      const draft = this.get()
      mutator(draft)
      const parsed = parse(draft, validateOxpAttachments(draft.attachments))
      this.syncLegacyToAttachments(parsed, previous)
      await this.commitAttachments(parsed, previous.attachments, validateOxpAttachments(parsed.attachments))
      return this.get()
    })
  }

  private attachmentOperation<T>(operation: () => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      if (!this.initialization) await this.initialize()
      const previous = this.attachmentStore.get()
      const result = await operation()
      await this.commitAttachments(this.current, previous, this.attachmentStore.get())
      return result
    })
  }

  createAttachment(input: OxpAttachmentCreate) {
    return this.attachmentOperation(() => this.attachmentStore.create(input))
  }

  updateAttachment(id: string, patch: OxpAttachmentUpdate) {
    return this.attachmentOperation(() => this.attachmentStore.update(id, patch))
  }

  removeAttachment(id: string) {
    return this.attachmentOperation(() => this.attachmentStore.remove(id))
  }

  replaceAttachments(next: readonly OxpAttachmentConfig[]) {
    return this.attachmentOperation(() => this.attachmentStore.replace(next))
  }

  ensurePrimaryCloudflareAttachment() {
    return this.attachmentOperation(() => this.attachmentStore.ensurePrimaryCloudflare())
  }

  async setTunnelID(value: string) {
    const tunnelID = value.trim()
    if (tunnelID && !isValidTunnelID(tunnelID)) {
      throw new Error("Tunnel ID must use the tunnel_<32 lowercase hex> format.")
    }
    return this.update((draft) => {
      draft.tunnelID = tunnelID
    })
  }

  async setCloudflareHostname(value: string) {
    const hostname = value.trim().toLowerCase()
    if (hostname && !isValidCloudflareHostname(hostname)) {
      throw new Error("Enter a valid Cloudflare hostname, such as mcp.example.com.")
    }
    return this.update((draft) => {
      draft.cloudflareHostname = hostname
    })
  }

  async setCloudflareAutoConnect(value: boolean) {
    return this.update((draft) => {
      draft.cloudflareAutoConnect = value
    })
  }

  async setLifecycle(patch: Partial<OxpLifecycle>) {
    return this.update((draft) => {
      draft.lifecycle = { ...draft.lifecycle, ...patch }
    })
  }

  async applyLegacyMigration(input: {
    sourceFile: string
    tunnelID?: string
    lifecycle: OxpLifecycle
    importedAt: number
  }) {
    if (!path.isAbsolute(input.sourceFile)) throw new Error("Legacy migration source must be absolute.")
    if (input.tunnelID && !isValidTunnelID(input.tunnelID)) throw new Error("Legacy migration tunnel ID is invalid.")
    return this.update((draft) => {
      if (input.tunnelID) draft.tunnelID = input.tunnelID
      draft.lifecycle = { ...input.lifecycle }
      draft.migration = {
        localMcpConfigPath: input.sourceFile,
        importedAt: input.importedAt,
      }
    })
  }

  async markLegacyRetired(retiredAt: number) {
    if (!Number.isSafeInteger(retiredAt) || retiredAt < 0) throw new Error("Invalid legacy retirement timestamp.")
    return this.update((draft) => {
      if (!draft.migration.localMcpConfigPath || draft.migration.importedAt === undefined) {
        throw new Error("No imported localMCP configuration is available to retire.")
      }
      draft.migration.retiredAt = retiredAt
    })
  }
}
