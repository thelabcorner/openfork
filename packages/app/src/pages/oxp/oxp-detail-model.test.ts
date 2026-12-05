import { describe, expect, test } from "bun:test"
import type { OxpInvocationDetailInfo, OxpInvocationInfo } from "@opencode-ai/sdk/v2/client"
import { dict } from "@/i18n/en"
import { batchChildTrigger, buildBatchChildSections, buildDetail, countDiff, detailHints, splitUnifiedDiff, type DetailSection } from "./oxp-detail-model"
import type { Phrase } from "./oxp-presentation"

function invocation(over: Partial<OxpInvocationInfo> = {}): OxpInvocationInfo {
  return {
    id: "inv_1",
    activityID: "oxpa_1",
    hostRunID: "run_1",
    plane: "augmentation",
    tool: "read",
    status: "success",
    mutationAttempted: false,
    mutationCommitted: false,
    startedAt: 1_000,
    completedAt: 1_200,
    links: [],
    ...over,
  } as OxpInvocationInfo
}

const detail = (request?: unknown, outcome?: unknown): OxpInvocationDetailInfo =>
  ({
    invocationID: "inv_1",
    ...(request === undefined ? {} : { request: request as Record<string, unknown> }),
    ...(outcome === undefined ? {} : { outcome: outcome as Record<string, unknown> }),
  }) as OxpInvocationDetailInfo

const kinds = (sections: DetailSection[]) => sections.map((section) => section.kind)
const find = <K extends DetailSection["kind"]>(sections: DetailSection[], kind: K) =>
  sections.find((section): section is Extract<DetailSection, { kind: K }> => section.kind === kind)

describe("brokered capability details", () => {
  test("enriches legacy browser headers from retained requests without eager payload projection", () => {
    const item = invocation({ tool: "capability", action: "call", safeSummary: { namespace: "openfork", capability: "browser" } })
    const request = { action: "call", capability: "browser", args: { operation: "navigate", args: { url: "https://example.test/private" } } }
    expect(detailHints(item, undefined)).toBeUndefined()
    expect(detailHints(item, detail(request))?.capability).toMatchObject({ id: "browser", operation: "navigate" })
    const model = buildDetail(item, detail(request))
    expect(model.sections.find((s) => s.id === "recorded-input")).toMatchObject({ kind: "payload", value: request })
    expect(model.sections.find((s) => s.id === "req-fields")).toBeDefined()
  })

  test("does not infer an external MCP identity from an unverified request selector", () => {
    const item = invocation({ tool: "capability", action: "call" })
    const request = { action: "call", namespace: "mcp", capability: "browser", args: { operation: "screenshot" } }
    const hints = detailHints(item, detail(request))
    expect(hints?.capability?.namespace).toBe("mcp")
    expect(hints?.capability?.id).toBeUndefined()
    expect(hints?.capability?.operation).toBeUndefined()
  })
})

describe("first-class Batch children", () => {
  const item = invocation({ tool: "openfork_batch", rootAlias: "openfork" })
  const calls = [
    { id: "source", tool: "read", args: { path: "src/main.ts", offset: 10, limit: 20 } },
    { id: "search", tool: "find", args: { grep: "invoke", glob: "*.ts", offset: 0 } },
    { id: "missing", tool: "read", args: { path: "missing.ts" } },
    { id: "queued", tool: "find", args: { glob: "*.md" } },
  ]
  const request = { rootID: "root_1", calls, maxConcurrency: 2, failurePolicy: "fail_fast" }
  const receipt = {
    projection: "captured-mcp-result/v1",
    structured: {
      status: "partial", batchID: "oxp_batch_1",
      summary: { requested: 4, started: 3, succeeded: 2, failed: 1, cancelled: 0, skipped: 1 },
      results: [
        { id: "search", tool: "find", status: "success", output: "Found 1 match", durationMs: 0, metadata: { count: 1 } },
        { id: "source", tool: "read", status: "success", output: "10: source witness", durationMs: 17, truncated: true, retry: { tool: "read", args: { path: "src/main.ts", offset: 10, limit: 10 } } },
        { id: "missing", tool: "read", status: "error", error: { code: "OXP_NOT_FOUND", message: "Not found" } },
        { id: "queued", tool: "find", status: "skipped" },
      ],
    },
  }

  test("raw canonical history and wrapped history produce identical ordered children with ID-correlated output", () => {
    const raw = buildDetail(item, detail(request, receipt))
    const wrapped = buildDetail(item, detail({ projection: "captured-request/v1", args: request }, receipt))
    const children = find(raw.sections, "batch")!.children
    expect(children).toEqual(find(wrapped.sections, "batch")!.children)
    expect(children.map((c) => c.id)).toEqual(calls.map((c) => c.id))
    expect(children[0]).toMatchObject({ target: "src/main.ts", duration: "17ms", inputCaptured: true, outputCaptured: true, truncated: true })
    expect(children[1]).toMatchObject({ target: "invoke", duration: "0ms" })
    const first = buildBatchChildSections(item, children[0]!)
    expect(find(first, "readWindow")?.output).toBe("10: source witness")
    expect(first.find((s) => s.id === "child-input")).toMatchObject({ value: calls[0]!.args, summaryOnly: false })
    expect(first.find((s) => s.id === "child-receipt")).toMatchObject({ value: receipt.structured.results[1] })
    expect(first.some((s) => s.id === "child-retry")).toBe(true)
    expect(first.some((s) => s.id === "child-truncated")).toBe(true)
    expect(find(buildBatchChildSections(item, children[1]!), "grep")).toMatchObject({ pattern: "invoke", output: "Found 1 match" })
    expect(find(buildBatchChildSections(item, children[2]!), "error")?.body).toBe("Not found")
    expect(buildBatchChildSections(item, children[3]!).some((s) => s.id === "child-output-missing")).toBe(false)
    expect(detailHints(item, detail(request, receipt))?.batch).toMatchObject({ requested: 4, succeeded: 2, failed: 1, skipped: 1, status: "partial" })
    expect(raw.sections.some((s) => s.kind === "rows" && s.id === "res-results")).toBe(false)
  })

  test("request-only live, settled-missing, receipt-only and legacy fallback are honest", () => {
    const running = invocation({ tool: "openfork_batch", status: "running" })
    const live = find(buildDetail(running, detail(request)).sections, "batch")!.children
    expect(live.every((c) => c.status === "awaiting")).toBe(true)
    const settled = find(buildDetail(item, detail(request)).sections, "batch")!.children
    expect(settled.every((c) => c.status === "missing")).toBe(true)
    expect(buildBatchChildSections(item, settled[0]!).some((s) => s.id === "child-receipt-missing")).toBe(true)
    const historical = find(buildDetail(item, detail(undefined, receipt)).sections, "batch")!.children
    expect(historical[0]?.id).toBe("search")
    expect(historical[0]?.args).toBeUndefined()
    expect(buildBatchChildSections(item, historical[0]!).some((s) => s.id === "child-input-missing")).toBe(true)
    const compact = find(buildDetail(item, detail(
      { projection: "safe-request/v1", args: { calls: [{ id: "source", tool: "read" }] } },
      { projection: "safe-receipt/v1", structured: { results: [{ id: "source", tool: "read", status: "success", durationMs: 0 }] } },
    )).sections, "batch")!.children
    const sections = buildBatchChildSections(item, compact[0]!)
    expect(sections.some((s) => s.id === "child-output-missing")).toBe(true)
    expect(sections.find((s) => s.id === "child-receipt")).toMatchObject({ summaryOnly: true })
  })

  test("does not cross-associate duplicate or mismatched receipts", () => {
    const model = buildDetail(item, detail({ calls: [calls[0], calls[0], calls[1]] }, {
      structured: { results: [
        { id: "source", tool: "read", status: "success", output: "witness" },
        { id: "search", tool: "read", status: "success", output: "different tool" },
        { id: "orphan", tool: "find", status: "cancelled" },
      ] },
    }))
    const children = find(model.sections, "batch")!.children
    expect(children).toHaveLength(6)
    expect(children.slice(0, 3).every((c) => !c.receipt)).toBe(true)
    expect(children.slice(3).every((c) => !c.args)).toBe(true)
    expect(new Set(children.map((c) => c.key)).size).toBe(6)
    expect(model.sections.some((s) => s.id === "batch-correlation")).toBe(true)
  })

  test("empty output and glob outputs remain distinct from missing capture", () => {
    const model = buildDetail(item, detail({ calls: [calls[0], calls[3]] }, {
      projection: "captured-mcp-result/v1",
      structured: { results: [
        { id: "source", tool: "read", status: "success", output: "" },
        { id: "queued", tool: "find", status: "success", output: "No files found" },
      ] },
    }))
    const children = find(model.sections, "batch")!.children
    const empty = buildBatchChildSections(item, children[0]!)
    expect(empty.some((s) => s.id === "child-output-missing")).toBe(false)
    expect(empty.find((s) => s.id === "child-receipt")).toMatchObject({ value: { output: "" } })
    expect(find(buildBatchChildSections(item, children[1]!), "glob")?.output).toBe("No files found")
  })

  test("native group trigger shows basenames and actual request argument windows", () => {
    const children = find(buildDetail(item, detail(request, receipt)).sections, "batch")!.children
    expect(batchChildTrigger(children[0]!)).toMatchObject({
      icon: "glasses", label: "read", subtitle: "main.ts", args: ["offset=10", "limit=20"],
    })
    expect(batchChildTrigger(children[1]!)).toMatchObject({
      icon: "magnifying-glass-menu", label: "findText", args: ["grep=invoke", "glob=*.ts", "offset=0"],
    })
    expect(batchChildTrigger(children[3]!)).toMatchObject({
      label: "findFiles", args: ["glob=*.md"],
    })
    expect(batchChildTrigger({ ...children[0]!, args: { path: "C:\\project\\src\\main.ts" } }).subtitle).toBe("main.ts")
    expect(batchChildTrigger({ ...children[1]!, args: undefined, receipt: undefined, target: undefined }).label).toBe("find")
    expect(detailHints(item, detail(request, receipt))?.composition).toEqual({ read: 2, search: 2 })
  })

  test("compact requested children remain visible during lazy loading without inventing outcomes", () => {
    const pending = invocation({
      tool: "openfork_batch", status: "running",
      safeSummary: {
        batchRequested: 2,
        batchChildren: [{ id: "r", tool: "read" }, { id: "f", tool: "find" }],
      },
    })
    const children = find(buildDetail(pending, undefined).sections, "batch")!.children
    expect(children.map((child) => [child.id, child.status])).toEqual([["r", "awaiting"], ["f", "awaiting"]])
    expect(children.every((child) => child.args === undefined && child.receipt === undefined)).toBe(true)
  })
})

function collectKeys(sections: DetailSection[]): string[] {
  const keys: string[] = []
  const push = (phrase: Phrase | undefined) => {
    if (phrase && phrase.kind !== "text") keys.push(phrase.key)
  }
  for (const section of sections) {
    if ("label" in section) push(section.label as Phrase | undefined)
    if (section.kind === "fields") for (const item of section.items) push(item.label)
    if (section.kind === "stats") for (const item of section.items) push(item.label)
    if (section.kind === "notice") push(section.message)
  }
  return keys
}

describe("no detail captured", () => {
  test("an invocation older than capture is empty, not an error", () => {
    const model = buildDetail(invocation(), undefined)
    expect(model.empty).toBe(true)
    expect(model.sections).toHaveLength(0)
  })

  test("a row with a detail record but no payload is still empty", () => {
    const model = buildDetail(invocation(), detail())
    expect(model.empty).toBe(true)
  })

  test("diagnostics exist even with no payload", () => {
    const model = buildDetail(invocation({ rootAlias: "openfork", observedEpoch: 3 }), undefined)
    const values = model.diagnostics.map((item) => item.value)
    expect(values).toContain("openfork")
    expect(values).toContain("3")
    expect(values).toContain("inv_1")
  })
})

describe("process", () => {
  const request = { args: { action: "start", rootID: "root_1", command: "bun test packages/core", workdir: "/repo" } }
  const outcome = {
    title: "bun test packages/core",
    output: "12 pass\n0 fail\n",
    structured: { handle: "proc_1", running: false, exitCode: 0, outputBytes: 16, output: "12 pass\n0 fail\n" },
    metadata: { handle: "proc_1", workdir: "/repo", mode: "foreground", running: false, exitCode: 0, outputBytes: 16, startedAt: 10, endedAt: 6510 },
  }

  test("the command gets its own block, not a JSON dump", () => {
    const model = buildDetail(invocation({ tool: "process", action: "start" }), detail(request, outcome))
    const command = find(model.sections, "command")
    expect(command?.command).toBe("bun test packages/core")
    expect(kinds(model.sections)).not.toContain("params")
  })

  test("exit code and duration become a stats strip", () => {
    const model = buildDetail(invocation({ tool: "process" }), detail(request, outcome))
    const stats = find(model.sections, "stats")
    expect(stats?.items.map((item) => item.value)).toContain("0")
    expect(stats?.items.map((item) => item.value)).toContain("6.5s")
  })

  test("output renders as a log, not as prose", () => {
    const model = buildDetail(invocation({ tool: "process" }), detail(request, outcome))
    expect(find(model.sections, "log")?.body).toBe("12 pass\n0 fail\n")
  })

  test("a JSON status body is not mistaken for a log", () => {
    const model = buildDetail(
      invocation({ tool: "process", action: "status" }),
      detail({ args: { action: "status", handle: "proc_1" } }, { output: '{"handle":"proc_1"}', metadata: { handle: "proc_1" } }),
    )
    expect(kinds(model.sections)).not.toContain("log")
  })

  test("process.list becomes a row list", () => {
    const model = buildDetail(
      invocation({ tool: "process", action: "list" }),
      detail(
        { args: { action: "list", rootID: "root_1" } },
        { structured: { processes: [{ handle: "proc_1", workdir: "/repo", running: true }] } },
      ),
    )
    const rows = find(model.sections, "rows")
    expect(rows?.rows[0]).toMatchObject({ primary: "proc_1", trailing: "running" })
  })

  test("an argv-only process preserves exact argument boundaries, not a synthetic command", () => {
    const argv = ["bun", "test", "--filter", "a b"]
    const model = buildDetail(invocation({ tool: "process" }), detail({ args: { action: "start", argv } }, {}))
    expect(find(model.sections, "command")).toBeUndefined()
    expect(find(model.sections, "code")).toMatchObject({ filename: "argv.json", body: JSON.stringify(argv, null, 2) })
  })

  test("the command is recoverable for the collapsed row", () => {
    expect(detailHints(invocation({ tool: "process" }), detail(request, outcome))).toEqual({
      command: "bun test packages/core",
    })
  })
})

describe("find", () => {
  test("a grep routes to the grep renderer and keeps its pattern", () => {
    const model = buildDetail(
      invocation({ tool: "find" }),
      detail(
        { args: { grep: "invocationDetail", path: "/app", include: "*.ts" } },
        { output: "Found 2 matches\napp/a.ts:\n  Line 1: invocationDetail", metadata: { action: "grep", count: 2, root: "openfork" } },
      ),
    )
    const grep = find(model.sections, "grep")
    expect(grep?.pattern).toBe("invocationDetail")
    expect(kinds(model.sections)).not.toContain("glob")
  })

  test("a glob routes to the glob renderer", () => {
    const model = buildDetail(
      invocation({ tool: "find" }),
      detail({ args: { glob: "**/*.tsx" } }, { output: "a.tsx\nb.tsx", metadata: { action: "glob", count: 2 } }),
    )
    expect(kinds(model.sections)).toContain("glob")
  })

  test("the query is recoverable for the collapsed row", () => {
    expect(detailHints(invocation({ tool: "find" }), detail({ args: { grep: "needle" } }, {}))).toEqual({
      query: "needle",
    })
  })

  test("truncated results get a notice", () => {
    const model = buildDetail(
      invocation({ tool: "find" }),
      detail({ args: { grep: "x" } }, { output: "Found 1 matches", metadata: { action: "grep", truncated: true } }),
    )
    expect(find(model.sections, "notice")?.message).toMatchObject({ key: "oxpActivity.detail.resultsTruncated" })
  })
})

describe("read", () => {
  test("a file read becomes a content window", () => {
    const model = buildDetail(
      invocation({ tool: "read" }),
      detail(
        { args: { path: "/app/a.ts", offset: 140, limit: 120 } },
        { output: '<path lines="900">/app/a.ts</path>\n<type>file</type>\n<content>\n140: const a = 1\n</content>', metadata: { action: "read", path: "/app/a.ts", lines: 900 } },
      ),
    )
    expect(kinds(model.sections)).toContain("readWindow")
    const fields = find(model.sections, "fields")
    expect(fields?.items.map((item) => item.value)).toContain("140–259")
  })

  test("a batched read lists its targets as rows", () => {
    const model = buildDetail(
      invocation({ tool: "read" }),
      detail({ args: { reads: [{ path: "/a.ts" }, { path: "/b.ts", offset: 10, limit: 5 }] } }, {}),
    )
    const rows = find(model.sections, "rows")
    expect(rows?.rows.map((row) => row.primary)).toEqual(["/a.ts", "/b.ts"])
    expect(rows?.rows[1]?.trailing).toBe("10–14")
  })

  test("an attachment says so instead of rendering nothing", () => {
    const model = buildDetail(
      invocation({ tool: "read" }),
      detail({ args: { path: "/a.png" } }, { output: "Image attachment available", metadata: { attachment: true } }),
    )
    expect(find(model.sections, "notice")?.message).toMatchObject({ key: "oxpActivity.detail.attachment" })
  })
})

describe("edit and write", () => {
  const patch = `Index: /app/a.ts\n===\n--- /app/a.ts\n+++ /app/a.ts\n@@ -1 +1 @@\n-const a = 1\n+const a = 2\n`

  test("a committed edit renders the recorded diff", () => {
    const model = buildDetail(
      invocation({ tool: "edit", mutationCommitted: true }),
      detail({ args: { path: "/app/a.ts" } }, { metadata: { path: "/app/a.ts", strategy: "exact", applied: 1, diff: patch } }),
    )
    const diff = find(model.sections, "diff")
    expect(diff?.path).toBe("/app/a.ts")
    expect(diff?.additions).toBe(1)
    expect(diff?.deletions).toBe(1)
  })

  test("a rejected edit still shows what was asked for, as a diff", () => {
    const model = buildDetail(
      invocation({ tool: "edit", status: "conflict" }),
      detail({ args: { path: "/app/a.ts", oldString: "a", newString: "b" } }, { metadata: { path: "/app/a.ts", applied: 0, diff: "" } }),
    )
    const diff = find(model.sections, "diff")
    expect(diff?.before).toBe("a")
    expect(diff?.after).toBe("b")
  })

  test("edit warnings surface as hints, not as a metadata blob", () => {
    const model = buildDetail(
      invocation({ tool: "edit" }),
      detail({ args: { path: "/a.ts" } }, { metadata: { path: "/a.ts", diff: patch, warnings: ["no read grounding"] } }),
    )
    expect(find(model.sections, "notice")?.hints).toEqual(["no read grounding"])
  })

  test("a write with no recorded diff falls back to the written content", () => {
    const model = buildDetail(
      invocation({ tool: "write" }),
      detail({ args: { path: "/a.ts", content: "export const a = 1\n" } }, { metadata: { path: "/a.ts", exists: false, changed: true, diff: "" } }),
    )
    const code = find(model.sections, "code")
    expect(code?.filename).toBe("/a.ts")
    expect(code?.body).toBe("export const a = 1\n")
  })

  test("a new file is reported as created", () => {
    const model = buildDetail(
      invocation({ tool: "write" }),
      detail({ args: { path: "/a.ts" } }, { metadata: { path: "/a.ts", exists: false, changed: true, diff: patch } }),
    )
    expect(find(model.sections, "diff")?.status).toBe("added")
  })
})

describe("patch", () => {
  const combined =
    `Index: /a.ts\n--- /a.ts\n+++ /a.ts\n@@ -1 +1 @@\n-a\n+b\n` + `Index: /b.ts\n--- /b.ts\n+++ /b.ts\n@@ -1 +1 @@\n-c\n+d\n`

  test("a combined diff splits into one viewer per file", () => {
    expect(splitUnifiedDiff(combined).map((chunk) => chunk.path)).toEqual(["/a.ts", "/b.ts"])
  })

  test("each touched file gets its own diff section", () => {
    const model = buildDetail(
      invocation({ tool: "patch", mutationCommitted: true }),
      detail(
        { args: { patchText: "…", format: "git" } },
        {
          metadata: {
            format: "git",
            fileCount: 2,
            applied: true,
            diff: combined,
            files: [
              { type: "update", path: "/a.ts", additions: 1, deletions: 1 },
              { type: "update", path: "/b.ts", additions: 1, deletions: 1 },
            ],
          },
        },
      ),
    )
    expect(kinds(model.sections).filter((kind) => kind === "diff")).toHaveLength(2)
  })

  test("a dry run with no diff lists the planned files", () => {
    const model = buildDetail(
      invocation({ tool: "patch" }),
      detail(
        { args: { patchText: "…", apply: false } },
        { metadata: { format: "git", fileCount: 1, applied: false, files: [{ type: "add", path: "/c.ts", additions: 3, deletions: 0 }] } },
      ),
    )
    const rows = find(model.sections, "rows")
    expect(rows?.rows[0]).toMatchObject({ primary: "/c.ts", trailing: "+3 −0" })
  })

  test("a move renders its destination", () => {
    const model = buildDetail(
      invocation({ tool: "patch" }),
      detail({ args: {} }, { metadata: { files: [{ type: "move", path: "/a.ts", movePath: "/b.ts" }] } }),
    )
    expect(find(model.sections, "rows")?.rows[0]?.primary).toBe("/a.ts → /b.ts")
  })
})

describe("git", () => {
  test("git output routes to the timeline's own git renderer with its mode", () => {
    const model = buildDetail(
      invocation({ tool: "git" }),
      detail({ args: { mode: "status" } }, { output: "<status>\n M a.ts\n</status>", metadata: { mode: "status", ok: true, exitCode: 0, root: "/openfork" } }),
    )
    expect(find(model.sections, "git")).toMatchObject({ mode: "status" })
  })
})

describe("workers", () => {
  test("a bounded saved worker roster preserves session links and explicit execution state", () => {
    const model = buildDetail(
      invocation({ tool: "openfork_worker" }),
      detail(
        { args: { action: "batch_start", workerTitles: ["Audit", "Build"] } },
        { projection: "safe-receipt/v1", structured: {
          workers: [{ workerID: "ses_1", title: "Audit", execution: { running: true, owned: true } }],
          batches: [{ batchID: "batch_1", memberCount: 4 }],
        } },
      ),
    )
    const workers = model.sections.find((section) => section.kind === "rows" && section.id === "res-workers")
    const batches = model.sections.find((section) => section.kind === "rows" && section.id === "res-batches")
    expect(workers).toMatchObject({ rows: [{ sessionID: "ses_1", trailing: "running" }] })
    expect(batches).toMatchObject({ rows: [{ trailing: "4" }] })
    expect(model.sections.some((section) => section.id === "req-worker-titles")).toBe(true)
    expect(model.sections.find((section) => section.id === "recorded-output")).toMatchObject({ summaryOnly: true })
  })
  test("a roster renders as rows that can open the native session", () => {
    const model = buildDetail(
      invocation({ tool: "openfork_worker", plane: "delegation" }),
      detail(
        { args: { action: "list" } },
        { structured: { workers: [{ workerID: "ses_1", title: "Implement foo", agent: "build", execution: { running: true } }] } },
      ),
    )
    const rows = find(model.sections, "rows")
    expect(rows?.rows[0]).toMatchObject({ primary: "Implement foo", trailing: "running", sessionID: "ses_1" })
  })

  test("durable ownership is not rendered as live execution", () => {
    const model = buildDetail(
      invocation({ tool: "openfork_worker", plane: "delegation" }),
      detail(
        { args: { action: "list" } },
        {
          structured: {
            workers: [
              {
                workerID: "ses_1",
                title: "Implement foo",
                agent: "build",
                execution: { owned: true, generation: 3 },
              },
            ],
          },
        },
      ),
    )
    const rows = find(model.sections, "rows")
    expect(rows?.rows[0]).toMatchObject({ primary: "Implement foo", trailing: "owned", sessionID: "ses_1" })
  })

  test("a start request shows its prompt as prose", () => {
    const model = buildDetail(
      invocation({ tool: "openfork_worker" }),
      detail({ args: { action: "start", title: "Do the thing", prompt: "Please do the thing." } }, { structured: { workerID: "ses_2" } }),
    )
    expect(find(model.sections, "prose")?.body).toBe("Please do the thing.")
  })
})

describe("errors", () => {
  test("a failure renders an error panel and its code, not the success path", () => {
    const model = buildDetail(
      invocation({ tool: "process", status: "denied", errorCode: "OXP_AUTH_DENIED" }),
      detail({ args: { action: "start", command: "rm -rf /" } }, { error: { code: "OXP_AUTH_DENIED", message: "Root is not approved" } }),
    )
    expect(find(model.sections, "error")?.body).toBe("Root is not approved")
    expect(kinds(model.sections)).not.toContain("log")
    const values = model.sections.flatMap((section) => (section.kind === "fields" ? section.items.map((item) => item.value) : []))
    expect(values).toContain("Auth denied")
    // The request survives the failure: you can still see the command that was refused.
    expect(find(model.sections, "command")?.command).toBe("rm -rf /")
  })
})

describe("generic families", () => {
  test("recorded receipts are identified as summaries rather than full output", () => {
    const model = buildDetail(
      invocation({ tool: "process" }),
      detail({ args: { action: "start" } }, { projection: "safe-receipt/v1", metadata: { handle: "proc_1", exitCode: 0 } }),
    )
    expect(model.sections.find((section) => section.id === "recorded-output")).toMatchObject({
      kind: "payload",
      summaryOnly: true,
      label: { kind: "t", key: "oxpActivity.detail.section.outcomeReceipt" },
    })
  })
  test("nested input and structured output remain inspectable even when bespoke sections omit them", () => {
    const args = {
      action: "batch_start",
      workers: [{ title: "Search", model: { providerID: "openai", modelID: "gpt-6" }, nestedDelegation: false }],
      model: { providerID: "openai", modelID: "gpt-6", routeIntent: { accountID: "account-1" } },
    }
    const outcome = {
      structured: { workers: [{ workerID: "ses_1", execution: { running: false, generation: 4 } }] },
      metadata: { provenance: { source: "host", epoch: 2 }, complete: true },
    }
    const model = buildDetail(
      invocation({ tool: "openfork_worker" }),
      detail({ args }, outcome),
    )
    const payloads = model.sections.filter((section) => section.kind === "payload")
    expect(payloads).toHaveLength(2)
    expect(payloads[0]).toMatchObject({ id: "recorded-input", value: args })
    expect(payloads[1]).toMatchObject({ id: "recorded-output", value: outcome })
    expect(JSON.stringify(payloads[0]?.value)).toEqual(JSON.stringify(args))
    expect(JSON.stringify(payloads[1]?.value)).toEqual(JSON.stringify(outcome))
  })

  test("historical calls disclose safe summaries without inventing raw tool output", () => {
    const item = invocation({
      tool: "process",
      safeSummary: {
        action: "start",
        outputBytes: 32768,
        status: { running: false, exitCode: 0 },
      },
    })
    const model = buildDetail(item, undefined)
    expect(model.empty).toBe(false)
    expect(model.sections).toMatchObject([
      {
        id: "result-summary",
        kind: "payload",
        label: { kind: "t", key: "oxpActivity.detail.section.resultSummary" },
        summaryOnly: true,
        value: item.safeSummary,
      },
    ])
  })

  test("a captured request with no captured result is never labelled as recorded output", () => {
    const model = buildDetail(
      invocation({ tool: "process", safeSummary: { exitCode: 0 } }),
      detail({ args: { action: "start", argv: ["bun", "test"] } }),
    )
    expect(model.sections.some((section) => section.id === "recorded-input")).toBe(true)
    expect(model.sections.some((section) => section.id === "recorded-output")).toBe(false)
    expect(model.sections.some((section) => section.id === "result-summary")).toBe(true)
  })

  test("in-flight calls do not present their request-side summary as a finished result", () => {
    const model = buildDetail(invocation({ status: "running", safeSummary: { action: "start" } }), undefined)
    expect(model.sections.some((section) => section.id === "result-summary")).toBe(false)
  })

  test("an unmodelled array still becomes rows rather than JSON", () => {
    const model = buildDetail(
      invocation({ tool: "openfork_session" }),
      detail(
        { args: { action: "list" } },
        { structured: { sessions: [{ id: "ses_1", title: "Main" }, { id: "ses_2", title: "Side" }] } },
      ),
    )
    const rows = find(model.sections, "rows")
    expect(rows?.rows.map((row) => row.primary)).toEqual(["Main", "Side"])
  })

  test("an unmodelled tool's arguments become labelled chips, not a dump", () => {
    const model = buildDetail(
      invocation({ tool: "openfork_info" }),
      detail({ args: { action: "roots", verbose: true } }, { output: "ok" }),
    )
    expect(find(model.sections, "params")?.input).toEqual({ action: "roots", verbose: true })
  })
})

describe("opt-in OXP model-facing transcript", () => {
  test("human-readable process logs and commands use Session tool viewers and preserve input/output payloads", () => {
    const model = buildDetail(
      invocation({ tool: "process", status: "success" }),
      detail(
        { projection: "captured-request/v1", args: { action: "start", command: "bun test", argv: ["bun", "test"] },
          capture: { redacted: false, truncated: false, capturedAt: 1000 } },
        { projection: "captured-mcp-result/v1", output: "18 pass\n0 fail",
          metadata: { exitCode: 0, outputBytes: 14 },
          capture: { redacted: false, truncated: false, capturedAt: 1100 } },
      ),
    )
    expect(find(model.sections, "command")?.command).toBe("bun test")
    expect(find(model.sections, "log")?.body).toBe("18 pass\n0 fail")
    const payloads = model.sections.filter((section) => section.kind === "payload")
    expect(payloads).toHaveLength(2)
    expect(payloads.every((section) => !section.summaryOnly)).toBe(true)
    expect(payloads[0]?.label).toEqual({ kind: "t", key: "oxpActivity.detail.section.recordedInput" })
    expect(model.truncated).toBe(false)
  })

  test("additional MCP text blocks and embedded text resources are visible without opening raw JSON", () => {
    const model = buildDetail(
      invocation({ tool: "process" }),
      detail(
        { projection: "captured-request/v1", args: { command: "run" } },
        {
          projection: "captured-mcp-result/v1",
          output: "first response",
          content: [
            { type: "text", text: "first response" },
            { type: "text", text: "second response and continuation notice" },
            { type: "resource_link", uri: "file:///docs" },
            { type: "resource", resource: { uri: "file:///docs/report.txt", text: "visible report" } },
          ],
        },
      ),
    )
    expect(model.sections.find((section) => section.id === "mcp-text-1")).toMatchObject({
      kind: "prose", body: "second response and continuation notice",
    })
    expect(model.sections.find((section) => section.id === "mcp-resource-3")).toMatchObject({
      kind: "code", filename: "file:///docs/report.txt", body: "visible report",
    })
    expect(model.sections.some((section) => section.id === "mcp-text-0")).toBe(false)
    expect(find(model.sections, "log")?.body).toBe("first response")
    expect(model.sections.find((section) => section.id === "recorded-output")).toMatchObject({ summaryOnly: false })
  })

  test("MCP isError without a structured error renders the actual response in an error panel", () => {
    const model = buildDetail(
      invocation({ tool: "process", status: "failed" }),
      detail(
        { projection: "captured-request/v1", args: { action: "start" } },
        {
          projection: "captured-mcp-result/v1",
          isError: true,
          output: "OXP_DEPENDENCY_UNAVAILABLE: runtime did not start",
          content: [{ type: "text", text: "OXP_DEPENDENCY_UNAVAILABLE: runtime did not start" }],
        },
      ),
    )
    expect(model.sections.find((section) => section.id === "mcp-error-body")).toMatchObject({
      kind: "error", body: "OXP_DEPENDENCY_UNAVAILABLE: runtime did not start",
    })
    expect(model.sections.some((section) => section.kind === "log")).toBe(false)
  })

  test("legacy compact receipts remain labelled partial, never invented raw output", () => {
    const model = buildDetail(
      invocation({ tool: "process" }),
      detail(
        { projection: "safe-request/v1", args: { action: "start" } },
        { projection: "safe-receipt/v1", metadata: { exitCode: 0, outputBytes: 2000 } },
      ),
    )
    expect(find(model.sections, "log")).toBeUndefined()
    const payloads = model.sections.filter((section) => section.kind === "payload")
    expect(payloads.every((section) => section.summaryOnly)).toBe(true)
  })

  test("binary media omission is explicit without hiding the human-readable output", () => {
    const model = buildDetail(
      invocation({ tool: "process" }),
      detail(
        { projection: "captured-request/v1", args: { command: "run" }, capture: { truncated: false, redacted: false } },
        {
          projection: "captured-mcp-result/v1",
          output: "text response",
          content: [{ type: "text", text: "text response" }, { type: "image", mimeType: "image/png", omitted: "Binary or embedded media not retained" }],
          capture: { truncated: false, redacted: false, mediaOmitted: 1 },
        },
      ),
    )
    expect(model.sections.some((section) =>
      section.kind === "notice" && section.message.kind === "t" &&
      section.message.key === "oxpActivity.detail.captureMediaOmitted")).toBe(true)
    expect(model.sections.find((section) => section.id === "recorded-output")).toMatchObject({ summaryOnly: false })
    expect(find(model.sections, "log")?.body).toBe("text response")
  })

  test("partial and redacted capture is marked as such without suppressing useful output", () => {
    const model = buildDetail(
      invocation({ tool: "read" }),
      detail(
        { projection: "captured-request/v1", args: { path: "/a" },
          capture: { redacted: false, truncated: false } },
        { projection: "captured-mcp-result/v1", output: "1: visible content\n[capture truncated]",
          capture: { redacted: true, truncated: true } },
      ),
    )
    expect(model.truncated).toBe(true)
    expect(find(model.sections, "readWindow")).toBeDefined()
    expect(model.sections.some((section) =>
      section.kind === "notice" &&
      section.message.kind === "t" &&
      section.message.key === "oxpActivity.detail.captureRedacted")).toBe(true)
  })
})

describe("capture limits", () => {
  test("a truncated capture is reported once, at the model level", () => {
    const model = buildDetail(
      invocation({ tool: "process" }),
      detail({ args: { command: "x" }, detailTruncated: true }, { output: "…" }),
    )
    expect(model.truncated).toBe(true)
  })
})

describe("diff counting", () => {
  test("file headers are not counted as changes", () => {
    expect(countDiff("--- a\n+++ b\n+x\n-y\n z")).toEqual({ additions: 1, deletions: 1 })
  })
})

describe("docker plan details", () => {
  const plan = {
    version: 1,
    operation: "restart",
    disposition: "change",
    fingerprint: "a".repeat(64),
    target: { project: "app", service: "web", container: "app-web-1", id: "b".repeat(64) },
    observed: { state: "running", running: true, exitCode: 0 },
    desiredRunning: true,
    approvalGranted: false,
    executionAvailable: false,
  }

  test("renders source-owned preview metadata without an applied status", () => {
    const model = buildDetail(
      invocation({ tool: "docker", action: "plan" }),
      detail(
        { args: { action: "plan", project: "app" } },
        {
          projection: "captured-mcp-result/v1",
          output: "docker-plan operation=restart disposition=change approvalGranted=false executionAvailable=false",
          metadata: { action: "plan", plan: { ...plan, applied: true } },
          structured: { action: "plan" },
        },
      ),
    )
    const section = model.sections.find((candidate) => candidate.id === "docker-plan")
    expect(section).toMatchObject({
      kind: "fields",
      label: { kind: "t", key: "oxpActivity.docker.preview" },
    })
    expect(JSON.stringify(section).toLowerCase()).not.toContain("applied")
    expect(model.sections.find((candidate) => candidate.id === "docker-plan-note")).toMatchObject({
      kind: "notice",
      message: { kind: "t", key: "oxpActivity.docker.note" },
    })
  })

  test("unknown plan versions and missing metadata produce no Docker plan summary", () => {
    const unknown = buildDetail(
      invocation({ tool: "docker", action: "plan" }),
      detail(
        { args: { action: "plan" } },
        { projection: "captured-mcp-result/v1", metadata: { plan: { ...plan, version: 2 } } },
      ),
    )
    expect(unknown.sections.some((section) => section.id === "docker-plan")).toBe(false)

    const missing = buildDetail(
      invocation({ tool: "docker", action: "plan" }),
      detail(
        { args: { action: "plan" } },
        { projection: "captured-mcp-result/v1", output: "Preview text only" },
      ),
    )
    expect(missing.sections.some((section) => section.id === "docker-plan")).toBe(false)
  })
})

describe("i18n key coverage", () => {
  const known = new Set(Object.keys(dict))

  test("every label the parser emits exists in the dictionary", () => {
    const models = [
      buildDetail(
        invocation({ tool: "process" }),
        detail({ args: { action: "start", command: "x", workdir: "/r", shell: "sh", timeoutMs: 1000, chars: "y" } }, { output: "out", metadata: { handle: "h", workdir: "/r", mode: "foreground", running: false, exitCode: 0, outputBytes: 2, startedAt: 1, endedAt: 2, retainedBytes: 4, truncated: true } }),
      ),
      buildDetail(
        invocation({ tool: "find" }),
        detail({ args: { grep: "x", path: "/p", include: "*.ts" } }, { output: "Found 0 matches", metadata: { action: "grep", count: 0, root: "r", truncated: true } }),
      ),
      buildDetail(invocation({ tool: "read" }), detail({ args: { path: "/a", offset: 1, limit: 2, action: "read" } }, { output: "x", metadata: { lines: 3, truncated: true } })),
      buildDetail(
        invocation({ tool: "edit" }),
        detail({ args: { path: "/a", line: 3, occurrence: 1, replaceAll: true, edits: [{ line: 1 }] } }, { metadata: { path: "/a", strategy: "exact", applied: 1, diff: "+a", warnings: ["w"] } }),
      ),
      buildDetail(invocation({ tool: "write" }), detail({ args: { path: "/a", content: "x" } }, { metadata: { path: "/a", exists: true, changed: true, diffTruncated: true } })),
      buildDetail(invocation({ tool: "patch" }), detail({ args: { patchText: "x", format: "git", apply: true } }, { metadata: { format: "git", applied: true, files: [{ type: "add", path: "/a" }] } })),
      buildDetail(invocation({ tool: "git" }), detail({ args: { mode: "log", workdir: "/w", ref: "HEAD", paths: ["/a"] } }, { output: "<log></log>", metadata: { mode: "log", exitCode: 0, root: "/r" } })),
      buildDetail(
        invocation({ tool: "openfork_worker" }),
        detail({ args: { action: "batch_start", title: "t", agent: "a", prompt: "p", workerID: "w", batchID: "b", model: { providerID: "p", modelID: "m" }, workers: [{ title: "x" }] } }, { structured: { workers: [{ workerID: "w", execution: { running: false } }], batchID: "b" } }),
      ),
      buildDetail(invocation({ tool: "openfork_session" }), detail({ args: { action: "prompt", sessionID: "s", text: "hi", agent: "a" } }, { structured: { sessionID: "s" } })),
      buildDetail(invocation({ tool: "capability" }), detail({ args: { action: "call", namespace: "mcp", capability: "a/b", args: { x: 1 } } }, { output: "ok" })),
      buildDetail(invocation({ tool: "process", status: "failed" }), detail({ args: {} }, { error: { code: "OXP_CONFLICT", message: "no", metadata: { detail: "x" } } })),
    ]
    for (const model of models) {
      for (const key of collectKeys(model.sections)) expect(known.has(key)).toBe(true)
      for (const item of model.diagnostics) {
        if (item.label.kind !== "text") expect(known.has(item.label.key)).toBe(true)
        if (typeof item.value !== "string" && item.value.kind !== "text") expect(known.has(item.value.key)).toBe(true)
      }
    }
  })
})
