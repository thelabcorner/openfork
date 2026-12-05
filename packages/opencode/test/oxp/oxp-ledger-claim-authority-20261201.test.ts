import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { OxpAuthority } from "../../src/oxp/authority"
import { OxpLedgerClaimAuthority } from "../../src/oxp/ledger-claim-authority"
import { OxpProcess } from "../../src/oxp/process"
import { OxpSupervision } from "../../src/oxp/supervision"
import { OxpWorker } from "../../src/oxp/worker"
import { OxpSurface } from "../../src/oxp/surface"

const granted = () => {
  const calls: Array<{ operation: string; phase: string; rootID?: string }> = []
  const authority = {
    authorize: (request: { operation: string; phase: string; rootID?: string }) => {
      calls.push({ operation: request.operation, phase: request.phase, rootID: request.rootID })
      return Effect.succeed({ root: { root: { id: request.rootID } } })
    },
  } as unknown as OxpAuthority.Interface
  return { calls, authority }
}

const verify = (name: string, args: unknown, authority: OxpAuthority.Interface) =>
  Effect.runPromise(OxpLedgerClaimAuthority.verify(name, args, authority))

describe("source-only private OXP ledger claim authority boundary", () => {
  test("explicitly limits the reviewed direct-tool surface, not the tool manifest", async () => {
    const names = OxpSurface.DEFINITIONS.map((item) => item.name)
    expect(names).toHaveLength(15)
    expect([...OxpLedgerClaimAuthority.REVIEWED_TOOLS].sort()).toEqual([
      "edit", "find", "git", "openfork_batch", "openfork_request", "openfork_session", "openfork_worker", "patch", "process", "read", "write",
    ])
    expect(names.filter((name) => !OxpLedgerClaimAuthority.REVIEWED_TOOLS.has(name)).sort()).toEqual([
      "capability", "openai_files", "openfork_diagnostics", "openfork_info",
    ])
  })

  test("handle actions require real owner attestation and unchanged pre/post-claim identity", async () => {
    const { authority } = granted()
    const rootID = "61741854-3c6e-4cd0-9417-acc25c5ade56"
    const handle = "proc_actual_owner"
    const calls: Array<{ action: string; handle: string }> = []
    let identity = { handle, rootID, connectorID: "connector-A", startedAt: 1234 }
    const processOwner = {
      attestHandleClaim: (action: string, ownerHandle: string) => {
        calls.push({ action, handle: ownerHandle })
        return Effect.sync(() => identity)
      },
    } as unknown as OxpProcess.Interface
    const actions = [
      { action: "status", handle },
      { action: "poll", handle, offset: 2, maxBytes: 16 },
      { action: "wait", handle, timeoutMs: 100, offset: 0, maxBytes: 32 },
      { action: "write", handle, chars: "exact stdin" },
      { action: "kill", handle },
      { action: "remove", handle },
    ] as const
    for (const input of actions) {
      const check = OxpLedgerClaimAuthority.makeVerifier(authority, processOwner)
      expect(await Effect.runPromise(check("process", input))).toBe(true)
      expect(await Effect.runPromise(check("process", input))).toBe(true)
    }
    expect(calls).toHaveLength(12)
    expect(calls.every((call) => call.handle === handle)).toBe(true)
    // The public direct policy WITHOUT the owning process service still
    // cannot claim a handle merely because the caller names a valid root.
    expect(await verify("process", { action: "status", handle, rootID }, authority)).toBe(false)

    const mismatch = OxpLedgerClaimAuthority.makeVerifier(authority, processOwner)
    expect(await Effect.runPromise(mismatch("process", { action: "status", handle }))).toBe(true)
    identity = { ...identity, connectorID: "connector-B" }
    expect(await Effect.runPromise(mismatch("process", { action: "status", handle }))).toBe(false)
    identity = { ...identity, connectorID: "connector-A" }
    const switchedRoot = OxpLedgerClaimAuthority.makeVerifier(authority, processOwner)
    expect(await Effect.runPromise(switchedRoot("process", { action: "status", handle }))).toBe(true)
    identity = { ...identity, rootID: "other-approved-root" }
    expect(await Effect.runPromise(switchedRoot("process", { action: "status", handle }))).toBe(false)
    identity = { ...identity, rootID }
    const switchedCreation = OxpLedgerClaimAuthority.makeVerifier(authority, processOwner)
    expect(await Effect.runPromise(switchedCreation("process", { action: "status", handle }))).toBe(true)
    identity = { ...identity, startedAt: 1235 }
    expect(await Effect.runPromise(switchedCreation("process", { action: "status", handle }))).toBe(false)
  })

  test("claim verifier rejects forged root, handle/action confusion and unknown owners without dispatch", async () => {
    const { authority } = granted()
    const handle = "proc_bound"
    const rootID = "61741854-3c6e-4cd0-9417-acc25c5ade56"
    let probes = 0
    const processOwner = {
      attestHandleClaim: () => {
        probes++
        return Effect.succeed({ handle, rootID, connectorID: "C", startedAt: 1 })
      },
    } as unknown as OxpProcess.Interface
    const check = OxpLedgerClaimAuthority.makeVerifier(authority, processOwner)
    for (const input of [
      { action: "status", handle, rootID: "11111111-1111-4111-8111-111111111111" },
      { action: "status", handle, command: "ignored but forbidden" },
      { action: "kill", handle, chars: "ignored but forbidden" },
      { action: "write", handle },
      { action: "remove", handle, timeoutMs: 100 },
      { action: "wait", handle, command: "ignored but forbidden" },
      { action: "poll", handle, argv: ["not allowed"] },
      { action: "poll", handle: "forged-handle" },
      { action: "status" },
    ]) expect(await Effect.runPromise(check("process", input))).toBe(false)
    expect(probes).toBe(1)
    const absent = {
      attestHandleClaim: () => Effect.fail(new Error("absent or revoked owner")),
    } as unknown as OxpProcess.Interface
    expect(await Effect.runPromise(
      OxpLedgerClaimAuthority.makeVerifier(authority, absent)("process", { action: "kill", handle }),
    )).toBe(false)
    const retag = OxpLedgerClaimAuthority.makeVerifier(authority, processOwner)
    expect(await Effect.runPromise(retag("process", { action: "status", handle }))).toBe(true)
    expect(await Effect.runPromise(retag("process", { action: "remove", handle }))).toBe(false)
  })

  test("process START and LIST require exact root and action grammar; handles stay denied", async () => {
    const { calls, authority } = granted()
    const rootID = "61741854-3c6e-4cd0-9417-acc25c5ade56"
    const start = { action: "start", rootID, argv: ["node", "--version"] }
    const list = { action: "list", rootID }
    expect(await verify("process", start, authority)).toBe(true)
    expect(await verify("process", start, authority)).toBe(true)
    expect(await verify("process", list, authority)).toBe(true)
    expect(calls).toEqual([
      { operation: "process.start", phase: "spawn", rootID },
      { operation: "process.start", phase: "spawn", rootID },
      { operation: "process.list", phase: "control", rootID },
    ])
    calls.length = 0
    for (const bad of [
      { action: "start", rootID, argv: ["node"], command: "node --version" },
      { action: "start", rootID },
      { action: "start", rootID, argv: [], command: undefined },
      { action: "start", rootID, argv: ["node"], handle: "proc_held" },
      { action: "list", rootID, handle: "proc_held" },
      ...["status", "poll", "write", "wait", "kill", "remove"].map((action) => ({
        action, rootID, handle: "proc_held", ...(action === "write" ? { chars: "unsafe" } : {}),
      })),
    ]) expect(await verify("process", bad, authority)).toBe(false)
    expect(await verify("process", { action: "start", argv: ["node"] }, authority)).toBe(false)
    expect(calls).toHaveLength(0)
    const denied = {
      authorize: () => Effect.fail(new Error("process grant revoked")),
    } as unknown as OxpAuthority.Interface
    expect(await verify("process", start, denied)).toBe(false)
    expect(await verify("process", list, denied)).toBe(false)
  })

  test("unreviewed process handle, dynamic, network and control tools never query authority or claim", async () => {
    const { calls, authority } = granted()
    for (const tool of [
      "capability", "openai_files",
      "openfork_request", "openfork_session", "openfork_worker",
      "openfork_info", "openfork_diagnostics", "unknown-tool",
    ]) expect(await verify(tool, { rootID: "root-1" }, authority)).toBe(false)
    expect(calls).toHaveLength(0)
  })

  test("root-bound direct tools query the existing host authority on each pre/post-claim verification", async () => {
    const { calls, authority } = granted()
    for (const tool of ["read", "find", "write", "edit", "patch", "git"]) {
      expect(await verify(tool, { rootID: "root-1" }, authority)).toBe(true)
      expect(await verify(tool, { rootID: "root-1" }, authority)).toBe(true)
    }
    expect(calls).toHaveLength(12)
    expect(calls.map((call) => call.operation)).toEqual(
      ["read", "find", "write", "edit", "patch", "git"].flatMap((name) => [name, name]),
    )
    expect(calls.slice(0, 4).every((call) => call.phase === "read")).toBe(true)
    expect(calls.slice(4).every((call) => call.phase === "mutate")).toBe(true)
    expect(calls.every((call) => call.rootID === "root-1")).toBe(true)
  })

  test("requires an explicit approved root; grants that disappear before claim fail closed", async () => {
    const { calls, authority } = granted()
    expect(await verify("write", {}, authority)).toBe(false)
    expect(await verify("read", { rootID: 123 }, authority)).toBe(false)
    expect(calls).toHaveLength(0)
    const denied = {
      authorize: () => Effect.fail(new Error("permission revoked")),
    } as unknown as OxpAuthority.Interface
    expect(await verify("write", { rootID: "root-1" }, denied)).toBe(false)
    expect(await verify("git", { rootID: "root-1" }, denied)).toBe(false)
  })

  test("read-only batch proves every child and rejects mismatched roots before authority lookup", async () => {
    const { calls, authority } = granted()
    const rootID = "61741854-3c6e-4cd0-9417-acc25c5ade56"
    const input = {
      rootID,
      calls: [
        { id: "readChild", tool: "read", args: { path: "a.txt" } },
        { id: "findChild", tool: "find", args: { grep: "foo" } },
      ],
    }
    expect(await verify("openfork_batch", input, authority)).toBe(true)
    expect(calls).toEqual([
      { operation: "read", phase: "read", rootID },
      { operation: "find", phase: "read", rootID },
    ])
    calls.length = 0
    const conflicting = {
      ...input,
      calls: [
        input.calls[0],
        { id: "different", tool: "read", args: { path: "b.txt", rootID: "11111111-1111-4111-8111-111111111111" } },
      ],
    }
    expect(await verify("openfork_batch", conflicting, authority)).toBe(false)
    expect(calls).toHaveLength(0)
    const mutatingChild = {
      ...input,
      calls: [{ id: "unapproved", tool: "write", args: { path: "a.txt", content: "not allowed" } }],
    }
    expect(await verify("openfork_batch", mutatingChild, authority)).toBe(false)
    expect(calls).toHaveLength(0)
  })
})

describe("P8.4 source-only Session request supervision claim binding", () => {
  const sessionID = "ses_p84_real_session"
  const rootID = "61741854-3c6e-4cd0-9417-acc25c5ade56"
  const requestID = "per_p84"
  function host() {
    const resolves: Array<{ sessionID: string; operation: string; rootID?: string }> = []
    let denied = false
    let row = {
      id: sessionID, projectID: "project-a", workspaceID: "workspace-a",
      directory: "/approved/session-a", createdAt: 1234,
    }
    let connectorID = "connector-a"
    let canonicalPath = "/approved/session-a"
    const authority = {
      revalidate: (admission: unknown) => denied
        ? Effect.fail(new Error("grant revoked"))
        : Effect.succeed(admission),
    } as unknown as OxpAuthority.Interface
    const supervision = {
      resolve: (id: string, operation: string, ownerRootID?: string) => Effect.sync(() => {
        resolves.push({ sessionID: id, operation, rootID: ownerRootID })
        if (denied || id !== sessionID || (ownerRootID && ownerRootID !== rootID)) {
          throw new Error("Session not available to supervisor")
        }
        return {
          row: { ...row },
          admission: {
            connectorID,
            ...(ownerRootID
              ? { root: { root: { id: ownerRootID }, canonicalPath } }
              : {}),
          },
        }
      }),
    } as unknown as OxpSupervision.Interface
    return {
      authority, supervision, resolves,
      setDenied(value: boolean) { denied = value },
      changeRow(patch: Partial<typeof row>) { row = { ...row, ...patch } },
      changeConnector(value: string) { connectorID = value },
      changeCanonicalPath(value: string) { canonicalPath = value },
    }
  }

  test("all four actions resolve the actual Session owner before AND after claim", async () => {
    const h = host()
    const input = [
      { action: "list", sessionID, rootID },
      { action: "reply_permission", sessionID, rootID, requestID, reply: "once" },
      { action: "answer_question", sessionID, rootID, requestID, answers: [["Yes"]] },
      { action: "reject_question", sessionID, rootID, requestID },
    ] as const
    for (const args of input) {
      const check = OxpLedgerClaimAuthority.makeVerifier(h.authority, {} as OxpProcess.Interface, h.supervision)
      expect(await Effect.runPromise(check("openfork_request", args))).toBe(true)
      expect(await Effect.runPromise(check("openfork_request", args))).toBe(true)
    }
    expect(h.resolves.map((call) => call.operation)).toEqual(
      input.flatMap((item) => ["request." + item.action, "request." + item.action]),
    )
    expect(h.resolves.every((call) => call.sessionID === sessionID && call.rootID === rootID)).toBe(true)
    // A standalone root grant or missing real owner never licenses Session controls.
    expect(await verify("openfork_request", input[1], h.authority)).toBe(false)
    expect(await Effect.runPromise(
      OxpLedgerClaimAuthority.makeVerifier(h.authority, {} as OxpProcess.Interface)(
        "openfork_request", input[1],
      ),
    )).toBe(false)
  })

  test("forged roots, malformed action envelopes and revocation refuse before claim", async () => {
    const h = host()
    const check = () => OxpLedgerClaimAuthority.makeVerifier(h.authority, {} as OxpProcess.Interface, h.supervision)
    const invalid = [
      { action: "reply_permission", sessionID, rootID, requestID },
      { action: "reply_permission", sessionID, rootID, requestID, reply: "once", answers: [["unsafe"]] },
      { action: "answer_question", sessionID, rootID, requestID },
      { action: "reject_question", sessionID, rootID },
      { action: "list", sessionID, rootID, requestID },
      { action: "list", rootID },
      { action: "list", sessionID, rootID, unexpected: "forbidden" },
    ]
    for (const args of invalid) expect(await Effect.runPromise(check()("openfork_request", args))).toBe(false)
    expect(h.resolves).toHaveLength(0)
    expect(await Effect.runPromise(check()("openfork_request", {
      action: "reply_permission", sessionID, rootID: "11111111-1111-4111-8111-111111111111",
      requestID, reply: "once",
    }))).toBe(false)
    expect(await Effect.runPromise(check()("openfork_request", {
      action: "list", sessionID: "ses_unknown_p84",
    }))).toBe(false)
    h.setDenied(true)
    expect(await Effect.runPromise(check()("openfork_request", { action: "list", sessionID }))).toBe(false)
    expect(h.resolves).toHaveLength(3)
  })

  test("post-claim root, Session creation, location, project, workspace and connector are pinned", async () => {
    for (const drift of [
      (h: ReturnType<typeof host>) => h.changeRow({ id: "ses_replaced" }),
      (h: ReturnType<typeof host>) => h.changeRow({ directory: "/other/session" }),
      (h: ReturnType<typeof host>) => h.changeRow({ projectID: "project-b" }),
      (h: ReturnType<typeof host>) => h.changeRow({ workspaceID: "workspace-b" }),
      (h: ReturnType<typeof host>) => h.changeRow({ createdAt: 1235 }),
      (h: ReturnType<typeof host>) => h.changeConnector("connector-b"),
      (h: ReturnType<typeof host>) => h.changeCanonicalPath("/different-approved-location"),
    ]) {
      const h = host()
      const check = OxpLedgerClaimAuthority.makeVerifier(h.authority, {} as OxpProcess.Interface, h.supervision)
      const args = { action: "reply_permission", sessionID, rootID, requestID, reply: "once" }
      expect(await Effect.runPromise(check("openfork_request", args))).toBe(true)
      drift(h)
      expect(await Effect.runPromise(check("openfork_request", args))).toBe(false)
    }
    const h = host()
    const check = OxpLedgerClaimAuthority.makeVerifier(h.authority, {} as OxpProcess.Interface, h.supervision)
    expect(await Effect.runPromise(check("openfork_request", {
      action: "reply_permission", sessionID, requestID, reply: "once",
    }))).toBe(true)
    expect(await Effect.runPromise(check("openfork_request", {
      action: "reply_permission", sessionID, requestID: "different-request", reply: "once",
    }))).toBe(false)
    expect(await Effect.runPromise(check("openfork_request", {
      action: "reject_question", sessionID, requestID,
    }))).toBe(false)
  })
})


describe("P8.5 source-only delegated-worker read claim binding", () => {
  const rootID = "61741854-3c6e-4cd0-9417-acc25c5ade56"
  const workerID = "ses_p85_durable_worker"
  function owner() {
    let denied = false
    let proof: OxpWorker.ClaimWorkerIdentity = {
      workerID, rootID, connectorID: "connector-a",
      canonicalPath: "/approved", directory: "/approved/worker",
      workspaceID: "workspace-a", createdAt: 1234,
      principalRef: "oxp:connector-a", invocationRef: "oxp-inv:worker-a",
      parentWorkerID: "ses_parent", agent: "build", nestedDelegation: false,
    }
    const calls: Array<{ action: string; workerID: string; rootID?: string }> = []
    const worker = {
      attestReadClaim: (action: string, id: string, requestedRoot?: string) => {
        calls.push({ action, workerID: id, rootID: requestedRoot })
        if (denied || id !== workerID) return Effect.fail(new Error("worker owner unavailable"))
        return Effect.succeed({ ...proof })
      },
    } as unknown as OxpWorker.Interface
    const authority = {} as OxpAuthority.Interface
    return {
      worker, authority, calls,
      revoke() { denied = true },
      drift(patch: Partial<OxpWorker.ClaimWorkerIdentity>) { proof = { ...proof, ...patch } },
    }
  }

  test("get/result/wait require the real worker owner, pin identity across claim, and allow omitted root", async () => {
    const h = owner()
    for (const args of [
      { action: "get", workerID, rootID },
      { action: "result", workerID },
      { action: "wait", workerID, rootID, timeoutMs: 0 },
    ]) {
      const check = OxpLedgerClaimAuthority.makeVerifier(
        h.authority, {} as OxpProcess.Interface, undefined, h.worker,
      )
      expect(await Effect.runPromise(check("openfork_worker", args))).toBe(true)
      expect(await Effect.runPromise(check("openfork_worker", args))).toBe(true)
    }
    expect(h.calls.map((call) => call.action)).toEqual([
      "get", "get", "result", "result", "wait", "wait",
    ])
    expect(await verify("openfork_worker", { action: "result", workerID, rootID }, h.authority)).toBe(false)
    expect(await Effect.runPromise(
      OxpLedgerClaimAuthority.makeVerifier(h.authority, {} as OxpProcess.Interface)(
        "openfork_worker", { action: "result", workerID, rootID },
      ),
    )).toBe(false)
  })

  test("bad worker IDs, forged roots, mixed envelopes, all worker mutations, and grant revocation fail closed", async () => {
    const h = owner()
    const make = () => OxpLedgerClaimAuthority.makeVerifier(
      h.authority, {} as OxpProcess.Interface, undefined, h.worker,
    )
    for (const args of [
      { action: "get" },
      { action: "result", workerID: 22 },
      { action: "result", workerID, timeoutMs: 1 },
      { action: "wait", workerID, timeoutMs: -1 },
      { action: "get", workerID, prompt: "unwanted" },
      { action: "wait", workerID, model: { providerID: "a", modelID: "b" } },
      { action: "start", workerID, rootID, title: "blocked", prompt: "blocked" },
      { action: "continue", workerID, rootID, prompt: "must not continue" },
      { action: "cancel", workerID, rootID },
      { action: "batch_wait", rootID, batchID: "batch-id" },
      { action: "list", rootID },
    ]) expect(await Effect.runPromise(make()("openfork_worker", args))).toBe(false)
    expect(h.calls).toHaveLength(0)
    expect(await Effect.runPromise(make()("openfork_worker", {
      action: "result", workerID: "ses_unknown",
    }))).toBe(false)
    expect(await Effect.runPromise(make()("openfork_worker", {
      action: "result", workerID, rootID: "11111111-1111-4111-8111-111111111111",
    }))).toBe(false)
    h.revoke()
    expect(await Effect.runPromise(make()("openfork_worker", { action: "get", workerID }))).toBe(false)
    expect(h.calls).toHaveLength(3)
  })

  test("post-claim worker/session origin and connector drift prevent retrieval dispatch", async () => {
    const base = { action: "result", workerID }
    for (const drift of [
      { workerID: "ses_replaced" },
      { rootID: "11111111-1111-4111-8111-111111111111" },
      { connectorID: "connector-b" },
      { canonicalPath: "/other" },
      { directory: "/other/worker" },
      { workspaceID: "workspace-b" },
      { createdAt: 1235 },
      { principalRef: "oxp:connector-b" },
      { invocationRef: "oxp-inv:different" },
      { parentWorkerID: "ses_other" },
      { agent: "review" },
      { nestedDelegation: true },
    ]) {
      const h = owner()
      const check = OxpLedgerClaimAuthority.makeVerifier(
        h.authority, {} as OxpProcess.Interface, undefined, h.worker,
      )
      expect(await Effect.runPromise(check("openfork_worker", base))).toBe(true)
      h.drift(drift)
      expect(await Effect.runPromise(check("openfork_worker", base))).toBe(false)
    }
    const h = owner()
    const check = OxpLedgerClaimAuthority.makeVerifier(
      h.authority, {} as OxpProcess.Interface, undefined, h.worker,
    )
    expect(await Effect.runPromise(check("openfork_worker", base))).toBe(true)
    expect(await Effect.runPromise(check("openfork_worker", {
      action: "wait", workerID, timeoutMs: 0,
    }))).toBe(false)
  })
})


describe("P8.7 source-only single-Session read claim authority (NOT installed)", () => {
  const sessionID = "ses_p87_durable_session"
  const rootID = "61741854-3c6e-4cd0-9417-acc25c5ade56"
  function owner() {
    const calls: Array<{ sessionID: string; operation: string; rootID?: string }> = []
    let denied = false
    let row = {
      id: sessionID, parentID: "ses_p87_parent",
      projectID: "project-p87", workspaceID: "workspace-p87",
      directory: "/approved/session", createdAt: 12345, title: "Mutable title",
    }
    let connectorID = "connector-p87"
    let canonicalPath = "/approved"
    const authority = {
      revalidate: (admission: unknown, phase: string) =>
        // P8.12 additionally tests the real native CONTROL revalidation;
        // this fixture's denial flag still revokes every phase.
        denied || !["supervise", "egress", "control"].includes(phase)
          ? Effect.fail(new Error("Session supervision grant revoked"))
          : Effect.succeed(admission),
    } as unknown as OxpAuthority.Interface
    const supervision = {
      resolve: (id: string, operation: string, suppliedRoot?: string) => Effect.sync(() => {
        calls.push({ sessionID: id, operation, rootID: suppliedRoot })
        if (denied || id !== sessionID || (suppliedRoot && suppliedRoot !== rootID))
          throw new Error("Actual Session owner unavailable")
        return {
          row: { ...row },
          admission: {
            connectorID,
            ...(suppliedRoot ? { root: { root: { id: suppliedRoot }, canonicalPath } } : {}),
          },
        }
      }),
    } as unknown as OxpSupervision.Interface
    return {
      authority, supervision, calls,
      deny() { denied = true },
      drift(patch: Partial<typeof row>) { row = { ...row, ...patch } },
      connector(value: string) { connectorID = value },
      canonical(value: string) { canonicalPath = value },
    }
  }
  const verifier = (h: ReturnType<typeof owner>) =>
    OxpLedgerClaimAuthority.makeVerifier(h.authority, {} as OxpProcess.Interface, h.supervision)

  test("P8 exact Goal status cannot claim unreviewed mutations, forged owners or mixed envelopes", async () => {
    const h = owner()
    const safe = { action: "goal", sessionID, rootID, goal: { action: "status" } }
    const check = verifier(h)
    expect(await Effect.runPromise(check("openfork_session", safe))).toBe(true)
    expect(await Effect.runPromise(check("openfork_session", safe))).toBe(true)
    expect(h.calls.map((c) => c.operation)).toEqual(["session.goal", "session.goal"])
    // Goal.status never authorizes other Goal actions by implication. P8.12
    // reviews ONLY exact revision-fenced Goal.block in a separate control
    // path; this matrix specifically rejects unversioned and mixed shapes.
    const forbidden: unknown[] = [
      { action: "goal", sessionID, rootID, goal: { action: "block", blocker: "unversioned change release" } },
      { action: "goal", sessionID, rootID, goal: { action: "resume", expectedRevision: 1 } },
      { action: "goal", sessionID, rootID, goal: { action: "add_evidence", expectedRevision: 1, evidence: { type: "test", summary: "forged" } } },
      { action: "goal", sessionID, rootID, goal: { action: "status", blocker: "hidden input" } },
      { action: "goal", sessionID, rootID, goal: { action: "status", expectedRevision: 1 } },
      { action: "goal", sessionID, rootID, goal: { action: "status" }, todos: [] },
      { action: "goal", sessionID, rootID },
      { action: "goal", rootID, goal: { action: "status" } },
    ]
    for (const args of forbidden) {
      expect(await Effect.runPromise(verifier(h)("openfork_session", args))).toBe(false)
    }
    expect(h.calls).toHaveLength(2)
    const changed = owner()
    const pinned = verifier(changed)
    expect(await Effect.runPromise(pinned("openfork_session", safe))).toBe(true)
    changed.drift({ directory: "/other/owner" })
    expect(await Effect.runPromise(pinned("openfork_session", safe))).toBe(false)
    const revoked = owner()
    const revokeCheck = verifier(revoked)
    expect(await Effect.runPromise(revokeCheck("openfork_session", safe))).toBe(true)
    revoked.deny()
    expect(await Effect.runPromise(revokeCheck("openfork_session", safe))).toBe(false)
    // The static root-only policy stays unable to claim Session operations.
    expect(await verify("openfork_session", safe, h.authority)).toBe(false)
  })

  test("P8.12 only exact revision-fenced blocked Goal correction can claim a native owner mutation", async () => {
    const h = owner()
    const approved = {
      action: "goal", sessionID, rootID,
      goal: { action: "block", expectedRevision: 7,
        blocker: "Correct release dependency without lifting BLOCKED" },
    }
    const claim = verifier(h)
    expect(await Effect.runPromise(claim("openfork_session", approved))).toBe(true)
    expect(await Effect.runPromise(claim("openfork_session", approved))).toBe(true)
    expect(h.calls.map((call) => call.operation)).toEqual(["session.goal", "session.goal"])

    // No arbitrary native Goal mutations, unversioned corrections, forged
    // no-op actions, oversized strings, unknown metadata or mixed envelopes.
    const refused: unknown[] = [
      { action: "goal", sessionID, rootID, goal: { action: "block", blocker: "unversioned" } },
      { action: "goal", sessionID, rootID, goal: { action: "block", blocker: "neg", expectedRevision: -1 } },
      { action: "goal", sessionID, rootID, goal: { action: "block", blocker: "fraction", expectedRevision: 1.5 } },
      { action: "goal", sessionID, rootID, goal: { action: "block", blocker: "infinite", expectedRevision: Number.POSITIVE_INFINITY } },
      { action: "goal", sessionID, rootID, goal: { action: "block", blocker: "", expectedRevision: 7 } },
      { action: "goal", sessionID, rootID, goal: { action: "block", blocker: " ".repeat(16), expectedRevision: 7 } },
      { action: "goal", sessionID, rootID, goal: { action: "block", blocker: "X".repeat(1025), expectedRevision: 7 } },
      { action: "goal", sessionID, rootID, goal: { action: "block", blocker: "ok", expectedRevision: 7, start: true } },
      { action: "goal", sessionID, rootID, goal: { action: "resume", expectedRevision: 7 } },
      { action: "goal", sessionID, rootID, goal: { action: "create", objective: "new Goal", start: true } },
      { action: "goal", sessionID, rootID, goal: { action: "block", blocker: "ok", expectedRevision: 7 }, todos: [] },
      { action: "goal", sessionID: "ses_p87_missing", rootID, goal: approved.goal },
      { action: "goal", sessionID, rootID: "11111111-1111-4111-8111-111111111111", goal: approved.goal },
    ]
    for (const args of refused) {
      expect(await Effect.runPromise(verifier(h)("openfork_session", args))).toBe(false)
    }

    const moved = owner()
    const pin = verifier(moved)
    expect(await Effect.runPromise(pin("openfork_session", approved))).toBe(true)
    moved.drift({ directory: "/foreign/new-owner" })
    expect(await Effect.runPromise(pin("openfork_session", approved))).toBe(false)
    const recreated = owner()
    const creation = verifier(recreated)
    expect(await Effect.runPromise(creation("openfork_session", approved))).toBe(true)
    recreated.drift({ createdAt: 12346 })
    expect(await Effect.runPromise(creation("openfork_session", approved))).toBe(false)
    const revoked = owner()
    const grant = verifier(revoked)
    expect(await Effect.runPromise(grant("openfork_session", approved))).toBe(true)
    revoked.deny()
    expect(await Effect.runPromise(grant("openfork_session", approved))).toBe(false)
    expect(await verify("openfork_session", approved, h.authority)).toBe(false)
  })

  test("seven distinct native Session reads independently resolve and pin actual owner on both sides of irreversible claim", async () => {
    const h = owner()
    const legal = [
      { action: "get", sessionID, rootID },
      { action: "selection", sessionID },
      { action: "messages", sessionID, rootID, limit: 4, beforeMessageID: "msg_before" },
      { action: "context", sessionID, rootID },
      { action: "recall", sessionID, rootID, search: "specific source", mode: "search", limit: 2 },
      { action: "read", sessionID, rootID, messageID: "msg_exact", maxBytes: 800 },
      { action: "todo_get", sessionID, rootID },
    ] as const
    for (const args of legal) {
      const check = verifier(h)
      expect(await Effect.runPromise(check("openfork_session", args))).toBe(true)
      expect(await Effect.runPromise(check("openfork_session", args))).toBe(true)
    }
    expect(h.calls.map((row) => row.operation)).toEqual(legal.flatMap((x) =>
      ["session." + x.action, "session." + x.action]))
    expect(h.calls.every((row) => row.sessionID === sessionID)).toBe(true)
    expect(await verify("openfork_session", legal[0], h.authority)).toBe(false)
    expect(await Effect.runPromise(
      OxpLedgerClaimAuthority.makeVerifier(h.authority, {} as OxpProcess.Interface)("openfork_session", legal[0]),
    )).toBe(false)
  })

  test("all Session writes, multi-owner scans, mixed envelopes and missing read selectors refuse before claim", async () => {
    const h = owner()
    const invalid = [
      { action: "get", rootID },
      { action: "get", sessionID: 42 },
      { action: "get", sessionID, rootID, limit: 10 },
      { action: "get", sessionID, rootID, parentID: "ses_forged" },
      { action: "selection", sessionID, model: { providerID: "fake", modelID: "fake" } },
      { action: "messages", sessionID, text: "hidden write" },
      { action: "context", sessionID, goal: { action: "status" } },
      { action: "read", sessionID },
      { action: "read", sessionID, messageID: "msg", text: "forbidden" },
      { action: "recall", sessionID, mode: "search" },
      { action: "recall", sessionID, mode: "search", search: "   " },
      { action: "todo_get", sessionID, todos: [] },
      { action: "list", rootID },
      { action: "search", sessionID, search: "query" },
      { action: "children", sessionID, parentID: "ses_conflicting_parent" },
      { action: "todo_set", sessionID, todos: [], text: "unauthorized mixed mutation" },
      { action: "set_selection", sessionID },
      { action: "steer", sessionID, text: "mutating" },
      { action: "send", sessionID, text: "mutating" },
      { action: "turn", sessionID, text: "mutating" },
      { action: "pause", sessionID },
      { action: "resume", sessionID },
      { action: "abort", sessionID },
      { action: "archive", sessionID },
      { action: "unarchive", sessionID },
      { action: "delete", sessionID },
      { action: "checkpoint", sessionID },
      { action: "goal", sessionID },
      { action: "background_subagents", sessionID },
    ]
    for (const args of invalid) {
      expect(await Effect.runPromise(verifier(h)("openfork_session", args))).toBe(false)
    }
    expect(h.calls).toHaveLength(0)
    expect(await Effect.runPromise(verifier(h)("openfork_session", {
      action: "get", sessionID, rootID: "11111111-1111-4111-8111-111111111111",
    }))).toBe(false)
    expect(await Effect.runPromise(verifier(h)("openfork_session", {
      action: "get", sessionID: "ses_unknown",
    }))).toBe(false)
    h.deny()
    expect(await Effect.runPromise(verifier(h)("openfork_session", { action: "messages", sessionID }))).toBe(false)
    expect(h.calls).toHaveLength(3)
  })

  test("after a real claim, Session parent/creation/location/connector/root identity drift denies external read", async () => {
    const base = { action: "messages", sessionID, rootID, limit: 5 }
    const drift: Array<(h: ReturnType<typeof owner>) => void> = [
      (h) => h.drift({ id: "ses_replaced" }),
      (h) => h.drift({ parentID: "ses_different_parent" }),
      (h) => h.drift({ projectID: "project_other" }),
      (h) => h.drift({ workspaceID: "workspace_other" }),
      (h) => h.drift({ directory: "/different/session" }),
      (h) => h.drift({ createdAt: 12346 }),
      (h) => h.connector("connector_other"),
      (h) => h.canonical("/different/approved"),
    ]
    for (const change of drift) {
      const h = owner()
      const check = verifier(h)
      expect(await Effect.runPromise(check("openfork_session", base))).toBe(true)
      change(h)
      expect(await Effect.runPromise(check("openfork_session", base))).toBe(false)
    }
    const h = owner()
    const check = verifier(h)
    expect(await Effect.runPromise(check("openfork_session", base))).toBe(true)
    h.drift({ title: "Harmless newer Session title" })
    expect(await Effect.runPromise(check("openfork_session", base))).toBe(true)
    expect(await Effect.runPromise(check("openfork_session", {
      action: "get", sessionID, rootID,
    }))).toBe(false)
    h.deny()
    expect(await Effect.runPromise(check("openfork_session", base))).toBe(false)
  })

  test("native all-native rootless Session reads remain legitimate only with the real owning Session", async () => {
    const h = owner()
    for (const args of [
      { action: "get", sessionID },
      { action: "selection", sessionID },
      { action: "messages", sessionID },
      { action: "recall", sessionID, mode: "recent" },
      { action: "todo_get", sessionID },
    ]) {
      const check = verifier(h)
      expect(await Effect.runPromise(check("openfork_session", args))).toBe(true)
      expect(await Effect.runPromise(check("openfork_session", args))).toBe(true)
    }
    expect(h.calls.every((call) => call.rootID === undefined)).toBe(true)
  })
})


describe("P8.8 parent-bound children and root-authorized multi-Session scan pre/post CLAIM", () => {
  const sessionID = "ses_p88_verified_parent"
  const rootID = "61741854-3c6e-4cd0-9417-acc25c5ade56"
  let connectorID = "connector-p88"
  let canonicalPath = "/verified"
  let revoked = false
  let row = {
    id: sessionID, parentID: undefined as string | undefined,
    projectID: "project-p88", workspaceID: "workspace-p88",
    directory: "/verified/parent", createdAt: 123456, title: "mutable",
  }
  const calls: string[] = []
  function reset() {
    connectorID = "connector-p88"
    canonicalPath = "/verified"
    revoked = false
    row = {
      id: sessionID, parentID: undefined,
      projectID: "project-p88", workspaceID: "workspace-p88",
      directory: "/verified/parent", createdAt: 123456, title: "mutable",
    }
    calls.length = 0
  }
  const authority = {
    authorize: (input: { operation: string; rootID?: string }) =>
      Effect.sync(() => {
        calls.push("scan:" + input.operation)
        if (revoked || (input.rootID && input.rootID !== rootID)) throw new Error("Root grant not available")
        return {
          connectorID,
          ...(input.rootID ? { root: { root: { id: input.rootID }, canonicalPath } } : {}),
        }
      }),
    revalidate: (admission: unknown) => revoked
      ? Effect.fail(new Error("Grant revoked"))
      : Effect.succeed(admission),
  } as unknown as OxpAuthority.Interface
  const supervision = {
    resolve: (id: string, operation: string, requestRoot?: string) =>
      Effect.sync(() => {
        calls.push("owner:" + operation)
        if (revoked || id !== sessionID || (requestRoot && requestRoot !== rootID)) throw new Error("Parent unavailable")
        return {
          row: { ...row },
          admission: { connectorID,
            ...(requestRoot ? { root: { root: { id: requestRoot }, canonicalPath } } : {}),
          },
        }
      }),
  } as unknown as OxpSupervision.Interface
  const check = () =>
    OxpLedgerClaimAuthority.makeVerifier(authority, {} as OxpProcess.Interface, supervision)
  const run = (verify: ReturnType<typeof check>, args: unknown) =>
    Effect.runPromise(verify("openfork_session", args))

  test("children claims exact durable parent both sides of CAS; cursor/order/parentID alias are strictly bound", async () => {
    reset()
    for (const args of [
      { action: "children", sessionID, rootID, order: "created", limit: 9 },
      { action: "children", parentID: sessionID, rootID, order: "recent", cursor: "oxcc_test_cursor" },
      { action: "children", sessionID, parentID: sessionID },
    ]) {
      const verify = check()
      expect(await run(verify, args)).toBe(true)
      expect(await run(verify, args)).toBe(true)
    }
    expect(calls.filter((call) => call === "owner:session.children")).toHaveLength(6)
    for (const invalid of [
      { action: "children", rootID },
      { action: "children", parentID: sessionID, sessionID: "ses_forged", rootID },
      { action: "children", sessionID, order: "not-an-order" },
      { action: "children", sessionID, limit: 1000 },
      { action: "children", sessionID, text: "write-in-read" },
      { action: "children", sessionID, beforeMessageID: "mixed-envelope" },
    ]) expect(await run(check(), invalid)).toBe(false)
    const verify = check()
    expect(await run(verify, { action: "children", sessionID, rootID })).toBe(true)
    row = { ...row, directory: "/other-parent" }
    expect(await run(verify, { action: "children", sessionID, rootID })).toBe(false)
    reset()
    const same = check()
    expect(await run(same, { action: "children", sessionID, rootID })).toBe(true)
    row = { ...row, title: "safe-new-title" }
    expect(await run(same, { action: "children", sessionID, rootID })).toBe(true)
  })

  test("list and search use root-scoped authority rather than inventing a single Session owner", async () => {
    reset()
    for (const args of [
      { action: "list", rootID, limit: 20, includeArchived: true, roots: true },
      { action: "search", rootID, search: "durable work", limit: 10, ranking: "relevance" },
      { action: "search", rootID, tool: "read" },
      { action: "list" }, // only the caller's independently authorized all-native mode
      { action: "search", tool: "read" },
    ]) {
      const verify = check()
      expect(await run(verify, args)).toBe(true)
      expect(await run(verify, args)).toBe(true)
    }
    expect(calls.every((call) => call.startsWith("scan:session."))).toBe(true)
    for (const invalid of [
      { action: "list", rootID, sessionID },
      { action: "list", rootID, order: "created" },
      { action: "search", rootID },
      { action: "search", rootID, search: " " },
      { action: "search", rootID, text: "cannot write" },
      { action: "search", rootID, cursor: "session-list-only" },
      { action: "list", rootID, goal: { action: "status" } },
    ]) expect(await run(check(), invalid)).toBe(false)
    const checkRoot = check()
    expect(await run(checkRoot, { action: "search", rootID, search: "needle" })).toBe(true)
    canonicalPath = "/new-approved-root"
    expect(await run(checkRoot, { action: "search", rootID, search: "needle" })).toBe(false)
    reset()
    const checkConnector = check()
    expect(await run(checkConnector, { action: "list", rootID })).toBe(true)
    connectorID = "connector-replaced"
    expect(await run(checkConnector, { action: "list", rootID })).toBe(false)
    reset()
    const checkRevoked = check()
    expect(await run(checkRevoked, { action: "list", rootID })).toBe(true)
    revoked = true
    expect(await run(checkRevoked, { action: "list", rootID })).toBe(false)
    reset()
    expect(await run(check(), { action: "list", rootID: "11111111-1111-4111-8111-111111111111" })).toBe(false)
  })
})


describe("P8.10 SOURCE-ONLY native Session todo_set one-time mutation authority", () => {
  const rootID = "61741854-3c6e-4cd0-9417-acc25c5ade56"
  const sessionID = "ses_p810_native_owner"
  const TODO = { content: "P810 task", status: "pending", priority: "medium" }
  function harness() {
    const calls: string[] = []
    let revoked = false
    let directory = "/approved/p810"
    let connectorID = "connector-p810"
    let createdAt = 42
    const authority = {
      revalidate: (admission: unknown, phase?: string) => Effect.sync(() => {
        calls.push("phase:" + phase)
        if (revoked) throw new Error("Native Session supervision revoked")
        return admission
      }),
    } as unknown as OxpAuthority.Interface
    const supervision = {
      resolve: (id: string, operation: string, root?: string) => Effect.sync(() => {
        calls.push("owner:" + operation)
        if (revoked || id !== sessionID || (root && root !== rootID)) {
          throw new Error("Actual native Session owner absent")
        }
        return {
          row: {
            id: sessionID, directory, projectID: "p810-project",
            workspaceID: "p810-workspace", createdAt, parentID: "ses_p810_parent",
          },
          admission: {
            connectorID,
            ...(root ? { root: { root: { id: root }, canonicalPath: "/approved" } } : {}),
          },
        }
      }),
    } as unknown as OxpSupervision.Interface
    return {
      calls,
      verifier: () => OxpLedgerClaimAuthority.makeVerifier(
        authority, {} as OxpProcess.Interface, supervision,
      ),
      revoke: () => { revoked = true },
      changeDirectory: (value: string) => { directory = value },
      changeConnector: (value: string) => { connectorID = value },
      changeCreation: (value: number) => { createdAt = value },
      authority,
    }
  }
  const verifyClaim = (callback: ReturnType<ReturnType<typeof harness>["verifier"]>, args: unknown) =>
    Effect.runPromise(callback("openfork_session", args))

  test("exact durable native Session owner is bound on both sides of CLAIM; only literal todo_set is admitted", async () => {
    const h = harness()
    for (const args of [
      { action: "todo_set", sessionID, rootID, todos: [TODO] },
      { action: "todo_set", sessionID, todos: [] },
    ]) {
      const check = h.verifier()
      expect(await verifyClaim(check, args)).toBe(true)
      expect(await verifyClaim(check, args)).toBe(true)
    }
    expect(h.calls.filter(x => x === "owner:session.todo_set")).toHaveLength(4)
    expect(h.calls.filter(x => x === "phase:control")).toHaveLength(4)
    // Static verifier has no real native Session ownership and MUST reject.
    expect(await verify(
      "openfork_session", { action: "todo_set", sessionID, rootID, todos: [TODO] }, h.authority,
    )).toBe(false)
    const actual = h.verifier()
    const args = { action: "todo_set", sessionID, rootID, todos: [TODO] }
    expect(await verifyClaim(actual, args)).toBe(true)
    h.changeDirectory("/foreign-root")
    expect(await verifyClaim(actual, args)).toBe(false)
    const a = harness()
    const after = a.verifier()
    expect(await verifyClaim(after, args)).toBe(true)
    a.changeConnector("other-connector")
    expect(await verifyClaim(after, args)).toBe(false)
    const b = harness()
    const created = b.verifier()
    expect(await verifyClaim(created, args)).toBe(true)
    b.changeCreation(99)
    expect(await verifyClaim(created, args)).toBe(false)
    const c = harness()
    const revoked = c.verifier()
    expect(await verifyClaim(revoked, args)).toBe(true)
    c.revoke()
    expect(await verifyClaim(revoked, args)).toBe(false)
  })

  test("missing todos, mixed envelopes, forged roots, unbounded content and every other Session mutation fail BEFORE CLAIM", async () => {
    const h = harness()
    const invalid = [
      { action: "todo_set", sessionID, rootID },
      { action: "todo_set", sessionID, rootID, todos: "not an array" },
      { action: "todo_set", rootID, todos: [TODO] },
      { action: "todo_set", sessionID, rootID, todos: [TODO], text: "send too" },
      { action: "todo_set", sessionID, rootID, todos: [TODO], model: { providerID: "a", modelID: "b" } },
      { action: "todo_set", sessionID, rootID, parentID: "forged", todos: [] },
      { action: "todo_set", sessionID, rootID, todos: Array.from({ length: 101 }, () => TODO) },
      { action: "todo_set", sessionID, rootID, todos: [{ ...TODO, content: "x".repeat(1025) }] },
      { action: "todo_set", sessionID, rootID, todos: [{ ...TODO, priority: "x".repeat(129) }] },
      { action: "todo_set", sessionID, rootID: "11111111-1111-4111-8111-111111111111", todos: [TODO] },
      { action: "send", sessionID, rootID, text: "do not send" },
      { action: "archive", sessionID, rootID },
      { action: "delete", sessionID, rootID },
      { action: "set_selection", sessionID, rootID, model: { providerID: "a", modelID: "b" } },
      { action: "checkpoint", sessionID, rootID },
      { action: "goal", sessionID, rootID },
      { action: "background_subagents", sessionID, rootID },
    ]
    for (const args of invalid) {
      expect(await verifyClaim(h.verifier(), args)).toBe(false)
    }
    expect(h.calls.filter(x => x === "owner:session.todo_set")).toHaveLength(1)
    // An invalid/forged entry cannot mutate another Session just by naming
    // an approved root. The actual native resolver still owns the identity.
  })
})
