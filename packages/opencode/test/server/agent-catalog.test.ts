import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { afterAll, describe, expect } from "bun:test"
import { Effect, Layer, Option } from "effect"
import { FetchHttpClient, HttpServer } from "effect/unstable/http"
import { HttpRouter } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import * as Socket from "effect/unstable/socket/Socket"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import * as AgentCatalog from "@opencode-ai/core/agent/catalog"
import { Config } from "@opencode-ai/core/config"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { Schema } from "effect"
import { AgentCatalogApi } from "@/server/routes/instance/httpapi/groups/agent-catalog"
import { agentCatalogHandlers } from "@/server/routes/instance/httpapi/handlers/agent-catalog"
import { workspaceRoutingLayer } from "@/server/routes/instance/httpapi/middleware/workspace-routing"
import { schemaErrorLayer } from "@/server/routes/instance/httpapi/middleware/schema-error"
import { authorizationLayer } from "@/server/routes/instance/httpapi/middleware/authorization"
import { Session } from "@/session/session"
import { Workspace } from "@/control-plane/workspace"
import { ServerAuth } from "@/server/auth"
import { testEffect } from "../lib/effect"

// ---------------------------------------------------------------------------
// Disposable Tier-2 fixtures. No production DB, no live project directory, and
// no execution runtime is involved in this file.
// ---------------------------------------------------------------------------

const root = await fs.mkdtemp(path.join(os.tmpdir(), "agent-catalog-http-"))
await fs.mkdir(path.join(root, "project", "agent"), { recursive: true })
await fs.mkdir(path.join(root, "project-two", "agent"), { recursive: true })
const projectDirectory = await fs.realpath(path.join(root, "project"))
const secondDirectory = await fs.realpath(path.join(root, "project-two"))
const prompts = "Review the diff and report concrete regressions. ".repeat(120)

const fixtureInfo = (directory: string) => {
  return {
    entries: () => {
      counter.entries += 1
      return Effect.succeed([
        new Config.Document({
          type: "document",
          path: path.join(directory, "openfork.jsonc"),
          info: Schema.decodeUnknownSync(Config.Info)({
            default_agent: "reviewer",
            permissions: [
              { action: "bash", resource: "git status", effect: "allow" },
              { action: "read", resource: "secrets/**", effect: "ask" },
            ],
            agents: {
              reviewer: {
                description: "Reviews code",
                mode: "primary",
                system: prompts,
                request: { body: { temperature: 0.2 } },
              },
              "hidden-primary": {
                description: "Hidden primary chooser owner",
                mode: "primary",
                hidden: true,
                system: "Hidden primary prompt.",
              },
              scout: {
                description: "Hidden search subagent",
                mode: "subagent",
                hidden: true,
                system: "Search only.",
                model: "test-provider/search-model",
                variant: "high",
              },
            },
          }),
        }),
        new Config.Directory({ type: "directory", path: AbsolutePath.make(directory) as never }),
      ])
    },
  }
}

const counter = { entries: 0 }

await fs.mkdir(path.join(projectDirectory, "agent"), { recursive: true })
await fs.mkdir(path.join(secondDirectory, "agent"), { recursive: true })
await fs.writeFile(path.join(projectDirectory, "openfork.json"), JSON.stringify({ default_agent: "build" }))
await fs.writeFile(path.join(secondDirectory, "openfork.json"), JSON.stringify({ default_agent: "build" }))
for (const directory of [projectDirectory, secondDirectory]) {
  for (let index = 0; index < 4; index++) {
    await fs.writeFile(
      path.join(directory, "agent", `markdown-${index}.md`),
      `---\ndescription: Markdown agent ${index}\nmode: ${index % 2 === 0 ? "primary" : "subagent"}\n---\n\n` +
        `You are markdown agent ${index}. `.repeat(40),
    )
  }
}

afterAll(() => fs.rm(root, { recursive: true, force: true }))

const config = Config.Service.of(fixtureInfo(projectDirectory) as never)

// The probe mounts the *production* group definition, the *production* handler,
// the production workspace-routing + authorization middleware, and the
// production catalog map.
// It deliberately provides no InstanceStore, InstanceContext, InstanceRef or
// execution services: if the route ever starts depending on an execution
// Instance, this layer cannot be built and the suite fails instead of silently
// bootstrapping a workspace.
const catalogMap = AgentCatalog.buildMap([[Config.node, Layer.succeed(Config.Service, config)]])

const probe = (password: Option.Option<string>) =>
  HttpRouter.serve(
    HttpApiBuilder.layer(AgentCatalogApi).pipe(
      Layer.provide(agentCatalogHandlers),
      Layer.provide([
        schemaErrorLayer,
        workspaceRoutingLayer.pipe(Layer.provide([Socket.layerWebSocketConstructorGlobal, FetchHttpClient.layer])),
      ]),
    ),
    { disableListenLog: true, disableLogger: true },
  ).pipe(
    Layer.provideMerge(catalogMap),
    Layer.provideMerge(authorizationLayer),
    Layer.provideMerge(ServerAuth.Config.configLayer({ password, username: "opencode", publicUrl: "" })),
    Layer.provideMerge(
      Layer.succeed(
        Session.Service,
        Session.Service.of({
          get: () => Effect.die("the agent catalog route must not read a session"),
        } as never),
      ),
    ),
    Layer.provideMerge(
      Layer.succeed(
        Workspace.Service,
        Workspace.Service.of({
          get: () => Effect.succeed(undefined),
          isSyncing: () => Effect.succeed(false),
        } as never),
      ),
    ),
    Layer.provideMerge(NodeHttpServer.layerTest),
    Layer.provideMerge(NodeServices.layer),
  )

const routes = probe(Option.none())
const protectedRoutes = probe(Option.some("secret"))

const it = testEffect(routes)
const protectedIt = testEffect(protectedRoutes)

type Response = { status: number; text: string; json: any }

const get = (endpoint: string, directory?: string, headers?: Record<string, string>) =>
  Effect.gen(function* () {
    const server = yield* HttpServer.HttpServer
    const url = new URL(endpoint, HttpServer.formatAddress(server.address))
    if (directory !== undefined) url.searchParams.set("directory", directory)
    const response = yield* Effect.promise(() => fetch(url, { headers }))
    const text = yield* Effect.promise(() => response.text())
    let json: any = undefined
    try {
      json = JSON.parse(text)
    } catch {
      json = undefined
    }
    return { status: response.status, text, json } satisfies Response
  })

const catalog = (directory: string) => get("/agent", directory)
const summaries = (directory: string) => get("/agent/summary", directory)

const pick = (agent: any) => ({
  name: agent.name,
  description: agent.description,
  mode: agent.mode,
  native: agent.native,
  hidden: agent.hidden,
  color: agent.color,
  model: agent.model,
  variant: agent.variant,
  steps: agent.steps,
})

describe("agent catalog HTTP surface", () => {
  it.effect("serves complete V1 agent detail without an execution Instance", () =>
    Effect.gen(function* () {
      const response = yield* catalog(projectDirectory)
      expect(response.status).toBe(200)
      const agents = response.json as any[]
      expect(Array.isArray(agents)).toBe(true)
      const reviewer = agents.find((agent) => agent.name === "reviewer")
      expect(reviewer).toMatchObject({
        mode: "primary",
        description: "Reviews code",
        native: false,
        prompt: prompts,
        options: { temperature: 0.2 },
      })
      expect(Array.isArray(reviewer.permission)).toBe(true)
      // Hidden agents stay in the complete catalog; discoverability is a
      // consumer decision, not a hidden-list truncation.
      expect(agents.find((agent) => agent.name === "hidden-primary")).toMatchObject({
        mode: "primary",
        hidden: true,
      })
      expect(agents.find((agent) => agent.name === "scout")).toMatchObject({
        mode: "subagent",
        hidden: true,
        model: { providerID: "test-provider", modelID: "search-model" },
        variant: "high",
      })
    }),
  )

  it.effect("serves a narrow picker projection that mirrors the complete catalog", () =>
    Effect.gen(function* () {
      const full = yield* catalog(projectDirectory)
      const narrow = yield* summaries(projectDirectory)
      expect(full.status).toBe(200)
      expect(narrow.status).toBe(200)
      const agents = full.json as any[]
      const items = narrow.json as any[]

      expect(items.map((item) => item.name)).toEqual(agents.map((agent) => agent.name))
      for (const agent of agents) {
        expect(items.find((item) => item.name === agent.name)).toStrictEqual(pick(agent))
      }
      for (const item of items) {
        expect("prompt" in item).toBe(false)
        expect("options" in item).toBe(false)
        expect("permission" in item).toBe(false)
      }

      // The complete catalog carries prompts + the resolved permission
      // rulesets (repeated per agent). The picker projection must stay far
      // below it or the payload split has regressed.
      const fullBytes = Buffer.byteLength(full.text)
      const narrowBytes = Buffer.byteLength(narrow.text)
      expect(narrowBytes).toBeLessThan(fullBytes * 0.35)
    }),
  )

  it.effect("shares one producer catalog across both routes and directory spellings", () =>
    Effect.gen(function* () {
      const before = counter.entries
      const first = yield* catalog(projectDirectory)
      expect(counter.entries - before).toBe(1)

      const repeat = yield* catalog(projectDirectory)
      expect(counter.entries - before).toBe(1)
      expect(repeat.json).toEqual(first.json)

      // The picker projection is the same resolved catalog, not a second one.
      const narrow = yield* summaries(projectDirectory)
      expect(counter.entries - before).toBe(1)
      expect(narrow.json?.length).toBe(first.json?.length)

      // Path spelling is transport detail. A trailing separator must not
      // trigger a second catalog build.
      const trailing = yield* catalog(projectDirectory + path.sep)
      expect(counter.entries - before).toBe(1)
      expect(trailing.json).toEqual(first.json)

      // A genuinely different project keeps its own catalog.
      yield* catalog(secondDirectory)
      expect(counter.entries - before).toBe(2)
    }),
  )

  it.effect("fails closed without inventing a cwd location", () =>
    Effect.gen(function* () {
      const missing = yield* get("/agent")
      expect(missing.status).toBe(400)
      expect(missing.text).toContain("explicit directory")
      const relative = yield* get("/agent", "relative/project")
      expect(relative.status).toBe(400)
      expect(relative.text).toContain("absolute directory")
      const missingSummary = yield* get("/agent/summary")
      expect(missingSummary.status).toBe(400)
    }),
  )
})

describe("agent catalog authorization", () => {
  protectedIt.effect("requires the shared Authorization middleware for both catalog routes", () =>
    Effect.gen(function* () {
      const authorization = `Basic ${Buffer.from("opencode:secret").toString("base64")}`
      for (const endpoint of ["/agent", "/agent/summary"]) {
        const missing = yield* get(endpoint, projectDirectory)
        expect(missing.status).toBe(401)
        const authorized = yield* get(endpoint, projectDirectory, { authorization })
        expect(authorized.status).toBe(200)
        expect(Array.isArray(authorized.json)).toBe(true)
      }
    }),
  )
})
