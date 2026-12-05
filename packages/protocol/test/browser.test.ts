import { describe, expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { Session } from "@opencode-ai/schema/session"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { Workspace } from "@opencode-ai/schema/workspace"
import {
  A11yNode,
  AssignRequest,
  BrokerError,
  BrokerRequest,
  BrokerResponse,
  BrowserErrorTag,
  BrowserOperation,
  ClickInput,
  ElementTarget,
  GuestTabState,
  HostRegistration,
  HostHelloReply,
  OpenInput,
  QueryInput,
  SnapshotOutput,
  StatusOutput,
  VisualCaptureInput,
  VisualDiffInput,
  VisualArtifactInput,
  VisualArtifactOutput,
  VisualHistoryInput,
  VisualHistoryOutput,
  VisualRecordInput,
} from "../src/groups/browser"

// Suspended schemas (A11yNode, and anything containing it) have a non-statically-
// never DecodingServices; the cast only erases that type-level artifact, runtime
// decoding is unchanged.
const decode = async <A>(schema: Schema.Schema<A>, input: unknown): Promise<A> =>
  (await Effect.runPromise(Schema.decodeUnknownEffect(schema as Schema.Decoder<unknown, never>)(input))) as A

const decodeFails = async (schema: Schema.Schema<unknown>, input: unknown) => {
  await expect(decode(schema, input)).rejects.toThrow()
}

describe("browser wire: open workflow group labels", () => {
  test("preserves the agent-chosen groupName as an additive browser-open field", async () => {
    const opened = await decode(OpenInput, { url: "https://example.com", newTab: true, groupName: "Research" })
    expect(opened.groupName).toBe("Research")
    expect(opened.activate).toBeUndefined()
  })
})

describe("browser wire: HostRegistration", () => {
  test("accepts a session-agnostic registration (window-keyed, no session identity)", async () => {
    const registration = {
      protocolVersion: 2,
      hostId: "host-1",
      hostEpoch: 3,
      connectionId: "conn-1",
      windowId: "win-1",
      capabilities: {
        maxSnapshotBytes: 1_000_000,
        maxResultBytes: 256_000,
        supportedAppearances: ["system", "light", "dark"],
        supportsRecording: true,
        cdp: true,
      },
      guest: { attached: true, activeTabId: "tab_1", url: "https://example.com" },
      callbackUrl: "http://127.0.0.1:54123",
      callbackToken: "secret",
    }
    const decoded = await decode(HostRegistration, registration)
    expect(decoded.windowId).toBe("win-1")
    expect(decoded.protocolVersion).toBe(2)
    expect(decoded.callbackToken).toBe("secret")
    expect("sessionId" in decoded).toBe(false)
    expect("workspaceId" in decoded).toBe(false)
    expect("directory" in decoded).toBe(false)
  })

  test("accepts explicit SnapEye history/artifact feature advertisement without a protocol bump", async () => {
    const decoded = await decode(HostRegistration, {
      protocolVersion: 2,
      hostId: "host-1",
      hostEpoch: 3,
      connectionId: "conn-1",
      windowId: "win-1",
      capabilities: {
        maxSnapshotBytes: 1_000_000,
        maxResultBytes: 256_000,
        supportedAppearances: ["system", "light", "dark"],
        supportsRecording: true,
        cdp: true,
        visual: {
          schemaVersion: 1,
          snapeyeProtocolVersion: 1,
          operations: ["capture", "diff", "record"],
          features: ["history", "artifact"],
        },
      },
      guest: { attached: false, activeTabId: null, url: null },
      callbackUrl: "http://127.0.0.1:54123",
      callbackToken: "secret",
    })
    expect(decoded.capabilities.visual).toMatchObject({ features: ["history", "artifact"] })
  })
})

describe("browser wire: SnapEye history/artifact inspection", () => {
  test("decodes project-scoped history and artifact operations", async () => {
    const history = await decode(BrowserOperation, { name: "visual_history", input: { maxRuns: 20, maxBaselines: 50 } })
    expect(history.name).toBe("visual_history")
    const artifact = await decode(BrowserOperation, {
      name: "visual_artifact",
      input: { source: "run", runId: "run_1", artifact: "diff" },
    })
    expect(artifact.name).toBe("visual_artifact")
  })

  test("rejects invalid history bounds and artifact discriminants", async () => {
    await decodeFails(VisualHistoryInput, { maxRuns: 0 })
    await decodeFails(VisualArtifactInput, { source: "baseline", name: "panel", artifact: "diff" })
    await decodeFails(VisualArtifactInput, { source: "run", runId: "run1", artifact: "baseline" })
    await decodeFails(VisualArtifactInput, { source: "filesystem", path: "C:/secret" })
  })

  test("decodes bounded relative history/artifact output shapes", async () => {
    const history = await decode(VisualHistoryOutput, {
      history: {
        root: ".snapeye",
        baselines: [{ name: "panel", imagePath: ".snapeye/baselines/panel.png", byteLength: 123 }],
        runs: [{ runId: "run1", resultPath: ".snapeye/runs/run1/result.json", status: "ok", operation: "diff", changed: false, artifacts: ["result", "current"] }],
      },
    })
    expect(history.history.root).toBe(".snapeye")
    const artifact = await decode(VisualArtifactOutput, {
      artifact: { kind: "diff", path: ".snapeye/runs/run1/diff.png", mime: "image/png", byteLength: 456 },
    })
    expect(artifact.artifact?.path).toBe(".snapeye/runs/run1/diff.png")
    expect(await decode(VisualArtifactOutput, { artifact: null })).toEqual({ artifact: null })
  })
})

describe("browser wire: bounded SnapEye operation inputs", () => {
  test("accepts the documented recording ceiling and bounded review controls", async () => {
    const decoded = await decode(VisualRecordInput, {
      name: "motion_1",
      target: { kind: "css", selector: "#app" },
      duration: 15_000,
      fps: 30,
      scale: 2,
      bitrate: 20_000_000,
      filmstripMaxCells: 150,
      filmstripMaxColumns: 150,
      filmstripMaxWidth: 4096,
      filmstripGap: 128,
      filmstripBackground: "rgba(0, 0, 0, 0.5)",
      redact: {
        blocks: ["[data-secret]"],
        attributes: [{ selector: "input[token]", names: ["value"] }],
      },
    })
    expect(decoded.duration).toBe(15_000)
    expect(decoded.fps).toBe(30)
  })

  test("rejects resource-amplifying record values before they reach Chromium", async () => {
    await decodeFails(VisualRecordInput, { name: "motion", duration: 15_001 })
    await decodeFails(VisualRecordInput, { name: "motion", fps: 31 })
    await decodeFails(VisualRecordInput, { name: "motion", scale: 2.01 })
    await decodeFails(VisualRecordInput, { name: "motion", bitrate: 20_000_001 })
    await decodeFails(VisualRecordInput, { name: "motion", filmstripGap: 129 })
    await decodeFails(VisualRecordInput, { name: "motion", filmstripMaxWidth: 4097 })
  })

  test("rejects invalid names, oversized selectors/redaction lists, and pathological diff controls", async () => {
    await decodeFails(VisualCaptureInput, { name: "../escape" })
    await decodeFails(VisualCaptureInput, {
      name: "panel",
      target: { kind: "css", selector: "x".repeat(4097) },
    })
    await decodeFails(VisualCaptureInput, {
      name: "panel",
      redact: { blocks: Array.from({ length: 65 }, (_, index) => `#secret-${index}`) },
    })
    await decodeFails(VisualDiffInput, { name: "panel", threshold: 1.01 })
    await decodeFails(VisualDiffInput, { name: "panel", tileSize: 1025 })
    await decodeFails(VisualDiffInput, { name: "panel", maxRegions: 257 })
    await decodeFails(VisualCaptureInput, { name: "panel", runId: "../escape" })
    await decodeFails(VisualCaptureInput, { name: "panel", runId: "run.with.dot" })
    await decodeFails(VisualCaptureInput, { name: "panel", timeoutMs: 120_001 })
    await decodeFails(VisualCaptureInput, { name: "panel", waitTimeout: 60_001 })
    await decodeFails(VisualCaptureInput, { name: "a..b" })
  })

  test("bounds project visual inspection identities and result-set sizes at the wire", async () => {
    expect((await decode(VisualHistoryInput, { maxRuns: 100, maxBaselines: 200, timeoutMs: 30_000 })).maxRuns).toBe(100)
    await decodeFails(VisualHistoryInput, { maxRuns: 101 })
    await decodeFails(VisualHistoryInput, { maxBaselines: 201 })
    await decodeFails(VisualHistoryInput, { timeoutMs: 30_001 })
    await decodeFails(VisualArtifactInput, { source: "run", runId: "../escape", artifact: "result" })
    await decodeFails(VisualArtifactInput, { source: "run", runId: "run.with.dot", artifact: "result" })
    await decodeFails(VisualArtifactInput, { source: "baseline", name: "a..b", artifact: "image" })
    await decodeFails(VisualArtifactInput, { source: "baseline", name: "panel", artifact: "image", timeoutMs: 30_001 })
  })
})

describe("browser wire: tab ownership + full tab list", () => {
  test("GuestTabState carries owner (user or agent) + active + muted", async () => {
    const userTab = {
      tabId: "tab_1",
      url: "https://example.com",
      title: "Example",
      readyState: "Success",
      controller: "human",
      zoomFactor: 1,
      attached: true,
      owner: { kind: "user" },
      active: true,
      muted: false,
    } as const
    expect(await decode(GuestTabState, userTab)).toEqual(userTab)
    const agentTab = {
      ...userTab,
      owner: { kind: "agent", sessionId: Session.ID.make("ses_test") },
    }
    const decoded = await decode(GuestTabState, agentTab)
    expect(decoded.owner).toEqual({ kind: "agent", sessionId: Session.ID.make("ses_test") })
  })

  test("StatusOutput carries the full tab list (SessionTabInfo rows)", async () => {
    const output = {
      status: { connected: true, appearance: "system", recording: { active: false } },
      tabs: [
        {
          tabId: "tab_1",
          url: "https://example.com",
          title: "Example",
          active: true,
          owner: { kind: "user" },
          muted: false,
        },
        {
          tabId: "tab_2",
          url: "https://other.example",
          title: "Other",
          active: false,
          owner: { kind: "agent", sessionId: Session.ID.make("ses_test") },
          muted: true,
        },
      ],
    }
    const decoded = await decode(StatusOutput, output)
    expect(decoded.tabs).toHaveLength(2)
    expect(decoded.tabs[1]?.owner).toEqual({ kind: "agent", sessionId: Session.ID.make("ses_test") })
    expect(decoded.tabs[1]?.muted).toBe(true)
  })

  test("AssignRequest accepts any owner — user (Return to me) or agent(sessionId)", async () => {
    const toUser = { tabId: "tab_1", owner: { kind: "user" } } as const
    expect(await decode(AssignRequest, toUser)).toEqual(toUser)
    const toSession = { tabId: "tab_1", owner: { kind: "agent", sessionId: Session.ID.make("ses_test") } } as const
    expect(await decode(AssignRequest, toSession)).toEqual(toSession)
  })
})

describe("browser wire: HostHelloReply", () => {
  test("round trips the accepted reply", async () => {
    const reply = { data: { accepted: true, brokerProtocolVersion: 2, hostId: "host-1", replacement: true } }
    const decoded = await decode(HostHelloReply, reply)
    expect(decoded).toEqual(reply)
  })
})

describe("browser wire: BrokerRequest", () => {
  test("round trips a ref-targeted click request", async () => {
    const request = {
      requestId: "req-1",
      sessionId: Session.ID.make("ses_test"),
      windowId: "win-1",
      workspaceId: Workspace.ID.make("wrk_1"),
      messageId: SessionMessage.ID.make("msg_1"),
      toolCallId: "call-1",
      tabId: "tab_1",
      operation: {
        name: "click",
        input: { target: { ref: "e7", snapshotVersion: 4 }, button: "left", clickCount: 1, scrollIntoView: true },
      },
      timeoutMs: 30_000,
    }
    const decoded = await decode(BrokerRequest, request)
    expect(decoded.operation.name).toBe("click")
    expect(decoded.operation.input).toEqual({
      target: { ref: "e7", snapshotVersion: 4 },
      button: "left",
      clickCount: 1,
      scrollIntoView: true,
    })
  })

  test("operation discriminator is `name` (canonical wire)", async () => {
    const tagged = {
      name: "open",
      input: { url: "https://example.com", newTab: false },
    } as const
    const decoded = await decode(BrowserOperation, tagged)
    expect(decoded).toEqual(tagged)
  })

  test("rejects an operation with an unknown name", async () => {
    await decodeFails(BrowserOperation, { name: "fly_to_the_moon", input: {} })
  })
})

describe("browser wire: premium targeting", () => {
  test("RefTarget is the primary element target", async () => {
    const ref = { ref: "e12", snapshotVersion: 2 }
    const decoded = await decode(ElementTarget, ref)
    expect(decoded).toEqual(ref)
  })

  test("Locator and Coords remain valid element targets", async () => {
    const locator = { type: "css", value: "#submit", exact: true } as const
    const coords = { x: 12, y: 34 }
    expect(await decode(ElementTarget, locator)).toEqual(locator)
    expect(await decode(ElementTarget, coords)).toEqual(coords)
  })

  test("click input accepts ref, locator, or coords targets", async () => {
    for (const target of [
      { ref: "e1", snapshotVersion: 1 },
      { type: "text", value: "Submit" },
      { x: 0, y: 0 },
    ] as const) {
      await expect(decode(ClickInput, { target })).resolves.toBeDefined()
    }
  })

  test("stale refs are rejected when snapshotVersion is missing", async () => {
    await decodeFails(ElementTarget, { ref: "e1" })
  })
})

describe("browser wire: premium query + snapshot", () => {
  test("QueryInput requires a locator", async () => {
    const decoded = await decode(QueryInput, { target: { type: "css", value: "button" } })
    expect(decoded.maxResults).toBeUndefined()
  })

  test("SnapshotOutput carries snapshotVersion and versioned elements", async () => {
    const output = {
      snapshot: {
        tabId: "tab_1",
        url: "https://example.com",
        snapshotVersion: 4,
        tree: [
          {
            role: "button",
            name: "Submit",
            states: [],
            target: { locator: { type: "text", value: "Submit" }, rect: { x: 0, y: 0, width: 10, height: 10 } },
            children: [],
          },
        ],
        elements: [
          {
            ref: "e7",
            role: "button",
            name: "Submit",
            selector: { kind: "role-name", value: "button:Submit", confidence: "high" },
            rect: { x: 0, y: 0, width: 10, height: 10 },
            center: { x: 5, y: 5 },
            state: { visible: true, enabled: true, checked: false, focused: false, readonly: false },
          },
        ],
        text: "Submit",
        truncated: false,
        count: 1,
        viewport: { width: 800, height: 600, dpr: 1, scrollX: 0, scrollY: 0 },
      },
    }
    const decoded = await decode(SnapshotOutput, output)
    expect(decoded.snapshot.snapshotVersion).toBe(4)
    expect(decoded.snapshot.elements[0]?.ref).toBe("e7")
    expect(decoded.snapshot.elements[0]?.selector.confidence).toBe("high")
  })
})

describe("browser wire: error taxonomy + broker response", () => {
  test("premium error tags are part of the taxonomy", () => {
    const tags = BrowserErrorTag.literals as readonly string[]
    expect(tags).toContain("BrowserStaleRefError")
    expect(tags).toContain("BrowserNotAReactAppError")
  })

  test("BrokerError round trips with premium tags", async () => {
    const stale = { tag: "BrowserStaleRefError", message: "stale ref", retryable: true } as const
    expect(await decode(BrokerError, stale)).toEqual(stale)
    const notReact = { tag: "BrowserNotAReactAppError", message: "not react", retryable: false } as const
    expect(await decode(BrokerError, notReact)).toEqual(notReact)
  })

  test("BrokerResponse ok arm round trips", async () => {
    const ok = {
      ok: true,
      requestId: "req-1",
      result: { status: { connected: true } },
      elapsedMs: 12,
      snapshotAfter: { tabId: "tab_1", url: "https://example.com", title: "Example", readyState: "Success" },
    } as const
    expect(await decode(BrokerResponse, ok)).toEqual(ok)
  })

  test("BrokerResponse error arm round trips", async () => {
    const err = {
      ok: false,
      requestId: "req-1",
      error: { tag: "BrowserHostUnavailable", message: "no host", retryable: true },
      elapsedMs: 3,
    } as const
    expect(await decode(BrokerResponse, err)).toEqual(err)
  })

  test("A11yNode is recursive and decodes nested children", async () => {
    const tree = {
      role: "main",
      name: "",
      states: [],
      children: [
        {
          role: "button",
          name: "Go",
          states: [],
          target: { locator: { type: "text", value: "Go" }, rect: { x: 1, y: 1, width: 2, height: 2 } },
          children: [],
        },
      ],
    }
    const decoded = await decode(A11yNode, tree)
    expect(decoded.children).toHaveLength(1)
  })
})
