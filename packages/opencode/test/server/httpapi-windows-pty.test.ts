/**
 * Windows PTY / ConPTY release smoke. Unix PTY fixtures use /bin/cat and are
 * intentionally skipped on Windows; these exercise the real Windows-native
 * command processor through OpenFork's HTTP and WebSocket routes.
 *
 * Uses the opencode/test/preload.ts-owned isolated home and in-memory DB.
 * Never targets a production OpenFork process or terminal session.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { Config, Effect, Layer, Queue, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpRouter, HttpServer } from "effect/unstable/http"
import * as Socket from "effect/unstable/socket/Socket"
import { Pty } from "@opencode-ai/core/pty"
import { Location } from "@opencode-ai/core/location"
import { Server } from "../../src/server/server"
import { PtyPaths } from "../../src/server/routes/instance/httpapi/groups/pty"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { disposeAllInstances, tmpdir, tmpdirScoped } from "../fixture/fixture"
import { resetDatabase } from "../fixture/db"
import { testEffect } from "../lib/effect"

const win = process.platform === "win32" ? test : test.skip
const command = process.env.ComSpec || "C:\\Windows\\System32\\cmd.exe"
const args = ["/d", "/q"]
const directoryHeader = (dir: string) => HttpClientRequest.setHeader("x-opencode-directory", dir)
const servedRoutes: Layer.Layer<never, Config.ConfigError, HttpServer.HttpServer> = HttpRouter.serve(
  HttpApiApp.routes,
  { disableListenLog: true, disableLogger: true },
)
const testStateLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* Effect.promise(() => resetDatabase())
    yield* Effect.addFinalizer(() => Effect.promise(() => resetDatabase()))
  }),
)
const effectIt = testEffect(
  Layer.mergeAll(
    testStateLayer,
    Socket.layerWebSocketConstructorGlobal,
    servedRoutes.pipe(
      Layer.provide(Socket.layerWebSocketConstructorGlobal),
      Layer.provideMerge(NodeHttpServer.layerTest),
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
)
const url = () => HttpServer.HttpServer.use((server) => Effect.succeed(HttpServer.formatAddress(server.address)))

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

describe("Windows ConPTY HTTP/WS release smoke", () => {
  win("creates, resizes, and removes a real Windows PTY through legacy HTTP", async () => {
    await using tmp = await tmpdir({ git: true, config: { formatter: false, lsp: false } })
    const app = Server.Default().app
    const headers = { "x-opencode-directory": tmp.path }
    const created = await app.request(PtyPaths.create, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ command, args, title: "win32-conpty-smoke" }),
    })
    expect(created.status).toBe(200)
    const info = await created.json()
    expect(info).toMatchObject({ title: "win32-conpty-smoke", status: "running" })
    try {
      const found = await app.request(PtyPaths.get.replace(":ptyID", info.id), { headers })
      expect(found.status).toBe(200)
      const updated = await app.request(PtyPaths.update.replace(":ptyID", info.id), {
        method: "PUT",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ title: "renamed-win32", size: { cols: 96, rows: 28 } }),
      })
      expect(updated.status).toBe(200)
      expect(await updated.json()).toMatchObject({ id: info.id, title: "renamed-win32" })
    } finally {
      const removed = await app.request(PtyPaths.remove.replace(":ptyID", info.id), {
        method: "DELETE",
        headers,
      })
      expect(removed.status).toBe(200)
    }
    const missing = await app.request(PtyPaths.get.replace(":ptyID", info.id), { headers })
    expect(missing.status).toBe(404)
  }, 30_000)

  ;(process.platform === "win32" ? effectIt.live : effectIt.live.skip)(
    "transports input/output over the real legacy PTY websocket",
    () => Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true, config: { formatter: false, lsp: false } })
      const created = yield* HttpClientRequest.post(PtyPaths.create).pipe(
        directoryHeader(dir),
        HttpClientRequest.bodyJson({ command, args, title: "win32-websocket" }),
        Effect.flatMap(HttpClient.execute),
      )
      expect(created.status).toBe(200)
      const info = yield* Schema.decodeUnknownEffect(Pty.Info)(yield* created.json)
      const target = PtyPaths.connect.replace(":ptyID", info.id)
      try {
        const socket = yield* Socket.makeWebSocket(
          `${(yield* url()).replace(/^http/, "ws")}${target}?cursor=-1&directory=${encodeURIComponent(dir)}`,
          { closeCodeIsError: () => false },
        )
        const messages = yield* Queue.unbounded<string>()
        yield* socket.runRaw((value) =>
          Queue.offer(messages, typeof value === "string" ? value : new TextDecoder().decode(value)),
        ).pipe(Effect.catch(() => Effect.void), Effect.forkScoped)
        const writer = yield* socket.writer
        const expected = "OPENFORK_CONPTY_CHECK_" + process.pid
        yield* writer("echo " + expected + "\r\n")
        const seen = yield* Effect.gen(function* () {
          let accumulated = ""
          for (let i = 0; i < 30; i++) {
            accumulated += yield* Queue.take(messages).pipe(Effect.timeout("1 seconds"))
            if (accumulated.includes(expected)) return accumulated
          }
          return accumulated
        })
        expect(seen).toContain(expected)
        yield* writer(new Socket.CloseEvent(1000, "done")).pipe(Effect.catch(() => Effect.void))
      } finally {
        const removed = yield* HttpClientRequest.delete(PtyPaths.remove.replace(":ptyID", info.id)).pipe(
          directoryHeader(dir),
          HttpClient.execute,
        )
        expect(removed.status).toBe(200)
      }
    }),
  )

  ;(process.platform === "win32" ? effectIt.live : effectIt.live.skip)(
    "transports canonical V2 PTY websocket and enforces ticket-issuance header",
    () => Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true, config: { formatter: false, lsp: false } })
      const created = yield* HttpClientRequest.post("/api/pty").pipe(
        directoryHeader(dir),
        HttpClientRequest.bodyJson({ command, args, title: "win32-v2-websocket" }),
        Effect.flatMap(HttpClient.execute),
      )
      expect(created.status).toBe(200)
      const { data: info } = yield* Schema.decodeUnknownEffect(Location.response(Pty.Info))(yield* created.json)
      try {
        const denied = yield* HttpClientRequest.post(`/api/pty/${info.id}/connect-token`).pipe(
          directoryHeader(dir),
          HttpClient.execute,
        )
        expect(denied.status).toBe(403)
        const issued = yield* HttpClientRequest.post(`/api/pty/${info.id}/connect-token`).pipe(
          directoryHeader(dir),
          HttpClientRequest.setHeader("x-opencode-ticket", "1"),
          HttpClient.execute,
        )
        expect(issued.status).toBe(200)
        const socket = yield* Socket.makeWebSocket(
          `${(yield* url()).replace(/^http/, "ws")}/api/pty/${info.id}/connect?cursor=-1&location[directory]=${encodeURIComponent(dir)}`,
          { closeCodeIsError: () => false },
        )
        const messages = yield* Queue.unbounded<string>()
        yield* socket.runRaw((value) =>
          Queue.offer(messages, typeof value === "string" ? value : new TextDecoder().decode(value)),
        ).pipe(Effect.catch(() => Effect.void), Effect.forkScoped)
        const writer = yield* socket.writer
        const expected = "OPENFORK_CONPTY_V2_" + process.pid
        yield* writer("echo " + expected + "\r\n")
        let seen = ""
        for (let i = 0; i < 30; i++) {
          seen += yield* Queue.take(messages).pipe(Effect.timeout("1 seconds"))
          if (seen.includes(expected)) break
        }
        expect(seen).toContain(expected)
        yield* writer(new Socket.CloseEvent(1000, "done")).pipe(Effect.catch(() => Effect.void))
      } finally {
        const removed = yield* HttpClientRequest.delete(`/api/pty/${info.id}`).pipe(
          directoryHeader(dir),
          HttpClient.execute,
        )
        expect(removed.status).toBe(204)
      }
    }),
  )
})
