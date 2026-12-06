import { describe, expect } from "bun:test"
import { $ } from "bun"
import { Database as BunDatabase } from "bun:sqlite"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Layer, Schema } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { OfxpInvocationReceiptTable } from "@opencode-ai/core/ofxp-invocation/sql"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { OfxpPeer } from "@opencode-ai/core/ofxp-peer"
import { OfxpIdentity } from "@opencode-ai/core/ofxp-peer/identity"
import { OfxpPairing } from "@opencode-ai/core/ofxp-peer/pairing"
import { Ofxp } from "@opencode-ai/schema/ofxp"
import { SessionID } from "@opencode-ai/schema/session-id"
import { MAX_SOURCE_BYTES } from "../../src/code/input-admission"
import { DockerProcess } from "../../src/docker/process"
import type { DockerTyped } from "../../src/docker/typed"
import { OfxpCapability } from "../../src/ofxp/capability"
import { OfxpCertificate } from "../../src/ofxp/certificate"
import { OfxpRoot } from "../../src/ofxp/root"
import { OfxpTransport } from "../../src/ofxp/transport"
import { ZipFile } from "../../src/tool/archive/zipfile"
import { makePdfFixture } from "../pdf/fixture"
import { tmpdir } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const dockerCalls: DockerTyped.RunInput[] = []
let surfaceFixture: ((input: DockerTyped.RunInput) => DockerTyped.RunResult) | undefined
let afterDockerCommand: ((input: DockerTyped.RunInput) => Effect.Effect<void>) | undefined
const fakeDocker = Layer.succeed(DockerProcess.Service, DockerProcess.Service.of({
  run: (input) => Effect.sync(() => {
    dockerCalls.push(input)
    if (surfaceFixture) return surfaceFixture(input)
    const args = input.argv
    const payload = args.includes("context") && args.includes("inspect")
      ? JSON.stringify({ Name: "fixture-local", Endpoints: { docker: { Host: "unix:///var/run/docker.sock" } } })
      : args.includes("context") && args.includes("show")
        ? "fixture-local"
        : args.includes("compose") && args.includes("version")
          ? JSON.stringify({ version: "fixture-compose" })
          : args.includes("compose") && args.includes("ls")
            ? "[]"
            : args.includes("version")
              ? JSON.stringify({ Client: { Version: "fixture-client" }, Server: { Version: "fixture-server" } })
              : undefined
    if (payload === undefined) throw new Error("Unexpected Docker fixture command")
    return { exitCode: 0, stdout: payload, stderr: "" }
  }).pipe(Effect.tap(() => afterDockerCommand?.(input) ?? Effect.void)),
}))
const layer = AppNodeBuilder.build(
  LayerNode.group([Database.node, FSUtil.node, OfxpPeer.node, OfxpRoot.node, OfxpCapability.node]),
  [[Database.node, Database.layerFromPath(":memory:")], [DockerProcess.node, fakeDocker]],
)
const it = testEffect(layer)

function identity(label: string) {
  const key = OfxpIdentity.generateKeyPair()
  return {
    key,
    identity: {
      id: key.peerID,
      realmID: `realm:${label.toLowerCase()}`,
      label,
      publicKeySpki: key.publicKeySpki,
      fingerprint: key.fingerprint,
    } satisfies Ofxp.PeerIdentity,
  }
}

function context(
  peerID: Ofxp.PeerID,
  invocationID = Ofxp.InvocationID.create(),
  sourceSessionID = SessionID.descending(),
): Ofxp.InvocationContext {
  return {
    invocationID,
    traceID: Ofxp.TraceID.create(),
    sourcePeerID: peerID,
    sourceSessionID,
    plane: "augmentation",
    hopCount: 0,
  }
}

function call(
  peerID: Ofxp.PeerID,
  rootID: Ofxp.RootID,
  args: unknown,
  contract: string,
  capability: Ofxp.CapabilityID = "read",
  invocationID?: Ofxp.InvocationID,
  sourceSessionID?: SessionID,
): Ofxp.CapabilityCall {
  return { context: context(peerID, invocationID, sourceSessionID), rootID, capability, contract, args }
}

async function describeCapability(connection: OfxpTransport.ClientConnection, capability: Ofxp.CapabilityID) {
  const response = Schema.decodeUnknownSync(Ofxp.CapabilityDescribeResponse)(
    await connection.request<unknown>("capability.describe", { capability }),
    { onExcessProperty: "error" },
  )
  if (!response.ok) throw new Error(response.error.message)
  return response.descriptor
}

function hello(identity: Ofxp.PeerIdentity): Ofxp.Hello {
  return {
    protocolMin: 1,
    protocolMax: 1,
    peerID: identity.id,
    realmID: identity.realmID,
    openforkVersion: "test",
    surfaceFingerprint: "sha256:test",
    features: {
      pairing: true,
      capabilityExchange: true,
      messaging: false,
      supervision: false,
      delegation: false,
    },
  }
}

function shQuote(value: string) {
  return `'${value.replaceAll("'", `'\"'\"'`)}'`
}

function nodeCommand(script: string) {
  if (process.platform === "win32") {
    if (script.includes('"')) throw new Error("Windows OFXP process test scripts must not contain double quotes")
    return `"${process.execPath}" -e "${script}"`
  }
  return `${shQuote(process.execPath)} -e ${shQuote(script)}`
}

function invocationDigest(parts: readonly string[]) {
  const hash = createHash("sha256")
  for (const part of parts) {
    const bytes = Buffer.byteLength(part, "utf8")
    hash.update(String(bytes), "ascii").update(":", "ascii").update(part, "utf8")
  }
  return `sha256:${hash.digest("hex")}`
}

describe("OFXP capability exchange", () => {
  it.live("uses the shared Docker executor from a peer and Code without widening read/process grants", Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
    const repo = path.join(tmp.path, "docker-repo")
    yield* Effect.promise(() => fs.mkdir(repo))
    const source = identity("Docker Peer")
    const peers = yield* OfxpPeer.Service
    const roots = yield* OfxpRoot.Service
    const capabilities = yield* OfxpCapability.Service
    const trusted = yield* peers.trust({ identity: source.identity })
    const peer = { peerID: source.key.peerID, fingerprint: source.key.fingerprint, publicKeySpki: source.key.publicKeySpki }
    const setGrant = (expectedRevision: number, read: boolean, process: boolean) => peers.setGrant({
      peerID: source.key.peerID, expectedRevision, grant: { ...Ofxp.DENY_GRANT, code: true, read, process },
    })
    let granted = yield* setGrant(trusted.info.grantRevision, true, true)
    const root = yield* roots.approve(source.key.peerID, repo, "docker-repo")
    const describe = (capability: string) => capabilities.dispatch(peer, "capability.describe", { capability }).pipe(
      Effect.map(Schema.decodeUnknownSync(Ofxp.CapabilityDescribeResponse)),
    )
    const docker = yield* describe("docker")
    const code = yield* describe("code")
    if (!docker.ok || !code.ok) throw new Error("Docker and Code must be discoverable with both grants")
    const dispatch = (id: string, contract: string, args: unknown, signal?: AbortSignal) => capabilities.dispatch(
      peer, "capability.call", call(source.key.peerID, root.id, args, contract, id), signal,
    ).pipe(Effect.map(Schema.decodeUnknownSync(Ofxp.CapabilityResponse)))
    const direct = () => dispatch("docker", docker.descriptor.contract, { action: "status" })
    const codeCall = (args: unknown) => dispatch("code", code.descriptor.contract, args)
    const run = () => codeCall({ action: "run", code: 'return await call("docker", { action: "status" })' })
    const preview = { action: "plan", project: "fixture-app", container: "c".repeat(64), operation: "restart" }
    const searched = yield* codeCall({ action: "search", query: "docker" })
    if (!searched.ok) throw new Error(searched.error.message)
    expect(searched.result.output).toContain('"docker"')
    const described = yield* codeCall({ action: "describe", ref: "docker" })
    if (!described.ok) throw new Error(described.error.message)
    expect(described.result.output).toContain("docker")
    const before = dockerCalls.length
    for (const [read, process] of [[true, false], [false, true]] as const) {
      granted = yield* setGrant(granted.info.grantRevision, read, process)
      const hidden = yield* describe("docker")
      expect(hidden.ok).toBe(false)
      const denied = yield* direct()
      expect(denied.ok).toBe(false)
      if (denied.ok) throw new Error("Docker must deny absent leaf authority")
      expect(denied.error.code).toBe("AUTHORITY_DENIED")
      const deniedPlan = yield* dispatch("docker", docker.descriptor.contract, preview)
      expect(deniedPlan.ok).toBe(false)
      if (deniedPlan.ok) throw new Error("Docker preview must deny missing leaf authority")
      expect(deniedPlan.error.code).toBe("AUTHORITY_DENIED")
      const deniedCode = yield* run()
      if (!deniedCode.ok) throw new Error(deniedCode.error.message)
      expect(JSON.parse(deniedCode.result.output)).toMatchObject({ ok: false, error: { kind: "ToolFailure" } })
      expect(dockerCalls).toHaveLength(before)
    }
    granted = yield* setGrant(granted.info.grantRevision, true, true)
    const ordinary = yield* direct()
    if (!ordinary.ok) throw new Error(ordinary.error.message)
    expect(ordinary.result.output).toContain("fixture-server")
    expect(ordinary.result.metadata).toMatchObject({ authority: "read+process", mutation: { attempted: false, committed: false } })
    const composed = yield* run()
    if (!composed.ok) throw new Error(composed.error.message)
    expect(JSON.parse(composed.result.output)).toMatchObject({ ok: true })
    expect(composed.result.output).toContain("fixture-server")
    expect(JSON.stringify(composed)).not.toContain(repo)
    expect(dockerCalls.length).toBeGreaterThan(before)
    const { cases, createDockerSurfaceFixture, FIXTURE_SECRET } = yield* Effect.promise(() => import("../docker/surface-fixture"))
    surfaceFixture = yield* Effect.promise(() => createDockerSurfaceFixture(repo))
    yield* Effect.gen(function* () {
      for (const { input, marker } of cases) {
        const ordinary = yield* dispatch("docker", docker.descriptor.contract, input)
        if (!ordinary.ok) throw new Error(input.action + ": " + ordinary.error.message)
        expect(ordinary.result.output, input.action).toContain(marker)
        expect(JSON.stringify(ordinary), input.action).not.toContain(FIXTURE_SECRET)
        const composed = yield* codeCall({ action: "run", code: 'return await call("docker", ' + JSON.stringify(input) + ')' })
        if (!composed.ok) throw new Error(input.action + ": " + composed.error.message)
        expect(JSON.parse(composed.result.output), input.action).toMatchObject({ ok: true })
        expect(composed.result.output, input.action).toContain(marker)
        expect(composed.result.output, input.action).not.toContain(FIXTURE_SECRET)
      }
      const structured = yield* codeCall({
        action: "run",
        code: 'const d = await call("docker", { action: "containers", project: "fixture-app" }); return { id: d.observations.rows[0].id, health: d.observations.rows[0].health, version: d.observations.version }',
      })
      if (!structured.ok) throw new Error(structured.error.message)
      expect(JSON.parse(structured.result.output)).toMatchObject({ ok: true, value: { id: "c".repeat(64), health: "unhealthy", version: 1 } })
      const count = dockerCalls.length
      const blocked = yield* codeCall({ action: "run", code: 'return await call("docker", ' + JSON.stringify({ ...preview, action: "apply" }) + ')' })
      if (!blocked.ok) throw new Error(blocked.error.message)
      expect(JSON.parse(blocked.result.output)).toMatchObject({ ok: false })
      expect(dockerCalls).toHaveLength(count)
    }).pipe(Effect.ensuring(Effect.sync(() => { surfaceFixture = undefined })))
    const controller = new AbortController()
    controller.abort()
    const cancelled = yield* dispatch("docker", docker.descriptor.contract, { action: "status" }, controller.signal)
    if (cancelled.ok) throw new Error("Docker must respect cancellation")
    expect(cancelled.error.code).toBe("CANCELLED")
    const count = dockerCalls.length
    afterDockerCommand = (input) => input.argv.includes("show")
      ? setGrant(granted.info.grantRevision, true, false).pipe(Effect.orDie, Effect.tap((next) => Effect.sync(() => { granted = next })), Effect.asVoid)
      : Effect.void
    const revoked = yield* direct().pipe(Effect.ensuring(Effect.sync(() => { afterDockerCommand = undefined })))
    expect(revoked.ok).toBe(false)
    if (revoked.ok) throw new Error("Docker must stop after grant revision changes")
    expect(["STALE_GRANT", "AUTHORITY_DENIED"]).toContain(revoked.error.code)
    expect(dockerCalls).toHaveLength(count + 1)
    granted = yield* setGrant(granted.info.grantRevision, true, true)
    afterDockerCommand = (input) => input.argv.includes("ls")
      ? setGrant(granted.info.grantRevision, false, true).pipe(Effect.orDie, Effect.asVoid)
      : Effect.void
    const revokedCode = yield* run().pipe(Effect.ensuring(Effect.sync(() => { afterDockerCommand = undefined })))
    if (!revokedCode.ok) throw new Error(revokedCode.error.message)
    expect(JSON.parse(revokedCode.result.output)).toMatchObject({ ok: false, error: { kind: "ToolFailure" } })
    expect(revokedCode.result.output).not.toContain("fixture-server")
  }), 30_000)

  it.live("refuses clipboard discovery and executable dispatch for a peer with broad read/write grants", Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
    const source = identity("Clipboard-negative-peer")
    const peers = yield* OfxpPeer.Service
    const roots = yield* OfxpRoot.Service
    const capabilities = yield* OfxpCapability.Service
    const trusted = yield* peers.trust({ identity: source.identity })
    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: trusted.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, read: true, write: true },
    })
    const root = yield* roots.approve(source.key.peerID, tmp.path, "fixture")
    const peer = { peerID: source.key.peerID } as Parameters<OfxpCapability.Interface["dispatch"]>[0]
    const listing = Schema.decodeUnknownSync(Ofxp.CapabilityListResponse)(
      yield* capabilities.dispatch(peer, "capability.list", { rootID: root.id }),
    )
    expect(listing.ok).toBe(true)
    if (!listing.ok) throw new Error(listing.error.message)
    expect(listing.capabilities.map((item) => item.id)).not.toContain("clipboard")

    const described = Schema.decodeUnknownSync(Ofxp.CapabilityDescribeResponse)(
      yield* capabilities.dispatch(peer, "capability.describe", { capability: "clipboard" }),
    )
    expect(described.ok).toBe(false)

    const canary = "private-ofxp-clipboard-negative"
    const attempted = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(source.key.peerID, root.id, { action: "write_text", text: canary }, "unauthorized", "clipboard"),
      ),
    )
    expect(attempted.ok).toBe(false)
    expect(JSON.stringify(attempted)).not.toContain(canary)
  }))

  it.live("executes a TLS-authenticated remote read only inside the calling peer's approved root", Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
    const repo = path.join(tmp.path, "repo")
    yield* Effect.promise(() => fs.mkdir(path.join(repo, "src"), { recursive: true }))
    yield* Effect.promise(() => fs.writeFile(path.join(repo, "src", "hello.txt"), "remote hello\nsecond line\n"))
    yield* Effect.promise(() => fs.writeFile(path.join(repo, "src", "long.txt"), "x".repeat(1999) + "😀" + "TAIL\nNEXT\n"))
    yield* Effect.promise(() =>
      fs.writeFile(path.join(repo, "src", "symbols.ts"), "export function remoteSymbol(value: number) { return value + 1 }\n"),
    )

    const source = identity("Machine A")
    const target = identity("Machine B")
    const peers = yield* OfxpPeer.Service
    const roots = yield* OfxpRoot.Service
    const capabilities = yield* OfxpCapability.Service

    const trusted = yield* peers.trust({ identity: source.identity })
    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: trusted.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, read: true },
    })
    const root = yield* roots.approve(source.key.peerID, repo, "repo")

    const targetMaterial = yield* Effect.promise(() => OfxpCertificate.issue(target.key))
    const sourceMaterial = yield* Effect.promise(() => OfxpCertificate.issue(source.key))
    const endpoint = yield* Effect.acquireRelease(
      Effect.promise(() =>
        OfxpTransport.start({
          material: targetMaterial,
          identity: target.identity,
          hello: hello(target.identity),
          pairing: new OfxpPairing.Coordinator(target.identity),
          host: "127.0.0.1",
          application: ({ peer, method, body, signal }) => Effect.runPromise(capabilities.dispatch(peer, method, body, signal)),
        }),
      ),
      (value) => Effect.promise(() => value.stop()),
    )
    const connection = yield* Effect.acquireRelease(
      Effect.promise(() =>
        OfxpTransport.ClientConnection.connect({
          material: sourceMaterial,
          host: endpoint.host,
          port: endpoint.port,
          expectedPeerID: target.key.peerID,
        }),
      ),
      (value) => Effect.promise(() => value.close()),
    )

    const listedRoots = Schema.decodeUnknownSync(Ofxp.RootListResponse)(
      yield* Effect.promise(() => connection.request<unknown>("root.list")),
      { onExcessProperty: "error" },
    )
    expect(listedRoots.ok).toBe(true)
    if (!listedRoots.ok) throw new Error(listedRoots.error.message)
    expect(listedRoots.roots).toEqual([root])
    expect(JSON.stringify(listedRoots)).not.toContain(repo)
    expect(Object.keys(listedRoots.roots[0] ?? {}).sort()).toEqual(["alias", "approvedAt", "available", "id", "source"])

    const listed = Schema.decodeUnknownSync(Ofxp.CapabilityListResponse)(
      yield* Effect.promise(() => connection.request<unknown>("capability.list", { rootID: root.id })),
      { onExcessProperty: "error" },
    )
    expect(listed.ok).toBe(true)
    if (!listed.ok) throw new Error(listed.error.message)
    expect(listed.capabilities.map((item) => item.id)).toEqual(["read", "find", "project", "skill", "archive", "pdf", "json", "sqlite", "memory", "refactor", "symbols", "lsp", "typecheck", "test"])
    const readDescriptor = yield* Effect.promise(() => describeCapability(connection, "read"))
    const memoryDescriptor = yield* Effect.promise(() => describeCapability(connection, "memory"))
    const symbolsDescriptor = yield* Effect.promise(() => describeCapability(connection, "symbols"))
    const lspDescriptor = yield* Effect.promise(() => describeCapability(connection, "lsp"))

    const response = yield* Effect.promise(() =>
      connection.request<unknown>(
        "capability.call",
        call(source.key.peerID, root.id, { path: "src/hello.txt", offset: 2, limit: 1 }, readDescriptor.contract),
      ),
    )
    const parsed = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(response, { onExcessProperty: "error" })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) throw new Error(parsed.error.message)
    expect(parsed.result.output).toContain("2: second line")
    expect(parsed.result.output).toContain("/repo/src/hello.txt")
    expect(JSON.stringify(parsed)).not.toContain(repo)
    const long = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* Effect.promise(() => connection.request<unknown>(
        "capability.call",
        call(source.key.peerID, root.id, { path: "src/long.txt" }, readDescriptor.contract),
      )), { onExcessProperty: "error" },
    )
    if (!long.ok) throw new Error(long.error.message)
    expect(long.result.metadata).toMatchObject({ truncated: true, continuation: { offset: 1, columnOffset: 2000, limit: 1 } })
    expect(long.result.metadata).not.toHaveProperty("nextOffset")
    const continuation = (long.result.metadata as Record<string, unknown>).continuation as Record<string, unknown>
    const resumed = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* Effect.promise(() => connection.request<unknown>(
        "capability.call",
        call(source.key.peerID, root.id, { path: "src/long.txt", ...continuation }, readDescriptor.contract),
      )), { onExcessProperty: "error" },
    )
    if (!resumed.ok) throw new Error(resumed.error.message)
    expect(resumed.result.output).toContain("😀TAIL")
    expect(resumed.result.metadata).toMatchObject({ nextOffset: 2, truncated: true })

    // Actual TLS OFXP augmentation entrypoint: a huge caller query cannot
    // escape either as rendered output or through the remote result envelope.
    // Read permission does not implicitly grant Session supervision.
    const oversizedMemoryQuery = "OFXP-AX-UNTRUSTED-EXCESSIVE-QUERY" + "z".repeat(70_000)
    const memoryResponse = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* Effect.promise(() =>
        connection.request<unknown>(
          "capability.call",
          call(source.key.peerID, root.id, {
            action: "search", query: oversizedMemoryQuery, sources: "memory",
          }, memoryDescriptor.contract, "memory"),
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(memoryResponse.ok).toBe(true)
    if (!memoryResponse.ok) throw new Error(memoryResponse.error.message)
    expect(JSON.parse(memoryResponse.result.output)).toMatchObject({
      status: "budget-exhausted",
      recovery: { scope: "invocation", status: "exhausted" },
    })
    expect(JSON.stringify(memoryResponse)).not.toContain("OFXP-AX-UNTRUSTED-EXCESSIVE-QUERY")

    const symbols = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* Effect.promise(() =>
        connection.request<unknown>(
          "capability.call",
          call(
            source.key.peerID,
            root.id,
            { action: "search", query: "remoteSymbol", path: "src", lang: "ts" },
            symbolsDescriptor.contract,
            "symbols",
          ),
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(symbols.ok).toBe(true)
    if (!symbols.ok) throw new Error(symbols.error.message)
    expect(symbols.result.output).toContain("remoteSymbol")
    expect(symbols.result.output).toContain("symbols.ts")
    expect(JSON.stringify(symbols)).not.toContain(repo)

    const lsp = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* Effect.promise(() =>
        connection.request<unknown>(
          "capability.call",
          call(
            source.key.peerID,
            root.id,
            { operation: "documentSymbol", filePath: "src/symbols.ts", line: 1, character: 1 },
            lspDescriptor.contract,
            "lsp",
          ),
        ),
      ),
      { onExcessProperty: "error" },
    )
    if (!lsp.ok) {
      // CI does not guarantee an installed language server, but reaching the
      // shared runtime must never look like an unimplemented OFXP capability.
      expect(["NOT_FOUND", "DEPENDENCY_UNAVAILABLE"]).toContain(lsp.error.code)
    } else {
      expect(JSON.stringify(lsp)).not.toContain(repo)
    }

    const stale = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* Effect.promise(() =>
        connection.request<unknown>(
          "capability.call",
          call(source.key.peerID, root.id, { path: "src/hello.txt" }, "broker-v1:000000000000000000000000"),
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(stale.ok).toBe(false)
    if (stale.ok) throw new Error("expected stale contract rejection")
    expect(stale.error.code).toBe("STALE_CONTRACT")

    const traversal = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* Effect.promise(() =>
        connection.request<unknown>(
          "capability.call",
          call(source.key.peerID, root.id, { path: "../outside.txt" }, readDescriptor.contract),
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(traversal.ok).toBe(false)
    if (traversal.ok) throw new Error("expected traversal denial")
    expect(traversal.error.code).toBe("INVALID_REQUEST")

    const missingRoot = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* Effect.promise(() =>
        connection.request<unknown>(
          "capability.call",
          call(source.key.peerID, Ofxp.RootID.create(), { path: "src/hello.txt" }, readDescriptor.contract),
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(missingRoot.ok).toBe(false)
    if (missingRoot.ok) throw new Error("expected missing-root denial")
    expect(missingRoot.error.code).toBe("ROOT_NOT_FOUND")
  }))

  it.live(
    "executes Code Mode across the authenticated OFXP transport",
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
      const repo = path.join(tmp.path, "repo")
      yield* Effect.promise(() => fs.mkdir(repo, { recursive: true }))
      yield* Effect.promise(() => fs.writeFile(path.join(repo, "a.txt"), "ofxp code over tls\n"))

      const source = identity("Code Source")
      const target = identity("Code Target")
      const peers = yield* OfxpPeer.Service
      const roots = yield* OfxpRoot.Service
      const capabilities = yield* OfxpCapability.Service
      const trusted = yield* peers.trust({ identity: source.identity })
      yield* peers.setGrant({
        peerID: source.key.peerID,
        expectedRevision: trusted.info.grantRevision,
        grant: { ...Ofxp.DENY_GRANT, code: true, read: true },
      })
      const root = yield* roots.approve(source.key.peerID, repo, "repo")

      const targetMaterial = yield* Effect.promise(() => OfxpCertificate.issue(target.key))
      const sourceMaterial = yield* Effect.promise(() => OfxpCertificate.issue(source.key))
      const endpoint = yield* Effect.acquireRelease(
        Effect.promise(() =>
          OfxpTransport.start({
            material: targetMaterial,
            identity: target.identity,
            hello: hello(target.identity),
            pairing: new OfxpPairing.Coordinator(target.identity),
            host: "127.0.0.1",
            application: ({ peer, method, body, signal }) => Effect.runPromise(capabilities.dispatch(peer, method, body, signal)),
          }),
        ),
        (value) => Effect.promise(() => value.stop()),
      )
      const connection = yield* Effect.acquireRelease(
        Effect.promise(() =>
          OfxpTransport.ClientConnection.connect({
            material: sourceMaterial,
            host: endpoint.host,
            port: endpoint.port,
            expectedPeerID: target.key.peerID,
          }),
        ),
        (value) => Effect.promise(() => value.close()),
      )

      const listed = Schema.decodeUnknownSync(Ofxp.CapabilityListResponse)(
        yield* Effect.promise(() => connection.request<unknown>("capability.list", { rootID: root.id })),
        { onExcessProperty: "error" },
      )
      expect(listed.ok).toBe(true)
      if (!listed.ok) throw new Error(listed.error.message)
      expect(listed.capabilities.map((item) => item.id)).toContain("code")

      const descriptor = yield* Effect.promise(() => describeCapability(connection, "code"))
      const response = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
        yield* Effect.promise(() =>
          connection.request<unknown>(
            "capability.call",
            call(
              source.key.peerID,
              root.id,
              { action: "run", code: 'return await call("read", { path: "a.txt" })' },
              descriptor.contract,
              "code",
            ),
          ),
        ),
        { onExcessProperty: "error" },
      )
      expect(response.ok).toBe(true)
      if (!response.ok) throw new Error(response.error.message)
      const codeResult = JSON.parse(response.result.output) as { ok?: boolean; value?: string }
      expect(codeResult.ok).toBe(true)
      expect(codeResult.value).toContain("ofxp code over tls")

      const oversizedInvocation = Ofxp.InvocationID.create()
      const rejected = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
        yield* Effect.promise(() =>
          connection.request<unknown>(
            "capability.call",
            call(
              source.key.peerID,
              root.id,
              { action: "run", code: "x".repeat(MAX_SOURCE_BYTES + 1) },
              descriptor.contract,
              "code",
              oversizedInvocation,
            ),
          ),
        ),
        { onExcessProperty: "error" },
      )
      expect(rejected.ok).toBe(false)
      if (rejected.ok) throw new Error("expected oversized Code request rejection")
      expect(rejected.error.code).toBe("INVALID_REQUEST")
      expect(rejected.error.message).toContain(`${MAX_SOURCE_BYTES}-byte source limit`)

      const absentReceipt = Schema.decodeUnknownSync(Ofxp.ReceiptGetResponse)(
        yield* Effect.promise(() => connection.request<unknown>("receipt.get", { invocationID: oversizedInvocation })),
        { onExcessProperty: "error" },
      )
      expect(absentReceipt.ok).toBe(false)
      if (absentReceipt.ok) throw new Error("invalid Code request must not create a receipt")
      expect(absentReceipt.error.code).toBe("NOT_FOUND")
    }),
    { timeout: 20_000 },
  )

  it.live("does not trust a sourcePeerID claimed in JSON when TLS authenticated a different peer", Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
    const repo = path.join(tmp.path, "repo")
    yield* Effect.promise(() => fs.mkdir(repo, { recursive: true }))
    yield* Effect.promise(() => fs.writeFile(path.join(repo, "a.txt"), "a\n"))

    const source = identity("Actual")
    const spoofed = identity("Claimed")
    const peers = yield* OfxpPeer.Service
    const roots = yield* OfxpRoot.Service
    const capabilities = yield* OfxpCapability.Service
    const trusted = yield* peers.trust({ identity: source.identity })
    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: trusted.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, read: true },
    })
    const root = yield* roots.approve(source.key.peerID, repo, "repo")

    const descriptorRaw = yield* capabilities.dispatch(
      { peerID: source.key.peerID, fingerprint: source.key.fingerprint, publicKeySpki: source.key.publicKeySpki },
      "capability.describe",
      { capability: "read" },
    )
    const descriptorResponse = Schema.decodeUnknownSync(Ofxp.CapabilityDescribeResponse)(descriptorRaw, {
      onExcessProperty: "error",
    })
    if (!descriptorResponse.ok) throw new Error(descriptorResponse.error.message)

    const result = yield* capabilities.dispatch(
      { peerID: source.key.peerID, fingerprint: source.key.fingerprint, publicKeySpki: source.key.publicKeySpki },
      "capability.call",
      call(spoofed.key.peerID, root.id, { path: "a.txt" }, descriptorResponse.descriptor.contract),
    )
    const parsed = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(result, { onExcessProperty: "error" })
    expect(parsed.ok).toBe(false)
    if (parsed.ok) throw new Error("expected identity mismatch")
    expect(parsed.error.code).toBe("IDENTITY_MISMATCH")
  }))

  it.live("keeps deny-by-default authority for a separately paired peer", Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
    const repo = path.join(tmp.path, "repo")
    yield* Effect.promise(() => fs.mkdir(repo, { recursive: true }))
    yield* Effect.promise(() => fs.writeFile(path.join(repo, "a.txt"), "a\n"))
    const remote = identity("No Read")
    const reader = identity("Reader")
    const peers = yield* OfxpPeer.Service
    const roots = yield* OfxpRoot.Service
    const capabilities = yield* OfxpCapability.Service
    yield* peers.trust({ identity: remote.identity })
    const root = yield* roots.approve(remote.key.peerID, repo, "repo")
    const trustedReader = yield* peers.trust({ identity: reader.identity })
    yield* peers.setGrant({
      peerID: reader.key.peerID,
      expectedRevision: trustedReader.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, read: true },
    })
    const descriptorRaw = yield* capabilities.dispatch(
      { peerID: reader.key.peerID, fingerprint: reader.key.fingerprint, publicKeySpki: reader.key.publicKeySpki },
      "capability.describe",
      { capability: "read" },
    )
    const descriptorResponse = Schema.decodeUnknownSync(Ofxp.CapabilityDescribeResponse)(descriptorRaw, {
      onExcessProperty: "error",
    })
    if (!descriptorResponse.ok) throw new Error(descriptorResponse.error.message)

    const result = yield* capabilities.dispatch(
      { peerID: remote.key.peerID, fingerprint: remote.key.fingerprint, publicKeySpki: remote.key.publicKeySpki },
      "capability.call",
      call(remote.key.peerID, root.id, { path: "a.txt" }, descriptorResponse.descriptor.contract),
    )
    const parsed = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(result, { onExcessProperty: "error" })
    expect(parsed.ok).toBe(false)
    if (parsed.ok) throw new Error("expected authority denial")
    expect(parsed.error.code).toBe("AUTHORITY_DENIED")
  }))

  it.live("runs stateless Code without widening peer grants and preserves parent receipt safety", Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
    const repo = path.join(tmp.path, "repo")
    yield* Effect.promise(() => fs.mkdir(repo, { recursive: true }))
    yield* Effect.promise(() => fs.writeFile(path.join(repo, "a.txt"), "remote code read\n"))

    const source = identity("Code Peer")
    const peers = yield* OfxpPeer.Service
    const roots = yield* OfxpRoot.Service
    const capabilities = yield* OfxpCapability.Service
    const trusted = yield* peers.trust({ identity: source.identity })
    const codeGrant = yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: trusted.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, code: true },
    })
    const root = yield* roots.approve(source.key.peerID, repo, "repo")
    const peer = { peerID: source.key.peerID, fingerprint: source.key.fingerprint, publicKeySpki: source.key.publicKeySpki }

    const listed = Schema.decodeUnknownSync(Ofxp.CapabilityListResponse)(
      yield* capabilities.dispatch(peer, "capability.list", { rootID: root.id }),
      { onExcessProperty: "error" },
    )
    expect(listed.ok).toBe(true)
    if (!listed.ok) throw new Error(listed.error.message)
    expect(listed.capabilities.map((item) => item.id)).toContain("code")
    expect(listed.capabilities.map((item) => item.id)).not.toContain("read")

    const described = Schema.decodeUnknownSync(Ofxp.CapabilityDescribeResponse)(
      yield* capabilities.dispatch(peer, "capability.describe", { capability: "code" }),
      { onExcessProperty: "error" },
    )
    expect(described.ok).toBe(true)
    if (!described.ok) throw new Error(described.error.message)

    const deniedInvocation = Ofxp.InvocationID.create()
    const denied = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { action: "run", code: 'return await call("read", { path: "a.txt" })' },
          described.descriptor.contract,
          "code",
          deniedInvocation,
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(denied.ok).toBe(true)
    if (!denied.ok) throw new Error(denied.error.message)
    const deniedResult = JSON.parse(denied.result.output) as { ok?: boolean; error?: { kind?: string; message?: string } }
    expect(deniedResult.ok).toBe(false)
    expect(deniedResult.error?.kind).toBe("ToolFailure")
    expect(deniedResult.error?.message).toContain("not callable from Code: read")

    const deniedReceipt = Schema.decodeUnknownSync(Ofxp.ReceiptGetResponse)(
      yield* capabilities.dispatch(peer, "receipt.get", { invocationID: deniedInvocation }),
      { onExcessProperty: "error" },
    )
    expect(deniedReceipt.ok).toBe(true)
    if (!deniedReceipt.ok) throw new Error(deniedReceipt.error.message)
    expect(deniedReceipt.receipt.state).toBe("failed")

    const cancelledInvocation = Ofxp.InvocationID.create()
    const cancelledController = new AbortController()
    cancelledController.abort()
    const cancelled = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { action: "run", code: "return 1" },
          described.descriptor.contract,
          "code",
          cancelledInvocation,
        ),
        cancelledController.signal,
      ),
      { onExcessProperty: "error" },
    )
    expect(cancelled.ok).toBe(false)
    if (cancelled.ok) throw new Error("expected cancelled Code invocation")
    expect(cancelled.error.code).toBe("CANCELLED")
    const cancelledReceipt = Schema.decodeUnknownSync(Ofxp.ReceiptGetResponse)(
      yield* capabilities.dispatch(peer, "receipt.get", { invocationID: cancelledInvocation }),
      { onExcessProperty: "error" },
    )
    expect(cancelledReceipt.ok).toBe(true)
    if (!cancelledReceipt.ok) throw new Error(cancelledReceipt.error.message)
    expect(cancelledReceipt.receipt.state).toBe("cancelled")

    const readGrant = yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: codeGrant.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, code: true, read: true },
    })

    const allowedInvocation = Ofxp.InvocationID.create()
    const allowed = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { action: "run", code: 'return await call("read", { path: "a.txt" })' },
          described.descriptor.contract,
          "code",
          allowedInvocation,
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(allowed.ok).toBe(true)
    if (!allowed.ok) throw new Error(allowed.error.message)
    expect((JSON.parse(allowed.result.output) as { ok?: boolean }).ok).toBe(true)

    const allowedReceipt = Schema.decodeUnknownSync(Ofxp.ReceiptGetResponse)(
      yield* capabilities.dispatch(peer, "receipt.get", { invocationID: allowedInvocation }),
      { onExcessProperty: "error" },
    )
    expect(allowedReceipt.ok).toBe(true)
    if (!allowedReceipt.ok) throw new Error(allowedReceipt.error.message)
    expect(allowedReceipt.receipt.state).toBe("committed")

    const boundedInvocation = Ofxp.InvocationID.create()
    const bounded = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { action: "run", code: `return '"'.repeat(200000)` },
          described.descriptor.contract,
          "code",
          boundedInvocation,
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(bounded.ok).toBe(true)
    if (!bounded.ok) throw new Error(bounded.error.message)
    expect(bounded.result.output.length).toBeLessThanOrEqual(128 * 1024)
    const boundedResult = JSON.parse(bounded.result.output) as { truncated?: boolean; sourceHash?: string }
    expect(boundedResult.truncated).toBe(true)
    expect(typeof boundedResult.sourceHash).toBe("string")

    const replay = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { action: "run", code: 'return await call("read", { path: "a.txt" })' },
          described.descriptor.contract,
          "code",
          allowedInvocation,
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(replay.ok).toBe(false)
    if (replay.ok) throw new Error("expected duplicate Code invocation rejection")
    expect(replay.error.code).toBe("CONFLICT")

    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: readGrant.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, code: true, write: true },
    })
    const writeInvocation = Ofxp.InvocationID.create()
    const wrote = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { action: "run", code: 'return await call("write", { path: "from-code.txt", content: "written by code\\n" })' },
          described.descriptor.contract,
          "code",
          writeInvocation,
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(wrote.ok).toBe(true)
    if (!wrote.ok) throw new Error(wrote.error.message)
    expect((JSON.parse(wrote.result.output) as { ok?: boolean }).ok).toBe(true)
    expect(yield* Effect.promise(() => fs.readFile(path.join(repo, "from-code.txt"), "utf8"))).toBe("written by code\n")
    const writeReceipt = Schema.decodeUnknownSync(Ofxp.ReceiptGetResponse)(
      yield* capabilities.dispatch(peer, "receipt.get", { invocationID: writeInvocation }),
      { onExcessProperty: "error" },
    )
    expect(writeReceipt.ok).toBe(true)
    if (!writeReceipt.ok) throw new Error(writeReceipt.error.message)
    expect(writeReceipt.receipt).toMatchObject({ operation: "code.run", state: "committed" })
    // The generated write can only succeed if it used a distinct child
    // InvocationID: reusing writeInvocation would collide with the already
    // admitted code.run receipt before the write owner could mutate the file.
  }))

  it.live("keeps the Code parent ambiguous when cancellation follows a mutating child boundary", Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
    const repo = path.join(tmp.path, "repo")
    yield* Effect.promise(() => fs.mkdir(repo, { recursive: true }))

    const source = identity("Cancelled Mutating Code Peer")
    const peers = yield* OfxpPeer.Service
    const roots = yield* OfxpRoot.Service
    const capabilities = yield* OfxpCapability.Service
    const trusted = yield* peers.trust({ identity: source.identity })
    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: trusted.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, code: true, process: true },
    })
    const root = yield* roots.approve(source.key.peerID, repo, "repo")
    const peer = { peerID: source.key.peerID, fingerprint: source.key.fingerprint, publicKeySpki: source.key.publicKeySpki }
    const codeDescriptor = Schema.decodeUnknownSync(Ofxp.CapabilityDescribeResponse)(
      yield* capabilities.dispatch(peer, "capability.describe", { capability: "code" }),
      { onExcessProperty: "error" },
    )
    expect(codeDescriptor.ok).toBe(true)
    if (!codeDescriptor.ok) throw new Error(codeDescriptor.error.message)

    const sentinel = path.join(repo, "mutating-child-started.txt")
    const childCommand = nodeCommand(
      "require('node:fs').writeFileSync('mutating-child-started.txt','started');setTimeout(()=>{},2000)",
    )
    const sourceSessionID = SessionID.descending()
    const invocationID = Ofxp.InvocationID.create()
    const controller = new AbortController()
    const pending = Effect.runPromise(
      capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          {
            action: "run",
            code: `return await call("process", ${JSON.stringify({
              action: "start",
              command: childCommand,
              mode: "foreground",
              yieldMs: 30_000,
            })})`,
          },
          codeDescriptor.descriptor.contract,
          "code",
          invocationID,
          sourceSessionID,
        ),
        controller.signal,
      ),
    )

    const crossedMutationBoundary = yield* Effect.promise(async () => {
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline) {
        try {
          await fs.access(sentinel)
          return true
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
      }
      return false
    })
    expect(crossedMutationBoundary).toBe(true)
    controller.abort()

    const cancelled = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* Effect.promise(() => pending),
      { onExcessProperty: "error" },
    )
    expect(cancelled.ok).toBe(false)
    if (cancelled.ok) throw new Error("expected ambiguous Code cancellation")
    expect(cancelled.error.code).toBe("AMBIGUOUS_COMMIT")

    const parentReceipt = Schema.decodeUnknownSync(Ofxp.ReceiptGetResponse)(
      yield* capabilities.dispatch(peer, "receipt.get", { invocationID }),
      { onExcessProperty: "error" },
    )
    expect(parentReceipt.ok).toBe(true)
    if (!parentReceipt.ok) throw new Error(parentReceipt.error.message)
    expect(parentReceipt.receipt).toMatchObject({ operation: "code.run", state: "started" })

    // The child process is intentionally left alive by parent cancellation:
    // ambiguity means the mutation may have committed. Let it exit naturally
    // before the temp-root finalizer runs so Windows can remove the directory.
    yield* Effect.sleep("2200 millis")
  }), 10_000)

  it.live("preserves an ambiguous child mutation as an ambiguous Code parent", Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
    const repo = path.join(tmp.path, "repo")
    yield* Effect.promise(() => fs.mkdir(repo, { recursive: true }))

    const source = identity("Ambiguous Code Peer")
    const peers = yield* OfxpPeer.Service
    const roots = yield* OfxpRoot.Service
    const capabilities = yield* OfxpCapability.Service
    const { db } = yield* Database.Service
    const trusted = yield* peers.trust({ identity: source.identity })
    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: trusted.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, code: true, write: true },
    })
    const root = yield* roots.approve(source.key.peerID, repo, "repo")
    const peer = { peerID: source.key.peerID, fingerprint: source.key.fingerprint, publicKeySpki: source.key.publicKeySpki }
    const described = Schema.decodeUnknownSync(Ofxp.CapabilityDescribeResponse)(
      yield* capabilities.dispatch(peer, "capability.describe", { capability: "code" }),
      { onExcessProperty: "error" },
    )
    if (!described.ok) throw new Error(described.error.message)

    const childInvocation = Ofxp.InvocationID.create()
    const parentInvocation = Ofxp.InvocationID.create()
    const childPath = "ambiguous.txt"
    const childContent = "maybe committed\n"
    const now = Date.now()
    yield* db
      .insert(OfxpInvocationReceiptTable)
      .values({
        invocation_id: childInvocation,
        source_peer_id: source.key.peerID,
        operation: "write",
        commit_class: "idempotent_mutation",
        request_digest: invocationDigest(["ofxp-capability-v1", "write", root.id, childPath, childContent, ""]),
        state: "started",
        target_ref: "/repo/ambiguous.txt",
        result_digest: null,
        created_at: now,
        settled_at: null,
        time_updated: now,
      })
      .run()
      .pipe(Effect.orDie)

    const idFactory = Ofxp.InvocationID as unknown as { create: () => Ofxp.InvocationID }
    const ambiguous = yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        const original = idFactory.create
        idFactory.create = () => childInvocation
        return original
      }),
      () =>
        capabilities.dispatch(
          peer,
          "capability.call",
          call(
            source.key.peerID,
            root.id,
            { action: "run", code: `return await call("write", { path: ${JSON.stringify(childPath)}, content: ${JSON.stringify(childContent)} })` },
            described.descriptor.contract,
            "code",
            parentInvocation,
          ),
        ),
      (original) => Effect.sync(() => { idFactory.create = original }),
    )
    const parsed = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(ambiguous, { onExcessProperty: "error" })
    expect(parsed.ok).toBe(false)
    if (parsed.ok) throw new Error("expected ambiguous Code parent")
    expect(parsed.error.code).toBe("AMBIGUOUS_COMMIT")
    expect(parsed.error.invocationID).toBe(parentInvocation)

    const parentReceipt = Schema.decodeUnknownSync(Ofxp.ReceiptGetResponse)(
      yield* capabilities.dispatch(peer, "receipt.get", { invocationID: parentInvocation }),
      { onExcessProperty: "error" },
    )
    expect(parentReceipt.ok).toBe(true)
    if (!parentReceipt.ok) throw new Error(parentReceipt.error.message)
    expect(parentReceipt.receipt.state).toBe("started")

    const replay = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { action: "run", code: `return await call("write", { path: ${JSON.stringify(childPath)}, content: ${JSON.stringify(childContent)} })` },
          described.descriptor.contract,
          "code",
          parentInvocation,
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(replay.ok).toBe(false)
    if (replay.ok) throw new Error("expected ambiguous retry rejection")
    expect(replay.error.code).toBe("AMBIGUOUS_COMMIT")
  }))

  it.live("routes find and project through shared Exchange owners without leaking canonical paths", Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
    const repo = path.join(tmp.path, "repo")
    yield* Effect.promise(() => fs.mkdir(path.join(repo, "src"), { recursive: true }))
    yield* Effect.promise(() => fs.writeFile(path.join(repo, "package.json"), JSON.stringify({ name: "remote-project", scripts: { test: "bun test" } })))
    yield* Effect.promise(() => fs.writeFile(path.join(repo, "src", "alpha.txt"), "needle one\n"))
    yield* Effect.promise(() => fs.writeFile(path.join(repo, "src", "beta.txt"), "needle two\n"))

    const source = identity("Machine A")
    const target = identity("Machine B")
    const peers = yield* OfxpPeer.Service
    const roots = yield* OfxpRoot.Service
    const capabilities = yield* OfxpCapability.Service
    const trusted = yield* peers.trust({ identity: source.identity })
    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: trusted.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, read: true },
    })
    const root = yield* roots.approve(source.key.peerID, repo, "repo")

    const targetMaterial = yield* Effect.promise(() => OfxpCertificate.issue(target.key))
    const sourceMaterial = yield* Effect.promise(() => OfxpCertificate.issue(source.key))
    const endpoint = yield* Effect.acquireRelease(
      Effect.promise(() =>
        OfxpTransport.start({
          material: targetMaterial,
          identity: target.identity,
          hello: hello(target.identity),
          pairing: new OfxpPairing.Coordinator(target.identity),
          host: "127.0.0.1",
          application: ({ peer, method, body, signal }) => Effect.runPromise(capabilities.dispatch(peer, method, body, signal)),
        }),
      ),
      (value) => Effect.promise(() => value.stop()),
    )
    const connection = yield* Effect.acquireRelease(
      Effect.promise(() =>
        OfxpTransport.ClientConnection.connect({
          material: sourceMaterial,
          host: endpoint.host,
          port: endpoint.port,
          expectedPeerID: target.key.peerID,
        }),
      ),
      (value) => Effect.promise(() => value.close()),
    )

    const findDescriptor = yield* Effect.promise(() => describeCapability(connection, "find"))
    const projectDescriptor = yield* Effect.promise(() => describeCapability(connection, "project"))

    const found = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* Effect.promise(() =>
        connection.request<unknown>(
          "capability.call",
          call(source.key.peerID, root.id, { grep: "needle", path: "src" }, findDescriptor.contract, "find"),
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(found.ok).toBe(true)
    if (!found.ok) throw new Error(found.error.message)
    expect(found.result.output).toContain("/repo/src/alpha.txt")
    expect(found.result.output).toContain("/repo/src/beta.txt")
    expect(JSON.stringify(found)).not.toContain(repo)

    const project = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* Effect.promise(() =>
        connection.request<unknown>(
          "capability.call",
          call(source.key.peerID, root.id, { action: "summary" }, projectDescriptor.contract, "project"),
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(project.ok).toBe(true)
    if (!project.ok) throw new Error(project.error.message)
    expect(project.result.output).toContain("ecosystem=")
    expect(project.result.title).toBe("/repo")
    expect(JSON.stringify(project)).not.toContain(repo)
  }))

  it.live("executes typed Git and deduplicates a mutation by InvocationID with a durable receipt", Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
    const repo = path.join(tmp.path, "repo")
    yield* Effect.promise(() => fs.mkdir(repo, { recursive: true }))
    yield* Effect.promise(() => $`git init`.cwd(repo).quiet())
    yield* Effect.promise(() => fs.writeFile(path.join(repo, "a.txt"), "hello\n"))

    const source = identity("Git Source")
    const target = identity("Git Target")
    const peers = yield* OfxpPeer.Service
    const roots = yield* OfxpRoot.Service
    const capabilities = yield* OfxpCapability.Service
    const trusted = yield* peers.trust({ identity: source.identity })
    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: trusted.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, git: true },
    })
    const root = yield* roots.approve(source.key.peerID, repo, "repo")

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
          application: ({ peer, method, body, signal }) => Effect.runPromise(capabilities.dispatch(peer, method, body, signal)),
        }),
      ),
      (value) => Effect.promise(() => value.stop()),
    )
    const connection = yield* Effect.acquireRelease(
      Effect.promise(() =>
        OfxpTransport.ClientConnection.connect({
          material: sourceMaterial,
          host: endpoint.host,
          port: endpoint.port,
          expectedPeerID: target.key.peerID,
        }),
      ),
      (value) => Effect.promise(() => value.close()),
    )

    const listed = Schema.decodeUnknownSync(Ofxp.CapabilityListResponse)(
      yield* Effect.promise(() => connection.request<unknown>("capability.list", { rootID: root.id })),
      { onExcessProperty: "error" },
    )
    expect(listed.ok).toBe(true)
    if (!listed.ok) throw new Error(listed.error.message)
    expect(listed.capabilities.map((item) => item.id)).toEqual(["git"])
    const descriptor = yield* Effect.promise(() => describeCapability(connection, "git"))

    const status = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* Effect.promise(() =>
        connection.request<unknown>("capability.call", call(source.key.peerID, root.id, { mode: "status" }, descriptor.contract, "git")),
      ),
      { onExcessProperty: "error" },
    )
    expect(status.ok).toBe(true)
    if (!status.ok) throw new Error(status.error.message)
    expect(status.result.output).toContain("a.txt")
    expect(JSON.stringify(status)).not.toContain(repo)

    const invocationID = Ofxp.InvocationID.create()
    const stageCall = call(
      source.key.peerID,
      root.id,
      { mode: "stage", paths: ["a.txt"] },
      descriptor.contract,
      "git",
      invocationID,
    )
    const staged = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* Effect.promise(() => connection.request<unknown>("capability.call", stageCall)),
      { onExcessProperty: "error" },
    )
    expect(staged.ok).toBe(true)
    if (!staged.ok) throw new Error(staged.error.message)
    expect((yield* Effect.promise(() => $`git diff --cached --name-only`.cwd(repo).text())).trim()).toBe("a.txt")

    const duplicate = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* Effect.promise(() => connection.request<unknown>("capability.call", stageCall)),
      { onExcessProperty: "error" },
    )
    expect(duplicate.ok).toBe(true)
    if (!duplicate.ok) throw new Error(duplicate.error.message)
    expect(duplicate.result.output).toContain("already committed")

    const receipt = Schema.decodeUnknownSync(Ofxp.ReceiptGetResponse)(
      yield* Effect.promise(() => connection.request<unknown>("receipt.get", { invocationID })),
      { onExcessProperty: "error" },
    )
    expect(receipt.ok).toBe(true)
    if (!receipt.ok) throw new Error(receipt.error.message)
    expect(receipt.receipt.state).toBe("committed")
    expect(receipt.receipt.operation).toBe("git.stage")
  }))

  it.live("exposes process through the lazy OFXP catalog, descriptor contract, and dispatcher", Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
    const repo = path.join(tmp.path, "repo")
    yield* Effect.promise(() => fs.mkdir(repo, { recursive: true }))
    const source = identity("Process Peer")
    const peers = yield* OfxpPeer.Service
    const roots = yield* OfxpRoot.Service
    const capabilities = yield* OfxpCapability.Service
    const trusted = yield* peers.trust({ identity: source.identity })
    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: trusted.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, process: true },
    })
    const root = yield* roots.approve(source.key.peerID, repo, "repo")
    const peer = { peerID: source.key.peerID, fingerprint: source.key.fingerprint, publicKeySpki: source.key.publicKeySpki }

    const listed = Schema.decodeUnknownSync(Ofxp.CapabilityListResponse)(
      yield* capabilities.dispatch(peer, "capability.list", { rootID: root.id }),
      { onExcessProperty: "error" },
    )
    expect(listed.ok).toBe(true)
    if (!listed.ok) throw new Error(listed.error.message)
    expect(listed.capabilities.map((item) => item.id)).toContain("process")

    const described = Schema.decodeUnknownSync(Ofxp.CapabilityDescribeResponse)(
      yield* capabilities.dispatch(peer, "capability.describe", { capability: "process" }),
      { onExcessProperty: "error" },
    )
    expect(described.ok).toBe(true)
    if (!described.ok) throw new Error(described.error.message)
    expect(described.descriptor.capability.requiresRoot).toBe(true)
    expect(described.descriptor.capability.commitClass).toBe("durable_start")

    const response = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { action: "start", command: nodeCommand("process.stdout.write('dispatcher\\n')"), mode: "foreground", yieldMs: 5_000 },
          described.descriptor.contract,
          "process",
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(response.ok).toBe(true)
    if (!response.ok) throw new Error(response.error.message)
    expect(response.result.output).toBe("dispatcher\n")
    expect(response.result.metadata).toMatchObject({ capability: "process", rootID: root.id })
    expect(JSON.stringify(response)).not.toContain(repo)
    expect(JSON.stringify(response)).not.toContain('"pid"')
  }))

  it.live("shares read-grounding with edit and patch through the public OFXP dispatcher", Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
    const repo = path.join(tmp.path, "repo")
    const target = path.join(repo, "a.txt")
    yield* Effect.promise(() => fs.mkdir(repo, { recursive: true }))
    yield* Effect.promise(() => fs.writeFile(target, "alpha\n"))
    const source = identity("Mutation Peer")
    const peers = yield* OfxpPeer.Service
    const roots = yield* OfxpRoot.Service
    const capabilities = yield* OfxpCapability.Service
    const trusted = yield* peers.trust({ identity: source.identity })
    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: trusted.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, read: true, write: true },
    })
    const root = yield* roots.approve(source.key.peerID, repo, "repo")
    const peer = { peerID: source.key.peerID, fingerprint: source.key.fingerprint, publicKeySpki: source.key.publicKeySpki }

    const listed = Schema.decodeUnknownSync(Ofxp.CapabilityListResponse)(
      yield* capabilities.dispatch(peer, "capability.list", { rootID: root.id }),
      { onExcessProperty: "error" },
    )
    expect(listed.ok).toBe(true)
    if (!listed.ok) throw new Error(listed.error.message)
    expect(listed.capabilities.map((item) => item.id)).toEqual(expect.arrayContaining(["read", "write", "edit", "patch"]))

    const describe = (capability: Ofxp.CapabilityID) =>
      capabilities.dispatch(peer, "capability.describe", { capability }).pipe(
        Effect.map((value) => Schema.decodeUnknownSync(Ofxp.CapabilityDescribeResponse)(value, { onExcessProperty: "error" })),
        Effect.map((value) => {
          if (!value.ok) throw new Error(value.error.message)
          return value.descriptor
        }),
      )
    const readDescriptor = yield* describe("read")
    const editDescriptor = yield* describe("edit")
    const patchDescriptor = yield* describe("patch")
    expect(editDescriptor.capability.commitClass).toBe("non_idempotent_mutation")
    expect(patchDescriptor.capability.commitClass).toBe("non_idempotent_mutation")

    const sessionA = SessionID.descending()
    const read = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(source.key.peerID, root.id, { path: "a.txt" }, readDescriptor.contract, "read", undefined, sessionA),
      ),
      { onExcessProperty: "error" },
    )
    expect(read.ok).toBe(true)
    if (!read.ok) throw new Error(read.error.message)
    expect((read.result.metadata as { grounded?: boolean }).grounded).toBe(true)
    expect(read.result.output).toContain("alpha")

    // Simulate a non-OFXP writer after Session A's read. The same Session must
    // now refuse even an edit that otherwise matches the current bytes.
    yield* Effect.promise(() => fs.writeFile(target, "bravo\n"))
    const stale = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { path: "a.txt", oldString: "bravo", newString: "STALE" },
          editDescriptor.contract,
          "edit",
          undefined,
          sessionA,
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(stale.ok).toBe(false)
    if (stale.ok) throw new Error("grounded stale edit unexpectedly succeeded")
    expect(stale.error.code).toBe("CONFLICT")
    expect(yield* Effect.promise(() => fs.readFile(target, "utf8"))).toBe("bravo\n")

    const sessionB = SessionID.descending()
    const edited = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { path: "a.txt", oldString: "bravo", newString: "BRAVO" },
          editDescriptor.contract,
          "edit",
          undefined,
          sessionB,
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(edited.ok).toBe(true)
    if (!edited.ok) throw new Error(edited.error.message)
    expect(yield* Effect.promise(() => fs.readFile(target, "utf8"))).toBe("BRAVO\n")

    const patched = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { patchText: "*** Begin Patch\n*** Update File: a.txt\n@@\n-BRAVO\n+FINAL\n*** End Patch" },
          patchDescriptor.contract,
          "patch",
          undefined,
          sessionB,
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(patched.ok).toBe(true)
    if (!patched.ok) throw new Error(patched.error.message)
    expect(yield* Effect.promise(() => fs.readFile(target, "utf8"))).toBe("FINAL\n")
    expect(JSON.stringify({ read, stale, edited, patched })).not.toContain(repo)
  }))

  it.live("executes shared SymPy through the public lazy OFXP dispatcher", Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
    const repo = path.join(tmp.path, "repo")
    yield* Effect.promise(() => fs.mkdir(repo, { recursive: true }))
    const source = identity("SymPy Peer")
    const peers = yield* OfxpPeer.Service
    const roots = yield* OfxpRoot.Service
    const capabilities = yield* OfxpCapability.Service
    const trusted = yield* peers.trust({ identity: source.identity })
    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: trusted.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, process: true },
    })
    const root = yield* roots.approve(source.key.peerID, repo, "repo")
    const peer = { peerID: source.key.peerID, fingerprint: source.key.fingerprint, publicKeySpki: source.key.publicKeySpki }
    const described = Schema.decodeUnknownSync(Ofxp.CapabilityDescribeResponse)(
      yield* capabilities.dispatch(peer, "capability.describe", { capability: "sympy" }),
      { onExcessProperty: "error" },
    )
    expect(described.ok).toBe(true)
    if (!described.ok) throw new Error(described.error.message)
    expect(described.descriptor.capability).toMatchObject({ authority: "process", commitClass: "safe_read", requiresRoot: true })

    const response = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { expr: "x**2 - 4", operation: "factor" },
          described.descriptor.contract,
          "sympy",
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(response.ok).toBe(true)
    if (!response.ok) throw new Error(response.error.message)
    expect(response.result.output).toContain("(x - 2)*(x + 2)")
    expect(JSON.stringify(response)).not.toContain(repo)
  }))

  it.live("splits typecheck read/explain authority from compiler process authority through the public dispatcher", Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
    const rootDir = path.join(tmp.path, "typecheck-root")
    const repo = path.join(rootDir, "repo")
    yield* Effect.promise(() => fs.mkdir(repo, { recursive: true }))
    yield* Effect.promise(() =>
      Promise.all([
        fs.writeFile(
          path.join(repo, "tsconfig.custom.json"),
          JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: "ES2022", module: "ESNext" } }),
        ),
        fs.writeFile(path.join(repo, "ok.ts"), "export const answer: number = 42\n"),
        fs.writeFile(path.join(repo, "bad.ts"), 'export const answer: number = "forty-two"\n'),
      ]),
    )

    const source = identity("Typecheck Peer")
    const peers = yield* OfxpPeer.Service
    const roots = yield* OfxpRoot.Service
    const capabilities = yield* OfxpCapability.Service
    const trusted = yield* peers.trust({ identity: source.identity })
    const readGrant = yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: trusted.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, read: true },
    })
    const root = yield* roots.approve(source.key.peerID, rootDir, "repo-root")
    const peer = { peerID: source.key.peerID, fingerprint: source.key.fingerprint, publicKeySpki: source.key.publicKeySpki }

    const readList = Schema.decodeUnknownSync(Ofxp.CapabilityListResponse)(
      yield* capabilities.dispatch(peer, "capability.list", { rootID: root.id }),
      { onExcessProperty: "error" },
    )
    expect(readList.ok).toBe(true)
    if (!readList.ok) throw new Error(readList.error.message)
    expect(readList.capabilities.map((item) => item.id)).toContain("typecheck")
    expect(readList.capabilities.map((item) => item.id)).not.toContain("process")

    const described = Schema.decodeUnknownSync(Ofxp.CapabilityDescribeResponse)(
      yield* capabilities.dispatch(peer, "capability.describe", { capability: "typecheck" }),
      { onExcessProperty: "error" },
    )
    expect(described.ok).toBe(true)
    if (!described.ok) throw new Error(described.error.message)
    const contract = described.descriptor.contract

    const explained = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(source.key.peerID, root.id, { mode: "explain", filePath: "TS2307" }, contract, "typecheck"),
      ),
      { onExcessProperty: "error" },
    )
    expect(explained.ok).toBe(true)
    if (!explained.ok) throw new Error(explained.error.message)
    expect(explained.result.output).toContain('code="TS2307"')

    const denied = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { workdir: "repo", mode: "file", filePath: "ok.ts", tsconfig: "tsconfig.custom.json" },
          contract,
          "typecheck",
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(denied.ok).toBe(false)
    if (denied.ok) throw new Error("read-only peer unexpectedly ran the compiler")
    expect(denied.error.code).toBe("AUTHORITY_DENIED")

    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: readGrant.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, process: true },
    })
    const processList = Schema.decodeUnknownSync(Ofxp.CapabilityListResponse)(
      yield* capabilities.dispatch(peer, "capability.list", { rootID: root.id }),
      { onExcessProperty: "error" },
    )
    expect(processList.ok).toBe(true)
    if (!processList.ok) throw new Error(processList.error.message)
    expect(processList.capabilities.map((item) => item.id)).toEqual(expect.arrayContaining(["process", "sympy", "typecheck"]))
    expect(processList.capabilities.map((item) => item.id)).not.toContain("read")

    const passed = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { workdir: "repo", mode: "file", filePath: "ok.ts", tsconfig: "tsconfig.custom.json", timeoutMs: 20_000 },
          contract,
          "typecheck",
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(passed.ok).toBe(true)
    if (!passed.ok) throw new Error(passed.error.message)
    expect(passed.result.output).toContain('status="passed"')
    expect(JSON.stringify(passed)).not.toContain(rootDir)

    const failed = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { workdir: "repo", mode: "file", filePath: "bad.ts", tsconfig: "tsconfig.custom.json", timeoutMs: 20_000 },
          contract,
          "typecheck",
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(failed.ok).toBe(true)
    if (!failed.ok) throw new Error(failed.error.message)
    expect(failed.result.output).toContain('status="failed"')
    expect(failed.result.output).toContain("TS2322")
    expect(JSON.stringify(failed)).not.toContain(rootDir)

    const workspaceFiles = yield* Effect.promise(() => fs.readdir(repo))
    expect(workspaceFiles.some((name) => name.startsWith(".openfork-typecheck-") || name.startsWith(".opencode-typecheck-"))).toBe(false)

    const escaped = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { workdir: "repo", mode: "file", filePath: "../outside.ts", tsconfig: "tsconfig.custom.json" },
          contract,
          "typecheck",
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(escaped.ok).toBe(false)
    if (escaped.ok) throw new Error("typecheck path escape unexpectedly succeeded")
    expect(["INVALID_REQUEST", "ROOT_NOT_FOUND", "NOT_FOUND"]).toContain(escaped.error.code)
  }))

  it.live("executes peer-authorized read-only PDF search with no edit permission, no source leak and no path escape", Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
    const repo = path.join(tmp.path, "pdf-root")
    yield* Effect.promise(() => fs.mkdir(repo))
    yield* Effect.promise(() => fs.writeFile(path.join(repo, "manual.pdf"), makePdfFixture()))
    const source = identity("PDF Peer")
    const peers = yield* OfxpPeer.Service
    const roots = yield* OfxpRoot.Service
    const capabilities = yield* OfxpCapability.Service
    const trusted = yield* peers.trust({ identity: source.identity })
    const granted = yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: trusted.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, read: true },
    })
    const root = yield* roots.approve(source.key.peerID, repo, "pdf-root")
    const peer = { peerID: source.key.peerID, fingerprint: source.key.fingerprint, publicKeySpki: source.key.publicKeySpki }
    const listed = Schema.decodeUnknownSync(Ofxp.CapabilityListResponse)(
      yield* capabilities.dispatch(peer, "capability.list", { rootID: root.id }),
      { onExcessProperty: "error" },
    )
    expect(listed.ok).toBe(true)
    if (!listed.ok) throw new Error(listed.error.message)
    expect(listed.capabilities.map(item => item.id)).toContain("pdf")
    const description = Schema.decodeUnknownSync(Ofxp.CapabilityDescribeResponse)(
      yield* capabilities.dispatch(peer, "capability.describe", { capability: "pdf" }),
      { onExcessProperty: "error" },
    )
    expect(description.ok).toBe(true)
    if (!description.ok) throw new Error(description.error.message)
    const contract = description.descriptor.contract
    const searched = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(peer, "capability.call",
        call(source.key.peerID, root.id, { action: "search", path: "manual.pdf", queries: ["morphology"] }, contract, "pdf")),
      { onExcessProperty: "error" },
    )
    expect(searched.ok).toBe(true)
    if (!searched.ok) throw new Error(searched.error.message)
    expect(searched.result.output).toContain("Crystalline morphology")
    expect(searched.result.output).not.toContain(repo)
    const rendered = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(peer, "capability.call",
        call(source.key.peerID, root.id, { action: "render", path: "manual.pdf", page: 1, format: "jpeg", quality: 75 }, contract, "pdf")),
      { onExcessProperty: "error" },
    )
    expect(rendered.ok).toBe(true)
    if (!rendered.ok) throw new Error(rendered.error.message)
    expect(rendered.result.media).toHaveLength(1)
    expect(rendered.result.media![0]).toMatchObject({ type: "image", mimeType: "image/jpeg", page: 1 })
    expect(Buffer.from(rendered.result.media![0]!.data, "base64").subarray(0, 2).toString("hex")).toBe("ffd8")
    expect(rendered.result.output).not.toContain("/9j/")
    const tooMany = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(peer, "capability.call",
        call(source.key.peerID, root.id, { action: "render", path: "manual.pdf", page: 1, endPage: 2 }, contract, "pdf")),
      { onExcessProperty: "error" },
    )
    expect(tooMany.ok).toBe(false)
    const invalid = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(peer, "capability.call",
        call(source.key.peerID, root.id, { action: "edit", path: "manual.pdf" }, contract, "pdf")),
      { onExcessProperty: "error" },
    )
    expect(invalid.ok).toBe(false)
    const escape = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(peer, "capability.call",
        call(source.key.peerID, root.id, { action: "inspect", path: "../outside.pdf" }, contract, "pdf")),
      { onExcessProperty: "error" },
    )
    expect(escape.ok).toBe(false)
    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: granted.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT },
    })
    const revoked = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(peer, "capability.call",
        call(source.key.peerID, root.id, { action: "read", path: "manual.pdf", page: 1 }, contract, "pdf")),
      { onExcessProperty: "error" },
    )
    expect(revoked.ok).toBe(false)
    if (revoked.ok) throw new Error("revoked peer read unexpectedly succeeded")
    expect(revoked.error.code).toBe("AUTHORITY_DENIED")
  }))

  it.live("dispatches lazy download with independent network/write grants and rejects unsafe destinations", Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
    const repo = path.join(tmp.path, "download-root")
    yield* Effect.promise(() => fs.mkdir(repo, { recursive: true }))
    const source = identity("Download Peer")
    const peers = yield* OfxpPeer.Service
    const roots = yield* OfxpRoot.Service
    const capabilities = yield* OfxpCapability.Service
    const trusted = yield* peers.trust({ identity: source.identity })
    const writeOnly = yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: trusted.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, write: true },
    })
    const root = yield* roots.approve(source.key.peerID, repo, "download-root")
    const peer = { peerID: source.key.peerID, fingerprint: source.key.fingerprint, publicKeySpki: source.key.publicKeySpki }
    const described = Schema.decodeUnknownSync(Ofxp.CapabilityDescribeResponse)(
      yield* capabilities.dispatch(peer, "capability.describe", { capability: "download" }),
      { onExcessProperty: "error" },
    )
    expect(described.ok).toBe(true)
    if (!described.ok) throw new Error(described.error.message)
    expect(described.descriptor.capability).toMatchObject({ authority: "write", requiresRoot: true })
    const denied = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(peer, "capability.call", call(source.key.peerID, root.id,
        { url: "http://127.0.0.1/file", destination: "result.bin" },
        described.descriptor.contract, "download")),
      { onExcessProperty: "error" },
    )
    expect(denied.ok).toBe(false)

    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: writeOnly.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, write: true, integrations: true },
    })
    const forbiddenNetwork = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(peer, "capability.call", call(source.key.peerID, root.id,
        { url: "http://127.0.0.1/file", destination: "result.bin" },
        described.descriptor.contract, "download")),
      { onExcessProperty: "error" },
    )
    expect(forbiddenNetwork.ok).toBe(false)
    const forbiddenPath = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(peer, "capability.call", call(source.key.peerID, root.id,
        { url: "https://example.com/file", destination: "../escape.bin" },
        described.descriptor.contract, "download")),
      { onExcessProperty: "error" },
    )
    expect(forbiddenPath.ok).toBe(false)
    expect(yield* Effect.promise(() => fs.readdir(repo))).toEqual([])
  }))

  it.live("routes archive through the shared owner with read/write split, path confinement, and mutation receipts", Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
    const rootDir = path.join(tmp.path, "archive-root")
    const outside = path.join(tmp.path, "outside")
    yield* Effect.promise(() => fs.mkdir(rootDir, { recursive: true }))
    yield* Effect.promise(() => fs.mkdir(outside, { recursive: true }))
    yield* Effect.promise(() => fs.writeFile(path.join(rootDir, "source.txt"), "archive probe\n"))
    yield* Effect.promise(() =>
      fs.symlink(outside, path.join(rootDir, "linked-outside"), process.platform === "win32" ? "junction" : "dir"),
    )

    const source = identity("Archive Peer")
    const peers = yield* OfxpPeer.Service
    const roots = yield* OfxpRoot.Service
    const capabilities = yield* OfxpCapability.Service
    const trusted = yield* peers.trust({ identity: source.identity })
    const readGrant = yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: trusted.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, read: true },
    })
    const root = yield* roots.approve(source.key.peerID, rootDir, "archive-root")
    const peer = { peerID: source.key.peerID, fingerprint: source.key.fingerprint, publicKeySpki: source.key.publicKeySpki }
    const described = Schema.decodeUnknownSync(Ofxp.CapabilityDescribeResponse)(
      yield* capabilities.dispatch(peer, "capability.describe", { capability: "archive" }),
      { onExcessProperty: "error" },
    )
    expect(described.ok).toBe(true)
    if (!described.ok) throw new Error(described.error.message)
    expect(described.descriptor.capability).toMatchObject({
      authority: "read",
      commitClass: "non_idempotent_mutation",
    })
    const contract = described.descriptor.contract
    const listedCatalog = Schema.decodeUnknownSync(Ofxp.CapabilityListResponse)(
      yield* capabilities.dispatch(peer, "capability.list", { rootID: root.id }),
      { onExcessProperty: "error" },
    )
    expect(listedCatalog.ok).toBe(true)
    if (!listedCatalog.ok) throw new Error(listedCatalog.error.message)
    expect(listedCatalog.capabilities.map((item) => item.id)).toContain("archive")

    const deniedCreate = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { action: "create", path: "bundle.zip", source: ["source.txt"] },
          contract,
          "archive",
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(deniedCreate.ok).toBe(false)
    if (deniedCreate.ok) throw new Error("read-only peer unexpectedly created an archive")
    expect(deniedCreate.error.code).toBe("AUTHORITY_DENIED")

    const readWriteGrant = yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: readGrant.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, read: true, write: true },
    })
    const createInvocation = Ofxp.InvocationID.create()
    const createRequest = call(
      source.key.peerID,
      root.id,
      { action: "create", path: "bundle.zip", source: ["source.txt"] },
      contract,
      "archive",
      createInvocation,
    )
    const created = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(peer, "capability.call", createRequest),
      { onExcessProperty: "error" },
    )
    expect(created.ok).toBe(true)
    if (!created.ok) throw new Error(created.error.message)
    expect(created.result.output).not.toContain(rootDir)
    expect(created.result.metadata).toMatchObject({
      action: "create",
      receipt: { state: "committed", invocationID: createInvocation },
    })
    const firstArchive = yield* Effect.promise(() => fs.readFile(path.join(rootDir, "bundle.zip")))
    const duplicate = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(peer, "capability.call", createRequest),
      { onExcessProperty: "error" },
    )
    expect(duplicate.ok).toBe(true)
    if (!duplicate.ok) throw new Error(duplicate.error.message)
    expect(duplicate.result.output).toContain("already committed")
    expect((yield* Effect.promise(() => fs.readFile(path.join(rootDir, "bundle.zip")))).equals(firstArchive)).toBe(true)

    const readOnlyAgain = yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: readWriteGrant.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, read: true },
    })
    const listed = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(source.key.peerID, root.id, { action: "list", path: "bundle.zip" }, contract, "archive"),
      ),
      { onExcessProperty: "error" },
    )
    expect(listed.ok).toBe(true)
    if (!listed.ok) throw new Error(listed.error.message)
    expect(listed.result.output).toContain("source.txt")
    expect(JSON.stringify(listed)).not.toContain(rootDir)

    const read = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { action: "read", path: "bundle.zip", entry: "source.txt" },
          contract,
          "archive",
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(read.ok).toBe(true)
    if (!read.ok) throw new Error(read.error.message)
    expect(read.result.output).toContain("archive probe")

    const deniedExtract = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { action: "extract", path: "bundle.zip", destination: "out" },
          contract,
          "archive",
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(deniedExtract.ok).toBe(false)
    if (deniedExtract.ok) throw new Error("read-only peer unexpectedly extracted an archive")
    expect(deniedExtract.error.code).toBe("AUTHORITY_DENIED")

    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: readOnlyAgain.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, read: true, write: true },
    })
    const extracted = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { action: "extract", path: "bundle.zip", destination: "out" },
          contract,
          "archive",
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(extracted.ok).toBe(true)
    if (!extracted.ok) throw new Error(extracted.error.message)
    expect(yield* Effect.promise(() => fs.readFile(path.join(rootDir, "out", "source.txt"), "utf8"))).toBe("archive probe\n")
    expect(JSON.stringify(extracted)).not.toContain(rootDir)

    const symlinkEscape = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { action: "extract", path: "bundle.zip", destination: "linked-outside/out" },
          contract,
          "archive",
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(symlinkEscape.ok).toBe(false)
    if (symlinkEscape.ok) throw new Error("archive extraction escaped through a symlink")
    expect(["INVALID_REQUEST", "ROOT_CHANGED"]).toContain(symlinkEscape.error.code)
    expect(yield* Effect.promise(() => fs.readdir(outside))).toEqual([])
  }))

  it.live("requires process authority for system-backed OFXP archive inspection and fails closed for extraction", Effect.gen(function* () {
    if (!Bun.which("python") || !Bun.which("tar")) return
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
    const rootDir = path.join(tmp.path, "archive-system")
    yield* Effect.promise(() => fs.mkdir(rootDir, { recursive: true }))
    const payload = path.join(rootDir, "payload.txt")
    const archivePath = path.join(rootDir, "data.tar.xz")
    yield* Effect.promise(() => fs.writeFile(payload, "system archive content\n"))
    const code = yield* Effect.promise(
      () =>
        Bun.spawn([
          "python",
          "-c",
          "import tarfile,sys; t=tarfile.open(sys.argv[1],'w:xz'); t.add(sys.argv[2], arcname='folder/payload.txt'); t.close()",
          archivePath,
          payload,
        ]).exited,
    )
    expect(code).toBe(0)

    const source = identity("System Archive Peer")
    const peers = yield* OfxpPeer.Service
    const roots = yield* OfxpRoot.Service
    const capabilities = yield* OfxpCapability.Service
    const trusted = yield* peers.trust({ identity: source.identity })
    const readGrant = yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: trusted.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, read: true },
    })
    const root = yield* roots.approve(source.key.peerID, rootDir, "archive-system")
    const peer = { peerID: source.key.peerID, fingerprint: source.key.fingerprint, publicKeySpki: source.key.publicKeySpki }
    const described = Schema.decodeUnknownSync(Ofxp.CapabilityDescribeResponse)(
      yield* capabilities.dispatch(peer, "capability.describe", { capability: "archive" }),
      { onExcessProperty: "error" },
    )
    if (!described.ok) throw new Error(described.error.message)
    const contract = described.descriptor.contract

    const denied = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(source.key.peerID, root.id, { action: "list", path: "data.tar.xz" }, contract, "archive"),
      ),
      { onExcessProperty: "error" },
    )
    expect(denied.ok).toBe(false)
    if (denied.ok) throw new Error("system-backed archive inspection unexpectedly ran without process authority")
    expect(denied.error.code).toBe("AUTHORITY_DENIED")

    const readProcessGrant = yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: readGrant.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, read: true, process: true },
    })
    const listed = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(source.key.peerID, root.id, { action: "list", path: "data.tar.xz" }, contract, "archive"),
      ),
      { onExcessProperty: "error" },
    )
    expect(listed.ok).toBe(true)
    if (!listed.ok) throw new Error(listed.error.message)
    expect(listed.result.output).toContain("folder/payload.txt")
    expect(JSON.stringify(listed)).not.toContain(rootDir)

    const read = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { action: "read", path: "data.tar.xz", entry: "folder/payload.txt" },
          contract,
          "archive",
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(read.ok).toBe(true)
    if (!read.ok) throw new Error(read.error.message)
    expect(read.result.output).toContain("system archive content")

    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: readProcessGrant.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, read: true, write: true, process: true },
    })
    const failClosed = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { action: "extract", path: "data.tar.xz", destination: "out" },
          contract,
          "archive",
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(failClosed.ok).toBe(false)
    if (failClosed.ok) throw new Error("system-backed archive extraction unexpectedly succeeded")
    expect(failClosed.error.code).toBe("INVALID_REQUEST")
    expect(failClosed.error.message).toContain("system-backed archive extraction is disabled")
  }))

  it.live("routes file-backed JSON through the shared owner with operation-specific authority and receipt non-replay", Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
    const rootDir = path.join(tmp.path, "json-root")
    const outside = path.join(tmp.path, "outside-json")
    const file = path.join(rootDir, "app.json")
    yield* Effect.promise(() => fs.mkdir(rootDir, { recursive: true }))
    yield* Effect.promise(() => fs.mkdir(outside, { recursive: true }))
    yield* Effect.promise(() => fs.writeFile(file, '{ "name": "openfork", "version": 1 }\n'))
    yield* Effect.promise(() => fs.writeFile(path.join(outside, "secret.json"), '{"secret":true}\n'))
    yield* Effect.promise(() =>
      fs.symlink(outside, path.join(rootDir, "linked-outside"), process.platform === "win32" ? "junction" : "dir"),
    )

    const source = identity("JSON Peer")
    const peers = yield* OfxpPeer.Service
    const roots = yield* OfxpRoot.Service
    const capabilities = yield* OfxpCapability.Service
    const trusted = yield* peers.trust({ identity: source.identity })
    const readGrant = yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: trusted.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, read: true },
    })
    const root = yield* roots.approve(source.key.peerID, rootDir, "json-root")
    const peer = { peerID: source.key.peerID, fingerprint: source.key.fingerprint, publicKeySpki: source.key.publicKeySpki }
    const described = Schema.decodeUnknownSync(Ofxp.CapabilityDescribeResponse)(
      yield* capabilities.dispatch(peer, "capability.describe", { capability: "json" }),
      { onExcessProperty: "error" },
    )
    expect(described.ok).toBe(true)
    if (!described.ok) throw new Error(described.error.message)
    expect(described.descriptor.capability).toMatchObject({
      authority: "read",
      requiresRoot: false,
      commitClass: "non_idempotent_mutation",
    })
    const contract = described.descriptor.contract

    const queried = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { mode: "query", filePath: "app.json", path: "$.name" },
          contract,
          "json",
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(queried.ok).toBe(true)
    if (!queried.ok) throw new Error(queried.error.message)
    expect(queried.result.output).toContain("openfork")
    expect(JSON.stringify(queried)).not.toContain(rootDir)

    const symlinkEscape = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { mode: "query", filePath: "linked-outside/secret.json", path: "$.secret" },
          contract,
          "json",
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(symlinkEscape.ok).toBe(false)
    if (symlinkEscape.ok) throw new Error("JSON read escaped through a symlink")
    expect(["INVALID_REQUEST", "ROOT_CHANGED"]).toContain(symlinkEscape.error.code)
    expect(JSON.stringify(symlinkEscape)).not.toContain(outside)

    const deniedWrite = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { mode: "format", filePath: "app.json", indent: 0, dryRun: false },
          contract,
          "json",
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(deniedWrite.ok).toBe(false)
    if (deniedWrite.ok) throw new Error("read-only peer unexpectedly committed JSON")
    expect(deniedWrite.error.code).toBe("AUTHORITY_DENIED")

    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: readGrant.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, write: true },
    })
    const writeCatalog = Schema.decodeUnknownSync(Ofxp.CapabilityListResponse)(
      yield* capabilities.dispatch(peer, "capability.list", { rootID: root.id }),
      { onExcessProperty: "error" },
    )
    expect(writeCatalog.ok).toBe(true)
    if (!writeCatalog.ok) throw new Error(writeCatalog.error.message)
    expect(writeCatalog.capabilities.map((item) => item.id)).toContain("json")

    const invocationID = Ofxp.InvocationID.create()
    const request = call(
      source.key.peerID,
      root.id,
      { mode: "format", filePath: "app.json", indent: 0, dryRun: false },
      contract,
      "json",
      invocationID,
    )
    const formatted = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(peer, "capability.call", request),
      { onExcessProperty: "error" },
    )
    expect(formatted.ok).toBe(true)
    if (!formatted.ok) throw new Error(formatted.error.message)
    expect(formatted.result.output).toContain('written="true"')
    expect(formatted.result.metadata).toMatchObject({
      receipt: { state: "committed", invocationID },
    })
    expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe('{"name":"openfork","version":1}')
    expect(JSON.stringify(formatted)).not.toContain(rootDir)

    yield* Effect.promise(() => fs.writeFile(file, '{"externally":"changed"}\n'))
    const duplicate = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(peer, "capability.call", request),
      { onExcessProperty: "error" },
    )
    expect(duplicate.ok).toBe(true)
    if (!duplicate.ok) throw new Error(duplicate.error.message)
    expect(duplicate.result.output).toContain("already committed")
    expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe('{"externally":"changed"}\n')
  }))

  it.live("allows rootless bounded inline JSON analysis while still requiring a JSON authority grant", Effect.gen(function* () {
    const source = identity("Inline JSON Peer")
    const peers = yield* OfxpPeer.Service
    const capabilities = yield* OfxpCapability.Service
    const trusted = yield* peers.trust({ identity: source.identity })
    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: trusted.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, read: true },
    })
    const peer = { peerID: source.key.peerID, fingerprint: source.key.fingerprint, publicKeySpki: source.key.publicKeySpki }
    const described = Schema.decodeUnknownSync(Ofxp.CapabilityDescribeResponse)(
      yield* capabilities.dispatch(peer, "capability.describe", { capability: "json" }),
      { onExcessProperty: "error" },
    )
    expect(described.ok).toBe(true)
    if (!described.ok) throw new Error(described.error.message)

    const response = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        {
          context: context(source.key.peerID),
          capability: "json",
          contract: described.descriptor.contract,
          args: { mode: "query", jsonText: '{"nested":{"value":42}}', path: "$.nested.value" },
        },
      ),
      { onExcessProperty: "error" },
    )
    expect(response.ok).toBe(true)
    if (!response.ok) throw new Error(response.error.message)
    expect(response.result.output).toContain("42")
    expect(response.result.metadata).toMatchObject({ capability: "json" })
  }))

  it.live("routes SQLite through the shared owner with read/write authority, path confinement, and run non-replay", Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
    const rootDir = path.join(tmp.path, "sqlite-root")
    const outside = path.join(tmp.path, "sqlite-outside")
    const dbPath = path.join(rootDir, "app.db")
    yield* Effect.promise(() => fs.mkdir(rootDir, { recursive: true }))
    yield* Effect.promise(() => fs.mkdir(outside, { recursive: true }))
    yield* Effect.sync(() => {
      const db = new BunDatabase(dbPath)
      db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items(name) VALUES ('one')")
      db.close()
      const external = new BunDatabase(path.join(outside, "outside.db"))
      external.exec("CREATE TABLE secrets (value TEXT); INSERT INTO secrets(value) VALUES ('outside')")
      external.close()
    })
    yield* Effect.promise(() =>
      fs.symlink(outside, path.join(rootDir, "linked-outside"), process.platform === "win32" ? "junction" : "dir"),
    )

    const source = identity("SQLite Peer")
    const peers = yield* OfxpPeer.Service
    const roots = yield* OfxpRoot.Service
    const capabilities = yield* OfxpCapability.Service
    const trusted = yield* peers.trust({ identity: source.identity })
    const readGrant = yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: trusted.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, read: true },
    })
    const root = yield* roots.approve(source.key.peerID, rootDir, "sqlite-root")
    const peer = { peerID: source.key.peerID, fingerprint: source.key.fingerprint, publicKeySpki: source.key.publicKeySpki }
    const described = Schema.decodeUnknownSync(Ofxp.CapabilityDescribeResponse)(
      yield* capabilities.dispatch(peer, "capability.describe", { capability: "sqlite" }),
      { onExcessProperty: "error" },
    )
    expect(described.ok).toBe(true)
    if (!described.ok) throw new Error(described.error.message)
    expect(described.descriptor.capability).toMatchObject({
      authority: "read",
      requiresRoot: true,
      commitClass: "non_idempotent_mutation",
    })
    const contract = described.descriptor.contract

    const queried = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { action: "query", db: "app.db", sql: "SELECT name FROM items ORDER BY id" },
          contract,
          "sqlite",
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(queried.ok).toBe(true)
    if (!queried.ok) throw new Error(queried.error.message)
    expect(queried.result.output).toContain("one")
    expect(JSON.stringify(queried)).not.toContain(rootDir)

    const deniedRun = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { action: "run", db: "app.db", sql: "INSERT INTO items(name) VALUES ('two')", dryRun: false },
          contract,
          "sqlite",
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(deniedRun.ok).toBe(false)
    if (deniedRun.ok) throw new Error("read-only peer unexpectedly ran a SQLite mutation")
    expect(deniedRun.error.code).toBe("AUTHORITY_DENIED")

    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: readGrant.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, write: true },
    })
    const writeCatalog = Schema.decodeUnknownSync(Ofxp.CapabilityListResponse)(
      yield* capabilities.dispatch(peer, "capability.list", { rootID: root.id }),
      { onExcessProperty: "error" },
    )
    expect(writeCatalog.ok).toBe(true)
    if (!writeCatalog.ok) throw new Error(writeCatalog.error.message)
    expect(writeCatalog.capabilities.map((item) => item.id)).toContain("sqlite")

    const invocationID = Ofxp.InvocationID.create()
    const request = call(
      source.key.peerID,
      root.id,
      { action: "run", db: "app.db", sql: "INSERT INTO items(name) VALUES ('two')", dryRun: false },
      contract,
      "sqlite",
      invocationID,
    )
    const ran = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(peer, "capability.call", request),
      { onExcessProperty: "error" },
    )
    expect(ran.ok).toBe(true)
    if (!ran.ok) throw new Error(ran.error.message)
    expect(ran.result.output).toContain("COMMITTED")
    expect(ran.result.metadata).toMatchObject({
      receipt: { state: "committed", invocationID },
    })

    const duplicate = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(peer, "capability.call", request),
      { onExcessProperty: "error" },
    )
    expect(duplicate.ok).toBe(true)
    if (!duplicate.ok) throw new Error(duplicate.error.message)
    expect(duplicate.result.output).toContain("already committed")
    expect(
      yield* Effect.sync(() => {
        const db = new BunDatabase(dbPath, { readonly: true })
        const count = (db.query("SELECT COUNT(*) AS c FROM items").get() as { c: number }).c
        db.close()
        return count
      }),
    ).toBe(2)

    const escapedAttach = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          {
            action: "run",
            db: "app.db",
            attach: ["linked-outside/outside.db"],
            sql: "INSERT INTO items(name) VALUES ('escape')",
            dryRun: false,
          },
          contract,
          "sqlite",
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(escapedAttach.ok).toBe(false)
    if (escapedAttach.ok) throw new Error("SQLite attach escaped through a symlink")
    expect(["INVALID_REQUEST", "ROOT_CHANGED"]).toContain(escapedAttach.error.code)
  }))

  it.live("requires separate read/write authority for SQLite export and confines the output path", Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
    const rootDir = path.join(tmp.path, "sqlite-export")
    const outside = path.join(tmp.path, "sqlite-export-outside")
    const dbPath = path.join(rootDir, "app.db")
    yield* Effect.promise(() => fs.mkdir(rootDir, { recursive: true }))
    yield* Effect.promise(() => fs.mkdir(outside, { recursive: true }))
    yield* Effect.sync(() => {
      const db = new BunDatabase(dbPath)
      db.exec("CREATE TABLE items (name TEXT); INSERT INTO items(name) VALUES ('alpha'), ('beta')")
      db.close()
    })
    yield* Effect.promise(() =>
      fs.symlink(outside, path.join(rootDir, "linked-outside"), process.platform === "win32" ? "junction" : "dir"),
    )

    const source = identity("SQLite Export Peer")
    const peers = yield* OfxpPeer.Service
    const roots = yield* OfxpRoot.Service
    const capabilities = yield* OfxpCapability.Service
    const trusted = yield* peers.trust({ identity: source.identity })
    const readGrant = yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: trusted.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, read: true },
    })
    const root = yield* roots.approve(source.key.peerID, rootDir, "sqlite-export")
    const peer = { peerID: source.key.peerID, fingerprint: source.key.fingerprint, publicKeySpki: source.key.publicKeySpki }
    const described = Schema.decodeUnknownSync(Ofxp.CapabilityDescribeResponse)(
      yield* capabilities.dispatch(peer, "capability.describe", { capability: "sqlite" }),
      { onExcessProperty: "error" },
    )
    if (!described.ok) throw new Error(described.error.message)
    const contract = described.descriptor.contract
    const args = {
      action: "export" as const,
      db: "app.db",
      sql: "SELECT name FROM items ORDER BY name",
      outputPath: "out/items.csv",
    }

    const denied = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(source.key.peerID, root.id, args, contract, "sqlite"),
      ),
      { onExcessProperty: "error" },
    )
    expect(denied.ok).toBe(false)
    if (denied.ok) throw new Error("read-only peer unexpectedly exported SQLite data")
    expect(denied.error.code).toBe("AUTHORITY_DENIED")

    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: readGrant.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, read: true, write: true },
    })
    const exported = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(source.key.peerID, root.id, args, contract, "sqlite"),
      ),
      { onExcessProperty: "error" },
    )
    expect(exported.ok).toBe(true)
    if (!exported.ok) throw new Error(exported.error.message)
    expect(exported.result.output).toContain("Exported 2 rows")
    expect(yield* Effect.promise(() => fs.readFile(path.join(rootDir, "out", "items.csv"), "utf8"))).toContain("alpha")
    expect(JSON.stringify(exported)).not.toContain(rootDir)

    const escaped = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { ...args, outputPath: "linked-outside/items.csv" },
          contract,
          "sqlite",
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(escaped.ok).toBe(false)
    if (escaped.ok) throw new Error("SQLite export escaped through a symlink")
    expect(["INVALID_REQUEST", "ROOT_CHANGED"]).toContain(escaped.error.code)
    expect(yield* Effect.promise(() => fs.readdir(outside))).toEqual([])
  }))

  it.live("routes durable memory through the shared owner with read/write authority and receipt-backed non-replay", Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
    const rootDir = path.join(tmp.path, "memory-root")
    yield* Effect.promise(() => fs.mkdir(rootDir, { recursive: true }))
    yield* Effect.promise(() => fs.writeFile(path.join(rootDir, "receipt-evidence.txt"), "OFXP memory receipt probe uses the shared ExchangeMemory owner.\n"))
    const source = identity("Memory Peer")
    const peers = yield* OfxpPeer.Service
    const roots = yield* OfxpRoot.Service
    const capabilities = yield* OfxpCapability.Service
    const trusted = yield* peers.trust({ identity: source.identity })
    const readGrant = yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: trusted.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, read: true },
    })
    const root = yield* roots.approve(source.key.peerID, rootDir, "memory-root")
    const peer = { peerID: source.key.peerID, fingerprint: source.key.fingerprint, publicKeySpki: source.key.publicKeySpki }
    const described = Schema.decodeUnknownSync(Ofxp.CapabilityDescribeResponse)(
      yield* capabilities.dispatch(peer, "capability.describe", { capability: "memory" }),
      { onExcessProperty: "error" },
    )
    expect(described.ok).toBe(true)
    if (!described.ok) throw new Error(described.error.message)
    expect(described.descriptor.capability).toMatchObject({
      authority: "read",
      requiresRoot: true,
      commitClass: "non_idempotent_mutation",
    })
    const contract = described.descriptor.contract

    const mapped = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(source.key.peerID, root.id, { action: "map" }, contract, "memory"),
      ),
      { onExcessProperty: "error" },
    )
    expect(mapped.ok).toBe(true)
    if (!mapped.ok) throw new Error(mapped.error.message)
    expect(mapped.result.output).toContain("memory-map")
    expect(JSON.stringify(mapped)).not.toContain(rootDir)

    const denied = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          {
            action: "remember",
            content: "OFXP memory receipt probe uses the shared ExchangeMemory owner.",
            stableKey: "ofxp-memory-receipt-probe",
            evidence: [{ source_type: "user_message" }],
          },
          contract,
          "memory",
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(denied.ok).toBe(false)
    if (denied.ok) throw new Error("read-only peer unexpectedly wrote durable memory")
    expect(denied.error.code).toBe("AUTHORITY_DENIED")

    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: readGrant.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, read: true, write: true },
    })
    const invalidRequest = call(source.key.peerID, root.id, {
      action: "remember", content: "Missing message evidence must fail before mutation.",
      stableKey: "ofxp-invalid-evidence-probe",
      evidence: [{ source_type: "user_message" }],
    }, contract, "memory")
    const invalid = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(peer, "capability.call", invalidRequest),
      { onExcessProperty: "error" },
    )
    if (invalid.ok) throw new Error("Unverified message evidence was accepted")
    expect(invalid.error.code).toBe("INVALID_REQUEST")
    expect(invalid.error.message).toContain("session_id")
    const invalidReplay = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(peer, "capability.call", invalidRequest),
      { onExcessProperty: "error" },
    )
    if (invalidReplay.ok) throw new Error("Failed invocation was replayed")
    expect(invalidReplay.error.code).toBe("CONFLICT")
    const invocationID = Ofxp.InvocationID.create()
    const request = call(
      source.key.peerID,
      root.id,
      {
        action: "remember",
        content: "OFXP memory receipt probe uses the shared ExchangeMemory owner.",
        stableKey: "ofxp-memory-receipt-probe",
        evidence: [{ source_type: "file", path: "receipt-evidence.txt" }],
      },
      contract,
      "memory",
      invocationID,
    )
    const remembered = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(peer, "capability.call", request),
      { onExcessProperty: "error" },
    )
    if (!remembered.ok) throw new Error(`Memory remember failed: ${remembered.error.code}: ${remembered.error.message}`)
    expect(remembered.ok).toBe(true)
    expect(remembered.result.output).toContain("<memory id=")
    expect(remembered.result.metadata).toMatchObject({
      receipt: { state: "committed", invocationID },
    })
    expect(JSON.stringify(remembered)).not.toContain(rootDir)

    const duplicate = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(peer, "capability.call", request),
      { onExcessProperty: "error" },
    )
    expect(duplicate.ok).toBe(true)
    if (!duplicate.ok) throw new Error(duplicate.error.message)
    expect(duplicate.result.output).toContain("already committed")

    const searched = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { action: "search", query: "ofxp-memory-receipt-probe" },
          contract,
          "memory",
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(searched.ok).toBe(true)
    if (!searched.ok) throw new Error(searched.error.message)
    expect(searched.result.output).toContain("ofxp-memory-receipt-probe")
  }))

  it.live("lists tests with read authority and receipt-backs non-idempotent test execution", Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
    const rootDir = path.join(tmp.path, "test-root")
    const pkg = path.join(rootDir, "pkg")
    const marker = path.join(pkg, "runs.txt")
    yield* Effect.promise(() => fs.mkdir(pkg, { recursive: true }))
    yield* Effect.promise(() => fs.writeFile(path.join(pkg, "package.json"), JSON.stringify({ scripts: { test: "bun test" } })))
    yield* Effect.promise(() =>
      fs.writeFile(
        path.join(pkg, "probe.test.ts"),
        [
          'import { test, expect } from "bun:test"',
          'import { appendFileSync } from "node:fs"',
          'appendFileSync(new URL("./runs.txt", import.meta.url), "run\\n")',
          'test("ofxp test probe", () => expect(21 * 2).toBe(42))',
          "",
        ].join("\n"),
      ),
    )
    const outside = path.join(tmp.path, "outside-tests")
    const linkedOutside = path.join(pkg, "linked-outside")
    yield* Effect.promise(() => fs.mkdir(outside, { recursive: true }))
    yield* Effect.promise(() => fs.writeFile(path.join(outside, "escape.test.ts"), "throw new Error('must not run')\n"))
    yield* Effect.promise(() => fs.symlink(outside, linkedOutside, process.platform === "win32" ? "junction" : "dir"))

    const source = identity("Test Peer")
    const peers = yield* OfxpPeer.Service
    const roots = yield* OfxpRoot.Service
    const capabilities = yield* OfxpCapability.Service
    const trusted = yield* peers.trust({ identity: source.identity })
    const readGrant = yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: trusted.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, read: true },
    })
    const root = yield* roots.approve(source.key.peerID, rootDir, "test-root")
    const peer = { peerID: source.key.peerID, fingerprint: source.key.fingerprint, publicKeySpki: source.key.publicKeySpki }

    const described = Schema.decodeUnknownSync(Ofxp.CapabilityDescribeResponse)(
      yield* capabilities.dispatch(peer, "capability.describe", { capability: "test" }),
      { onExcessProperty: "error" },
    )
    expect(described.ok).toBe(true)
    if (!described.ok) throw new Error(described.error.message)
    expect(described.descriptor.capability).toMatchObject({ authority: "process", commitClass: "non_idempotent_mutation" })
    const contract = described.descriptor.contract

    const listed = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(source.key.peerID, root.id, { workdir: "pkg", action: "list" }, contract, "test"),
      ),
      { onExcessProperty: "error" },
    )
    expect(listed.ok).toBe(true)
    if (!listed.ok) throw new Error(listed.error.message)
    expect(listed.result.output).toContain("probe.test.ts")
    expect(JSON.stringify(listed)).not.toContain(rootDir)

    const traversal = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(source.key.peerID, root.id, { workdir: "pkg", action: "list", path: "../pkg" }, contract, "test"),
      ),
      { onExcessProperty: "error" },
    )
    expect(traversal.ok).toBe(false)
    if (traversal.ok) throw new Error("test traversal unexpectedly succeeded")
    expect(traversal.error.code).toBe("INVALID_REQUEST")

    const symlinkEscape = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(source.key.peerID, root.id, { workdir: "pkg", action: "list", path: "linked-outside" }, contract, "test"),
      ),
      { onExcessProperty: "error" },
    )
    expect(symlinkEscape.ok).toBe(false)
    if (symlinkEscape.ok) throw new Error("test symlink escape unexpectedly succeeded")
    expect(symlinkEscape.error.code).toBe("INVALID_REQUEST")
    expect(JSON.stringify(symlinkEscape)).not.toContain(outside)

    const denied = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(source.key.peerID, root.id, { workdir: "pkg", action: "run", path: "probe.test.ts" }, contract, "test"),
      ),
      { onExcessProperty: "error" },
    )
    expect(denied.ok).toBe(false)
    if (denied.ok) throw new Error("read-only peer unexpectedly executed tests")
    expect(denied.error.code).toBe("AUTHORITY_DENIED")

    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: readGrant.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, process: true },
    })
    const processOnlyCatalog = Schema.decodeUnknownSync(Ofxp.CapabilityListResponse)(
      yield* capabilities.dispatch(peer, "capability.list", { rootID: root.id }),
      { onExcessProperty: "error" },
    )
    expect(processOnlyCatalog.ok).toBe(true)
    if (!processOnlyCatalog.ok) throw new Error(processOnlyCatalog.error.message)
    expect(processOnlyCatalog.capabilities.map((item) => item.id)).toContain("test")
    const invocationID = Ofxp.InvocationID.create()
    const request = call(
      source.key.peerID,
      root.id,
      { workdir: "pkg", action: "run", path: "probe.test.ts", timeoutMs: 10_000 },
      contract,
      "test",
      invocationID,
    )
    const ran = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(peer, "capability.call", request),
      { onExcessProperty: "error" },
    )
    expect(ran.ok).toBe(true)
    if (!ran.ok) throw new Error(ran.error.message)
    expect(ran.result.output).toContain('status="passed"')
    expect(ran.result.output).toContain("1 passed / 0 failed")
    expect(JSON.stringify(ran)).not.toContain(rootDir)
    expect((yield* Effect.promise(() => fs.readFile(marker, "utf8"))).trim().split(/\r?\n/)).toHaveLength(1)

    const duplicate = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(peer, "capability.call", request),
      { onExcessProperty: "error" },
    )
    expect(duplicate.ok).toBe(true)
    if (!duplicate.ok) throw new Error(duplicate.error.message)
    expect(duplicate.result.output).toContain("already committed")
    expect(duplicate.result.metadata).toMatchObject({ duplicate: true })
    expect((yield* Effect.promise(() => fs.readFile(marker, "utf8"))).trim().split(/\r?\n/)).toHaveLength(1)
  }))

  it.live("retires timed-out test process trees, cleans reporter files, and strips ambient secrets", Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (item) => Effect.promise(() => item[Symbol.asyncDispose]()))
    const rootDir = path.join(tmp.path, "test-root")
    const pkg = path.join(rootDir, "pkg")
    const vitestDir = path.join(pkg, "node_modules", "vitest")
    const leakedSecret = path.join(pkg, "secret-seen.txt")
    const childPidFile = path.join(pkg, "child.pid")
    yield* Effect.promise(() => fs.mkdir(vitestDir, { recursive: true }))
    yield* Effect.promise(() =>
      fs.writeFile(
        path.join(pkg, "package.json"),
        JSON.stringify({ scripts: { test: "vitest run" }, devDependencies: { vitest: "0.0.0-test" } }),
      ),
    )
    yield* Effect.promise(() => fs.writeFile(path.join(pkg, "probe.test.ts"), "export {}\n"))
    yield* Effect.promise(() =>
      fs.writeFile(
        path.join(vitestDir, "package.json"),
        JSON.stringify({ name: "vitest", version: "0.0.0-test", type: "module", bin: "cli.mjs" }),
      ),
    )
    yield* Effect.promise(() =>
      fs.writeFile(
        path.join(vitestDir, "cli.mjs"),
        [
          'import fs from "node:fs"',
          'import path from "node:path"',
          'import { spawn } from "node:child_process"',
          'const outputArg = process.argv.find((arg) => arg.startsWith("--outputFile="))',
          'if (!outputArg) throw new Error("missing reporter output file")',
          'const outputFile = outputArg.slice("--outputFile=".length)',
          `const leakedSecret = ${JSON.stringify(leakedSecret)}`,
          `const childPidFile = ${JSON.stringify(childPidFile)}`,
          'if (process.env.OFXP_TEST_API_KEY) fs.writeFileSync(leakedSecret, "leaked")',
          'fs.writeFileSync(outputFile, JSON.stringify({ numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, success: true, testResults: [] }))',
          'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 30000)"], { cwd: path.dirname(childPidFile), stdio: "ignore" })',
          'fs.writeFileSync(childPidFile, String(child.pid))',
          'setTimeout(() => {}, 30000)',
          "",
        ].join("\n"),
      ),
    )

    const previousSecret = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const previous = process.env.OFXP_TEST_API_KEY
        process.env.OFXP_TEST_API_KEY = "must-not-reach-child"
        return previous
      }),
      (previous) =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env.OFXP_TEST_API_KEY
          else process.env.OFXP_TEST_API_KEY = previous
        }),
    )
    void previousSecret

    const source = identity("Timed Test Peer")
    const peers = yield* OfxpPeer.Service
    const roots = yield* OfxpRoot.Service
    const capabilities = yield* OfxpCapability.Service
    const trusted = yield* peers.trust({ identity: source.identity })
    yield* peers.setGrant({
      peerID: source.key.peerID,
      expectedRevision: trusted.info.grantRevision,
      grant: { ...Ofxp.DENY_GRANT, process: true },
    })
    const root = yield* roots.approve(source.key.peerID, rootDir, "test-root")
    const peer = { peerID: source.key.peerID, fingerprint: source.key.fingerprint, publicKeySpki: source.key.publicKeySpki }
    const described = Schema.decodeUnknownSync(Ofxp.CapabilityDescribeResponse)(
      yield* capabilities.dispatch(peer, "capability.describe", { capability: "test" }),
      { onExcessProperty: "error" },
    )
    expect(described.ok).toBe(true)
    if (!described.ok) throw new Error(described.error.message)

    const ran = Schema.decodeUnknownSync(Ofxp.CapabilityResponse)(
      yield* capabilities.dispatch(
        peer,
        "capability.call",
        call(
          source.key.peerID,
          root.id,
          { workdir: "pkg", action: "run", path: "probe.test.ts", timeoutMs: 1_000 },
          described.descriptor.contract,
          "test",
        ),
      ),
      { onExcessProperty: "error" },
    )
    expect(ran.ok).toBe(true)
    if (!ran.ok) throw new Error(ran.error.message)
    expect(ran.result.output).toContain('status="timed-out"')
    expect(ran.result.metadata).toMatchObject({ partial: true, status: "timed-out" })
    expect(JSON.stringify(ran)).not.toContain(rootDir)
    expect(yield* Effect.promise(() => fs.stat(leakedSecret).then(() => true).catch(() => false))).toBe(false)
    expect((yield* Effect.promise(() => fs.readdir(pkg))).some((name) => name.startsWith(".openfork-test-") && name.endsWith(".json"))).toBe(false)
    const childPid = Number((yield* Effect.promise(() => fs.readFile(childPidFile, "utf8"))).trim())
    expect(Number.isInteger(childPid) && childPid > 0).toBe(true)
    const childGone = yield* Effect.promise(async () => {
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline) {
        try {
          process.kill(childPid, 0)
        } catch {
          return true
        }
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      try {
        process.kill(childPid, 0)
        return false
      } catch {
        return true
      }
    })
    expect(childGone).toBe(true)
  }))
})
