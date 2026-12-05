import { describe, expect, test } from "bun:test"
import { promises as fs } from "node:fs"
import path from "node:path"

const oxp = path.join(import.meta.dir, "../../src/oxp")

describe("OXP Gate N continuity boundary", () => {
  test("keeps parent-tool epochs request-driven and out of authority/runtime owners", async () => {
    const [epoch, server, transport] = await Promise.all([
      fs.readFile(path.join(oxp, "parent-tool-epoch.ts"), "utf8"),
      fs.readFile(path.join(oxp, "server.ts"), "utf8"),
      fs.readFile(path.join(oxp, "transport-protocol.ts"), "utf8"),
    ])
    expect(epoch).not.toContain("setInterval(")
    expect(epoch).not.toContain("setTimeout(")
    expect(epoch).toContain("HANDOFF_AFTER_MS = 20 * 60 * 1000")
    expect(epoch).toContain("PRIOR_BASELINE_MS = 25 * 60 * 1000")
    expect(epoch).toContain('{ key: "90m", ms: 90 * 60 * 1000 }')
    expect(epoch).not.toContain("EPOCH_MAX_MS")
    expect(epoch).toContain("markSuccessfulCall")
    expect(epoch).toContain("entry.spanID !== observation.spanID")
    expect(epoch).toContain("MAX_TRACKED_PARENTS = 256")
    expect(transport).toContain("record(params._meta)")
    expect(transport).toContain('{ legacy: "stateless" }')
    expect(server).not.toMatch(/headers\.get\(["']mcp-session-id["']\)/)
    expect(server).not.toContain("legacySessionIDFromHeader")
    expect(server).toContain("parentCorrelation(")
    expect(server).not.toMatch(/remoteAddress.*parent|socket.*parentSession/i)
  })

  test("decorates both success and error paths and preserves post-commit worker continuity", async () => {
    const server = await fs.readFile(path.join(oxp, "server.ts"), "utf8")
    expect(server).toContain("onFailure: (error) =>")
    expect(server).toContain("onSuccess: (result) =>")
    expect(server).toContain("withContinuity(")
    expect(server).toContain("error.metadata?.committed === true")
    expect(server).toContain("parentEpochs.markDurableContinuation(parentCorrelation, continuity)")
    expect(server).toContain("observedEpoch: continuity.spanID")
    expect(server).toContain("parentEpochs.markSuccessfulCall(parentCorrelation, continuity)")
    expect(server).toContain('deadlineModel: "unverified-host-limit-observed-span"')
    expect(server).not.toContain("non-renewing 25-minute tool epoch")
  })

  test("never fabricates a parent identity when documented conversation metadata is absent", async () => {
    const epoch = await fs.readFile(path.join(oxp, "parent-tool-epoch.ts"), "utf8")
    expect(epoch).toContain('state: "unattributed"')
    expect(epoch).toContain("unattributedParentCalls += 1")
    expect(epoch).toContain('createHash("sha256")')
    expect(epoch).toContain('"openai/session"')
    expect(epoch).not.toContain('source?.["openai/subject"]')
    expect(epoch).not.toContain('"mcp-session-id"')
    expect(epoch).not.toContain("legacySessionIDFromHeader")
    expect(epoch).not.toContain("req.socket")
  })
})
