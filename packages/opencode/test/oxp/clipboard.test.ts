import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import { Clipboard } from "@/clipboard/typed"
import { OxpClipboard } from "@/oxp/clipboard"
import { OxpAuthority } from "@/oxp/authority"
import { OxpError } from "@/oxp/error"
import { OxpSchema } from "@/oxp/schema"

const CONNECTOR = OxpSchema.ConnectorID.make("11bb2222-3333-4333-8333-444455556666")
const CANARY = "private-oxp-clipboard-\u03c0"
const binding = new Clipboard.DesktopBinding({
  principalID: Clipboard.PrincipalID.make("connector-11bb"),
  desktopID: Clipboard.DesktopID.make("desktop-A"),
  osUserID: Clipboard.OsUserID.make("sid-A"),
  osSessionID: Clipboard.OsSessionID.make("session-A"),
  generation: Clipboard.ConnectionGeneration.make("gen-A"),
})

const admission: OxpAuthority.Admission = {
  connectorID: CONNECTOR,
  authority: "catalog",
  revision: 1,
  request: { plane: "augmentation", operation: "capability.list", phase: "discover" },
}

function authority(revalidate: () => Effect.Effect<OxpAuthority.Admission, OxpError.Error> = () => Effect.succeed(admission)): OxpAuthority.Interface {
  return {
    authorize: () => Effect.succeed(admission),
    discover: () => Effect.succeed(true),
    revalidate: () => revalidate(),
  }
}

function fixture() {
  const state = { reads: 0, writes: 0, approvals: 0, text: CANARY, revision: "host:1" }
  const host: Clipboard.HostBackendShape = {
    authenticate: (b) => Effect.succeed({ ok: true as const, binding: b }),
    authorize: () => Effect.sync(() => {
      state.approvals++
      return { ok: true as const, richOverwriteApproved: false }
    }),
    readiness: () => Effect.succeed({ ready: true, read: true, write: true }),
    readText: () => Effect.sync(() => {
      state.reads++
      return { kind: "text" as const, text: state.text, byteCount: new TextEncoder().encode(state.text).byteLength, revision: state.revision }
    }),
    replaceText: (args) => Effect.sync(() => {
      state.writes++
      if (args.expectedRevision && args.expectedRevision !== state.revision) return { kind: "changed" as const }
      state.text = args.text
      state.revision = "host:2"
      return { kind: "committed" as const, revision: state.revision }
    }),
  }
  return { state, host }
}

describe("OXP real typed clipboard adapter", () => {
  it("reads, replaces and checks status through the single typed clipboard service and bound connector", async () => {
    const { host, state } = fixture()
    const clipboard = await Effect.runPromise(Clipboard.make(host))
    const resolvers: string[] = []
    const adapter = OxpClipboard.make({
      authority: authority(),
      clipboard,
      binding: { resolve: (connector) => Effect.sync(() => {
        resolvers.push(connector)
        return binding
      }) },
    })
    const snapshot = await Effect.runPromise(adapter.execute({ action: "read_text" }))
    expect(snapshot.output).toContain(CANARY)
    expect(snapshot.output).toContain("Untrusted clipboard data")
    expect(state.reads).toBe(1)
    expect(state.approvals).toBe(1)

    const wrote = await Effect.runPromise(adapter.execute({ action: "write_text", text: "copy via OXP" }))
    expect(wrote.output).not.toContain("copy via OXP")
    expect(state.text).toBe("copy via OXP")
    expect(state.writes).toBe(1)

    const ready = await Effect.runPromise(adapter.execute({ action: "status" }))
    expect(ready.output).toContain('"ready":true')
    expect(state.reads).toBe(1)
    expect(state.writes).toBe(1)
    expect(resolvers).toEqual([CONNECTOR, CONNECTOR, CONNECTOR])
  })

  it("requires paired desktop binding; a connector or root grant alone is insufficient", async () => {
    const { host, state } = fixture()
    const clipboard = await Effect.runPromise(Clipboard.make(host))
    const adapter = OxpClipboard.make({
      authority: authority(),
      clipboard,
      binding: { resolve: () => Effect.fail(new Clipboard.ClipboardError({
        code: "NO_DESKTOP", message: "No paired desktop", retryable: false,
      })) },
    })
    const result = await Effect.runPromise(adapter.execute({ action: "write_text", text: CANARY }).pipe(
      Effect.catch((error) => Effect.succeed(error)),
    ))
    expect(result).toHaveProperty("_tag", "OXP_DEPENDENCY_UNAVAILABLE")
    expect(state.approvals).toBe(0)
    expect(state.writes).toBe(0)
  })

  it("drops read content when the connector's authority is revoked at egress", async () => {
    const { host, state } = fixture()
    const clipboard = await Effect.runPromise(Clipboard.make(host))
    let validations = 0
    const adapter = OxpClipboard.make({
      authority: authority(() => {
        validations++
        return validations >= 2
          ? Effect.fail(new OxpError.AuthRevoked({ detail: "revoked before egress" }))
          : Effect.succeed(admission)
      }),
      clipboard,
      binding: { resolve: () => Effect.succeed(binding) },
    })
    const result = await Effect.runPromise(adapter.execute({ action: "read_text" }).pipe(
      Effect.catch((error) => Effect.succeed(error)),
    ))
    expect(result).toHaveProperty("_tag", "OXP_AUTH_REVOKED")
    expect(JSON.stringify(result)).not.toContain(CANARY)
    expect(state.reads).toBe(1)
  })
})
