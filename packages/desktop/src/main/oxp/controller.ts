import { promises as fs } from "node:fs"
import path from "node:path"
import { app, shell } from "electron"
import { write as writeLog } from "../logging"
import type { OxpSidecarClient } from "../server"
import type { SidecarOxpGrant, SidecarOxpState } from "../sidecar-protocol"
import {
  OXP_CLOUDFLARE_PRIMARY_ATTACHMENT_ID,
  OXP_OPENAI_PRIMARY_ATTACHMENT_ID,
  OxpAttachmentValidationError,
  primaryOxpAttachment,
  type OxpAttachmentConfig,
  type OxpAttachmentCreate,
  type OxpAttachmentSaveInput,
  type OxpCloudflareAttachmentView,
  type OxpOpenAIAttachmentView,
} from "./attachments"
import { OxpDesktopConfigStore, type OxpLifecycle, isValidTunnelID } from "./config"
import {
  EMPTY_GRANT,
  EMPTY_METRICS,
  type OxpAttachmentView,
  type OxpDesktopState,
  type OxpStateListener,
} from "./contracts"
import { OxpCredentials, type SecureStorageStatus } from "./credentials"
import { OxpEndpointGenerationTracker } from "./generation"
import { projectOxpIpcError } from "./ipc-error"
import { OxpLifecycleOwner } from "./lifecycle"
import { findLocalMcpMigrationFile, readLocalMcpMigration, retireLocalMcpConfig } from "./migration"
import { normalizeProjectRootsForHost } from "./project-roots"
import { startOpenAiTunnel, type OxpTunnelReport, type TunnelHandle } from "./tunnel"
import { startCloudflareTunnel } from "./cloudflare-tunnel"
import { startOxpCloudflareRelay, type OxpCloudflareRelay, type OxpCloudflareRoute } from "./cloudflare-relay"

const DEFAULT_CONNECTOR = Object.freeze({ id: "unavailable", label: "OpenFork OXP" })

function normalizeGrantPatch(current: SidecarOxpGrant, patch: Partial<SidecarOxpGrant>) {
  const next = { ...current, ...patch }
  if (next.sessionSupervision === "none") next.requestSupervision = false
  if (next.delegation === "disabled") next.nestedDelegation = false
  return next
}

function activeTunnel(state: OxpTunnelReport["state"]) {
  return state === "starting" || state === "connected" || state === "offline"
}

export type OxpAttachmentRuntime = {
  startOpenAiTunnel: typeof startOpenAiTunnel
  startCloudflareTunnel: typeof startCloudflareTunnel
  startOxpCloudflareRelay: typeof startOxpCloudflareRelay
}

const DEFAULT_ATTACHMENT_RUNTIME: OxpAttachmentRuntime = {
  startOpenAiTunnel,
  startCloudflareTunnel,
  startOxpCloudflareRelay,
}

function sameProjection(a: OxpDesktopState | undefined, b: OxpDesktopState) {
  if (!a) return false
  const { stateRevision: _aRevision, ...left } = a
  const { stateRevision: _bRevision, ...right } = b
  return JSON.stringify(left) === JSON.stringify(right)
}

export class OxpController {
  private readonly config: OxpDesktopConfigStore
  private readonly credentials: OxpCredentials
  private readonly lifecycle = new OxpLifecycleOwner()
  private readonly listeners = new Set<OxpStateListener>()
  private initialized: Promise<void> | undefined
  private secureStorage: SecureStorageStatus = { available: false, detail: "Secure storage has not been checked yet." }
  private sidecar: OxpSidecarClient | undefined
  private sidecarState: SidecarOxpState | undefined
  private sidecarSubscription: (() => void) | undefined
  private sidecarClosedSubscription: (() => void) | undefined
  private sidecarEpoch = 0
  private readonly endpointGeneration = new OxpEndpointGenerationTracker()
  private readonly openAiTunnels = new Map<string, TunnelHandle>()
  private readonly openAiReports = new Map<string, OxpTunnelReport>()
  private readonly openAiGenerations = new Map<string, number>()
  private readonly cloudflareTunnels = new Map<string, TunnelHandle>()
  private readonly cloudflareReports = new Map<string, OxpTunnelReport>()
  private readonly cloudflareGenerations = new Map<string, number>()
  private readonly cloudflareRoutes = new Map<string, OxpCloudflareRoute>()
  private readonly blockedOpenAi = new Set<string>()
  private readonly blockedCloudflare = new Set<string>()
  private readonly scheduledConnections = new Set<string>()
  private cloudflareRelay: OxpCloudflareRelay | undefined
  private connectionGeneration = 0
  private operation: Promise<void> = Promise.resolve()
  private projectionGeneration = 0
  private lastProjection: OxpDesktopState | undefined
  /** Latest renderer-owned local project catalog. Replayed when the sidecar attaches. */
  private desiredProjectRoots: string[] | undefined
  private shuttingDown = false
  private shutdownInFlight: Promise<void> | undefined

  constructor(
    private readonly userDataPath: string,
    credentials?: OxpCredentials,
    private readonly runtime: OxpAttachmentRuntime = DEFAULT_ATTACHMENT_RUNTIME,
  ) {
    this.config = new OxpDesktopConfigStore(userDataPath)
    this.credentials = credentials ?? new OxpCredentials(userDataPath)
  }

  initialize() {
    return (this.initialized ??= this.initializeOnce())
  }

  private async initializeOnce() {
    // Startup pays only for the tiny non-secret lifecycle config. OS keyring
    // initialization is deferred until Settings/connect/credential use so an
    // unused, disabled OXP installation stays off the normal desktop hot path.
    const desktopConfig = await this.config.initialize()
    this.lifecycle.prepareInitialWindowVisibility(desktopConfig.lifecycle)
    await this.lifecycle.apply(desktopConfig.lifecycle).catch((error) => {
      writeLog("oxp", "desktop lifecycle policy could not be fully applied", { error: String(error) }, "warn")
    })
    await this.refreshProjection()
  }

  subscribe(listener: OxpStateListener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async getState() {
    await this.initialize()
    this.secureStorage = await this.credentials.status()
    return this.refreshProjection()
  }

  private async projectState(stateRevision: number): Promise<OxpDesktopState> {
    const desktop = this.config.get()
    const sidecar = this.sidecarState
    const apiKeyPresent = this.secureStorage.available
      ? await this.credentials.hasOpenAiApiKey().catch(() => false)
      : false
    const attachments: OxpAttachmentView[] = []
    for (const attachment of desktop.attachments) {
      if (attachment.kind === "openai") {
        const report = this.openAiReports.get(attachment.id) ?? {
          state: "disconnected" as const,
          detail: "Disconnected.",
        }
        attachments.push({
          ...attachment,
          state: report.state,
          credentialPresent: apiKeyPresent,
          ...(report.handshakeAt ? { lastHandshakeAt: report.handshakeAt } : {}),
          ...(report.detail ? { detail: report.detail } : {}),
        })
        continue
      }
      const report = this.cloudflareReports.get(attachment.id) ?? {
        state: "disconnected" as const,
        detail: "Disconnected.",
      }
      const credentialPresent = this.secureStorage.available
        ? await this.credentials.hasCloudflareTunnelToken(attachment.id).catch(() => false)
        : false
      const routeToken = this.secureStorage.available
        ? await this.credentials.getStoredCloudflareRouteToken(attachment.id).catch(() => null)
        : null
      attachments.push({
        ...attachment,
        state: report.state,
        credentialPresent,
        ...(attachment.hostname && routeToken && report.state === "connected"
          ? { publicUrl: `https://${attachment.hostname}/mcp/${routeToken}` }
          : {}),
        ...(report.detail ? { detail: report.detail } : {}),
      })
    }
    const openAiPrimary = attachments.find(
      (attachment): attachment is OxpOpenAIAttachmentView =>
        attachment.kind === "openai" &&
        (attachment.id === OXP_OPENAI_PRIMARY_ATTACHMENT_ID ||
          !attachments.some(
            (candidate) => candidate.kind === "openai" && candidate.id === OXP_OPENAI_PRIMARY_ATTACHMENT_ID,
          )),
    )
    const cloudflarePrimary = attachments.find(
      (attachment): attachment is OxpCloudflareAttachmentView =>
        attachment.kind === "cloudflare" &&
        (attachment.id === OXP_CLOUDFLARE_PRIMARY_ATTACHMENT_ID ||
          !attachments.some(
            (candidate) => candidate.kind === "cloudflare" && candidate.id === OXP_CLOUDFLARE_PRIMARY_ATTACHMENT_ID,
          )),
    )
    const importedAt = desktop.migration.importedAt
    const retiredAt = desktop.migration.retiredAt
    const migrationVerified =
      importedAt !== undefined &&
      retiredAt === undefined &&
      sidecar?.enabled === true &&
      sidecar.endpoint.state === "ready" &&
      this.endpointGeneration.current() > 0 &&
      openAiPrimary?.state === "connected" &&
      openAiPrimary.lastHandshakeAt !== undefined
    return {
      version: 2,
      stateRevision,
      enabled: sidecar?.enabled ?? false,
      connector: sidecar?.connector ?? DEFAULT_CONNECTOR,
      configRevision: sidecar?.configRevision ?? 0,
      roots: sidecar?.roots.map((root) => ({ ...root })) ?? [],
      grant: { ...EMPTY_GRANT, ...(sidecar?.grant ?? {}) },
      workerPolicy: sidecar
        ? {
            models: sidecar.workerPolicy.models.map((model) => ({ ...model })),
            agents: [...sidecar.workerPolicy.agents],
            ...(sidecar.workerPolicy.defaultModel ? { defaultModel: { ...sidecar.workerPolicy.defaultModel } } : {}),
            ...(sidecar.workerPolicy.defaultAgent ? { defaultAgent: sidecar.workerPolicy.defaultAgent } : {}),
            ...(sidecar.workerPolicy.agentRoots
              ? {
                  agentRoots: sidecar.workerPolicy.agentRoots.map((entry) => ({
                    rootID: entry.rootID,
                    agents: [...entry.agents],
                    ...(entry.defaultAgent ? { defaultAgent: entry.defaultAgent } : {}),
                  })),
                }
              : {}),
          }
        : { models: [], agents: [], agentRoots: [] },
      attachments,
      endpoint: sidecar
        ? {
            state: sidecar.endpoint.state,
            ...(sidecar.endpoint.state === "ready" && this.endpointGeneration.current() > 0
              ? { generation: this.endpointGeneration.current() }
              : {}),
            ...(sidecar.endpoint.schemaFingerprint ? { schemaFingerprint: sidecar.endpoint.schemaFingerprint } : {}),
          }
        : { state: "stopped" },
      tunnel: {
        state: openAiPrimary?.state ?? "disconnected",
        tunnelID: openAiPrimary?.tunnelID ?? "",
        ...(openAiPrimary?.lastHandshakeAt ? { lastHandshakeAt: openAiPrimary.lastHandshakeAt } : {}),
        ...(openAiPrimary?.detail ? { detail: openAiPrimary.detail } : {}),
      },
      cloudflare: {
        state: cloudflarePrimary?.state ?? "disconnected",
        hostname: cloudflarePrimary?.hostname ?? "",
        autoConnect: cloudflarePrimary?.autoConnect ?? false,
        ...(cloudflarePrimary?.publicUrl ? { endpointUrl: cloudflarePrimary.publicUrl } : {}),
        tunnelTokenPresent: cloudflarePrimary?.credentialPresent ?? false,
        ...(cloudflarePrimary?.detail ? { detail: cloudflarePrimary.detail } : {}),
      },
      openai: { apiKeyPresent },
      secureStorage: { ...this.secureStorage, credentialState: this.credentials.credentialState() },
      lifecycle: { ...desktop.lifecycle },
      migration: {
        imported: importedAt !== undefined,
        retired: retiredAt !== undefined,
        canRetire: migrationVerified,
        ...(importedAt !== undefined ? { importedAt } : {}),
        ...(retiredAt !== undefined ? { retiredAt } : {}),
      },
      metrics: { ...(sidecar?.metrics ?? EMPTY_METRICS) },
    }
  }

  private async refreshProjection() {
    const generation = ++this.projectionGeneration
    const next = await this.projectState(generation)
    if (generation !== this.projectionGeneration) return next
    const same = sameProjection(this.lastProjection, next)
    this.lastProjection = next
    if (!same) {
      for (const listener of this.listeners) {
        try {
          listener(next)
        } catch {}
      }
    }
    return next
  }

  async attachSidecar(sidecar: OxpSidecarClient) {
    await this.initialize()
    return this.enqueue(() => this.attachSidecarNow(sidecar))
  }

  private async attachSidecarNow(sidecar: OxpSidecarClient) {
    const epoch = ++this.sidecarEpoch
    this.sidecarSubscription?.()
    this.sidecarClosedSubscription?.()
    this.sidecar = sidecar
    this.sidecarState = undefined
    this.endpointGeneration.attach(epoch)
    this.connectionGeneration += 1
    await this.stopAllOpenAi()
    await this.stopAllCloudflare()
    this.sidecarSubscription = sidecar.subscribe((state) => {
      if (this.shuttingDown) return false
      if (this.sidecarEpoch !== epoch || this.sidecar !== sidecar) return false
      const observed = this.observeSidecarState(sidecar, state)
      if (!observed.accepted) return false
      if (observed.endpointChanged) {
        this.syncCloudflareRoutes()
        const ids = this.activeOpenAiAttachmentIDs()
        for (const id of ids) {
          this.invalidateOpenAi(id)
          this.openAiReports.set(id, { state: "starting", detail: "Local OXP endpoint changed; reconnecting…" })
        }
        if (ids.length) {
          void this.refreshProjection()
          void this.enqueue(async () => {
            if (this.sidecarEpoch !== epoch || this.sidecar !== sidecar) return
            const errors = await this.reconnectOpenAiAttachments(ids)
            if (errors.length) writeLog("oxp", "one or more OpenAI attachments could not reconnect", undefined, "warn")
          })
        }
      }
      void this.refreshProjection()
      return true
    })
    this.sidecarClosedSubscription = sidecar.onClosed(() => {
      if (this.shuttingDown) return
      if (this.sidecarEpoch !== epoch || this.sidecar !== sidecar) return
      this.sidecar = undefined
      this.sidecarState = undefined
      this.endpointGeneration.detach()
      this.sidecarSubscription?.()
      this.sidecarSubscription = undefined
      this.sidecarClosedSubscription?.()
      this.sidecarClosedSubscription = undefined
      this.connectionGeneration += 1
      void (async () => {
        const openAi = await this.stopAllOpenAi()
        const cloudflare = await this.stopAllCloudflare()
        if (openAi.errors.length || cloudflare.errors.length) {
          writeLog("oxp", "could not prove every attachment stopped after sidecar exit", undefined, "error")
        }
        await this.refreshProjection()
      })()
    })
    let initialStateRead = false
    const scheduleAutoConnect = (allowUnknown = false) => {
      if (!allowUnknown && !this.sidecarState?.enabled) return
      for (const attachment of this.config.get().attachments) {
        if (attachment.autoConnect) this.scheduleAttachmentConnect(attachment.id, allowUnknown)
      }
    }
    try {
      const state = await sidecar.request({ action: "get-state" })
      if (this.sidecarEpoch !== epoch || this.sidecar !== sidecar) return
      const accepted = this.acceptSidecarState(sidecar, state)
      initialStateRead = true
      if (accepted.enabled) scheduleAutoConnect()
      this.secureStorage = await this.credentials.status()
      if (this.secureStorage.available && (await this.credentials.getCloudflareTunnelToken().catch(() => null))) {
        if (!this.config.get().attachments.some((attachment) => attachment.kind === "cloudflare")) {
          await this.config.ensurePrimaryCloudflareAttachment()
        }
      }
      const openAiCredential = this.secureStorage.available
        ? await this.credentials.getOpenAiApiKey().catch(() => null)
        : null
      const syncedCredential = await sidecar.request({
        action: "set-openai-api-key",
        ...(openAiCredential ? { value: openAiCredential } : {}),
      })
      if (this.sidecarEpoch !== epoch || this.sidecar !== sidecar) return
      this.acceptSidecarState(sidecar, syncedCredential)
      if (this.desiredProjectRoots) {
        const synced = await sidecar.request({ action: "sync-project-roots", paths: this.desiredProjectRoots })
        if (this.sidecarEpoch !== epoch || this.sidecar !== sidecar) return
        this.acceptSidecarState(sidecar, synced)
      }
      await this.refreshProjection()
      if (accepted.enabled) scheduleAutoConnect()
    } catch {
      if (this.sidecarEpoch !== epoch || this.sidecar !== sidecar) return
      writeLog("oxp", "could not read OXP state from sidecar", undefined, "warn")
      await this.refreshProjection()
      if (!initialStateRead) scheduleAutoConnect(true)
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (this.shuttingDown) return Promise.reject(new Error("OpenAI Exchange is shutting down."))
    const run = this.operation.then(operation, operation)
    this.operation = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private requireSidecar() {
    if (!this.sidecar) throw new Error("The local OpenFork sidecar is not ready yet.")
    return this.sidecar
  }

  private observeSidecarState(sidecar: OxpSidecarClient, state: SidecarOxpState) {
    if (this.sidecar !== sidecar) throw new Error("The OpenFork sidecar changed while the operation was running.")
    const observed = this.endpointGeneration.observe(this.sidecarEpoch, state.endpoint, state.configRevision)
    if (!observed.accepted) {
      return { accepted: false as const, endpointChanged: false, state: this.sidecarState ?? state }
    }
    this.sidecarState = state
    return { accepted: true as const, endpointChanged: observed.changed, state }
  }

  private acceptSidecarState(sidecar: OxpSidecarClient, state: SidecarOxpState) {
    return this.observeSidecarState(sidecar, state).state
  }

  async setEnabled(enabled: boolean) {
    await this.initialize()
    return this.enqueue(async () => {
      const sidecar = this.requireSidecar()
      if (!enabled) {
        this.acceptSidecarState(sidecar, await sidecar.request({ action: "set-enabled", enabled: false }))
        this.connectionGeneration += 1
        const openAi = await this.stopAllOpenAi()
        const cloudflare = await this.stopAllCloudflare()
        this.acceptSidecarState(sidecar, await sidecar.request({ action: "stop" }))
        const errors = [...openAi.errors, ...cloudflare.errors]
        const state = await this.refreshProjection()
        if (errors.length) throw errors[0]
        return state
      }
      this.acceptSidecarState(sidecar, await sidecar.request({ action: "set-enabled", enabled: true }))
      const state = await this.refreshProjection()
      for (const attachment of this.config.get().attachments) {
        if (attachment.autoConnect) this.scheduleAttachmentConnect(attachment.id)
      }
      return state
    })
  }

  async setGrant(patch: Partial<SidecarOxpGrant>) {
    await this.initialize()
    return this.enqueue(async () => {
      const sidecar = this.requireSidecar()
      const current = { ...EMPTY_GRANT, ...(this.sidecarState?.grant ?? {}) }
      const normalized = normalizeGrantPatch(current, patch)
      const delta = Object.fromEntries(
        Object.entries(normalized).filter(([key, value]) => current[key as keyof SidecarOxpGrant] !== value),
      ) as Partial<SidecarOxpGrant>
      if (Object.keys(delta).length) {
        this.acceptSidecarState(sidecar, await sidecar.request({ action: "set-grant", patch: delta }))
      }
      return this.refreshProjection()
    })
  }

  async setWorkerDefaultModel(model?: import("../sidecar-protocol").SidecarOxpModelSelection) {
    await this.initialize()
    return this.enqueue(async () => {
      const sidecar = this.requireSidecar()
      this.acceptSidecarState(
        sidecar,
        await sidecar.request({
          action: "set-worker-default-model",
          ...(model ? { model } : {}),
        }),
      )
      return this.refreshProjection()
    })
  }

  async listWorkerAgents(rootID: string) {
    await this.initialize()
    return this.enqueue(async () => {
      const sidecar = this.requireSidecar()
      return sidecar.listWorkerAgents(rootID)
    })
  }

  async setWorkerDefaultAgent(rootID: string, agent?: string) {
    await this.initialize()
    return this.enqueue(async () => {
      const sidecar = this.requireSidecar()
      this.acceptSidecarState(
        sidecar,
        await sidecar.request({
          action: "set-worker-default-agent",
          rootID,
          ...(agent ? { agent } : {}),
        }),
      )
      return this.refreshProjection()
    })
  }

  async addRoot(candidate: string) {
    await this.initialize()
    return this.enqueue(async () => {
      const sidecar = this.requireSidecar()
      this.acceptSidecarState(sidecar, await sidecar.request({ action: "approve-root", path: candidate }))
      return this.refreshProjection()
    })
  }

  async syncProjectRoots(candidates: readonly string[]) {
    await this.initialize()
    // Store desired state before entering the serialized sidecar lane. If the
    // renderer publishes while the sidecar is restarting, attachSidecarNow()
    // replays this exact catalog as soon as the replacement runtime is ready.
    const normalized = normalizeProjectRootsForHost(candidates)
    this.desiredProjectRoots = normalized.roots
    if (normalized.rejected > 0) {
      writeLog(
        "oxp",
        "ignored project roots outside the desktop filesystem namespace",
        { count: normalized.rejected, platform: process.platform },
        "warn",
      )
    }
    return this.enqueue(async () => {
      const sidecar = this.sidecar
      if (!sidecar) return this.refreshProjection()
      const desired = this.desiredProjectRoots ?? []
      this.acceptSidecarState(sidecar, await sidecar.request({ action: "sync-project-roots", paths: desired }))
      return this.refreshProjection()
    })
  }

  async renameRoot(rootID: string, alias: string) {
    await this.initialize()
    return this.enqueue(async () => {
      const sidecar = this.requireSidecar()
      this.acceptSidecarState(sidecar, await sidecar.request({ action: "rename-root", rootID, alias }))
      return this.refreshProjection()
    })
  }

  async removeRoot(rootID: string) {
    await this.initialize()
    return this.enqueue(async () => {
      const sidecar = this.requireSidecar()
      this.acceptSidecarState(sidecar, await sidecar.request({ action: "remove-root", rootID }))
      return this.refreshProjection()
    })
  }

  async revealRoot(rootID: string) {
    await this.initialize()
    const root = this.sidecarState?.roots.find((candidate) => candidate.id === rootID)
    if (!root) return false
    shell.showItemInFolder(root.path)
    return true
  }

  private attachment(id: string) {
    return this.config.get().attachments.find((attachment) => attachment.id === id)
  }

  private requireAttachment(id: string): OxpAttachmentConfig {
    const attachment = this.attachment(id)
    if (!attachment) throw new OxpAttachmentValidationError("OXP_ATTACHMENT_NOT_FOUND")
    return attachment
  }

  private primaryAttachment(kind: "openai" | "cloudflare") {
    return kind === "openai"
      ? primaryOxpAttachment(this.config.get().attachments, "openai")
      : primaryOxpAttachment(this.config.get().attachments, "cloudflare")
  }

  private invalidateOpenAi(id: string) {
    this.openAiGenerations.set(id, (this.openAiGenerations.get(id) ?? 0) + 1)
  }

  private invalidateCloudflare(id: string) {
    this.cloudflareGenerations.set(id, (this.cloudflareGenerations.get(id) ?? 0) + 1)
  }

  private async stopOpenAiAttachment(id: string) {
    this.invalidateOpenAi(id)
    const tunnel = this.openAiTunnels.get(id)
    if (!tunnel) {
      this.blockedOpenAi.delete(id)
      this.openAiReports.set(id, { state: "disconnected", detail: "Disconnected." })
      return
    }
    try {
      await tunnel.stop()
    } catch (error) {
      this.blockedOpenAi.add(id)
      this.openAiReports.set(id, {
        state: "unavailable",
        detail: "The previous tunnel process could not be stopped safely.",
      })
      throw error
    }
    if (this.openAiTunnels.get(id) === tunnel) this.openAiTunnels.delete(id)
    this.blockedOpenAi.delete(id)
    this.openAiReports.set(id, { state: "disconnected", detail: "Disconnected." })
  }

  private async stopAllOpenAi() {
    const ids = new Set([
      ...this.config
        .get()
        .attachments.filter((attachment) => attachment.kind === "openai")
        .map((attachment) => attachment.id),
      ...this.openAiTunnels.keys(),
      ...this.openAiReports.keys(),
    ])
    const errors: unknown[] = []
    const stopped = new Set<string>()
    for (const id of ids) {
      try {
        await this.stopOpenAiAttachment(id)
        stopped.add(id)
      } catch (error) {
        errors.push(error)
      }
    }
    return { errors, stopped }
  }

  private syncCloudflareRoutes() {
    if (!this.cloudflareRelay) return
    const endpoint = this.sidecarState?.endpoint
    this.cloudflareRelay.setRoutes(endpoint?.state === "ready" && endpoint.url ? endpoint.url : undefined, [
      ...this.cloudflareRoutes.values(),
    ])
  }

  private async stopCloudflareAttachment(id: string) {
    this.invalidateCloudflare(id)
    this.cloudflareRoutes.delete(id)
    this.syncCloudflareRoutes()
    const tunnel = this.cloudflareTunnels.get(id)
    if (!tunnel) {
      this.blockedCloudflare.delete(id)
      this.cloudflareReports.set(id, { state: "disconnected", detail: "Cloudflare Tunnel disconnected." })
      return
    }
    try {
      await tunnel.stop()
    } catch (error) {
      this.blockedCloudflare.add(id)
      this.cloudflareReports.set(id, {
        state: "unavailable",
        detail: "Cloudflare tunnel shutdown could not be fully confirmed; the local route has been revoked.",
      })
      throw error
    }
    if (this.cloudflareTunnels.get(id) === tunnel) this.cloudflareTunnels.delete(id)
    this.blockedCloudflare.delete(id)
    this.cloudflareReports.set(id, { state: "disconnected", detail: "Cloudflare Tunnel disconnected." })
  }

  private async stopAllCloudflare() {
    this.cloudflareRoutes.clear()
    this.cloudflareRelay?.setRoutes(undefined, [])
    const ids = new Set([
      ...this.config
        .get()
        .attachments.filter((attachment) => attachment.kind === "cloudflare")
        .map((attachment) => attachment.id),
      ...this.cloudflareTunnels.keys(),
      ...this.cloudflareReports.keys(),
    ])
    const errors: unknown[] = []
    for (const id of ids) {
      try {
        await this.stopCloudflareAttachment(id)
      } catch (error) {
        errors.push(error)
      }
    }
    const relay = this.cloudflareRelay
    if (relay) {
      try {
        await relay.stop()
        if (this.cloudflareRelay === relay) this.cloudflareRelay = undefined
      } catch (error) {
        errors.push(error)
      }
    }
    return { errors }
  }

  private activeOpenAiAttachmentIDs() {
    return this.config
      .get()
      .attachments.filter(
        (attachment) =>
          attachment.kind === "openai" && activeTunnel(this.openAiReports.get(attachment.id)?.state ?? "disconnected"),
      )
      .map((attachment) => attachment.id)
  }

  private async reconnectOpenAiAttachments(ids: readonly string[]) {
    const errors: unknown[] = []
    for (const id of ids) {
      if (this.blockedOpenAi.has(id) || !this.sidecarState?.enabled || this.attachment(id)?.kind !== "openai") continue
      try {
        await this.connectOpenAiNow(id, true)
      } catch (error) {
        errors.push(error)
      }
    }
    return errors
  }

  private scheduleAttachmentConnect(id: string, allowUnknown = false, force = false) {
    if (this.shuttingDown || this.scheduledConnections.has(id)) return
    const attachment = this.attachment(id)
    if (!attachment || (!force && !attachment.autoConnect)) return
    if (attachment.kind === "openai" ? this.blockedOpenAi.has(id) : this.blockedCloudflare.has(id)) return
    if (!allowUnknown && !this.sidecarState?.enabled) return
    this.scheduledConnections.add(id)
    void this.connectAttachment(id)
      .catch(async (error) => {
        const detail = projectOxpIpcError(error).message
        writeLog("oxp", "automatic attachment connection failed", { id, detail }, "warn")
        if (attachment.kind === "openai") this.openAiReports.set(id, { state: "unavailable", detail })
        else this.cloudflareReports.set(id, { state: "unavailable", detail })
        await this.refreshProjection().catch(() => undefined)
      })
      .finally(() => this.scheduledConnections.delete(id))
  }

  async saveAttachment(input: OxpAttachmentSaveInput) {
    await this.initialize()
    return this.enqueue(() => this.saveAttachmentNow(input))
  }

  private async saveAttachmentNow(input: OxpAttachmentSaveInput) {
    const existing = input.id ? this.attachment(input.id) : undefined
    if (input.id && !existing) throw new OxpAttachmentValidationError("OXP_ATTACHMENT_NOT_FOUND")
    if (existing && existing.kind !== input.kind) throw new OxpAttachmentValidationError("OXP_ATTACHMENT_KIND_MISMATCH")
    const tunnelID = input.tunnelID?.trim()
    const hostname = input.hostname?.trim().toLowerCase()
    const transportChanged =
      !existing ||
      (input.kind === "openai"
        ? tunnelID !== undefined && existing.kind === "openai" && tunnelID !== existing.tunnelID
        : (hostname !== undefined && existing.kind === "cloudflare" && hostname !== existing.hostname) ||
          input.tunnelToken !== undefined)
    const wasActive = existing
      ? existing.kind === "openai"
        ? this.openAiTunnels.has(existing.id) ||
          activeTunnel(this.openAiReports.get(existing.id)?.state ?? "disconnected")
        : this.cloudflareTunnels.has(existing.id) ||
          this.cloudflareRoutes.has(existing.id) ||
          activeTunnel(this.cloudflareReports.get(existing.id)?.state ?? "disconnected")
      : false
    if (existing && transportChanged) {
      if (existing.kind === "openai") await this.stopOpenAiAttachment(existing.id)
      else await this.stopCloudflareAttachment(existing.id)
    }
    let previousToken: string | null = null
    if (existing?.kind === "cloudflare" && input.tunnelToken !== undefined) {
      previousToken = await this.credentials.getCloudflareTunnelToken(existing.id).catch(() => null)
    }
    let saved: OxpAttachmentConfig
    let createdID: string | undefined
    try {
      if (input.kind === "openai") {
        const label = input.label.trim()
        const nextTunnelID = tunnelID ?? (existing?.kind === "openai" ? existing.tunnelID : "")
        const create: OxpAttachmentCreate = {
          kind: "openai",
          label,
          tunnelID: nextTunnelID,
          autoConnect: input.autoConnect,
        }
        saved = existing
          ? await this.config.updateAttachment(existing.id, {
              label,
              tunnelID: nextTunnelID,
              autoConnect: input.autoConnect,
            })
          : await this.config.createAttachment(create)
      } else {
        const label = input.label.trim()
        const nextHostname = hostname ?? (existing?.kind === "cloudflare" ? existing.hostname : "")
        const create: OxpAttachmentCreate = {
          kind: "cloudflare",
          label,
          hostname: nextHostname,
          autoConnect: input.autoConnect,
        }
        saved = existing
          ? await this.config.updateAttachment(existing.id, {
              label,
              hostname: nextHostname,
              autoConnect: input.autoConnect,
            })
          : await this.config.createAttachment(create)
        if (!existing) createdID = saved.id
        if (input.tunnelToken !== undefined)
          await this.credentials.setAttachmentCloudflareTunnelToken(saved.id, input.tunnelToken)
      }
    } catch (error) {
      if (existing && transportChanged) {
        if (existing.kind === "cloudflare" && input.tunnelToken !== undefined) {
          await this.credentials
            .setAttachmentCloudflareTunnelToken(existing.id, previousToken ?? "")
            .catch(() => undefined)
          await this.config
            .updateAttachment(existing.id, {
              label: existing.label,
              hostname: existing.hostname,
              autoConnect: existing.autoConnect,
            })
            .catch(() => undefined)
        } else if (existing.kind === "openai") {
          await this.config
            .updateAttachment(existing.id, {
              label: existing.label,
              tunnelID: existing.tunnelID,
              autoConnect: existing.autoConnect,
            })
            .catch(() => undefined)
        }
        this.scheduleAttachmentConnect(existing.id, false, wasActive || existing.autoConnect)
      } else if (createdID) {
        await this.config.removeAttachment(createdID).catch(() => undefined)
        await this.credentials.deleteAttachmentCredentials(createdID).catch(() => undefined)
      }
      throw error
    }
    this.secureStorage = await this.credentials.status()
    const state = await this.refreshProjection()
    const secretCleared = input.kind === "cloudflare" && input.tunnelToken !== undefined && !input.tunnelToken.trim()
    if (!secretCleared && (saved.autoConnect || wasActive)) this.scheduleAttachmentConnect(saved.id, false, true)
    return state
  }

  async clearAttachmentSecret(id: string) {
    await this.initialize()
    return this.enqueue(async () => {
      const attachment = this.requireAttachment(id)
      if (attachment.kind !== "cloudflare") throw new OxpAttachmentValidationError("OXP_ATTACHMENT_KIND_MISMATCH")
      const wasActive =
        this.cloudflareTunnels.has(id) ||
        this.cloudflareRoutes.has(id) ||
        activeTunnel(this.cloudflareReports.get(id)?.state ?? "disconnected")
      await this.stopCloudflareAttachment(id)
      try {
        await this.credentials.setAttachmentCloudflareTunnelToken(id, "")
      } catch (error) {
        if (wasActive || attachment.autoConnect) this.scheduleAttachmentConnect(id, false, true)
        throw error
      }
      this.secureStorage = await this.credentials.status()
      return this.refreshProjection()
    })
  }

  async deleteAttachment(id: string) {
    await this.initialize()
    return this.enqueue(async () => {
      const attachment = this.requireAttachment(id)
      const wasActive =
        attachment.kind === "openai"
          ? this.openAiTunnels.has(id) || activeTunnel(this.openAiReports.get(id)?.state ?? "disconnected")
          : this.cloudflareTunnels.has(id) ||
            this.cloudflareRoutes.has(id) ||
            activeTunnel(this.cloudflareReports.get(id)?.state ?? "disconnected")
      if (attachment.kind === "openai") await this.stopOpenAiAttachment(id)
      else await this.stopCloudflareAttachment(id)
      if (attachment.kind === "cloudflare") {
        const previousToken = await this.credentials.getCloudflareTunnelToken(id).catch(() => null)
        const previousRouteToken = await this.credentials.getStoredCloudflareRouteToken(id).catch(() => null)
        try {
          await this.credentials.deleteAttachmentCredentials(id)
        } catch (error) {
          if (wasActive || attachment.autoConnect) this.scheduleAttachmentConnect(id, false, true)
          throw error
        }
        try {
          await this.config.removeAttachment(id)
        } catch (error) {
          await this.credentials
            .restoreAttachmentCredentials(id, {
              tunnelToken: previousToken,
              routeToken: previousRouteToken,
            })
            .catch(() => undefined)
          if (wasActive || attachment.autoConnect) this.scheduleAttachmentConnect(id, false, true)
          throw error
        }
      } else {
        await this.config.removeAttachment(id)
      }
      this.openAiReports.delete(id)
      this.cloudflareReports.delete(id)
      this.openAiGenerations.delete(id)
      this.cloudflareGenerations.delete(id)
      this.blockedOpenAi.delete(id)
      this.blockedCloudflare.delete(id)
      this.secureStorage = await this.credentials.status()
      return this.refreshProjection()
    })
  }

  async connectAttachment(id: string) {
    await this.initialize()
    return this.enqueue(async () => {
      const attachment = this.requireAttachment(id)
      return attachment.kind === "openai" ? this.connectOpenAiNow(id) : this.connectCloudflareNow(id)
    })
  }

  async disconnectAttachment(id: string) {
    await this.initialize()
    return this.enqueue(async () => {
      const attachment = this.requireAttachment(id)
      if (attachment.kind === "openai") await this.stopOpenAiAttachment(id)
      else await this.stopCloudflareAttachment(id)
      return this.refreshProjection()
    })
  }

  async setTunnelID(value: string) {
    await this.initialize()
    return this.enqueue(async () => {
      const current = this.primaryAttachment("openai")
      return this.saveAttachmentNow({
        ...(current ? { id: current.id } : {}),
        kind: "openai",
        label: current?.label ?? "OpenAI",
        autoConnect: current?.autoConnect ?? this.config.get().lifecycle.autoConnect,
        tunnelID: value,
      })
    })
  }

  async setCloudflareHostname(value: string) {
    await this.initialize()
    return this.enqueue(async () => {
      const current = await this.config.ensurePrimaryCloudflareAttachment()
      return this.saveAttachmentNow({
        id: current.id,
        kind: "cloudflare",
        label: current.label,
        autoConnect: current.autoConnect,
        hostname: value,
      })
    })
  }

  async setCloudflareTunnelToken(value: string) {
    await this.initialize()
    return this.enqueue(async () => {
      const current = await this.config.ensurePrimaryCloudflareAttachment()
      await this.saveAttachmentNow({
        id: current.id,
        kind: "cloudflare",
        label: current.label,
        autoConnect: current.autoConnect,
        tunnelToken: value,
      })
      if (!value.trim()) await this.config.setCloudflareAutoConnect(false)
      return this.refreshProjection()
    })
  }

  connectCloudflare() {
    return this.initialize().then(() =>
      this.enqueue(async () => {
        const current = await this.config.ensurePrimaryCloudflareAttachment()
        await this.config.setCloudflareAutoConnect(true)
        return this.connectCloudflareNow(current.id)
      }),
    )
  }

  disconnectCloudflare() {
    return this.initialize().then(() =>
      this.enqueue(async () => {
        const current = this.primaryAttachment("cloudflare")
        if (!current) return this.refreshProjection()
        await this.stopCloudflareAttachment(current.id)
        await this.config.setCloudflareAutoConnect(false)
        return this.refreshProjection()
      }),
    )
  }

  private async connectOpenAiNow(id: string, force = false) {
    const attachment = this.requireAttachment(id)
    if (attachment.kind !== "openai") throw new OxpAttachmentValidationError("OXP_ATTACHMENT_KIND_MISMATCH")
    if (!force && this.openAiTunnels.has(id) && activeTunnel(this.openAiReports.get(id)?.state ?? "disconnected"))
      return this.refreshProjection()
    const sidecar = this.requireSidecar()
    const current =
      this.sidecarState ?? this.acceptSidecarState(sidecar, await sidecar.request({ action: "get-state" }))
    if (!current.enabled) throw new Error("Enable OXP before connecting the Secure MCP Tunnel.")
    if (!isValidTunnelID(attachment.tunnelID)) throw new Error("Save a valid OpenAI Secure MCP Tunnel ID first.")
    const apiKey = await this.credentials.getOpenAiApiKey()
    if (!apiKey) throw new Error("Save an OXP OpenAI API key first.")
    await this.stopOpenAiAttachment(id)
    const generation = (this.openAiGenerations.get(id) ?? 0) + 1
    this.openAiGenerations.set(id, generation)
    const connectionGeneration = this.connectionGeneration
    this.openAiReports.set(id, { state: "starting", detail: "Starting local OXP endpoint…" })
    await this.refreshProjection()
    let started: SidecarOxpState
    try {
      started = this.acceptSidecarState(sidecar, await sidecar.request({ action: "start" }))
    } catch (error) {
      if (generation === this.openAiGenerations.get(id) && connectionGeneration === this.connectionGeneration) {
        this.openAiReports.set(id, { state: "unavailable", detail: "Unable to start the OpenAI Secure MCP Tunnel." })
        await this.refreshProjection()
      }
      throw error
    }
    const endpointUrl = started.endpoint.url
    if (started.endpoint.state !== "ready" || !endpointUrl) {
      this.openAiReports.set(id, { state: "unavailable", detail: "The sidecar did not provide a ready OXP endpoint." })
      await this.refreshProjection()
      throw new Error("The sidecar did not provide a ready OXP endpoint.")
    }
    const endpointGeneration = this.endpointGeneration.current()
    let handle: TunnelHandle
    try {
      handle = await this.runtime.startOpenAiTunnel({
        localUrl: endpointUrl,
        tunnelID: attachment.tunnelID,
        apiKey,
        label: attachment.label,
        report: (report) => {
          if (
            generation !== this.openAiGenerations.get(id) ||
            connectionGeneration !== this.connectionGeneration ||
            this.sidecar !== sidecar ||
            endpointGeneration !== this.endpointGeneration.current()
          )
            return
          this.openAiReports.set(id, report)
          void this.refreshProjection()
        },
      })
    } catch (error) {
      if (
        generation === this.openAiGenerations.get(id) &&
        connectionGeneration === this.connectionGeneration &&
        this.sidecar === sidecar
      ) {
        this.openAiReports.set(id, { state: "unavailable", detail: "Unable to start the OpenAI Secure MCP Tunnel." })
        await this.refreshProjection()
      }
      throw error
    }
    if (
      generation !== this.openAiGenerations.get(id) ||
      connectionGeneration !== this.connectionGeneration ||
      this.sidecar !== sidecar ||
      endpointGeneration !== this.endpointGeneration.current()
    ) {
      try {
        await handle.stop()
      } catch (error) {
        this.openAiTunnels.set(id, handle)
        this.blockedOpenAi.add(id)
        this.openAiReports.set(id, {
          state: "unavailable",
          detail: "A stale tunnel process could not be stopped safely.",
        })
        await this.refreshProjection()
        throw error
      }
      return this.refreshProjection()
    }
    this.openAiTunnels.set(id, handle)
    return this.refreshProjection()
  }

  private async connectCloudflareNow(id: string) {
    const attachment = this.requireAttachment(id)
    if (attachment.kind !== "cloudflare") throw new OxpAttachmentValidationError("OXP_ATTACHMENT_KIND_MISMATCH")
    if (this.cloudflareTunnels.has(id) && activeTunnel(this.cloudflareReports.get(id)?.state ?? "disconnected"))
      return this.refreshProjection()
    const sidecar = this.requireSidecar()
    const current =
      this.sidecarState ?? this.acceptSidecarState(sidecar, await sidecar.request({ action: "get-state" }))
    if (!current.enabled) throw new Error("Enable OXP before connecting Cloudflare Tunnel.")
    const token = await this.credentials.getCloudflareTunnelToken(id)
    if (!token) throw new Error("Save a Cloudflare Tunnel token first.")
    await this.stopCloudflareAttachment(id)
    const generation = (this.cloudflareGenerations.get(id) ?? 0) + 1
    this.cloudflareGenerations.set(id, generation)
    const connectionGeneration = this.connectionGeneration
    this.cloudflareReports.set(id, { state: "starting", detail: "Preparing the Cloudflare Tunnel endpoint…" })
    await this.refreshProjection()
    let started: SidecarOxpState
    try {
      started = this.acceptSidecarState(sidecar, await sidecar.request({ action: "start" }))
    } catch (error) {
      if (generation === this.cloudflareGenerations.get(id) && connectionGeneration === this.connectionGeneration) {
        this.cloudflareReports.set(id, { state: "unavailable", detail: "Unable to start Cloudflare Tunnel." })
        await this.refreshProjection()
      }
      throw error
    }
    if (started.endpoint.state !== "ready" || !started.endpoint.url) {
      this.cloudflareReports.set(id, {
        state: "unavailable",
        detail: "The sidecar did not provide a ready OXP endpoint.",
      })
      await this.refreshProjection()
      throw new Error("The sidecar did not provide a ready OXP endpoint.")
    }
    const routeToken = attachment.hostname ? await this.credentials.getCloudflareRouteToken(id) : null
    const publicUrl = attachment.hostname && routeToken ? `https://${attachment.hostname}/mcp/${routeToken}` : undefined
    try {
      if (publicUrl) {
        this.cloudflareRelay ??= await this.runtime.startOxpCloudflareRelay(42991)
        this.cloudflareRoutes.set(id, { path: new URL(publicUrl).pathname, publicUrl })
        this.syncCloudflareRoutes()
      }
      const handle = await this.runtime.startCloudflareTunnel({
        token,
        endpointUrl: publicUrl,
        report: (report) => {
          if (
            generation !== this.cloudflareGenerations.get(id) ||
            connectionGeneration !== this.connectionGeneration ||
            this.sidecar !== sidecar
          )
            return
          this.cloudflareReports.set(id, report)
          void this.refreshProjection()
        },
      })
      if (
        generation !== this.cloudflareGenerations.get(id) ||
        connectionGeneration !== this.connectionGeneration ||
        this.sidecar !== sidecar
      ) {
        this.cloudflareRoutes.delete(id)
        this.syncCloudflareRoutes()
        try {
          await handle.stop()
        } catch (error) {
          this.cloudflareTunnels.set(id, handle)
          this.blockedCloudflare.add(id)
          this.cloudflareReports.set(id, {
            state: "unavailable",
            detail: "A stale Cloudflare tunnel process could not be stopped safely.",
          })
          await this.refreshProjection()
          throw error
        }
        return this.refreshProjection()
      }
      this.cloudflareTunnels.set(id, handle)
      return this.refreshProjection()
    } catch (error) {
      if (generation === this.cloudflareGenerations.get(id)) {
        this.cloudflareRoutes.delete(id)
        this.syncCloudflareRoutes()
        this.cloudflareReports.set(id, { state: "unavailable", detail: "Unable to start Cloudflare Tunnel." })
        await this.refreshProjection()
      }
      throw error
    }
  }

  async setOpenAiApiKey(value: string) {
    await this.initialize()
    return this.enqueue(async () => {
      const previous = await this.credentials.getOpenAiApiKey()
      const reconnect = this.activeOpenAiAttachmentIDs()
      const stopped = await this.stopAllOpenAi()
      if (stopped.errors.length) {
        await this.reconnectOpenAiAttachments(reconnect.filter((id) => stopped.stopped.has(id)))
        await this.refreshProjection()
        throw stopped.errors[0]
      }
      try {
        await this.credentials.setOpenAiApiKey(value)
        const sidecar = this.sidecar
        if (sidecar) {
          this.acceptSidecarState(sidecar, await sidecar.request({ action: "set-openai-api-key", value: value.trim() }))
        }
      } catch (error) {
        await this.credentials.setOpenAiApiKey(previous ?? "").catch(() => undefined)
        const sidecar = this.sidecar
        if (sidecar) {
          await sidecar
            .request({
              action: "set-openai-api-key",
              ...(previous ? { value: previous } : {}),
            })
            .then((state) => this.acceptSidecarState(sidecar, state))
            .catch(() => undefined)
        }
        await this.reconnectOpenAiAttachments(reconnect)
        await this.refreshProjection().catch(() => undefined)
        throw error
      }
      this.secureStorage = await this.credentials.status()
      await this.refreshProjection()
      const errors = await this.reconnectOpenAiAttachments(reconnect)
      const state = await this.refreshProjection()
      if (errors.length) throw errors[0]
      return state
    })
  }

  async clearOpenAiApiKey() {
    await this.initialize()
    return this.enqueue(async () => {
      const stopped = await this.stopAllOpenAi()
      await this.credentials.clearOpenAiApiKey()
      let sidecarError: unknown
      const sidecar = this.sidecar
      if (sidecar) {
        try {
          this.acceptSidecarState(sidecar, await sidecar.request({ action: "set-openai-api-key" }))
        } catch (error) {
          sidecarError = error
        }
      }
      this.secureStorage = await this.credentials.status()
      if (sidecarError) {
        for (const attachment of this.config.get().attachments) {
          if (attachment.kind === "openai") {
            this.openAiReports.set(attachment.id, {
              state: "unavailable",
              detail:
                "OXP OpenAI credential removed from secure storage, but complete live-process revocation could not be proven.",
            })
          }
        }
      }
      const state = await this.refreshProjection()
      if (sidecarError) throw sidecarError
      if (stopped.errors.length) throw stopped.errors[0]
      return state
    })
  }

  async resetUnreadableCredentialStore() {
    await this.initialize()
    return this.enqueue(async () => {
      await this.credentials.getOpenAiApiKey().catch(() => null)
      if (this.credentials.credentialState() !== "unreadable") return this.refreshProjection()
      this.connectionGeneration += 1
      const openAi = await this.stopAllOpenAi()
      const cloudflare = await this.stopAllCloudflare()
      const stopErrors = [...openAi.errors, ...cloudflare.errors]
      const reset = await this.credentials.resetUnreadable()
      if (!reset) return this.refreshProjection()
      let sidecarError: unknown
      const sidecar = this.sidecar
      if (sidecar) {
        try {
          this.acceptSidecarState(sidecar, await sidecar.request({ action: "set-openai-api-key" }))
        } catch (error) {
          sidecarError = error
        }
      }
      this.secureStorage = await this.credentials.status()
      if (sidecarError || stopErrors.length) {
        for (const attachment of this.config.get().attachments) {
          if (attachment.kind === "openai")
            this.openAiReports.set(attachment.id, {
              state: "unavailable",
              detail:
                "Unreadable OXP credential state was reset, but complete live-process revocation could not be proven.",
            })
          else
            this.cloudflareReports.set(attachment.id, {
              state: "unavailable",
              detail:
                "Unreadable OXP credential state was reset, but complete live-process revocation could not be proven.",
            })
        }
      }
      const state = await this.refreshProjection()
      if (sidecarError) throw sidecarError
      if (stopErrors.length) throw stopErrors[0]
      return state
    })
  }

  async setLifecycle(patch: Partial<OxpLifecycle>) {
    await this.initialize()
    return this.enqueue(async () => {
      const before = this.config.get().lifecycle
      const next = { ...before, ...patch }
      await this.lifecycle.apply(next)
      try {
        await this.config.setLifecycle(patch)
      } catch (error) {
        await this.lifecycle.apply(before).catch(() => undefined)
        throw error
      }
      const state = await this.refreshProjection()
      if (patch.autoConnect === true) {
        const primary = this.primaryAttachment("openai")
        if (primary) this.scheduleAttachmentConnect(primary.id)
      }
      return state
    })
  }

  async importLocalMcpConfig(file: string) {
    await this.initialize()
    const plan = await readLocalMcpMigration(file)
    return this.enqueue(async () => {
      const sidecar = this.requireSidecar()
      const previousLifecycle = this.config.get().lifecycle
      const lifecycle = {
        ...plan.lifecycle,
        // A checkout must never register itself as the machine's login app.
        // The installed build preserves the standalone user's preference.
        launchAtLogin: app.isPackaged && plan.lifecycle.launchAtLogin,
      }
      this.acceptSidecarState(sidecar, await sidecar.request({ action: "import-legacy-config", plan: plan.sidecar }))
      await this.lifecycle.apply(lifecycle)
      try {
        await this.config.applyLegacyMigration({
          sourceFile: plan.sourceFile,
          ...(plan.tunnelID ? { tunnelID: plan.tunnelID } : {}),
          lifecycle,
          importedAt: Date.now(),
        })
      } catch (error) {
        await this.lifecycle.apply(previousLifecycle).catch(() => undefined)
        throw error
      }
      // Credentials deliberately do not migrate. In particular, importing
      // autoConnect does not synthesize a tunnel credential or trigger a
      // connection attempt as a side effect of reading the legacy config.
      return this.refreshProjection()
    })
  }

  async autoImportLocalMcpConfig() {
    const file = await findLocalMcpMigrationFile(app.getPath("appData"))
    return this.importLocalMcpConfig(file)
  }

  async retireLocalMcpConnector() {
    await this.initialize()
    return this.enqueue(async () => {
      const current = await this.refreshProjection()
      if (!current.migration.canRetire) {
        throw new Error("Verify a live OXP tunnel connection before disabling the standalone localMCP connector.")
      }
      const sourceFile = this.config.get().migration.localMcpConfigPath
      if (!sourceFile) throw new Error("No imported localMCP configuration is available to retire.")
      await retireLocalMcpConfig(sourceFile)
      await this.config.markLegacyRetired(Date.now())
      return this.refreshProjection()
    })
  }

  connect() {
    return this.initialize().then(() => {
      const primary = this.primaryAttachment("openai")
      if (!primary) throw new OxpAttachmentValidationError("OXP_ATTACHMENT_NOT_FOUND")
      return this.connectAttachment(primary.id)
    })
  }

  disconnect() {
    return this.initialize().then(() => {
      const primary = this.primaryAttachment("openai")
      if (!primary) throw new OxpAttachmentValidationError("OXP_ATTACHMENT_NOT_FOUND")
      return this.disconnectAttachment(primary.id)
    })
  }

  async exportDiagnostics() {
    await this.initialize()
    const state = await this.getState()
    const directory = path.join(this.userDataPath, "diagnostics")
    await fs.mkdir(directory, { recursive: true })
    const file = path.join(directory, `openfork-oxp-${new Date().toISOString().replaceAll(":", "-")}.json`)
    const payload = {
      generatedAt: new Date().toISOString(),
      appVersion: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      state: {
        ...state,
        roots: state.roots.map(({ path: _path, ...root }) => root),
        attachments: state.attachments.map((attachment) =>
          attachment.kind === "openai"
            ? { ...attachment, tunnelID: attachment.tunnelID ? "[configured]" : "" }
            : { ...attachment, publicUrl: attachment.publicUrl ? "[configured]" : undefined },
        ),
        tunnel: { ...state.tunnel, tunnelID: state.tunnel.tunnelID ? "[configured]" : "" },
        cloudflare: {
          ...state.cloudflare,
          endpointUrl: state.cloudflare.endpointUrl ? "[configured]" : undefined,
        },
      },
    }
    await fs.writeFile(file, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
    shell.showItemInFolder(file)
    return true
  }

  async shutdown() {
    return (this.shutdownInFlight ??= this.shutdownNow())
  }

  private async shutdownNow() {
    this.shuttingDown = true
    this.connectionGeneration += 1
    this.scheduledConnections.clear()
    await this.operation.catch(() => undefined)
    this.connectionGeneration += 1
    const sidecar = this.sidecar
    const openAi = await this.stopAllOpenAi()
    const cloudflare = await this.stopAllCloudflare()
    if (openAi.errors.length)
      writeLog("oxp", "could not prove every OpenAI tunnel stopped during shutdown", undefined, "error")
    if (cloudflare.errors.length)
      writeLog("oxp", "could not stop every Cloudflare tunnel during shutdown", undefined, "error")
    if (sidecar) await sidecar.request({ action: "stop" }).catch(() => undefined)
    this.sidecarSubscription?.()
    this.sidecarClosedSubscription?.()
    this.sidecarSubscription = undefined
    this.sidecarClosedSubscription = undefined
    this.sidecar = undefined
    this.sidecarState = undefined
    this.endpointGeneration.detach()
    this.lifecycle.dispose()
    const errors = [...openAi.errors, ...cloudflare.errors]
    if (errors.length) throw errors[0]
  }
}
