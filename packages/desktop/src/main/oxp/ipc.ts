import { dialog, ipcMain } from "electron"
import type { IpcMainInvokeEvent } from "electron"
import type { RendererTrust } from "../browser/renderer-trust"
import { nativeT } from "../native-translations"
import type { SidecarOxpGrant, SidecarOxpModelSelection } from "../sidecar-protocol"
import type { OxpLifecycle } from "./config"
import {
  isOxpAttachmentID,
  isValidCloudflareHostname,
  isValidTunnelID,
  type OxpAttachmentSaveInput,
} from "./attachments"
import type { OxpController } from "./controller"
import { projectOxpIpcError } from "./ipc-error"

const grantKeys = new Set<keyof SidecarOxpGrant>([
  "read",
  "write",
  "process",
  "code",
  "globalUsageAnalytics",
  "git",
  "integrations",
  "browser",
  "filesReceive",
  "filesSend",
  "automation",
  "sessionSupervision",
  "requestSupervision",
  "delegation",
  "nestedDelegation",
])
const lifecycleKeys = new Set<keyof OxpLifecycle>(["autoConnect", "launchAtLogin", "startHidden", "closeToTray"])

function requireTrusted(trust: RendererTrust, event: IpcMainInvokeEvent) {
  if (!trust.isTrusted(event)) throw new Error("Untrusted OXP sender")
}

function boundedString(value: unknown, field: string, max: number) {
  if (typeof value !== "string" || value.length > max) throw new Error(`Invalid ${field}`)
  return value
}

function parseAttachmentID(value: unknown) {
  if (!isOxpAttachmentID(value)) throw new Error("Invalid OXP attachment ID")
  return value
}

function attachmentSaveInput(value: unknown): OxpAttachmentSaveInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid OXP attachment input")
  const raw: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) raw[key] = item
  const allowed = new Set(["id", "kind", "label", "autoConnect", "tunnelID", "hostname", "tunnelToken"])
  if (Object.keys(raw).some((key) => !allowed.has(key))) throw new Error("Invalid OXP attachment input")
  const id = raw.id === undefined ? undefined : parseAttachmentID(raw.id)
  if (raw.kind !== "openai" && raw.kind !== "cloudflare") throw new Error("Invalid OXP attachment kind")
  if (typeof raw.label !== "string" || typeof raw.autoConnect !== "boolean")
    throw new Error("Invalid OXP attachment input")
  const label = raw.label.trim()
  if (!label || label.length > 80 || /[\x00-\x1f\x7f-\x9f]/.test(label)) throw new Error("Invalid OXP attachment label")
  const token =
    raw.tunnelToken === undefined ? undefined : boundedString(raw.tunnelToken, "OXP attachment token", 16 * 1024).trim()
  if (raw.kind === "openai") {
    if (raw.hostname !== undefined || token !== undefined) throw new Error("Invalid OXP attachment input")
    const tunnelID =
      raw.tunnelID === undefined ? "" : boundedString(raw.tunnelID, "OXP attachment tunnel ID", 128).trim()
    if (tunnelID && !isValidTunnelID(tunnelID)) throw new Error("Invalid OXP attachment tunnel ID")
    return { ...(id ? { id } : {}), kind: "openai", label, autoConnect: raw.autoConnect, tunnelID }
  }
  if (raw.tunnelID !== undefined) throw new Error("Invalid OXP attachment input")
  const hostname =
    raw.hostname === undefined ? "" : boundedString(raw.hostname, "OXP attachment hostname", 253).trim().toLowerCase()
  if (hostname && !isValidCloudflareHostname(hostname)) throw new Error("Invalid OXP attachment hostname")
  return {
    ...(id ? { id } : {}),
    kind: "cloudflare",
    label,
    autoConnect: raw.autoConnect,
    hostname,
    ...(token !== undefined ? { tunnelToken: token } : {}),
  }
}

function grantPatch(value: unknown): Partial<SidecarOxpGrant> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid OXP grant patch")
  const result: Partial<SidecarOxpGrant> = {}
  for (const [rawKey, item] of Object.entries(value)) {
    const key = rawKey as keyof SidecarOxpGrant
    if (!grantKeys.has(key)) throw new Error(`Unknown OXP grant field: ${rawKey}`)
    if (key === "sessionSupervision") {
      if (item !== "none" && item !== "approved-roots" && item !== "all-native")
        throw new Error("Invalid session supervision policy")
      result.sessionSupervision = item
      continue
    }
    if (key === "delegation") {
      if (item !== "disabled" && item !== "spawn") throw new Error("Invalid delegation policy")
      result.delegation = item
      continue
    }
    if (typeof item !== "boolean") throw new Error(`Invalid OXP grant field: ${rawKey}`)
    Object.assign(result, { [key]: item })
  }
  return result
}

function lifecyclePatch(value: unknown): Partial<OxpLifecycle> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid OXP lifecycle patch")
  const result: Partial<OxpLifecycle> = {}
  for (const [rawKey, item] of Object.entries(value)) {
    const key = rawKey as keyof OxpLifecycle
    if (!lifecycleKeys.has(key) || typeof item !== "boolean") throw new Error(`Invalid OXP lifecycle field: ${rawKey}`)
    Object.assign(result, { [key]: item })
  }
  return result
}

function modelSelection(value: unknown): SidecarOxpModelSelection | undefined {
  if (value === undefined) return
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid OXP model selection")
  }
  const source = value as Record<string, unknown>
  const allowed = new Set(["providerID", "modelID", "accountID", "variant"])
  if (Object.keys(source).some((key) => !allowed.has(key))) {
    throw new Error("Invalid OXP model selection")
  }
  const providerID = boundedString(source.providerID, "provider ID", 256).trim()
  const modelID = boundedString(source.modelID, "model ID", 256).trim()
  if (!providerID || !modelID || /[\x00-\x1f\x7f]/.test(providerID + modelID)) {
    throw new Error("Invalid OXP model selection")
  }
  const accountID =
    source.accountID === undefined ? undefined : boundedString(source.accountID, "account ID", 256).trim()
  const variant = source.variant === undefined ? undefined : boundedString(source.variant, "variant", 256).trim()
  if (
    (accountID !== undefined && (!accountID || /[\x00-\x1f\x7f]/.test(accountID))) ||
    (variant !== undefined && (!variant || /[\x00-\x1f\x7f]/.test(variant)))
  ) {
    throw new Error("Invalid OXP model selection")
  }
  return {
    providerID,
    modelID,
    ...(accountID ? { accountID } : {}),
    ...(variant ? { variant } : {}),
  }
}

export function registerOxpIpc(controller: OxpController, trust: RendererTrust) {
  const subscriptions = new Map<number, () => void>()
  const handler = <Args extends unknown[], Result>(
    channel: string,
    fn: (event: IpcMainInvokeEvent, ...args: Args) => Result | Promise<Result>,
  ) => {
    ipcMain.handle(channel, async (event, ...args) => {
      try {
        requireTrusted(trust, event)
        return await fn(event, ...(args as Args))
      } catch (error) {
        throw projectOxpIpcError(error)
      }
    })
  }

  handler("oxp-get-state", () => controller.getState())
  handler("oxp-set-enabled", (_event, enabled: unknown) => {
    if (typeof enabled !== "boolean") throw new Error("Invalid OXP enabled state")
    return controller.setEnabled(enabled)
  })
  handler("oxp-set-grant", (_event, patch: unknown) => controller.setGrant(grantPatch(patch)))
  handler("oxp-set-worker-default-model", (_event, value: unknown) =>
    controller.setWorkerDefaultModel(modelSelection(value)),
  )
  handler("oxp-list-worker-agents", (_event, rootID: unknown) =>
    controller.listWorkerAgents(boundedString(rootID, "root ID", 128)),
  )
  handler("oxp-set-worker-default-agent", (_event, rootID: unknown, agent: unknown) => {
    const normalizedRootID = boundedString(rootID, "root ID", 128)
    if (agent === undefined) {
      return controller.setWorkerDefaultAgent(normalizedRootID)
    }
    const normalizedAgent = boundedString(agent, "worker agent", 256).trim()
    if (!normalizedAgent || /[\x00-\x1f\x7f]/.test(normalizedAgent)) {
      throw new Error("Invalid OXP worker agent")
    }
    return controller.setWorkerDefaultAgent(normalizedRootID, normalizedAgent)
  })
  handler("oxp-add-root", async (event) => {
    const result = await dialog.showOpenDialog({
      title: nativeT("desktop.oxp.dialog.chooseFolder"),
      properties: ["openDirectory"],
    })
    if (result.canceled || !result.filePaths[0]) return controller.getState()
    // The renderer never supplies this native path. The sidecar independently
    // canonicalizes it and enforces overlap/link/device-root constraints.
    return controller.addRoot(result.filePaths[0])
  })
  handler("oxp-sync-project-roots", (_event, value: unknown) => {
    if (!Array.isArray(value) || value.length > 256) throw new Error("Invalid OXP project roots")
    const paths = value.map((item) => boundedString(item, "project root", 4096))
    return controller.syncProjectRoots(paths)
  })
  handler("oxp-rename-root", (_event, rootID: unknown, alias: unknown) =>
    controller.renameRoot(boundedString(rootID, "root ID", 64), boundedString(alias, "root alias", 64)),
  )
  handler("oxp-remove-root", (_event, rootID: unknown) => controller.removeRoot(boundedString(rootID, "root ID", 64)))
  handler("oxp-reveal-root", (_event, rootID: unknown) => controller.revealRoot(boundedString(rootID, "root ID", 64)))
  handler("oxp-save-attachment", (_event, value: unknown) => controller.saveAttachment(attachmentSaveInput(value)))
  handler("oxp-clear-attachment-secret", (_event, id: unknown) =>
    controller.clearAttachmentSecret(parseAttachmentID(id)),
  )
  handler("oxp-delete-attachment", (_event, id: unknown) => controller.deleteAttachment(parseAttachmentID(id)))
  handler("oxp-connect-attachment", (_event, id: unknown) => controller.connectAttachment(parseAttachmentID(id)))
  handler("oxp-disconnect-attachment", (_event, id: unknown) => controller.disconnectAttachment(parseAttachmentID(id)))
  handler("oxp-set-tunnel-id", (_event, value: unknown) =>
    controller.setTunnelID(boundedString(value, "tunnel ID", 128)),
  )
  handler("oxp-set-cloudflare-hostname", (_event, value: unknown) =>
    controller.setCloudflareHostname(boundedString(value, "Cloudflare hostname", 253)),
  )
  handler("oxp-set-cloudflare-tunnel-token", (_event, value: unknown) =>
    controller.setCloudflareTunnelToken(boundedString(value, "Cloudflare Tunnel token", 16 * 1024)),
  )
  handler("oxp-connect-cloudflare", () => controller.connectCloudflare())
  handler("oxp-disconnect-cloudflare", () => controller.disconnectCloudflare())
  handler("oxp-set-openai-api-key", (_event, value: unknown) =>
    controller.setOpenAiApiKey(boundedString(value, "OXP OpenAI API key", 16 * 1024)),
  )
  handler("oxp-clear-openai-api-key", () => controller.clearOpenAiApiKey())
  handler("oxp-reset-unreadable-credential-store", () => controller.resetUnreadableCredentialStore())
  handler("oxp-set-lifecycle", (_event, patch: unknown) => controller.setLifecycle(lifecyclePatch(patch)))
  handler("oxp-import-localmcp", async () => {
    const result = await dialog.showOpenDialog({
      title: nativeT("desktop.dialog.chooseFile"),
      properties: ["openFile"],
      filters: [{ name: "JSON", extensions: ["json"] }],
    })
    if (result.canceled || !result.filePaths[0]) return controller.getState()
    return controller.importLocalMcpConfig(result.filePaths[0])
  })
  handler("oxp-auto-import-localmcp", () => controller.autoImportLocalMcpConfig())
  handler("oxp-retire-localmcp", () => controller.retireLocalMcpConnector())
  handler("oxp-connect", () => controller.connect())
  handler("oxp-disconnect", () => controller.disconnect())
  handler("oxp-export-diagnostics", () => controller.exportDiagnostics())
  handler("oxp-subscribe", (event) => {
    const id = event.sender.id
    subscriptions.get(id)?.()
    const unsubscribe = controller.subscribe((state) => {
      if (event.sender.isDestroyed()) return
      event.sender.send("oxp-state", state)
    })
    subscriptions.set(id, unsubscribe)
    event.sender.once("destroyed", () => {
      subscriptions.get(id)?.()
      subscriptions.delete(id)
    })
    return true
  })
  handler("oxp-unsubscribe", (event) => {
    subscriptions.get(event.sender.id)?.()
    subscriptions.delete(event.sender.id)
  })

  return () => {
    for (const unsubscribe of subscriptions.values()) unsubscribe()
    subscriptions.clear()
  }
}
