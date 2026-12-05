import { describe, expect, test } from "bun:test"
import { promises as fs } from "node:fs"
import path from "node:path"
import ts from "typescript"
import {
  OXP_ATTACHMENTS_VERSION,
  OXP_CLOUDFLARE_PRIMARY_ATTACHMENT_ID,
  OXP_OPENAI_PRIMARY_ATTACHMENT_ID,
  OxpAttachmentValidationError,
  oxpAttachmentsFromSeed,
  parseOxpAttachmentFile,
  primaryOxpAttachment,
  validateOxpAttachments,
} from "./attachments"

const main = path.resolve(import.meta.dir, "..")
const preload = path.resolve(import.meta.dir, "../../preload")
const desktop = path.resolve(import.meta.dir, "../../..")

function controllerMethods(source: string) {
  const file = ts.createSourceFile("controller.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const declaration = file.statements.find(
    (node): node is ts.ClassDeclaration => ts.isClassDeclaration(node) && node.name?.text === "OxpController",
  )
  if (!declaration) throw new Error("OxpController declaration not found")
  const methods = new Map<string, string>()
  for (const member of declaration.members) {
    if (!ts.isMethodDeclaration(member) || !ts.isIdentifier(member.name)) continue
    methods.set(member.name.text, member.getText(file))
  }
  return methods
}

function methodFixture(source: string) {
  return ts.createSourceFile("method.ts", `class Fixture { ${source} }`, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
}

function thisCalls(source: string) {
  const calls: string[] = []
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.expression.kind === ts.SyntaxKind.ThisKeyword
    ) {
      calls.push(node.expression.name.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(methodFixture(source))
  return calls
}

function catchClauses(source: string) {
  const clauses: string[] = []
  const file = methodFixture(source)
  const visit = (node: ts.Node) => {
    if (ts.isCatchClause(node)) clauses.push(node.getText(file))
    ts.forEachChild(node, visit)
  }
  visit(file)
  return clauses
}

function reachableMethods(methods: Map<string, string>, roots: readonly string[]) {
  const reached = new Map<string, string>()
  const visit = (name: string) => {
    if (reached.has(name)) return
    const source = methods.get(name)
    if (!source) return
    reached.set(name, source)
    for (const call of thisCalls(source)) visit(call)
  }
  for (const root of roots) visit(root)
  return reached
}

function requireMethod(methods: Map<string, string>, name: string) {
  const source = methods.get(name)
  if (!source) throw new Error(`OxpController.${name} not found`)
  return source
}

function attachmentValidationCode(run: () => unknown) {
  try {
    run()
  } catch (error) {
    if (error instanceof OxpAttachmentValidationError) return error.code
    throw error
  }
  throw new Error("Expected attachment validation to fail")
}

describe("OXP Gate D/E/F boundaries", () => {
  test("renderer API never exposes secret endpoint or credential getters", async () => {
    const [types, preloadSource] = await Promise.all([
      fs.readFile(path.join(preload, "types.ts"), "utf8"),
      fs.readFile(path.join(preload, "index.ts"), "utf8"),
    ])
    expect(types).not.toMatch(/get(?:OpenAi)?ApiKey/i)
    expect(types).not.toMatch(/(?:get|read|resolve)(?:Oxp)?Credential/i)
    expect(types).not.toMatch(/metadataUrl|localMcpUrl|mcpServerUrl/i)
    expect(preloadSource).not.toMatch(/oxp-get-secret|oxp-get-endpoint/i)
    expect(preloadSource).not.toMatch(/oxp-runtime-(?:trial|accept)/i)
    expect(preloadSource).not.toMatch(/oxp-(?:get|read|resolve)-credential/i)
    expect(types).not.toMatch(/CredentialAPI|credentialRef|saveCredential|removeCredential/)
    expect(preloadSource).not.toMatch(/credential-prompt|credentials:\s*\{/)
  })

  test("OXP renderer state is push-driven without polling or secret transport environment names", async () => {
    const [preloadSource, settings, controller, lifecycle] = await Promise.all([
      fs.readFile(path.join(preload, "index.ts"), "utf8"),
      fs.readFile(path.resolve(desktop, "../app/src/components/settings-v2/oxp.tsx"), "utf8"),
      fs.readFile(path.join(import.meta.dir, "controller.ts"), "utf8"),
      fs.readFile(path.join(import.meta.dir, "lifecycle.ts"), "utf8"),
    ])
    expect(preloadSource).toContain('ipcRenderer.on("oxp-state", oxpHandler)')
    expect(preloadSource).toContain('ipcRenderer.invoke("oxp-subscribe")')
    expect(preloadSource).toContain('ipcRenderer.invoke("oxp-unsubscribe")')
    expect(settings).not.toContain("setInterval(")
    expect(controller).not.toContain("setInterval(")
    expect(lifecycle).not.toContain("setInterval(")
    expect(`${preloadSource}\n${settings}`).not.toMatch(/MCP_SERVER_URL|CONTROL_PLANE_API_KEY|metadataUrl/)
  })

  test("sidecar control remains a closed typed request union rather than arbitrary message forwarding", async () => {
    const source = await fs.readFile(path.join(main, "sidecar-protocol.ts"), "utf8")
    expect(source).toContain('type: "oxp-request"')
    expect(source).toContain("isSidecarOxpState")
    expect(source).toContain("parseSidecarGrantPatch")
    expect(source).not.toMatch(/action:\s*string/)
    expect(source).not.toMatch(/argv:\s*string\[\]/)
  })

  test("same-kind attachments coexist only with distinct upstream transport identities", () => {
    const openAI = [
      {
        id: "openai-00000000-0000-4000-8000-000000000001",
        kind: "openai",
        label: "OpenAI primary",
        tunnelID: `tunnel_${"a".repeat(32)}`,
        autoConnect: true,
      },
      {
        id: "openai-00000000-0000-4000-8000-000000000002",
        kind: "openai",
        label: "OpenAI secondary",
        tunnelID: `tunnel_${"b".repeat(32)}`,
        autoConnect: false,
      },
    ] as const
    const cloudflare = [
      {
        id: "cloudflare-00000000-0000-4000-8000-000000000001",
        kind: "cloudflare",
        label: "Cloudflare primary",
        hostname: "primary.example.com",
        autoConnect: true,
      },
      {
        id: "cloudflare-00000000-0000-4000-8000-000000000002",
        kind: "cloudflare",
        label: "Cloudflare secondary",
        hostname: "secondary.example.com",
        autoConnect: false,
      },
    ] as const

    expect(validateOxpAttachments([...openAI, ...cloudflare])).toHaveLength(4)
    expect(
      attachmentValidationCode(() =>
        validateOxpAttachments([openAI[0], { ...openAI[1], tunnelID: openAI[0].tunnelID }]),
      ),
    ).toBe("OXP_ATTACHMENT_DUPLICATE_TUNNEL_ID")
    expect(
      attachmentValidationCode(() =>
        validateOxpAttachments([cloudflare[0], { ...cloudflare[1], hostname: cloudflare[0].hostname }]),
      ),
    ).toBe("OXP_ATTACHMENT_DUPLICATE_HOSTNAME")
  })

  test("legacy singleton seeds retain stable primary identity and normalized records omit transport-only secrets", () => {
    expect(oxpAttachmentsFromSeed()).toEqual([])
    expect(oxpAttachmentsFromSeed({ lifecycle: { autoConnect: true } }).map((attachment) => attachment.id)).toEqual([
      OXP_OPENAI_PRIMARY_ATTACHMENT_ID,
    ])
    const seeded = oxpAttachmentsFromSeed({
      tunnelID: `tunnel_${"c".repeat(32)}`,
      cloudflareHostname: "legacy.example.com",
      cloudflareAutoConnect: true,
      lifecycle: { autoConnect: true },
    })
    expect(seeded.map((attachment) => attachment.id)).toEqual([
      OXP_OPENAI_PRIMARY_ATTACHMENT_ID,
      OXP_CLOUDFLARE_PRIMARY_ATTACHMENT_ID,
    ])
    expect(seeded.every((attachment) => attachment.autoConnect)).toBe(true)

    const additional = validateOxpAttachments([
      ...seeded,
      {
        id: "openai-00000000-0000-4000-8000-000000000003",
        kind: "openai",
        label: "OpenAI fallback",
        tunnelID: `tunnel_${"d".repeat(32)}`,
        autoConnect: false,
      },
      {
        id: "cloudflare-00000000-0000-4000-8000-000000000003",
        kind: "cloudflare",
        label: "Cloudflare fallback",
        hostname: "fallback.example.com",
        autoConnect: false,
      },
    ])
    const withoutPrimaries = additional.filter(
      (attachment) =>
        attachment.id !== OXP_OPENAI_PRIMARY_ATTACHMENT_ID && attachment.id !== OXP_CLOUDFLARE_PRIMARY_ATTACHMENT_ID,
    )
    expect(primaryOxpAttachment(withoutPrimaries, "openai")?.id).toBe("openai-00000000-0000-4000-8000-000000000003")
    expect(primaryOxpAttachment(withoutPrimaries, "cloudflare")?.id).toBe(
      "cloudflare-00000000-0000-4000-8000-000000000003",
    )

    const parsed = parseOxpAttachmentFile({
      version: OXP_ATTACHMENTS_VERSION,
      attachments: [{ ...seeded[0], tunnelToken: "transport-only-secret", apiKey: "never-durable" }],
    })
    expect(parsed.attachments[0]).not.toHaveProperty("tunnelToken")
    expect(parsed.attachments[0]).not.toHaveProperty("apiKey")
  })

  test("desktop controller strips privileged endpoint URLs from the renderer projection", async () => {
    const [source, generation, contracts] = await Promise.all([
      fs.readFile(path.join(import.meta.dir, "controller.ts"), "utf8"),
      fs.readFile(path.join(import.meta.dir, "generation.ts"), "utf8"),
      fs.readFile(path.join(import.meta.dir, "contracts.ts"), "utf8"),
    ])
    const state = contracts.slice(
      contracts.indexOf("export type OxpDesktopState"),
      contracts.indexOf("export type OxpSaveAttachmentInput"),
    )
    const endpoint = contracts.slice(contracts.indexOf("endpoint: {"), contracts.indexOf("tunnel:"))
    expect(state).toContain("version: 2")
    expect(state).toContain("attachments: OxpAttachmentView[]")
    expect(state).not.toMatch(/\btunnelToken\s*[?:]/)
    expect(state).not.toMatch(/\brouteToken\s*[?:]/)
    expect(source).toContain("schemaFingerprint")
    expect(source).not.toMatch(/endpoint:\s*sidecar\.endpoint/)
    expect(source).toMatch(/endpoint\.url/)
    expect(endpoint).not.toMatch(/\burl\b|metadataUrl/i)
    expect(source).toContain("OxpEndpointGenerationTracker")
    expect(source).toContain("this.sidecarEpoch !== epoch")
    expect(generation).toContain("schemaFingerprint")
  })

  test("disconnect is transport-only and proven tunnel retirement is required before ownership is forgotten", async () => {
    const source = await fs.readFile(path.join(import.meta.dir, "controller.ts"), "utf8")
    const methods = controllerMethods(source)
    const reached = reachableMethods(methods, ["disconnect"])
    const reachableSource = [...reached.values()].join("\n")
    expect(reachableSource).not.toMatch(/action:\s*["']stop["']/)
    const retirement = [...reached].filter(([, method]) => method.includes(".stop("))
    expect(retirement.length).toBeGreaterThan(0)
    expect(retirement.map(([, method]) => method).join("\n")).toMatch(/await[\s\S]{0,300}\.stop\(\)/)
    for (const [, method] of retirement) {
      expect(method).not.toMatch(/\.stop\(\)\s*\.catch/)
      expect(method).not.toMatch(/\bvoid\s+[^;\n]*\.stop\(/)
      const releases = [...method.matchAll(/this\.\w+\s*=\s*undefined|this\.\w+\.delete\(/g)]
      if (releases.length) expect(releases.at(-1)!.index).toBeGreaterThan(method.indexOf(".stop("))
    }
  })

  test("live endpoint or schema identity changes invalidate and reconverge the bound tunnel", async () => {
    const [source, generation] = await Promise.all([
      fs.readFile(path.join(import.meta.dir, "controller.ts"), "utf8"),
      fs.readFile(path.join(import.meta.dir, "generation.ts"), "utf8"),
    ])
    const methods = controllerMethods(source)
    const attach = requireMethod(methods, "attachSidecarNow")
    const changed = attach.slice(attach.indexOf("observed.endpointChanged"))
    expect(changed).toContain("this.invalidateOpenAi(id)")
    const reconciliationCalls = thisCalls(changed).filter((name) =>
      /stop|retire|connect|reconnect|reconcile|invalidate/i.test(name),
    )
    expect(reconciliationCalls.length).toBeGreaterThan(0)
    const reconciliation = [...reachableMethods(methods, reconciliationCalls).values()].join("\n")
    expect(reconciliation).toMatch(/await[\s\S]{0,300}\.stop\(\)/)
    expect(reconciliation).toMatch(/startOpenAiTunnel|connectAttachment|reconnect/i)
    expect(generation).toContain("endpoint.schemaFingerprint")
    expect(generation).toMatch(/identity\s*=.*schemaFingerprint/s)
    expect(source).toContain("endpointGeneration !== this.endpointGeneration.current()")
    const starters = [...methods].filter(([, method]) => method.includes("startOpenAiTunnel"))
    expect(starters.length).toBeGreaterThan(0)
    for (const [, method] of starters) {
      const start = method.indexOf("startOpenAiTunnel")
      const staleGuard = method.indexOf("connectionGeneration !== this.connectionGeneration", start)
      expect(method).toContain("endpointGeneration !== this.endpointGeneration.current()")
      expect(staleGuard).toBeGreaterThan(start)
      const stop = method.indexOf(".stop()", staleGuard)
      expect(stop).toBeGreaterThan(staleGuard)
      expect(method.slice(stop)).toContain("throw error")
    }
  })

  test("shutdown closes OXP admission before draining prior controller work", async () => {
    const source = await fs.readFile(path.join(import.meta.dir, "controller.ts"), "utf8")
    const methods = controllerMethods(source)
    expect(source).toContain("if (this.shuttingDown) return Promise.reject")
    expect(source).toContain("return this.enqueue(() => this.attachSidecarNow(sidecar))")
    const shutdown = requireMethod(methods, "shutdownNow")
    const fence = shutdown.indexOf("this.shuttingDown = true")
    const drain = shutdown.indexOf("await this.operation.catch")
    const retirementNames = thisCalls(shutdown).filter((name) =>
      [...reachableMethods(methods, [name]).values()].some((method) => method.includes(".stop(")),
    )
    const retirement = Math.min(
      ...retirementNames.map((name) => shutdown.indexOf(`this.${name}(`)).filter((at) => at !== -1),
    )
    const tunnelStop = shutdown.indexOf('action: "stop"')
    expect(fence).toBeGreaterThan(-1)
    expect(drain).toBeGreaterThan(fence)
    expect(retirementNames.length).toBeGreaterThan(0)
    expect(retirement).toBeGreaterThan(drain)
    expect(tunnelStop).toBeGreaterThan(retirement)
  })

  test("privileged OXP startup/control failures are not reflected verbatim into logs", async () => {
    const controller = await fs.readFile(path.join(import.meta.dir, "controller.ts"), "utf8")
    const sidecar = await fs.readFile(path.join(main, "sidecar.ts"), "utf8")
    const mainSource = await fs.readFile(path.join(main, "index.ts"), "utf8")
    expect(controller).not.toContain('could not read OXP state from sidecar", { error:')
    expect(sidecar).not.toContain('console.warn("failed to restore OXP endpoint", serializeError(error).message)')
    expect(mainSource).not.toContain('failed to attach OXP sidecar bridge", { error:')
    expect(sidecar).toContain("redactOxpControlError(serialized.message)")
  })

  test("diagnostic export strips native approved-root paths and the tunnel identifier", async () => {
    const [source, contracts] = await Promise.all([
      fs.readFile(path.join(import.meta.dir, "controller.ts"), "utf8"),
      fs.readFile(path.join(import.meta.dir, "contracts.ts"), "utf8"),
    ])
    const diagnostics = requireMethod(controllerMethods(source), "exportDiagnostics")
    expect(diagnostics).toContain("roots: state.roots.map(({ path: _path, ...root }) => root)")
    expect(diagnostics).not.toContain("endpoint.url")
    expect(diagnostics).not.toMatch(/tunnelID:\s*[A-Za-z_$][\w$]*(?:\.[\w$]+)*\s*[,}]/)
    expect(diagnostics).not.toMatch(/endpointUrl:\s*[A-Za-z_$][\w$]*(?:\.[\w$]+)*\s*[,}]/)
    if (/tunnelID:|endpointUrl:/.test(diagnostics)) {
      expect(diagnostics.indexOf('"[configured]"')).toBeLessThan(diagnostics.indexOf("JSON.stringify(payload"))
    }
    if (contracts.includes("attachments:")) {
      expect(diagnostics).toContain("state.attachments")
      expect(diagnostics).not.toMatch(/attachments:\s*state\.attachments\s*[,}]/)
      expect(diagnostics).not.toMatch(/return\s*\{\s*\.\.\.attachment\s*\}/)
    }
    expect(diagnostics).toContain("shell.showItemInFolder(file)")
    expect(diagnostics).toContain("return true")
    expect(diagnostics).not.toContain("return file")
  })

  test("renderer settings expose implemented augmentation and live agent controls without stale policy-only labels", async () => {
    const appRoot = path.resolve(desktop, "../app/src")
    const [surface, english] = await Promise.all([
      fs.readFile(path.join(appRoot, "components/settings-v2/oxp.tsx"), "utf8"),
      fs.readFile(path.join(appRoot, "i18n/en-desktop-network-settings.ts"), "utf8"),
    ])
    const active = surface.slice(
      surface.indexOf("const activeAugmentationRows"),
      surface.indexOf("const lifecycleRows"),
    )
    for (const key of [
      "read",
      "automation",
      "write",
      "process",
      "git",
      "integrations",
      "browser",
      "filesReceive",
      "filesSend",
    ]) {
      expect(active).toContain(`"${key}"`)
    }
    expect(surface).not.toContain("const plannedAugmentationRows")
    expect(surface).not.toContain('language.t("settings.oxp.capability.planned")')
    expect(surface).not.toContain('language.t("settings.oxp.policyOnly")')
    expect(english).not.toContain('"settings.oxp.policyOnly"')
    expect(english).toContain('"settings.oxp.capability.automation.title": "Scheduled automation"')
    expect(english).toMatch(/Scheduled Tasks inside approved folders.*disabled by default/)
    expect(english).toContain('"settings.oxp.agentSupport.defaultModel.title": "Default delegated-worker model"')
    expect(english).toContain("This is a preference, not an allowlist; explicit valid selections still win.")
    expect(english).toContain("Defaults are scoped per folder.")
  })

  test("scheduled automation grant is one default-off authority from OXP schema through desktop Settings", async () => {
    const opencode = path.resolve(desktop, "../opencode/src/oxp")
    const app = path.resolve(desktop, "../app/src")
    const [schema, config, server, protocol, contracts, ipc, preloadTypes, preloadSource, platform, settings] =
      await Promise.all([
        fs.readFile(path.join(opencode, "schema.ts"), "utf8"),
        fs.readFile(path.join(opencode, "config.ts"), "utf8"),
        fs.readFile(path.join(opencode, "server.ts"), "utf8"),
        fs.readFile(path.join(main, "sidecar-protocol.ts"), "utf8"),
        fs.readFile(path.join(import.meta.dir, "contracts.ts"), "utf8"),
        fs.readFile(path.join(import.meta.dir, "ipc.ts"), "utf8"),
        fs.readFile(path.join(preload, "types.ts"), "utf8"),
        fs.readFile(path.join(preload, "index.ts"), "utf8"),
        fs.readFile(path.join(app, "oxp/platform.ts"), "utf8"),
        fs.readFile(path.join(app, "components/settings-v2/oxp.tsx"), "utf8"),
      ])

    expect(schema).toContain("automation: false")
    expect(schema).toContain("automation: Schema.optional(Schema.Boolean)")
    expect(config).toContain("automation: config.grant.automation ?? false")
    expect(server).toContain("automation: state.grant.automation ?? false")

    expect(protocol).toContain("automation: boolean")
    expect(protocol).toContain('"automation",')
    expect(contracts).toContain("automation: false")
    expect(ipc).toContain('"automation",')
    expect(preloadTypes).toContain("setGrant: (patch: Partial<SidecarOxpGrant>)")
    expect(preloadSource).toContain('ipcRenderer.invoke("oxp-set-grant", patch)')

    expect(platform).toContain("automation: boolean")
    expect(settings).toContain('["automation", "settings.oxp.capability.automation.title"')
    expect(settings).toContain('["browser", "settings.oxp.capability.browser.title"')
    expect(settings).toContain("onChange={(value) => setGrant(key, value)}")
    expect(settings).toContain("checked={current().grant[key] === true}")
  })

  test("failed live tunnel-setting mutations restore the previous desired connection rather than projecting a dead tunnel as connected", async () => {
    const source = await fs.readFile(path.join(import.meta.dir, "controller.ts"), "utf8")
    const methods = controllerMethods(source)
    for (const [name, write] of [
      ["setTunnelID", /this\.config\.(?:update|create)Attachment/],
      ["setOpenAiApiKey", "this.credentials.setOpenAiApiKey"],
    ] as const) {
      const writers = [...reachableMethods(methods, [name])].filter(([, method]) =>
        typeof write === "string" ? method.includes(write) : write.test(method),
      )
      expect(writers.length).toBeGreaterThan(0)
      for (const [, method] of writers) {
        const failures = catchClauses(method)
        expect(failures.length).toBeGreaterThan(0)
        expect(thisCalls(failures.join("\n")).some((call) => /connect|reconnect|reconcile|restore/i.test(call))).toBe(
          true,
        )
        expect(failures.join("\n")).not.toContain('state: "connected"')
      }
    }
  })

  test("startup auto-connect is scheduled as soon as enabled state is known and survives later sync failures", async () => {
    const source = await fs.readFile(path.join(import.meta.dir, "controller.ts"), "utf8")
    const methods = controllerMethods(source)
    const attach = requireMethod(methods, "attachSidecarNow")
    const schedule = requireMethod(methods, "scheduleAttachmentConnect")
    expect(attach).toContain("this.sidecarSubscription = sidecar.subscribe")
    expect(attach.indexOf("if (accepted.enabled) scheduleAutoConnect()")).toBeLessThan(
      attach.indexOf('action: "set-openai-api-key"'),
    )
    expect(attach).toContain("if (!initialStateRead) scheduleAutoConnect(true)")
    expect(attach).toContain("if (attachment.autoConnect) this.scheduleAttachmentConnect(attachment.id, allowUnknown)")
    expect(schedule).toContain("this.scheduledConnections.add(id)")
    expect(schedule).toContain("this.connectAttachment(id)")
  })

  test("sidecar request publication cleans pending ownership on synchronous IPC failure", async () => {
    const source = await fs.readFile(path.join(main, "server.ts"), "utf8")
    const request = source.slice(source.indexOf("request(request)"), source.indexOf("subscribe(listener)"))
    const publication = source.slice(
      source.indexOf("function postSidecarMessage"),
      source.indexOf("async function awaitExit"),
    )
    expect(request).toContain("try {")
    expect(request).toContain("postSidecarMessage(child")
    expect(publication).toContain("utility.postMessage(message)")
    expect(publication).toContain("node.send(message")
    expect(request).toContain("clearTimeout(timer)")
    expect(request).toContain("pending.delete(id)")
  })

  test("application quit waits for bounded OXP/sidecar teardown instead of fire-and-forget shutdown", async () => {
    const source = await fs.readFile(path.join(main, "index.ts"), "utf8")
    const beforeQuit = source.slice(source.indexOf('app.on("before-quit"'), source.indexOf('app.on("will-quit"'))
    expect(beforeQuit).toContain("event.preventDefault()")
    expect(beforeQuit).toContain("stopSidecars()")
    expect(beforeQuit).toContain(".finally(() => app.quit())")
    expect(source).toContain("stopSidecarsInFlight")
  })

  test("close-to-tray hides normal closes but explicit Quit crosses the global quitting fence", async () => {
    const [windows, lifecycle] = await Promise.all([
      fs.readFile(path.join(main, "windows.ts"), "utf8"),
      fs.readFile(path.join(import.meta.dir, "lifecycle.ts"), "utf8"),
    ])
    expect(windows).toContain("if (appQuitting || !closeToTray) return")
    expect(windows).toContain("event.preventDefault()")
    expect(windows).toContain("win.hide()")
    const quit = lifecycle.slice(
      lifecycle.indexOf('label: nativeT("desktop.oxp.tray.quit")'),
      lifecycle.indexOf("],", lifecycle.indexOf('label: nativeT("desktop.oxp.tray.quit")')),
    )
    expect(quit).toContain("setAppQuitting()")
    expect(quit).toContain("app.quit()")
  })

  test("secure credentials use async safeStorage and reject Linux basic_text ciphertext", async () => {
    const [adapter, store] = await Promise.all([
      fs.readFile(path.join(import.meta.dir, "credentials.ts"), "utf8"),
      fs.readFile(path.join(import.meta.dir, "credentials-store.ts"), "utf8"),
    ])
    expect(adapter).toContain("isAsyncEncryptionAvailable")
    expect(adapter).toContain("encryptStringAsync")
    expect(adapter).toContain("decryptStringAsync")
    expect(store).toContain('Buffer.from("v10", "ascii")')
    expect(`${adapter}\n${store}`).not.toMatch(/storeSet|storeGet/)
  })

  test("restores OXP only after ordinary sidecar readiness and keeps failures optional", async () => {
    const source = await fs.readFile(path.join(main, "sidecar.ts"), "utf8")
    const ready = source.indexOf('parentPort.postMessage({ type: "ready" })')
    const restore = source.indexOf(".restore()")
    expect(ready).toBeGreaterThan(-1)
    expect(restore).toBeGreaterThan(ready)
    expect(source.slice(restore, restore + 500)).toContain(".catch")
  })

  test("backend dev rebuilds stage a candidate without using electron-vite main-watch activation", async () => {
    const [vite, devElectron, watcher, packageJson] = await Promise.all([
      fs.readFile(path.join(desktop, "electron.vite.config.ts"), "utf8"),
      fs.readFile(path.join(desktop, "scripts/dev-electron.ts"), "utf8"),
      fs.readFile(path.join(desktop, "scripts/watch-node-sidecar.ts"), "utf8"),
      fs.readFile(path.join(desktop, "package.json"), "utf8"),
    ])
    expect(vite).not.toContain("nodeSidecarDevSync")
    expect(vite).not.toContain("collectNodeSidecarWatchFiles")
    expect(devElectron).toContain("./scripts/watch-node-sidecar.ts")
    expect(watcher).toContain("script/build-node.ts")
    expect(watcher).toContain("activation remains explicit via OXP runtime.refresh")
    expect(watcher).not.toMatch(/electron-vite|app\.relaunch|process\.exit\(1\)/)
    expect(packageJson).toContain('"@parcel/watcher": "2.5.1"')
  })

  test("every Node backend build serializes against the runtime artifact transaction", async () => {
    const [builder, watcher] = await Promise.all([
      fs.readFile(path.resolve(desktop, "../opencode/script/build-node.ts"), "utf8"),
      fs.readFile(path.join(desktop, "scripts/watch-node-sidecar.ts"), "utf8"),
    ])
    expect(builder).toContain(".oxp-runtime-refresh.lock")
    expect(builder).toContain("build:${process.pid}")
    expect(builder).toContain('flag: "wx"')
    expect(builder).toContain("process.exit(75)")
    expect(watcher).toContain("code === 75")
    expect(watcher).not.toContain('flag: "wx"')
  })

  test("runtime refresh keeps module selection host-owned and never accepts a caller path", async () => {
    const [runtime, bridge, node] = await Promise.all([
      fs.readFile(path.join(import.meta.dir, "runtime-refresh.ts"), "utf8"),
      fs.readFile(path.resolve(desktop, "../opencode/src/oxp/runtime-refresh.ts"), "utf8"),
      fs.readFile(path.resolve(desktop, "../opencode/src/node.ts"), "utf8"),
    ])
    expect(runtime).toContain("runtimeModuleUrl")
    expect(runtime).toContain("dist/node/node.js")
    expect(runtime).toContain("expectedRuntimeID")
    expect(runtime).not.toMatch(/input\.(?:path|module|url)/)
    expect(bridge).not.toMatch(/path:\s*Schema|moduleUrl|runtimeModuleUrl/)
    expect(node).toContain("export const runtimeModuleUrl = import.meta.url")
  })

  test("packages the pinned tunnel runtime outside app.asar", async () => {
    const [builder, fetcher] = await Promise.all([
      fs.readFile(path.join(desktop, "electron-builder.config.ts"), "utf8"),
      fs.readFile(path.join(desktop, "scripts/fetch-tunnel-client.ts"), "utf8"),
    ])
    expect(builder).toContain('"!resources/tunnel/**/*"')
    expect(builder).toContain('from: "resources/tunnel/"')
    expect(fetcher).toContain('const VERSION = "v0.0.21"')
    expect(fetcher).toContain("sha256")
    expect(fetcher).toContain('["--version"]')
  })
})
