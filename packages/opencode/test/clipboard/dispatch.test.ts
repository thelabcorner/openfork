import { afterEach, describe, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Cause, Effect, Exit, Layer } from "effect"
import { ToolRegistry } from "@/tool/registry"
import { Plugin } from "@/plugin"
import { Permission } from "@/permission"
import { Snapshot } from "@/snapshot"
import { ToolInterrupt } from "@/tool/interrupt"
import { Clipboard } from "@/clipboard/typed"
import { ClipboardNode } from "@/clipboard/node"
import { Binding, bindingNode } from "@/tool/clipboard"
import * as CapabilityGateway from "@/session/capability-invocation-gateway"
import { SessionID, MessageID } from "@/session/schema"
import { testEffect } from "../lib/effect"
import { disposeAllInstances } from "../fixture/fixture"

afterEach(async () => disposeAllInstances())

const desktop = new Clipboard.DesktopBinding({
  principalID: Clipboard.PrincipalID.make("test-native-principal"),
  desktopID: Clipboard.DesktopID.make("test-disposable-desktop"),
  osUserID: Clipboard.OsUserID.make("test-os-user"),
  osSessionID: Clipboard.OsSessionID.make("test-os-session"),
  generation: Clipboard.ConnectionGeneration.make("test-generation"),
})
const canary = "test-only-untrusted-clipboard-string"
const calls: string[] = []
const fixtureService = Clipboard.Service.of({
  authorize: (request) => Effect.sync(() => {
    calls.push("authorize:" + request.action)
    return new Clipboard.ConsentGrant({
      consentID: Clipboard.ConsentID.make("con_fixture"), action: request.action,
      expectedRevision: null, richOverwriteApproved: false, expiresAt: Date.now() + 60_000,
    })
  }),
  revoke: () => Effect.void,
  readText: () => Effect.sync(() => {
    calls.push("read")
    return new Clipboard.ReadTextResult({
      operationID: Clipboard.OperationID.make("op_fixture_read"),
      text: canary, byteCount: Buffer.byteLength(canary, "utf8"),
      revision: Clipboard.RevisionID.make("rev_fixture"),
      ...desktop,
      observedAt: Date.now(),
      trust: "untrusted-external-data",
    })
  }),
  writeText: (request) => Effect.sync(() => {
    calls.push("write:" + (request.text === canary ? "exact" : "wrong"))
    return new Clipboard.WriteTextResult({
      operationID: Clipboard.OperationID.make("op_fixture_write"),
      outcome: "committed", byteCount: Buffer.byteLength(request.text, "utf8"),
      revision: null, ...desktop, committedAt: Date.now(),
    })
  }),
  status: () => Effect.succeed(new Clipboard.Readiness({
    ready: true, read: true, write: true, reason: null,
    desktopID: desktop.desktopID, osUserID: desktop.osUserID,
    osSessionID: desktop.osSessionID, generation: desktop.generation,
  })),
})

const fixture = testEffect(LayerNode.compile(LayerNode.group([ToolRegistry.node, Plugin.node, Permission.node, Snapshot.node, ToolInterrupt.node]), [
  [ClipboardNode.node, Layer.succeed(Clipboard.Service, fixtureService)],
  [bindingNode, Layer.succeed(Binding, Binding.of({ resolve: () => Effect.succeed(desktop) }))],
]))
const agent = {
  name: "build",
  mode: "primary" as const,
  permission: [{ permission: "*", pattern: "*", action: "allow" as const }],
  options: {},
}

describe("clipboard real V1 semantic gateway with fake authorized desktop", () => {
  fixture.instance("Code Mode denial is enforced by the executable dispatcher before the leaf", () =>
    Effect.gen(function* () {
      calls.length = 0
      const registry = yield* ToolRegistry.Service
      const inventory = yield* registry.capabilities({
        providerID: "opencode" as any, modelID: "gpt-5" as any, agent,
        sessionID: SessionID.make("ses_clipboard_fixture"),
      })
      const gateway = yield* CapabilityGateway.open({
        snapshot: CapabilityGateway.fromInventory(inventory), caller: "code",
        context: {
          sessionID: SessionID.make("ses_clipboard_fixture"),
          messageID: MessageID.make("msg_clipboard_fixture"),
          callID: "call-clipboard-code-denied", permissionRuleset: agent.permission,
          agent: "build", abort: new AbortController().signal, messages: [],
          ask: () => Effect.void, metadata: () => Effect.void,
        },
      })
      const exit = yield* Effect.exit(gateway.invoke({ ref: "native:clipboard", args: { action: "read_text" } }))
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("not callable from Code")
      expect(calls).toEqual([])
    }),
    15_000,
  )

  fixture.instance("broker caller executes read, write and status through the one native leaf", () =>
    Effect.gen(function* () {
      calls.length = 0
      const registry = yield* ToolRegistry.Service
      const inventory = yield* registry.capabilities({
        providerID: "opencode" as any,
        modelID: "gpt-5" as any,
        agent,
        sessionID: SessionID.make("ses_clipboard_fixture"),
      })
      const snapshot = CapabilityGateway.fromInventory(inventory)
      const gateway = yield* CapabilityGateway.open({
        snapshot,
        caller: "broker",
        context: {
          sessionID: SessionID.make("ses_clipboard_fixture"),
          messageID: MessageID.make("msg_clipboard_fixture"),
          callID: "call-clipboard-fixture",
          permissionRuleset: agent.permission,
          agent: "build",
          abort: new AbortController().signal,
          messages: [],
          ask: () => Effect.void,
          metadata: () => Effect.void,
        },
      })
      const read = yield* gateway.invoke({ ref: "native:clipboard", args: { action: "read_text" } })
      expect(read.output).toContain(canary)
      expect(read.metadata.action).toBe("read_text")
      const write = yield* gateway.invoke({ ref: "native:clipboard", args: { action: "write_text", text: canary } })
      expect(write.output).not.toContain(canary)
      expect(write.metadata.action).toBe("write_text")
      const status = yield* gateway.invoke({ ref: "native:clipboard", args: { action: "status" } })
      expect(status.output).toContain('"ready":true')
      expect(calls).toEqual(["authorize:read", "read", "authorize:write", "write:exact"])
    }),
    15_000,
  )
})
