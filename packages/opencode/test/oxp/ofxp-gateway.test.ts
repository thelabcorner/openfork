import { afterAll, beforeEach, describe, expect } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { Effect, Layer } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { OfxpPeer } from "@opencode-ai/core/ofxp-peer"
import { OfxpIdentity } from "@opencode-ai/core/ofxp-peer/identity"
import { OfxpPairing } from "@opencode-ai/core/ofxp-peer/pairing"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { MessageTable, PartTable, SessionTable } from "@opencode-ai/core/session/sql"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Ofxp } from "@opencode-ai/schema/ofxp"
import { OfxpCapability } from "../../src/ofxp/capability"
import { OfxpCertificate } from "../../src/ofxp/certificate"
import { OfxpClient } from "../../src/ofxp/client"
import { OfxpConnectionManager } from "../../src/ofxp/connection-manager"
import { OfxpRoot } from "../../src/ofxp/root"
import { OfxpTransport } from "../../src/ofxp/transport"
import { OfxpRuntime } from "../../src/ofxp/runtime"
import { OxpConfig } from "../../src/oxp/config"
import { OxpOfxp } from "../../src/oxp/ofxp"
import { OxpSessionControl } from "../../src/oxp/session-control"
import { tmpdir } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const suite = path.join(os.tmpdir(), `openfork-oxp-ofxp-gateway-${randomUUID()}`)
const globalLayer = Global.layerWith({ config: path.join(suite, "config"), state: path.join(suite, "state") })
let client: OfxpClient.Client | undefined
let lastRemoteCall: Ofxp.CapabilityCall | undefined
let lastSupervisedPrompt: { target: OxpSessionControl.Target; input: OxpSessionControl.PromptInput } | undefined
let supervisedPromptCalls = 0
let lastSessionSelection: { target: OxpSessionControl.Target; input: OxpSessionControl.SelectionInput } | undefined
let supervisedTodoSetCalls = 0
let supervisedDeleteCalls = 0
let supervisedBackgroundPromotions = 0
let lastSupervisedCheckpoint: { target: OxpSessionControl.Target; input: OxpSessionControl.CheckpointInput } | undefined
let lastSupervisedGoal: { target: OxpSessionControl.Target; input: { action: string } } | undefined

function requireClient() {
  if (!client) throw new Error("OFXP gateway fixture is not initialized")
  return client
}

const forwardedRuntime = {
  start: () => Effect.die("OXP gateway fixture must not start a host"),
  stop: () => Effect.void,
  setEnabled: () => Effect.die("OXP gateway fixture must not change host lifecycle"),
  rotateIdentity: () => Effect.die("OXP gateway fixture must not rotate host identity"),
  finalizeIdentityRotation: () => Effect.die("OXP gateway fixture must not rotate host identity"),
  status: () => Effect.succeed({ active: true, discovery: "active" as const }),
  bootstrap: () => Effect.succeed({ enabled: false } as const),
  replaceServerSeeds: () => Effect.succeed(0),
  candidates: () => Effect.succeed([]),
  connectionStatuses: () => Effect.succeed([]),
  pairingPreviews: () => Effect.succeed([]),
  initiatePairing: () => Effect.die("OXP gateway fixture must not pair a peer"),
  confirmPairing: () => Effect.die("OXP gateway fixture must not pair a peer"),
  cancelPairing: () => Effect.die("OXP gateway fixture must not pair a peer"),
  trustedPeers: () => Effect.succeed([]),
  remoteRoots: (peerID: Ofxp.PeerID, signal?: AbortSignal) => requireClient().roots(peerID, signal),
  remoteCapabilities: (peerID: Ofxp.PeerID, rootID?: Ofxp.RootID, signal?: AbortSignal) =>
    requireClient().capabilities(peerID, rootID, signal),
  describeRemoteCapability: (peerID: Ofxp.PeerID, capability: Ofxp.CapabilityID, signal?: AbortSignal) =>
    requireClient().describe(peerID, capability, signal),
  remoteReceipt: (peerID: Ofxp.PeerID, invocationID: Ofxp.InvocationID, signal?: AbortSignal) =>
    requireClient().receipt(peerID, invocationID, signal),
  invokeRemoteCapability: (input: OfxpRuntime.CapabilityInvocation, signal?: AbortSignal) =>
    requireClient().invoke(input, signal),
} as unknown as OfxpRuntime.Interface

const runtimeLayer = Layer.succeed(OfxpRuntime.Service, OfxpRuntime.Service.of(forwardedRuntime))
const promptOwner = OxpSessionControl.Service.of({
  pause: (target) => Effect.tryPromise({ try: async () => { await target.commitGuard?.() }, catch: (cause) => cause instanceof Error ? cause : new Error(String(cause)) }),
  resume: (target) => Effect.tryPromise({ try: async () => { await target.commitGuard?.() }, catch: (cause) => cause instanceof Error ? cause : new Error(String(cause)) }),
  abort: (target) => Effect.tryPromise({ try: async () => { await target.commitGuard?.() }, catch: (cause) => cause instanceof Error ? cause : new Error(String(cause)) }),
  archive: (target) => Effect.tryPromise({ try: async () => { await target.commitGuard?.() }, catch: (cause) => cause instanceof Error ? cause : new Error(String(cause)) }),
  unarchive: (target) => Effect.tryPromise({ try: async () => { await target.commitGuard?.() }, catch: (cause) => cause instanceof Error ? cause : new Error(String(cause)) }),
  delete: (target) => Effect.tryPromise({
    try: async () => {
      supervisedDeleteCalls++
      await target.commitGuard?.()
    },
    catch: (cause) => cause instanceof Error ? cause : new Error(String(cause)),
  }),
  setSelection: (target, input) => Effect.tryPromise({
    try: async () => {
      lastSessionSelection = { target, input }
      await target.commitGuard?.()
    },
    catch: (cause) => cause instanceof Error ? cause : new Error(String(cause)),
  }),
  steer: (target, input) => prompt(target, input),
  send: (target, input) => prompt(target, input),
  turn: (target, input) => prompt(target, input),
  backgroundSubagents: (target) => Effect.tryPromise({
    try: async () => {
      supervisedBackgroundPromotions++
      await target.commitGuard?.()
      return { promoted: 2 }
    },
    catch: (cause) => cause instanceof Error ? cause : new Error(String(cause)),
  }),
  todoGet: () => Effect.succeed([{ content: "remote todo fixture", status: "pending", priority: "high" }]),
  todoSet: (target, todos) => Effect.tryPromise({
    try: async () => {
      supervisedTodoSetCalls++
      await target.commitGuard?.()
      return todos
    },
    catch: (cause) => cause instanceof Error ? cause : new Error(String(cause)),
  }),
  checkpoint: (target, input) => {
    lastSupervisedCheckpoint = { target, input }
    return Effect.succeed({ title: "checkpoint", output: JSON.stringify({ input }), metadata: {} })
  },
  goal: (target, input) => {
    lastSupervisedGoal = { target, input }
    return Effect.succeed({ action: input.action } as never)
  },
})
function prompt(target: OxpSessionControl.Target, input: OxpSessionControl.PromptInput) {
  return Effect.tryPromise({
    try: async () => {
      lastSupervisedPrompt = { target, input }
      supervisedPromptCalls++
      await target.commitGuard?.()
      return { admittedMessageID: "msg_remote_prompt_fixture", paused: true }
    },
    catch: (cause) => cause instanceof Error ? cause : new Error(String(cause)),
  })
}
const sessionControlLayer = Layer.succeed(OxpSessionControl.Service, promptOwner)
const ofxpCapabilityNode = OfxpCapability.makeNode(sessionControlLayer)
const layer = AppNodeBuilder.build(
  LayerNode.group([
    Database.node,
    FSUtil.node,
    OfxpPeer.node,
    OfxpRoot.node,
    ofxpCapabilityNode,
    OxpConfig.node,
    OxpOfxp.node,
  ]),
  [
    [Database.node, Database.layerFromPath(":memory:")],
    [Global.node, globalLayer],
    [OfxpRuntime.node, runtimeLayer],
  ],
)
const it = testEffect(layer)

function identity(label: string) {
  const key = OfxpIdentity.generateKeyPair()
  return {
    key,
    identity: {
      id: key.peerID,
      realmID: `realm:${label.toLowerCase().replaceAll(" ", "-")}`,
      label,
      publicKeySpki: key.publicKeySpki,
      fingerprint: key.fingerprint,
    } satisfies Ofxp.PeerIdentity,
  }
}

function hello(value: Ofxp.PeerIdentity): Ofxp.Hello {
  return {
    protocolMin: 1,
    protocolMax: 1,
    peerID: value.id,
    realmID: value.realmID,
    openforkVersion: "test",
    surfaceFingerprint: "sha256:oxp-ofxp-gateway",
    features: { pairing: true, capabilityExchange: true, messaging: false, supervision: true, delegation: false },
  }
}

describe("OXP to OFXP cross-runtime gateway", () => {
  beforeEach(async () => {
    client = undefined
    lastRemoteCall = undefined
    lastSupervisedPrompt = undefined
    supervisedPromptCalls = 0
    lastSessionSelection = undefined
    supervisedTodoSetCalls = 0
    supervisedDeleteCalls = 0
    supervisedBackgroundPromotions = 0
    lastSupervisedCheckpoint = undefined
    lastSupervisedGoal = undefined
    await fs.rm(suite, { recursive: true, force: true })
    await fs.mkdir(path.join(suite, "config"), { recursive: true })
    await fs.mkdir(path.join(suite, "state"), { recursive: true })
  })
  afterAll(async () => fs.rm(suite, { recursive: true, force: true }))

  it.live("routes one OXP connector call through authenticated OFXP to a remote granted capability", Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
    const remoteRootPath = path.join(tmp.path, "remote-workspace")
    const outsidePath = path.join(tmp.path, "outside-workspace")
    yield* Effect.promise(() => Promise.all([
      fs.mkdir(remoteRootPath, { recursive: true }),
      fs.mkdir(outsidePath, { recursive: true }),
    ]))
    yield* Effect.promise(() => fs.writeFile(path.join(remoteRootPath, "hello.txt"), "read from the paired machine\n"))
    const db = (yield* Database.Service).db
    yield* db.insert(ProjectTable).values({
      id: ProjectV2.ID.global,
      worktree: AbsolutePath.make(remoteRootPath),
      sandboxes: [],
    }).onConflictDoNothing().run().pipe(Effect.orDie)
    const remoteSessionID = SessionSchema.ID.make("ses_oxp_ofxp_remote_fixture")
    const remoteChildID = SessionSchema.ID.make("ses_oxp_ofxp_remote_child")
    yield* db.insert(SessionTable).values([
      {
        id: remoteSessionID,
        project_id: ProjectV2.ID.global,
        slug: "remote-fixture",
        directory: remoteRootPath,
        agent: "fixture-agent",
        title: "Remote OFXP fixture Session",
        version: "test",
        time_created: 100,
        time_updated: 200,
        paused_at: 190,
      },
      {
        id: remoteChildID,
        project_id: ProjectV2.ID.global,
        parent_id: remoteSessionID,
        slug: "remote-child",
        directory: remoteRootPath,
        title: "Remote OFXP child fixture",
        version: "test",
        time_created: 110,
        time_updated: 210,
      },
    ]).run().pipe(Effect.orDie)
    const outsideSessionID = SessionSchema.ID.make("ses_oxp_ofxp_outside_fixture")
    yield* db.insert(SessionTable).values({
      id: outsideSessionID,
      project_id: ProjectV2.ID.global,
      slug: "outside-fixture",
      directory: outsidePath,
      title: "Must remain outside the peer grant",
      version: "test",
      time_created: 100,
      time_updated: 300,
    }).run().pipe(Effect.orDie)
    const outsideChildID = SessionSchema.ID.make("ses_oxp_ofxp_outside_child")
    yield* db.insert(SessionTable).values({
      id: outsideChildID,
      project_id: ProjectV2.ID.global,
      parent_id: remoteSessionID,
      slug: "outside-child-fixture",
      directory: outsidePath,
      title: "Outside child must block recursive deletion",
      version: "test",
      time_created: 120,
      time_updated: 320,
    }).run().pipe(Effect.orDie)
    const hiddenSessions = Array.from({ length: 1_000 }, (_, index) => ({
      id: SessionSchema.ID.make(`ses_oxp_ofxp_hidden_${String(index).padStart(4, "0")}`),
      project_id: ProjectV2.ID.global,
      slug: `hidden-${index}`,
      directory: outsidePath,
      title: "Outside the approved peer root",
      version: "test",
      time_created: 1_000 + index,
      time_updated: 2_000 + index,
    }))
    for (let offset = 0; offset < hiddenSessions.length; offset += 50) {
      yield* db.insert(SessionTable).values(hiddenSessions.slice(offset, offset + 50)).run().pipe(Effect.orDie)
    }
    const messageID = SessionV1.MessageID.make("msg_oxp_ofxp_remote_fixture")
    const partID = SessionV1.PartID.make("prt_oxp_ofxp_remote_fixture")
    yield* db.insert(MessageTable).values({
      id: messageID,
      session_id: remoteSessionID,
      time_created: 150,
      data: { role: "user", time: { created: 150 } } as never,
    }).run().pipe(Effect.orDie)
    const part = SessionV1.TextPart.make({
      id: partID,
      sessionID: remoteSessionID,
      messageID,
      type: "text",
      text: "remote session message body",
      time: { start: 150 },
    })
    const { id: _partID, messageID: _messageID, sessionID: _sessionID, ...partData } = part
    yield* db.insert(PartTable).values({
      id: partID,
      message_id: messageID,
      session_id: remoteSessionID,
      time_created: 150,
      data: partData as never,
      search_text: "remote session message body",
    }).run().pipe(Effect.orDie)

    const source = identity("OXP entry machine")
    const target = identity("OFXP paired machine")
    const peers = yield* OfxpPeer.Service
    const remoteRoots = yield* OfxpRoot.Service
    const remoteCapabilities = yield* OfxpCapability.Service

    const sourceTrust = yield* peers.trust({ identity: source.identity })
    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: sourceTrust.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, read: true, sessionSupervision: "approved-roots" },
    })
    const root = yield* remoteRoots.approve(source.key.peerID, remoteRootPath, "paired-project")
    yield* peers.trust({ identity: target.identity })

    const [sourceMaterial, targetMaterial] = yield* Effect.promise(() =>
      Promise.all([OfxpCertificate.issue(source.key), OfxpCertificate.issue(target.key)]),
    )
    const endpoint = yield* Effect.acquireRelease(
      Effect.promise(() =>
        OfxpTransport.start({
          material: targetMaterial,
          identity: target.identity,
          hello: hello(target.identity),
          pairing: new OfxpPairing.Coordinator(target.identity),
          host: "127.0.0.1",
          application: ({ peer, method, body, signal }) =>
            {
              if (method === "capability.call") lastRemoteCall = body as Ofxp.CapabilityCall
              return Effect.runPromise(remoteCapabilities.dispatch(peer, method, body, signal))
            },
        }),
      ),
      (value) => Effect.promise(() => value.stop()),
    )
    const manager = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new OfxpConnectionManager.Manager(
            sourceMaterial,
            OfxpConnectionManager.DEFAULT_MAX_CONNECTIONS,
            undefined,
            OfxpClient.negotiate,
          ),
      ),
      (value) => Effect.promise(() => value.stop()),
    )
    client = new OfxpClient.Client(source.identity, peers, manager, (peerID) =>
      peerID === target.key.peerID ? [{ host: endpoint.host, port: endpoint.port }] : [],
    )

    const config = yield* OxpConfig.Service
    const gateway = yield* OxpOfxp.Service
    yield* config.setEnabled(true)
    yield* config.setGrant({ integrations: true })

    const roots = yield* gateway.execute({ action: "roots", peerID: target.key.peerID })
    const rootsResponse = roots.structured as Ofxp.RootListResponse
    expect(rootsResponse.ok).toBe(true)
    if (!rootsResponse.ok) throw new Error(rootsResponse.error.message)
    expect(rootsResponse.roots).toEqual([root])

    const catalog = yield* gateway.execute({ action: "list", peerID: target.key.peerID, rootID: root.id })
    const catalogResponse = catalog.structured as Ofxp.CapabilityListResponse
    expect(catalogResponse.ok).toBe(true)
    if (!catalogResponse.ok) throw new Error(catalogResponse.error.message)
    expect(catalogResponse.capabilities.map((item) => item.id)).toContain("read")
    expect(catalogResponse.capabilities.map((item) => item.id)).toEqual(expect.arrayContaining([
      "session.list",
      "session.get",
      "session.selection",
      "session.messages",
      "session.children",
      "session.search",
      "session.pause",
      "session.resume",
      "session.abort",
      "session.archive",
      "session.unarchive",
      "session.todo.get",
      "session.checkpoint",
      "session.goal.status",
    ]))
    expect(catalogResponse.capabilities.map((item) => item.id)).not.toContain("session.todo.set")
    expect(catalogResponse.capabilities.map((item) => item.id)).not.toContain("session.send")
    expect(catalogResponse.capabilities.map((item) => item.id)).not.toContain("session.background_subagents")
    expect(catalogResponse.capabilities.map((item) => item.id)).not.toContain("request.list")
    expect(catalogResponse.capabilities.some((item) => item.id.startsWith("message."))).toBe(false)
    expect(catalogResponse.capabilities.some((item) => item.id.startsWith("worker."))).toBe(false)

    const sessionReadGrant = yield* peers.get(source.key.peerID)
    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: sessionReadGrant.info.grantRevision,
      grant: { ...sessionReadGrant.grant, sessionControl: true },
    })
    const controlCatalog = yield* gateway.execute({ action: "list", peerID: target.key.peerID, rootID: root.id })
    const controlCatalogResponse = controlCatalog.structured as Ofxp.CapabilityListResponse
    expect(controlCatalogResponse.ok).toBe(true)
    if (!controlCatalogResponse.ok) throw new Error(controlCatalogResponse.error.message)
    expect(controlCatalogResponse.capabilities.map((item) => item.id)).toEqual(expect.arrayContaining([
      "session.steer",
      "session.send",
      "session.turn",
      "session.select",
      "session.todo.set",
      "session.delete",
      "session.background_subagents",
    ]))

    const descriptor = yield* gateway.execute({ action: "describe", peerID: target.key.peerID, capability: "read" })
    const described = descriptor.structured as Ofxp.CapabilityDescribeResponse
    expect(described.ok).toBe(true)
    if (!described.ok) throw new Error(described.error.message)

    const invocationID = Ofxp.InvocationID.create()
    const result = yield* gateway.execute({
      action: "call",
      peerID: target.key.peerID,
      rootID: root.id,
      capability: "read",
      invocationID,
      contract: described.descriptor.contract,
      args: { path: "hello.txt" },
    })
    expect(result.output).toContain("read from the paired machine")
    expect(result.metadata).toMatchObject({ action: "call", peerID: target.key.peerID, capability: "read", invocationID, ok: true })

    const searchDescriptor = yield* gateway.execute({
      action: "describe",
      peerID: target.key.peerID,
      capability: "session.search",
    })
    const searchContract = searchDescriptor.structured as Ofxp.CapabilityDescribeResponse
    expect(searchContract.ok).toBe(true)
    if (!searchContract.ok) throw new Error(searchContract.error.message)
    const mismatchedPlane = (yield* remoteCapabilities.dispatch(
      {
        peerID: source.key.peerID,
        fingerprint: source.identity.fingerprint,
        publicKeySpki: source.identity.publicKeySpki,
      },
      "capability.call",
      {
        context: {
          invocationID: Ofxp.InvocationID.create(),
          traceID: Ofxp.TraceID.create(),
          sourcePeerID: source.key.peerID,
          source: { kind: "external", principal: "oxp:plane-test" },
          plane: "augmentation",
          hopCount: 0,
        },
        rootID: root.id,
        capability: "session.search",
        contract: searchContract.descriptor.contract,
        args: { query: "cross-runtime fixture", limit: 3 },
      } satisfies Ofxp.CapabilityCall,
    )) as Ofxp.CapabilityResponse
    expect(mismatchedPlane.ok).toBe(false)
    if (!mismatchedPlane.ok) expect(mismatchedPlane.error.code).toBe("INVALID_REQUEST")
    const search = yield* gateway.execute({
      action: "call",
      peerID: target.key.peerID,
      rootID: root.id,
      capability: "session.search",
      contract: searchContract.descriptor.contract,
      args: { query: "cross-runtime fixture", limit: 3 },
    })
    expect(search.metadata).toMatchObject({ capability: "session.search", ok: true })
    const searchResponse = search.structured as Ofxp.CapabilityResponse
    expect(searchResponse.ok).toBe(true)
    const connector = yield* config.get()
    expect(lastRemoteCall?.context).toMatchObject({
      plane: "supervision",
      sourcePeerID: source.key.peerID,
      source: { kind: "external", principal: `oxp:${connector.connector.id}` },
    })

    const listDescriptor = yield* gateway.execute({ action: "describe", peerID: target.key.peerID, capability: "session.list" })
    const listContract = listDescriptor.structured as Ofxp.CapabilityDescribeResponse
    expect(listContract.ok).toBe(true)
    if (!listContract.ok) throw new Error(listContract.error.message)
    const remoteSessions = yield* gateway.execute({
      action: "call",
      peerID: target.key.peerID,
      capability: "session.list",
      contract: listContract.descriptor.contract,
      args: { limit: 10 },
    })
    expect((remoteSessions.structured as Ofxp.CapabilityResponse).ok).toBe(true)
    expect(remoteSessions.output).not.toContain(hiddenSessions[0]!.id)
    const remoteSessionPage = JSON.parse(remoteSessions.output) as { sessions: Array<{ id: string }>; truncated: boolean; nextCursor?: string }
    expect(remoteSessionPage).toMatchObject({ sessions: [], truncated: true })
    expect(remoteSessionPage.nextCursor).toStartWith("ofxc_")
    if (!remoteSessionPage.nextCursor) throw new Error("OFXP Session page did not return its opaque continuation")
    const remoteSessionsNext = yield* gateway.execute({
      action: "call",
      peerID: target.key.peerID,
      capability: "session.list",
      contract: listContract.descriptor.contract,
      args: { limit: 10, cursor: remoteSessionPage.nextCursor },
    })
    expect((remoteSessionsNext.structured as Ofxp.CapabilityResponse).ok).toBe(true)
    expect(remoteSessionsNext.output).toContain(remoteSessionID)
    expect(remoteSessionsNext.output).not.toContain(outsideSessionID)
    expect(remoteSessions.output).not.toContain(outsideSessionID)

    const getDescriptor = yield* gateway.execute({ action: "describe", peerID: target.key.peerID, capability: "session.get" })
    const getContract = getDescriptor.structured as Ofxp.CapabilityDescribeResponse
    expect(getContract.ok).toBe(true)
    if (!getContract.ok) throw new Error(getContract.error.message)
    const remoteSession = yield* gateway.execute({
      action: "call",
      peerID: target.key.peerID,
      capability: "session.get",
      contract: getContract.descriptor.contract,
      args: { sessionID: remoteSessionID },
    })
    expect((remoteSession.structured as Ofxp.CapabilityResponse).ok).toBe(true)
    expect(remoteSession.output).toContain("Remote OFXP fixture Session")
    const selectionReadDescriptor = yield* gateway.execute({ action: "describe", peerID: target.key.peerID, capability: "session.selection" })
    const selectionReadContract = selectionReadDescriptor.structured as Ofxp.CapabilityDescribeResponse
    expect(selectionReadContract.ok).toBe(true)
    if (!selectionReadContract.ok) throw new Error(selectionReadContract.error.message)
    const remoteSelection = yield* gateway.execute({
      action: "call",
      peerID: target.key.peerID,
      capability: "session.selection",
      contract: selectionReadContract.descriptor.contract,
      args: { sessionID: remoteSessionID },
    })
    expect((remoteSelection.structured as Ofxp.CapabilityResponse).ok).toBe(true)
    expect(remoteSelection.output).toContain('"agent":"fixture-agent"')
    const deniedOutsideSession = yield* gateway.execute({
      action: "call",
      peerID: target.key.peerID,
      capability: "session.get",
      contract: getContract.descriptor.contract,
      args: { sessionID: outsideSessionID },
    })
    expect((deniedOutsideSession.structured as Ofxp.CapabilityResponse).ok).toBe(false)
    expect(deniedOutsideSession.output).not.toContain("Must remain outside the peer grant")

    const pauseDescriptor = yield* gateway.execute({ action: "describe", peerID: target.key.peerID, capability: "session.pause" })
    const pauseContract = pauseDescriptor.structured as Ofxp.CapabilityDescribeResponse
    expect(pauseContract.ok).toBe(true)
    if (!pauseContract.ok) throw new Error(pauseContract.error.message)
    const deniedOutsideControl = yield* gateway.execute({
      action: "call",
      peerID: target.key.peerID,
      rootID: root.id,
      capability: "session.pause",
      contract: pauseContract.descriptor.contract,
      args: { sessionID: outsideSessionID },
    })
    expect((deniedOutsideControl.structured as Ofxp.CapabilityResponse).ok).toBe(false)
    expect(deniedOutsideControl.output).not.toContain("Must remain outside the peer grant")
    const deleteDescriptor = yield* gateway.execute({ action: "describe", peerID: target.key.peerID, capability: "session.delete" })
    const deleteContract = deleteDescriptor.structured as Ofxp.CapabilityDescribeResponse
    expect(deleteContract.ok).toBe(true)
    if (!deleteContract.ok) throw new Error(deleteContract.error.message)
    const deniedUnsafeDelete = yield* gateway.execute({
      action: "call",
      peerID: target.key.peerID,
      rootID: root.id,
      capability: "session.delete",
      contract: deleteContract.descriptor.contract,
      args: { sessionID: remoteSessionID },
    })
    expect((deniedUnsafeDelete.structured as Ofxp.CapabilityResponse).ok).toBe(false)
    expect(supervisedDeleteCalls).toBe(0)
    const deletedLeaf = yield* gateway.execute({
      action: "call",
      peerID: target.key.peerID,
      rootID: root.id,
      capability: "session.delete",
      contract: deleteContract.descriptor.contract,
      args: { sessionID: remoteChildID },
    })
    const deletedLeafResponse = deletedLeaf.structured as Ofxp.CapabilityResponse
    if (!deletedLeafResponse.ok) throw new Error(`${deletedLeafResponse.error.code}: ${deletedLeafResponse.error.message}`)
    expect(deletedLeafResponse.result.metadata).toMatchObject({ capability: "session.delete", receipt: { state: "committed" } })
    expect(supervisedDeleteCalls).toBe(1)
    const backgroundDescriptor = yield* gateway.execute({ action: "describe", peerID: target.key.peerID, capability: "session.background_subagents" })
    const backgroundContract = backgroundDescriptor.structured as Ofxp.CapabilityDescribeResponse
    expect(backgroundContract.ok).toBe(true)
    if (!backgroundContract.ok) throw new Error(backgroundContract.error.message)
    const promotedBackground = yield* gateway.execute({
      action: "call",
      peerID: target.key.peerID,
      rootID: root.id,
      capability: "session.background_subagents",
      invocationID: Ofxp.InvocationID.create(),
      contract: backgroundContract.descriptor.contract,
      args: { sessionID: remoteSessionID },
    })
    const promotedResponse = promotedBackground.structured as Ofxp.CapabilityResponse
    if (!promotedResponse.ok) throw new Error(`${promotedResponse.error.code}: ${promotedResponse.error.message}`)
    expect(promotedResponse.result.metadata).toMatchObject({ capability: "session.background_subagents", promoted: 2, receipt: { state: "committed" } })
    expect(supervisedBackgroundPromotions).toBe(1)

    const sendDescriptor = yield* gateway.execute({ action: "describe", peerID: target.key.peerID, capability: "session.send" })
    const sendContract = sendDescriptor.structured as Ofxp.CapabilityDescribeResponse
    expect(sendContract.ok).toBe(true)
    if (!sendContract.ok) throw new Error(sendContract.error.message)
    const deniedOutsidePrompt = yield* gateway.execute({
      action: "call",
      peerID: target.key.peerID,
      rootID: root.id,
      capability: "session.send",
      contract: sendContract.descriptor.contract,
      args: { sessionID: outsideSessionID, text: "Must not reach an out-of-root Session" },
    })
    expect((deniedOutsidePrompt.structured as Ofxp.CapabilityResponse).ok).toBe(false)
    expect(deniedOutsidePrompt.output).not.toContain("Must remain outside the peer grant")
    const promptInvocationID = Ofxp.InvocationID.create()
    const promptCall = {
      action: "call",
      peerID: target.key.peerID,
      rootID: root.id,
      capability: "session.send",
      invocationID: promptInvocationID,
      contract: sendContract.descriptor.contract,
      args: { sessionID: remoteSessionID, text: "Queue a remote prompt under the session-control grant" },
    } as const
    const sentPrompt = yield* gateway.execute(promptCall)
    const sentPromptResponse = sentPrompt.structured as Ofxp.CapabilityResponse
    if (!sentPromptResponse.ok) throw new Error(`${sentPromptResponse.error.code}: ${sentPromptResponse.error.message}`)
    expect(sentPromptResponse.result.metadata).toMatchObject({
      capability: "session.send",
      receipt: { state: "committed" },
    })
    expect(lastSupervisedPrompt?.input).toEqual({
      text: "Queue a remote prompt under the session-control grant",
      actorRef: `ofxp:${source.key.peerID}`,
    })
    expect(lastSupervisedPrompt?.target).toMatchObject({
      sessionID: remoteSessionID,
      actorSource: "ofxp.supervisor",
    })
    expect(supervisedPromptCalls).toBe(1)
    const selectionDescriptor = yield* gateway.execute({ action: "describe", peerID: target.key.peerID, capability: "session.select" })
    const selectionContract = selectionDescriptor.structured as Ofxp.CapabilityDescribeResponse
    expect(selectionContract.ok).toBe(true)
    if (!selectionContract.ok) throw new Error(selectionContract.error.message)
    const selectionCall = yield* gateway.execute({
      action: "call",
      peerID: target.key.peerID,
      rootID: root.id,
      capability: "session.select",
      invocationID: Ofxp.InvocationID.create(),
      contract: selectionContract.descriptor.contract,
      args: {
        sessionID: remoteSessionID,
        model: { providerID: "fixture-provider", modelID: "fixture-model", variant: "reasoning" },
      },
    })
    const selectionResponse = selectionCall.structured as Ofxp.CapabilityResponse
    if (!selectionResponse.ok) throw new Error(`${selectionResponse.error.code}: ${selectionResponse.error.message}`)
    expect(selectionResponse.result.metadata).toMatchObject({ capability: "session.select", receipt: { state: "committed" } })
    expect(lastSessionSelection?.input).toEqual({
      model: { providerID: "fixture-provider", modelID: "fixture-model", variant: "reasoning" },
      actorRef: `ofxp:${source.key.peerID}`,
    })
    expect(lastSessionSelection?.target).toMatchObject({ sessionID: remoteSessionID, actorSource: "ofxp.supervisor" })
    const todoGetDescriptor = yield* gateway.execute({ action: "describe", peerID: target.key.peerID, capability: "session.todo.get" })
    const todoGetContract = todoGetDescriptor.structured as Ofxp.CapabilityDescribeResponse
    expect(todoGetContract.ok).toBe(true)
    if (!todoGetContract.ok) throw new Error(todoGetContract.error.message)
    const remoteTodos = yield* gateway.execute({
      action: "call",
      peerID: target.key.peerID,
      rootID: root.id,
      capability: "session.todo.get",
      contract: todoGetContract.descriptor.contract,
      args: { sessionID: remoteSessionID },
    })
    expect((remoteTodos.structured as Ofxp.CapabilityResponse).ok).toBe(true)
    expect(remoteTodos.output).toContain("remote todo fixture")
    const checkpointDescriptor = yield* gateway.execute({ action: "describe", peerID: target.key.peerID, capability: "session.checkpoint" })
    const checkpointContract = checkpointDescriptor.structured as Ofxp.CapabilityDescribeResponse
    expect(checkpointContract.ok).toBe(true)
    if (!checkpointContract.ok) throw new Error(checkpointContract.error.message)
    const remoteCheckpoint = yield* gateway.execute({
      action: "call",
      peerID: target.key.peerID,
      rootID: root.id,
      capability: "session.checkpoint",
      contract: checkpointContract.descriptor.contract,
      args: { sessionID: remoteSessionID, mode: "list", limit: 10 },
    })
    expect((remoteCheckpoint.structured as Ofxp.CapabilityResponse).ok).toBe(true)
    expect(lastSupervisedCheckpoint?.target).toMatchObject({ sessionID: remoteSessionID, actorSource: "ofxp.supervisor" })
    expect(lastSupervisedCheckpoint?.input).toMatchObject({ mode: "list", from: remoteSessionID, across: "session", limit: 10 })
    const deniedCheckpointRestore = yield* gateway.execute({
      action: "call",
      peerID: target.key.peerID,
      rootID: root.id,
      capability: "session.checkpoint",
      contract: checkpointContract.descriptor.contract,
      args: { sessionID: remoteSessionID, mode: "restore", checkpointID: "cp_foreign" },
    })
    expect((deniedCheckpointRestore.structured as Ofxp.CapabilityResponse).ok).toBe(false)
    const goalStatusDescriptor = yield* gateway.execute({ action: "describe", peerID: target.key.peerID, capability: "session.goal.status" })
    const goalStatusContract = goalStatusDescriptor.structured as Ofxp.CapabilityDescribeResponse
    expect(goalStatusContract.ok).toBe(true)
    if (!goalStatusContract.ok) throw new Error(goalStatusContract.error.message)
    const remoteGoalStatus = yield* gateway.execute({
      action: "call",
      peerID: target.key.peerID,
      rootID: root.id,
      capability: "session.goal.status",
      contract: goalStatusContract.descriptor.contract,
      args: { sessionID: remoteSessionID },
    })
    expect((remoteGoalStatus.structured as Ofxp.CapabilityResponse).ok).toBe(true)
    expect(lastSupervisedGoal?.target).toMatchObject({ sessionID: remoteSessionID, actorSource: "ofxp.supervisor" })
    expect(lastSupervisedGoal?.input.action).toBe("status")
    const todoSetDescriptor = yield* gateway.execute({ action: "describe", peerID: target.key.peerID, capability: "session.todo.set" })
    const todoSetContract = todoSetDescriptor.structured as Ofxp.CapabilityDescribeResponse
    expect(todoSetContract.ok).toBe(true)
    if (!todoSetContract.ok) throw new Error(todoSetContract.error.message)
    const todoSetInvocationID = Ofxp.InvocationID.create()
    const todoSetCall = {
      action: "call",
      peerID: target.key.peerID,
      rootID: root.id,
      capability: "session.todo.set",
      invocationID: todoSetInvocationID,
      contract: todoSetContract.descriptor.contract,
      args: {
        sessionID: remoteSessionID,
        todos: [{ content: "update through OXP", status: "in_progress", priority: "medium" }],
      },
    } as const
    const todoSetResult = yield* gateway.execute(todoSetCall)
    const todoSetResponse = todoSetResult.structured as Ofxp.CapabilityResponse
    if (!todoSetResponse.ok) throw new Error(`${todoSetResponse.error.code}: ${todoSetResponse.error.message}`)
    expect(todoSetResponse.result.metadata).toMatchObject({ capability: "session.todo.set", receipt: { state: "committed" } })
    expect(todoSetResult.output).toContain("update through OXP")
    expect(supervisedTodoSetCalls).toBe(1)
    const todoSetReplay = yield* gateway.execute(todoSetCall)
    expect((todoSetReplay.structured as Ofxp.CapabilityResponse).ok).toBe(true)
    expect(todoSetReplay.output).toContain("already committed")
    expect(supervisedTodoSetCalls).toBe(1)
    const promptReplay = yield* gateway.execute(promptCall)
    expect((promptReplay.structured as Ofxp.CapabilityResponse).ok).toBe(true)
    expect(promptReplay.output).toContain("already committed")
    expect(supervisedPromptCalls).toBe(1)
    expect(lastRemoteCall?.context).toMatchObject({
      plane: "supervision",
      source: { kind: "external", principal: expect.stringMatching(/^oxp:/) },
    })

    const messagesDescriptor = yield* gateway.execute({ action: "describe", peerID: target.key.peerID, capability: "session.messages" })
    const messagesContract = messagesDescriptor.structured as Ofxp.CapabilityDescribeResponse
    expect(messagesContract.ok).toBe(true)
    if (!messagesContract.ok) throw new Error(messagesContract.error.message)
    const remoteMessages = yield* gateway.execute({
      action: "call",
      peerID: target.key.peerID,
      capability: "session.messages",
      contract: messagesContract.descriptor.contract,
      args: { sessionID: remoteSessionID, limit: 10 },
    })
    expect((remoteMessages.structured as Ofxp.CapabilityResponse).ok).toBe(true)
    expect(remoteMessages.output).toContain("remote session message body")

    const childrenDescriptor = yield* gateway.execute({ action: "describe", peerID: target.key.peerID, capability: "session.children" })
    const childrenContract = childrenDescriptor.structured as Ofxp.CapabilityDescribeResponse
    expect(childrenContract.ok).toBe(true)
    if (!childrenContract.ok) throw new Error(childrenContract.error.message)
    const remoteChildren = yield* gateway.execute({
      action: "call",
      peerID: target.key.peerID,
      capability: "session.children",
      contract: childrenContract.descriptor.contract,
      args: { sessionID: remoteSessionID, limit: 10, order: "created" },
    })
    expect((remoteChildren.structured as Ofxp.CapabilityResponse).ok).toBe(true)
    expect(remoteChildren.output).toContain(remoteChildID)
    expect(remoteChildren.output).toContain("session_created_desc")

    const currentGrant = yield* peers.get(source.key.peerID)
    const requestGrant = yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: currentGrant.info.grantRevision,
      grant: { ...currentGrant.grant, requestSupervision: true },
    })
    const requestCatalog = yield* gateway.execute({ action: "list", peerID: target.key.peerID, rootID: root.id })
    const requestCapabilities = requestCatalog.structured as Ofxp.CapabilityListResponse
    expect(requestCapabilities.ok).toBe(true)
    if (!requestCapabilities.ok) throw new Error(requestCapabilities.error.message)
    expect(requestCapabilities.capabilities.map((item) => item.id)).toEqual(expect.arrayContaining([
      "request.list",
      "request.permission.reply",
      "request.question.answer",
      "request.question.reject",
    ]))
    const requestDescriptor = yield* gateway.execute({ action: "describe", peerID: target.key.peerID, capability: "request.list" })
    const requestContract = requestDescriptor.structured as Ofxp.CapabilityDescribeResponse
    expect(requestContract.ok).toBe(true)
    if (!requestContract.ok) throw new Error(requestContract.error.message)
    const hiddenRequests = yield* gateway.execute({
      action: "call",
      peerID: target.key.peerID,
      rootID: root.id,
      capability: "request.list",
      contract: requestContract.descriptor.contract,
      args: { sessionID: outsideSessionID },
    })
    expect((hiddenRequests.structured as Ofxp.CapabilityResponse).ok).toBe(false)
    expect(hiddenRequests.output).not.toContain("Must remain outside the peer grant")
    const connectorForRequests = yield* config.get()
    expect(lastRemoteCall?.context).toMatchObject({
      plane: "supervision",
      sourcePeerID: source.key.peerID,
      source: { kind: "external", principal: `oxp:${connectorForRequests.connector.id}` },
    })

    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: requestGrant.info.grantRevision,
      grant: { ...requestGrant.grant, requestSupervision: false },
    })
    const requestRevoked = yield* gateway.execute({
      action: "call",
      peerID: target.key.peerID,
      rootID: root.id,
      capability: "request.list",
      contract: requestContract.descriptor.contract,
      args: { sessionID: remoteSessionID },
    })
    expect((requestRevoked.structured as Ofxp.CapabilityResponse).ok).toBe(false)

    const targetTrust = yield* peers.get(source.key.peerID)
    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: targetTrust.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, read: true },
    })
    const supervisionRevoked = yield* gateway.execute({
      action: "call",
      peerID: target.key.peerID,
      rootID: root.id,
      capability: "session.search",
      contract: searchContract.descriptor.contract,
      args: { query: "cross-runtime fixture", limit: 3 },
    })
    expect((supervisionRevoked.structured as Ofxp.CapabilityResponse).ok).toBe(false)
    const revokedReads = yield* Effect.all([
      gateway.execute({ action: "call", peerID: target.key.peerID, capability: "session.list", contract: listContract.descriptor.contract, args: { limit: 10 } }),
      gateway.execute({ action: "call", peerID: target.key.peerID, capability: "session.get", contract: getContract.descriptor.contract, args: { sessionID: remoteSessionID } }),
      gateway.execute({ action: "call", peerID: target.key.peerID, capability: "session.messages", contract: messagesContract.descriptor.contract, args: { sessionID: remoteSessionID, limit: 10 } }),
      gateway.execute({ action: "call", peerID: target.key.peerID, capability: "session.children", contract: childrenContract.descriptor.contract, args: { sessionID: remoteSessionID, limit: 10 } }),
    ])
    expect(revokedReads.map((item) => (item.structured as Ofxp.CapabilityResponse).ok)).toEqual([false, false, false, false])

    yield* config.setGrant({ integrations: false })
    const denied = yield* gateway.execute({ action: "roots", peerID: target.key.peerID }).pipe(Effect.flip)
    expect(denied._tag).toBe("OXP_AUTH_DENIED")
  }))
})
