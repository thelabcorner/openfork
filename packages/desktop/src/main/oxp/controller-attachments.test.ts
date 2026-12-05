import { afterEach, expect, mock, test } from "bun:test"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { OxpSidecarClient } from "../server"
import type { SidecarOxpState } from "../sidecar-protocol"
import type { OxpAttachmentRuntime } from "./controller"
import type { OxpCloudflareRelay } from "./cloudflare-relay"
import type { OxpTunnelReport, TunnelHandle } from "./tunnel"

const shownFiles: string[] = []

mock.module("electron", () => ({
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  ipcMain: { handle: () => undefined },
  app: {
    isPackaged: false,
    getVersion: () => "test",
    getPath: () => os.tmpdir(),
  },
  shell: { showItemInFolder: (file: string) => shownFiles.push(file) },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (value: string) => Buffer.from(value),
    decryptStringAsync: async (value: Buffer) => ({ result: value.toString("utf8"), shouldReEncrypt: false }),
  },
}))

mock.module("../logging", () => ({ write: () => undefined }))

mock.module("./lifecycle", () => ({
  OxpLifecycleOwner: class {
    prepareInitialWindowVisibility() {}
    async apply() {}
    dispose() {}
  },
}))

const { OxpController } = await import("./controller")
const { OxpCredentials } = await import("./credentials")
const { OXP_CLOUDFLARE_PRIMARY_ATTACHMENT_ID, OXP_OPENAI_PRIMARY_ATTACHMENT_ID } = await import("./attachments")

type OpenAiHandle = {
  tunnelID: string
  input: Parameters<OxpAttachmentRuntime["startOpenAiTunnel"]>[0]
  report: (report: OxpTunnelReport) => void
  stopCount: number
  stopped: boolean
  stop: () => Promise<void>
}

type CloudflareHandle = {
  hostname: string
  input: Parameters<OxpAttachmentRuntime["startCloudflareTunnel"]>[0]
  report: (report: OxpTunnelReport) => void
  stopCount: number
  stopped: boolean
  stop: () => Promise<void>
}

class FakeRelay implements OxpCloudflareRelay {
  port = 42991
  target: string | undefined
  routes: Array<{ path: string; publicUrl: string }> = []
  stopCount = 0

  setTarget(url: string | undefined, publicUrl?: string) {
    this.setRoutes(url, url && publicUrl ? [{ path: new URL(publicUrl).pathname, publicUrl }] : [])
  }

  setRoutes(url: string | undefined, routes: readonly { path: string; publicUrl: string }[]) {
    this.target = url
    this.routes = [...routes]
  }

  async stop() {
    this.stopCount += 1
    this.target = undefined
    this.routes = []
  }
}

class FakeRuntime implements OxpAttachmentRuntime {
  readonly openAiHandles: OpenAiHandle[] = []
  readonly cloudflareHandles: CloudflareHandle[] = []
  readonly relays: FakeRelay[] = []
  readonly failOpenAiStop = new Set<string>()
  readonly failOpenAiStart = new Set<string>()
  readonly failCloudflareStop = new Set<string>()

  async startOpenAiTunnel(input: Parameters<OxpAttachmentRuntime["startOpenAiTunnel"]>[0]): Promise<TunnelHandle> {
    if (this.failOpenAiStart.has(input.tunnelID)) throw new Error("start failed")
    const handle: OpenAiHandle = {
      tunnelID: input.tunnelID,
      input,
      report: input.report,
      stopCount: 0,
      stopped: false,
      stop: async () => {
        handle.stopCount += 1
        if (this.failOpenAiStop.has(handle.tunnelID)) throw new Error("stop failed")
        handle.stopped = true
      },
    }
    this.openAiHandles.push(handle)
    input.report({ state: "starting" })
    return handle
  }

  async startCloudflareTunnel(
    input: Parameters<OxpAttachmentRuntime["startCloudflareTunnel"]>[0],
  ): Promise<TunnelHandle> {
    const hostname = input.endpointUrl ? new URL(input.endpointUrl).host : ""
    const handle: CloudflareHandle = {
      hostname,
      input,
      report: input.report,
      stopCount: 0,
      stopped: false,
      stop: async () => {
        handle.stopCount += 1
        if (this.failCloudflareStop.has(handle.hostname)) throw new Error("stop failed")
        handle.stopped = true
      },
    }
    this.cloudflareHandles.push(handle)
    input.report({ state: "starting" })
    return handle
  }

  async startOxpCloudflareRelay(): Promise<OxpCloudflareRelay> {
    const relay = new FakeRelay()
    this.relays.push(relay)
    return relay
  }

  latestOpenAi(tunnelID: string) {
    return this.openAiHandles.findLast((handle) => handle.tunnelID === tunnelID)
  }

  latestCloudflare(hostname: string) {
    return this.cloudflareHandles.findLast((handle) => handle.hostname === hostname)
  }
}

function state(url = "http://127.0.0.1:43111/mcp/local-secret", generation = 1, enabled = true): SidecarOxpState {
  return {
    version: 1,
    enabled,
    connector: { id: "test", label: "Test OXP" },
    configRevision: 0,
    roots: [],
    grant: {
      read: false,
      write: false,
      process: false,
      git: false,
      integrations: false,
      browser: false,
      filesReceive: false,
      filesSend: false,
      automation: false,
      sessionSupervision: "none",
      requestSupervision: false,
      delegation: "disabled",
      nestedDelegation: false,
    },
    workerPolicy: { models: [], agents: [] },
    endpoint: {
      state: enabled ? "ready" : "stopped",
      generation: enabled ? generation : undefined,
      url: enabled ? url : undefined,
    },
    metrics: {
      calls: 0,
      failures: 0,
      augmentationCalls: 0,
      supervisionCalls: 0,
      delegationCalls: 0,
      parentEpochs: 0,
      parentEpochReminders: 0,
      unattributedParentCalls: 0,
      trackedParents: 0,
    },
  }
}

class FakeSidecar implements OxpSidecarClient {
  current = state()
  listeners = new Set<(value: SidecarOxpState) => boolean | void>()
  closedListeners = new Set<(code: number) => void>()
  stops = 0

  async request(request: { action: string; enabled?: boolean; value?: string }): Promise<SidecarOxpState> {
    if (request.action === "set-enabled")
      this.current = state(this.current.endpoint.url, this.current.endpoint.generation, request.enabled)
    if (request.action === "stop") {
      this.stops += 1
      this.current = state(undefined, undefined, false)
    }
    if (request.action === "start" && !this.current.enabled)
      this.current = state(this.current.endpoint.url, this.current.endpoint.generation, true)
    return structuredClone(this.current)
  }

  async listWorkerAgents() {
    return { rootID: "root", rootAlias: "root", agents: [], nativeDefaultAgent: "build" }
  }

  subscribe(listener: (value: SidecarOxpState) => boolean | void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  onClosed(listener: (code: number) => void) {
    this.closedListeners.add(listener)
    return () => this.closedListeners.delete(listener)
  }

  publish(next: SidecarOxpState) {
    this.current = next
    for (const listener of this.listeners)
      if (listener(structuredClone(next)) === false) this.listeners.delete(listener)
  }
}

const roots: string[] = []
let controller: OxpController | undefined
let credentials: OxpCredentials | undefined
let runtime: FakeRuntime | undefined
let sidecar: FakeSidecar | undefined

async function setup(seed?: { tunnelID?: string; importedAt?: number }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openfork-oxp-controller-"))
  roots.push(root)
  if (seed) {
    await fs.writeFile(
      path.join(root, "oxp-desktop.json"),
      JSON.stringify({
        version: 1,
        tunnelID: seed.tunnelID ?? "",
        cloudflareHostname: "",
        cloudflareAutoConnect: false,
        lifecycle: { autoConnect: false, launchAtLogin: false, startHidden: false, closeToTray: false },
        migration: seed.importedAt === undefined ? {} : { importedAt: seed.importedAt },
      }),
    )
  }
  credentials = new OxpCredentials(root)
  runtime = new FakeRuntime()
  sidecar = new FakeSidecar()
  controller = new OxpController(root, credentials, runtime)
  await controller.initialize()
  return { root, controller: controller!, credentials: credentials!, runtime: runtime!, sidecar: sidecar! }
}

async function addOpenAi(label: string, tunnelID: string, autoConnect = false) {
  const value = await controller!.saveAttachment({ kind: "openai", label, tunnelID, autoConnect })
  return value.attachments.find((attachment) => attachment.label === label)!
}

async function addCloudflare(label: string, hostname: string, token: string, autoConnect = false) {
  const value = await controller!.saveAttachment({
    kind: "cloudflare",
    label,
    hostname,
    tunnelToken: token,
    autoConnect,
  })
  return value.attachments.find((attachment) => attachment.label === label)!
}

async function waitFor(check: () => boolean) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error("condition was not reached")
}

afterEach(async () => {
  await controller?.shutdown().catch(() => undefined)
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })))
  controller = undefined
  credentials = undefined
  runtime = undefined
  sidecar = undefined
  shownFiles.length = 0
})

test("shared OpenAI key rotation restarts every OpenAI attachment without touching Cloudflare", async () => {
  const value = await setup()
  const firstTunnel = `tunnel_${"a".repeat(32)}`
  const secondTunnel = `tunnel_${"b".repeat(32)}`
  await addOpenAi("First", firstTunnel)
  await addOpenAi("Second", secondTunnel)
  const cloudflare = await addCloudflare("Relay", "one.example.test", "token-one")
  await value.controller.setOpenAiApiKey("old-key")
  await value.controller.attachSidecar(value.sidecar)
  await value.controller.connectAttachment(
    (await value.controller.getState()).attachments.find((attachment) => attachment.label === "First")!.id,
  )
  await value.controller.connectAttachment(
    (await value.controller.getState()).attachments.find((attachment) => attachment.label === "Second")!.id,
  )
  await value.controller.connectAttachment(cloudflare.id)
  value.runtime.latestCloudflare("one.example.test")!.report({ state: "connected", handshakeAt: 1 })
  const oldFirst = value.runtime.latestOpenAi(firstTunnel)!
  const oldSecond = value.runtime.latestOpenAi(secondTunnel)!

  await value.controller.setOpenAiApiKey("new-key")

  expect(oldFirst.stopCount).toBe(1)
  expect(oldSecond.stopCount).toBe(1)
  expect(value.runtime.openAiHandles.filter((handle) => handle.input.apiKey === "new-key")).toHaveLength(2)
  expect(value.runtime.latestCloudflare("one.example.test")!.stopCount).toBe(0)
  expect(value.runtime.relays.at(-1)!.routes).toHaveLength(1)
})

test("one OpenAI start failure leaves its sibling connected and untouched", async () => {
  const value = await setup()
  const failingTunnel = `tunnel_${"a".repeat(32)}`
  const siblingTunnel = `tunnel_${"b".repeat(32)}`
  const failing = await addOpenAi("Failing", failingTunnel)
  const sibling = await addOpenAi("Sibling", siblingTunnel)
  await value.controller.setOpenAiApiKey("key")
  await value.controller.attachSidecar(value.sidecar)
  await value.controller.connectAttachment(sibling.id)
  const siblingHandle = value.runtime.latestOpenAi(siblingTunnel)!
  siblingHandle.report({ state: "connected", handshakeAt: 1 })
  value.runtime.failOpenAiStart.add(failingTunnel)

  await expect(value.controller.connectAttachment(failing.id)).rejects.toThrow("start failed")

  expect(siblingHandle.stopCount).toBe(0)
  expect(siblingHandle.stopped).toBe(false)
  const current = await value.controller.getState()
  expect(current.attachments.find((attachment) => attachment.id === sibling.id)?.state).toBe("connected")
  expect(current.attachments.find((attachment) => attachment.id === failing.id)?.state).toBe("unavailable")
})

test("endpoint rotation retargets every relay route and reconnects every active OpenAI attachment", async () => {
  const value = await setup()
  const first = await addOpenAi("First", `tunnel_${"a".repeat(32)}`)
  const second = await addOpenAi("Second", `tunnel_${"b".repeat(32)}`)
  await addCloudflare("One", "one.example.test", "token-one")
  await addCloudflare("Two", "two.example.test", "token-two")
  await value.controller.setOpenAiApiKey("key")
  await value.controller.attachSidecar(value.sidecar)
  await value.controller.connectAttachment(first.id)
  await value.controller.connectAttachment(second.id)
  for (const attachment of (await value.controller.getState()).attachments) {
    if (attachment.kind === "cloudflare") await value.controller.connectAttachment(attachment.id)
  }
  const oldFirst = value.runtime.latestOpenAi(first.tunnelID)!
  const oldSecond = value.runtime.latestOpenAi(second.tunnelID)!
  const cloudflareStops = value.runtime.cloudflareHandles.map((handle) => handle.stopCount)

  value.sidecar.publish(state("http://127.0.0.1:43112/mcp/rotated-secret", 2))
  await waitFor(() => value.runtime.openAiHandles.length === 4)

  expect(oldFirst.stopCount).toBe(1)
  expect(oldSecond.stopCount).toBe(1)
  expect(value.runtime.cloudflareHandles.map((handle) => handle.stopCount)).toEqual(cloudflareStops)
  expect(value.runtime.relays.at(-1)!.target).toBe("http://127.0.0.1:43112/mcp/rotated-secret")
  expect(value.runtime.relays.at(-1)!.routes).toHaveLength(2)
})

test("an unproven stop blocks automatic duplicates but an explicit proven retirement can reconnect", async () => {
  const value = await setup()
  const firstTunnel = `tunnel_${"a".repeat(32)}`
  const secondTunnel = `tunnel_${"b".repeat(32)}`
  const first = await addOpenAi("First", firstTunnel, true)
  const second = await addOpenAi("Second", secondTunnel, true)
  await value.controller.setOpenAiApiKey("key")
  await value.controller.attachSidecar(value.sidecar)
  await waitFor(() => value.runtime.openAiHandles.length === 2)
  value.runtime.failOpenAiStop.add(firstTunnel)

  await value.controller.attachSidecar(value.sidecar)
  await waitFor(() => value.runtime.openAiHandles.filter((handle) => handle.tunnelID === secondTunnel).length === 2)
  expect(value.runtime.openAiHandles.filter((handle) => handle.tunnelID === firstTunnel)).toHaveLength(1)
  await expect(value.controller.connectAttachment(first.id)).rejects.toThrow("stop failed")
  expect(value.runtime.openAiHandles.filter((handle) => handle.tunnelID === firstTunnel)).toHaveLength(1)

  value.runtime.failOpenAiStop.delete(firstTunnel)
  await value.controller.connectAttachment(first.id)
  expect(value.runtime.openAiHandles.filter((handle) => handle.tunnelID === firstTunnel)).toHaveLength(2)
  expect(value.runtime.openAiHandles.filter((handle) => handle.tunnelID === firstTunnel)[0]!.stopCount).toBe(3)
  expect(second.id).not.toBe(first.id)
})

test("Cloudflare disconnect revokes only its route and verified URLs are projected only while connected", async () => {
  const value = await setup()
  const one = await addCloudflare("One", "one.example.test", "token-one")
  const two = await addCloudflare("Two", "two.example.test", "token-two")
  await value.controller.attachSidecar(value.sidecar)
  await value.controller.connectAttachment(one.id)
  await value.controller.connectAttachment(two.id)
  const before = await value.controller.getState()
  expect(before.attachments.find((attachment) => attachment.id === one.id)).not.toHaveProperty("publicUrl")
  value.runtime.latestCloudflare("one.example.test")!.report({ state: "connected" })
  value.runtime.latestCloudflare("two.example.test")!.report({ state: "connected" })
  const connected = await value.controller.getState()
  expect(connected.attachments.find((attachment) => attachment.id === one.id)).toHaveProperty("publicUrl")

  await value.controller.disconnectAttachment(one.id)

  expect(value.runtime.latestCloudflare("one.example.test")!.stopCount).toBe(1)
  expect(value.runtime.latestCloudflare("two.example.test")!.stopCount).toBe(0)
  expect(value.runtime.relays.at(-1)!.stopCount).toBe(0)
  expect(value.runtime.relays.at(-1)!.routes.map((route) => route.publicUrl)).toEqual([
    `https://two.example.test/mcp/${await value.credentials.getStoredCloudflareRouteToken(two.id)}`,
  ])
})

test("failed Cloudflare token persistence restores the target record and never revokes a sibling", async () => {
  const value = await setup()
  const sibling = await addCloudflare("Sibling", "sibling.example.test", "sibling-token")
  const target = await addCloudflare("Target", "target.example.test", "target-token")
  const original = value.credentials.setAttachmentCloudflareTunnelToken.bind(value.credentials)
  value.credentials.setAttachmentCloudflareTunnelToken = async (id, token) => {
    if (id === target.id) throw new Error("secret write failed")
    return original(id, token)
  }

  await expect(
    value.controller.saveAttachment({
      id: target.id,
      kind: "cloudflare",
      label: "Changed",
      hostname: "changed.example.test",
      autoConnect: false,
      tunnelToken: "replacement",
    }),
  ).rejects.toThrow("secret write failed")

  const current = await value.controller.getState()
  expect(current.attachments.find((attachment) => attachment.id === target.id)).toMatchObject({
    label: "Target",
    hostname: "target.example.test",
  })
  expect(await value.credentials.getCloudflareTunnelToken(sibling.id)).toBe("sibling-token")
  expect(await value.credentials.getCloudflareTunnelToken(target.id)).toBe("target-token")
})

test("failed new-record token persistence rolls back only the new record", async () => {
  const value = await setup()
  const sibling = await addCloudflare("Sibling", "sibling.example.test", "sibling-token")
  const original = value.credentials.setAttachmentCloudflareTunnelToken.bind(value.credentials)
  value.credentials.setAttachmentCloudflareTunnelToken = async (id, token) => {
    if (id !== sibling.id) throw new Error("secret write failed")
    return original(id, token)
  }
  const before = (await value.controller.getState()).attachments.length

  await expect(
    value.controller.saveAttachment({
      kind: "cloudflare",
      label: "New",
      hostname: "new.example.test",
      autoConnect: false,
      tunnelToken: "new-token",
    }),
  ).rejects.toThrow("secret write failed")

  expect((await value.controller.getState()).attachments).toHaveLength(before)
  expect(await value.credentials.getCloudflareTunnelToken(sibling.id)).toBe("sibling-token")
})

test("credential deletion failure leaves the attachment record retryable", async () => {
  const value = await setup()
  const target = await addCloudflare("Target", "target.example.test", "target-token")
  const original = value.credentials.deleteAttachmentCredentials.bind(value.credentials)
  value.credentials.deleteAttachmentCredentials = async () => {
    throw new Error("secret delete failed")
  }

  await expect(value.controller.deleteAttachment(target.id)).rejects.toThrow("secret delete failed")
  expect((await value.controller.getState()).attachments.some((attachment) => attachment.id === target.id)).toBe(true)

  value.credentials.deleteAttachmentCredentials = original
  await value.controller.deleteAttachment(target.id)
  expect((await value.controller.getState()).attachments.some((attachment) => attachment.id === target.id)).toBe(false)
})

test("failed config removal restores both Cloudflare credentials and keeps the public route stable", async () => {
  const value = await setup()
  const sibling = await addCloudflare("Sibling", "sibling.example.test", "sibling-token")
  const target = await addCloudflare("Target", "target.example.test", "target-token")
  const siblingRoute = await value.credentials.getCloudflareRouteToken(sibling.id)
  const targetRoute = await value.credentials.getCloudflareRouteToken(target.id)
  const config = (value.controller as unknown as { config: { removeAttachment: (id: string) => Promise<unknown> } })
    .config
  const original = config.removeAttachment.bind(config)
  config.removeAttachment = async () => {
    throw new Error("config remove failed")
  }

  await expect(value.controller.deleteAttachment(target.id)).rejects.toThrow("config remove failed")

  expect((await value.controller.getState()).attachments.some((attachment) => attachment.id === target.id)).toBe(true)
  expect(await value.credentials.getCloudflareTunnelToken(target.id)).toBe("target-token")
  expect(await value.credentials.getStoredCloudflareRouteToken(target.id)).toBe(targetRoute)
  expect(await value.credentials.getCloudflareTunnelToken(sibling.id)).toBe("sibling-token")
  expect(await value.credentials.getStoredCloudflareRouteToken(sibling.id)).toBe(siblingRoute)
  config.removeAttachment = original
})

test("clearing a Cloudflare secret preserves the stable route and legacy empty-token saves do not reconnect", async () => {
  const value = await setup()
  await value.controller.setCloudflareTunnelToken("primary-token")
  await value.controller.attachSidecar(value.sidecar)
  await value.controller.connectCloudflare()
  const primary = (await value.controller.getState()).attachments.find(
    (attachment) => attachment.kind === "cloudflare",
  )!
  const route = await value.credentials.getStoredCloudflareRouteToken(primary.id)
  const starts = value.runtime.cloudflareHandles.length

  await value.controller.setCloudflareTunnelToken("")
  await new Promise((resolve) => setTimeout(resolve, 20))

  expect(await value.credentials.getCloudflareTunnelToken(primary.id)).toBeNull()
  expect(await value.credentials.getStoredCloudflareRouteToken(primary.id)).toBe(route)
  expect(value.runtime.cloudflareHandles).toHaveLength(starts)
  expect((await value.controller.getState()).cloudflare.autoConnect).toBe(false)

  await value.credentials.setAttachmentCloudflareTunnelToken(primary.id, "primary-token")
  await value.controller.connectAttachment(primary.id)
  await value.controller.clearAttachmentSecret(primary.id)
  expect(await value.credentials.getCloudflareTunnelToken(primary.id)).toBeNull()
  expect(await value.credentials.getStoredCloudflareRouteToken(primary.id)).toBe(route)
})

test("legacy first-call tunnel save updates migrated primary instead of creating a duplicate", async () => {
  const value = await setup({ tunnelID: `tunnel_${"a".repeat(32)}` })
  expect((await value.controller.getState()).attachments).toHaveLength(1)
  expect((await value.controller.getState()).attachments[0]!.id).toBe(OXP_OPENAI_PRIMARY_ATTACHMENT_ID)

  await value.controller.setTunnelID(`tunnel_${"b".repeat(32)}`)

  const attachments = (await value.controller.getState()).attachments
  expect(attachments).toHaveLength(1)
  expect(attachments[0]).toMatchObject({ id: OXP_OPENAI_PRIMARY_ATTACHMENT_ID, tunnelID: `tunnel_${"b".repeat(32)}` })
})

test("token-only legacy Cloudflare credentials gain a primary attachment on sidecar attach", async () => {
  const value = await setup()
  await value.credentials.setCloudflareTunnelToken("legacy-token")
  await value.controller.attachSidecar(value.sidecar)

  const attachment = (await value.controller.getState()).attachments.find((entry) => entry.kind === "cloudflare")
  expect(attachment).toMatchObject({ id: OXP_CLOUDFLARE_PRIMARY_ATTACHMENT_ID, credentialPresent: true })
})

test("migration retirement requires the resolved primary OpenAI attachment", async () => {
  const primaryTunnel = `tunnel_${"a".repeat(32)}`
  const secondaryTunnel = `tunnel_${"b".repeat(32)}`
  const value = await setup({ tunnelID: primaryTunnel, importedAt: 1 })
  const secondary = await addOpenAi("Secondary", secondaryTunnel)
  await value.controller.setOpenAiApiKey("key")
  await value.controller.attachSidecar(value.sidecar)
  await value.controller.connectAttachment(secondary.id)
  value.runtime.latestOpenAi(secondaryTunnel)!.report({ state: "connected", handshakeAt: 2 })
  expect((await value.controller.getState()).migration.canRetire).toBe(false)

  await value.controller.connect()
  value.runtime.latestOpenAi(primaryTunnel)!.report({ state: "connected", handshakeAt: 3 })
  expect((await value.controller.getState()).migration.canRetire).toBe(true)
})

test("shutdown attempts every attachment even when one stop fails", async () => {
  const value = await setup()
  const firstTunnel = `tunnel_${"a".repeat(32)}`
  const secondTunnel = `tunnel_${"b".repeat(32)}`
  const first = await addOpenAi("First", firstTunnel)
  const second = await addOpenAi("Second", secondTunnel)
  const cloudflare = await addCloudflare("Relay", "one.example.test", "token")
  await value.controller.setOpenAiApiKey("key")
  await value.controller.attachSidecar(value.sidecar)
  await value.controller.connectAttachment(first.id)
  await value.controller.connectAttachment(second.id)
  await value.controller.connectAttachment(cloudflare.id)
  value.runtime.failOpenAiStop.add(firstTunnel)

  await expect(value.controller.shutdown()).rejects.toThrow("stop failed")

  expect(value.runtime.latestOpenAi(firstTunnel)!.stopCount).toBe(1)
  expect(value.runtime.latestOpenAi(secondTunnel)!.stopCount).toBe(1)
  expect(value.runtime.latestCloudflare("one.example.test")!.stopCount).toBe(1)
  expect(value.runtime.relays.at(-1)!.stopCount).toBe(1)
  expect(value.sidecar.stops).toBe(1)
})

test("unreadable credential reset still executes after best-effort all-attachment revocation", async () => {
  const value = await setup()
  const tunnelID = `tunnel_${"a".repeat(32)}`
  const openai = await addOpenAi("OpenAI", tunnelID)
  const cloudflare = await addCloudflare("Cloudflare", "one.example.test", "token")
  await value.controller.setOpenAiApiKey("key")
  await value.controller.attachSidecar(value.sidecar)
  await value.controller.connectAttachment(openai.id)
  await value.controller.connectAttachment(cloudflare.id)
  value.runtime.failOpenAiStop.add(tunnelID)
  let resets = 0
  value.credentials.credentialState = () => "unreadable"
  value.credentials.resetUnreadable = async () => {
    resets += 1
    return true
  }

  await expect(value.controller.resetUnreadableCredentialStore()).rejects.toThrow("stop failed")

  expect(resets).toBe(1)
  expect(value.runtime.latestOpenAi(tunnelID)!.stopCount).toBe(1)
  expect(value.runtime.latestCloudflare("one.example.test")!.stopCount).toBe(1)
  expect(value.runtime.relays.at(-1)!.routes).toHaveLength(0)
  expect(value.runtime.relays.at(-1)!.stopCount).toBe(1)
})

test("diagnostics redact every attachment tunnel ID and public URL", async () => {
  const value = await setup()
  const tunnelID = `tunnel_${"c".repeat(32)}`
  const openai = await addOpenAi("OpenAI", tunnelID)
  const cloudflare = await addCloudflare("Cloudflare", "one.example.test", "token")
  await value.controller.setOpenAiApiKey("key")
  await value.controller.attachSidecar(value.sidecar)
  await value.controller.connectAttachment(openai.id)
  await value.controller.connectAttachment(cloudflare.id)
  value.runtime.latestCloudflare("one.example.test")!.report({ state: "connected" })
  const current = await value.controller.getState()
  const publicUrl = current.attachments.find((attachment) => attachment.id === cloudflare.id)!.publicUrl!

  await value.controller.exportDiagnostics()

  const file = shownFiles.at(-1)!
  const text = await fs.readFile(file, "utf8")
  expect(text).not.toContain(tunnelID)
  expect(text).not.toContain(publicUrl)
  const payload = JSON.parse(text)
  expect(payload.state.attachments.find((attachment: { id: string }) => attachment.id === openai.id).tunnelID).toBe(
    "[configured]",
  )
  expect(
    payload.state.attachments.find((attachment: { id: string }) => attachment.id === cloudflare.id).publicUrl,
  ).toBe("[configured]")
})
